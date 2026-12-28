import { DEFAULT_SLATE, parseSlate, slateLabels } from '../program/slate';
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
import type { ProgramChain, TemplateRenderManifest } from './order-plan';
import type { CapabilitiesWire, StreamControlClient } from './stream-control';
import { CondellRecorder, type RecorderStore } from './condell-recorder';
import { CONDELL_STREAM_ID_PATTERN } from './stream-id';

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
/**
 * The default chain (owner, 2026-12-24: parameters, not code): each hop a broadcasting program's chain leaves empty
 * comes from configuration. A hop with no stored value and no default stays empty, and its role is not sent.
 */
export interface ChainDefaults {
  renderService: MediaChainConfig['renderService'];
  renderUrl: string | null;
  distributeUrl: string | null;
  deliverUrl: string | null;
}

export const NO_CHAIN_DEFAULTS: ChainDefaults = {
  renderService: null,
  renderUrl: null,
  distributeUrl: null,
  deliverUrl: null,
};

export function chainDefaultsFrom(
  get: (key: string) => string | undefined,
): ChainDefaults {
  const value = (key: string) => get(key)?.trim() || null;
  const service = value('CONDELL_DEFAULT_RENDER_SERVICE');
  return {
    renderService:
      service === 'alana' || service === 'palazzo' ? service : null,
    renderUrl: value('CONDELL_DEFAULT_RENDER_URL'),
    distributeUrl: value('CONDELL_DEFAULT_DISTRIBUTE_URL'),
    deliverUrl: value('CONDELL_DEFAULT_DELIVER_URL'),
  };
}

export function withChainDefaults(
  chain: MediaChainConfig,
  defaults: ChainDefaults,
): MediaChainConfig {
  const render = chain.renderUrl
    ? { renderService: chain.renderService, renderUrl: chain.renderUrl }
    : { renderService: defaults.renderService, renderUrl: defaults.renderUrl };
  return {
    ...chain,
    ...render,
    distributeUrl: chain.distributeUrl ?? defaults.distributeUrl,
    deliverUrl: chain.deliverUrl ?? defaults.deliverUrl,
  };
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/**
 * alcantara#951-1: the show's template manifest as a render source, or null. Only a verified manifest (templateVerifiedAt
 * set) whose entrypoint is an absolute http(s) URL and whose runtime parameter names are strings counts; anything else
 * is null, so the render falls back to the program page.
 */
export function verifiedRenderManifest(
  manifest: unknown,
  verifiedAt: Date | null,
): TemplateRenderManifest | null {
  if (!verifiedAt || typeof manifest !== 'object' || manifest === null)
    return null;
  const { entrypointUrl, control } = manifest as Record<string, unknown>;
  if (typeof entrypointUrl !== 'string') return null;
  const runtime =
    typeof control === 'object' && control !== null
      ? (control as Record<string, unknown>).runtimeParameters
      : undefined;
  if (typeof runtime !== 'object' || runtime === null) return null;
  const parameters = runtime as Record<string, unknown>;
  const programId = nonEmptyString(parameters.programId);
  const apiBaseUrl = nonEmptyString(parameters.apiBaseUrl);
  if (!programId || !apiBaseUrl) return null;
  try {
    const url = new URL(entrypointUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  return {
    entrypointUrl,
    control: { runtimeParameters: { programId, apiBaseUrl } },
  };
}

@Injectable()
export class ProgramOnAirSource implements OnAirSource {
  constructor(
    private readonly prisma: PrismaService,
    private readonly defaults: ChainDefaults = NO_CHAIN_DEFAULTS,
  ) {}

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
      select: {
        programId: true,
        type: true,
        templateUrl: true,
        templateManifest: true,
        templateVerifiedAt: true,
      },
    });
    if (states.length === 0) return [];
    // Only programs that opted in to broadcasting (program settings) are reconciled.
    const rows = await this.prisma.mediaChain.findMany({
      where: {
        programId: { in: states.map((state) => state.programId) },
        broadcast: true,
      },
    });
    const chains = new Map(
      rows.map((row) => [
        row.programId,
        withChainDefaults(mediaChainFromRow(row), this.defaults),
      ]),
    );
    const slates = new Map(
      rows.map((row) => [row.programId, parseSlate(row.slate, false)]),
    );
    // croccante#68: the wanted recording, when it is a valid label; anything else is not sent.
    const recordings = new Map(
      rows.map((row) => [
        row.programId,
        typeof row.recordingId === 'string' &&
        CONDELL_STREAM_ID_PATTERN.test(row.recordingId)
          ? row.recordingId
          : null,
      ]),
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
        templateManifest: verifiedRenderManifest(
          state.templateManifest,
          state.templateVerifiedAt,
        ),
        chain,
        slateLabels: slateLabels(slates.get(state.programId) ?? DEFAULT_SLATE),
        standbyImageUrl: slates.get(state.programId)?.image ?? '',
        ...(recordings.get(state.programId)
          ? { recordingId: recordings.get(state.programId) }
          : {}),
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

/**
 * croccante#68: where a program's wanted recording is kept: its media chain row, beside the chain the orders are
 * derived from. Only a program that broadcasts through its chain has one.
 */
export class MediaChainRecorderStore implements RecorderStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly defaults: ChainDefaults = NO_CHAIN_DEFAULTS,
  ) {}

  async read(programId: string) {
    const row = await this.prisma.mediaChain.findUnique({
      where: { programId },
      select: { broadcast: true, distributeUrl: true, recordingId: true },
    });
    if (!row?.broadcast) return null;
    return {
      distributeUrl: row.distributeUrl ?? this.defaults.distributeUrl,
      recordingId: row.recordingId,
    };
  }

  async write(programId: string, recordingId: string | null): Promise<void> {
    await this.prisma.mediaChain.updateMany({
      where: { programId },
      data: { recordingId },
    });
  }
}

/** The Condell reconciler and the recorder that rides on its Distribute order, sharing clients and credentials. */
export interface CondellParts {
  reconciler: CondellReconciler;
  recorder: CondellRecorder;
}

/** The reconciler, the recorder, their detection and the credentials, built from configuration. */
export function createCondell(
  config: ConfigService,
  prisma: PrismaService,
  read: (secretId: string) => Promise<string>,
): CondellParts {
  const now = () => Date.now();
  const clients = endpointClients();
  const detector = new CapabilityDetector(capabilitiesProbe(clients), now);
  const defaults = chainDefaultsFrom((key) => config.get<string>(key));
  const store = new MediaChainRecorderStore(prisma, defaults);
  const tokens = new SecretServiceToken(
    read,
    config.get<string>('CONDELL_SERVICE_PAT_SECRET_ID') ??
      SERVICE_PAT_SECRET_ID,
    now,
  );
  const reconciler = new CondellReconciler({
    source: new ProgramOnAirSource(prisma, defaults),
    endpoint: (endpoint) => clients(endpoint),
    detector,
    tokens,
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
    recordingEnded: (programId) => store.write(programId, null),
  });
  const recorder = new CondellRecorder({
    // With the reconciler off no order is sent, so there is nothing to put a recording label on.
    enabled: config.get<string>('CONDELL_RECONCILER_ENABLED') === 'true',
    store,
    detector,
    endpoint: (endpoint) => clients(endpoint),
    tokens,
    reconciler,
    now,
  });
  return { reconciler, recorder };
}

export function createCondellReconciler(
  config: ConfigService,
  prisma: PrismaService,
  read: (secretId: string) => Promise<string>,
): CondellReconciler {
  return createCondell(config, prisma, read).reconciler;
}

/** The Secrets Manager reader of the process: created once, from the default AWS configuration. */
export function defaultSecretReader(): (secretId: string) => Promise<string> {
  return secretStringReader(new SecretsManagerClient({}));
}
