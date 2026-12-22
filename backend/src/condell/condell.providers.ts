import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { PrismaService } from '../prisma.service';
import {
  mediaChainFromRow,
  type MediaChainConfig,
} from '../program/media-chain';
import { CapabilityDetector } from './capability-detector';
import { GrpcStreamControlClient } from './grpc-stream-control.client';
import {
  CondellReconciler,
  type OnAirSource,
  type ServiceTokenSource,
} from './condell-reconciler';
import type { ProgramChain } from './order-plan';
import type { CapabilitiesWire, StreamControlClient } from './stream-control';

/** The unattended renewal credential (alcantara/condell/service-pat) and the publish credential's reference. */
export const SERVICE_PAT_SECRET_ID = 'alcantara/condell/service-pat';
export const PUBLISH_PAT_SECRET_ID = 'alcantara/condell/publish-pat';
export const PUBLISH_PAT_FIELD = 'token';

/** How often the scheduler runs a pass. A pass re-applies only the orders that are new, changed or due. */
export const RECONCILER_TICK_MS = 15_000;
/** How long a read secret is kept before it is read again (a rotated PAT is picked up within this). */
export const SECRET_CACHE_MS = 5 * 60 * 1000;

/**
 * alcantara#946-3: the programs on air whose media chain is configured. A program is on air when a scene is on air
 * or its log is running, the same test the program service uses before a rename or delete.
 */
@Injectable()
export class ProgramOnAirSource implements OnAirSource {
  constructor(private readonly prisma: PrismaService) {}

  async list(): Promise<ProgramChain[]> {
    const runningLogs = await this.prisma.flightSequence.findMany({
      where: { isRunning: true },
      select: { id: true },
    });
    const states = await this.prisma.programState.findMany({
      where: {
        OR: [
          { activeSceneId: { not: null } },
          {
            activeFlightSequenceId: {
              in: runningLogs.map((log) => log.id),
            },
          },
        ],
      },
      select: { programId: true, type: true, templateUrl: true },
    });
    if (states.length === 0) return [];
    const rows = await this.prisma.mediaChain.findMany({
      where: { programId: { in: states.map((state) => state.programId) } },
    });
    const chains = new Map(
      rows.map((row) => [row.programId, mediaChainFromRow(row)]),
    );
    const programs: ProgramChain[] = [];
    for (const state of states) {
      const chain: MediaChainConfig | undefined = chains.get(state.programId);
      if (!chain) continue;
      programs.push({
        programId: state.programId,
        type:
          state.type === 'radio' || state.type === 'both' ? state.type : 'tv',
        templateUrl: state.templateUrl,
        chain,
      });
    }
    return programs;
  }
}

/**
 * alcantara#946-3: the service PAT, read from Secrets Manager. A value is kept for five minutes on an injected clock,
 * so a rotation is picked up without a restart; the value is never logged or returned to a caller other than the
 * reconciler's client.
 */
export class SecretServiceToken implements ServiceTokenSource {
  private cached: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly read: (secretId: string) => Promise<string>,
    private readonly secretId: string,
    private readonly now: () => number,
  ) {}

  async token(): Promise<string> {
    const current = this.now();
    if (this.cached && this.cached.expiresAt > current)
      return this.cached.value;
    const value = (await this.read(this.secretId)).trim();
    if (value.length === 0) throw new Error('service token is empty');
    this.cached = { value, expiresAt: current + SECRET_CACHE_MS };
    return value;
  }
}

/** The Secrets Manager read used by SecretServiceToken; the SDK client is the only network call. */
export function secretStringReader(
  client: Pick<SecretsManagerClient, 'send'>,
): (secretId: string) => Promise<string> {
  return async (secretId) => {
    const response = await client.send(
      new GetSecretValueCommand({ SecretId: secretId }),
    );
    if (typeof response.SecretString !== 'string')
      throw new Error('secret has no string value');
    return response.SecretString;
  };
}

/**
 * The reconciler's scheduler: runs a pass every RECONCILER_TICK_MS while CONDELL_RECONCILER_ENABLED is 'true'. With the
 * flag off (the default) nothing runs and today's broadcast behaviour is unchanged.
 */
@Injectable()
export class CondellReconcilerScheduler
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger('CondellReconciler');
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly reconciler: CondellReconciler,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    if (this.config.get<string>('CONDELL_RECONCILER_ENABLED') !== 'true')
      return;
    this.timer = setInterval(() => void this.tick(), RECONCILER_TICK_MS);
    this.timer.unref?.();
    void this.tick();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    try {
      await this.reconciler.runDue();
    } catch (error) {
      this.logger.error(
        JSON.stringify({
          event: 'condell.pass',
          outcome: 'failed',
          reason: error instanceof Error ? error.name : 'error',
        }),
      );
    }
  }
}

/** The capabilities probe of an endpoint: the gRPC Capabilities call, which needs no credential. */
export function capabilitiesProbe(
  client: (endpoint: string) => StreamControlClient,
): (endpoint: string) => Promise<CapabilitiesWire> {
  return (endpoint) => client(endpoint).capabilities();
}

/** One gRPC client per endpoint, kept for the life of the process. TLS unless the endpoint is http. */
export function endpointClients(): (endpoint: string) => StreamControlClient {
  const clients = new Map<string, GrpcStreamControlClient>();
  return (endpoint) => {
    let client = clients.get(endpoint);
    if (!client) {
      const url = new URL(endpoint);
      client = new GrpcStreamControlClient(url.host, {
        secure: url.protocol === 'https:',
      });
      clients.set(endpoint, client);
    }
    return client;
  };
}

/** The reconciler, its detection, and the credentials, built from configuration. Registered by the broadcast module. */
export function createCondellReconciler(
  config: ConfigService,
  prisma: PrismaService,
  read: (secretId: string) => Promise<string>,
): CondellReconciler {
  const now = () => Date.now();
  const clients = endpointClients();
  const detector = new CapabilityDetector(capabilitiesProbe(clients), now);
  return new CondellReconciler({
    source: new ProgramOnAirSource(prisma),
    endpoint: (endpoint) => clients(endpoint),
    detector,
    tokens: new SecretServiceToken(
      read,
      config.get<string>('CONDELL_SERVICE_PAT_SECRET_ID') ??
        SERVICE_PAT_SECRET_ID,
      now,
    ),
    publishRef: {
      provider: 'aws-secretsmanager',
      secret_id:
        config.get<string>('CONDELL_PUBLISH_SECRET_ID') ??
        PUBLISH_PAT_SECRET_ID,
      field:
        config.get<string>('CONDELL_PUBLISH_SECRET_FIELD') ?? PUBLISH_PAT_FIELD,
    },
    now,
    log: {
      info: (line) => Logger.log(line, 'CondellReconciler'),
      warn: (line) => Logger.warn(line, 'CondellReconciler'),
      error: (line) => Logger.error(line, undefined, 'CondellReconciler'),
    },
  });
}

/** The Secrets Manager reader of the process: created once, from the default AWS configuration. */
export function defaultSecretReader(): (secretId: string) => Promise<string> {
  return secretStringReader(new SecretsManagerClient({}));
}
