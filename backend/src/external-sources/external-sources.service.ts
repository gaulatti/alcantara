import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ExternalSource, ExternalSourceProgram } from '@prisma/client';
import { randomBytes, randomUUID } from 'node:crypto';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { PrismaService } from '../prisma.service';
import {
  PlayoutLease,
  startWhenActive,
} from '../playout/playout-lease.service';
import {
  ExternalSourceIngress,
  programRoomName,
  sourceParticipantIdentity,
  type IngressPhase,
  type RunningIngress,
} from './external-source.ingress';
import {
  ExternalSourceSecurity,
  type PullTransport,
  type SourceTransport,
} from './external-source.security';
import { forTeam } from '../tenancy/scoped-prisma';

export type SourceAuthorization = { teamId: number; permissions: string[] };
type SourceWithPrograms = ExternalSource & {
  programs: ExternalSourceProgram[];
};
const TRANSPORTS = new Set<SourceTransport>([
  'rtmp',
  'whip',
  'hls',
  'srt',
  'mp4',
]);
/** What LiveKit's ingress state means for the registry's lifecycle and health. */
const PHASE_STATE: Record<IngressPhase, [lifecycle: string, health: string]> = {
  inactive: ['waiting', 'unknown'],
  buffering: ['provisioning', 'unknown'],
  publishing: ['connected', 'healthy'],
  error: ['degraded', 'unavailable'],
  complete: ['offline', 'unknown'],
};
/** How often the stored state of running sources is brought up to what LiveKit reports. */
const STATE_SYNC_MS = 5_000;
/** How stale `lastConnectedAt` may grow while a source stays connected. */
const CONNECTED_SEEN_MS = 60_000;
const LIFECYCLES = new Set([
  'unconfigured',
  'provisioning',
  'waiting',
  'connected',
  'degraded',
  'reconnecting',
  'offline',
  'revoked',
]);
const HEALTH = new Set(['unknown', 'healthy', 'degraded', 'unavailable']);

@Injectable()
export class ExternalSourcesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExternalSourcesService.name);

  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private syncing = false;
  private stopped = false;
  private syncFailing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly security: ExternalSourceSecurity,
    private readonly metrics: ManagedMetricsService,
    private readonly ingress: ExternalSourceIngress,
    @Optional() private readonly lease?: PlayoutLease,
  ) {}

  async onModuleInit(): Promise<void> {
    // Only the active instance writes (alcantara#873).
    await startWhenActive(this.lease, () => {
      if (this.stopped) return;
      this.syncTimer = setInterval(() => void this.syncStates(), STATE_SYNC_MS);
      this.syncTimer.unref();
    });
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = null;
  }

  /**
   * Stores what LiveKit reports for every running source, of every team. The TAKE gate and the routes read the
   * stored state, so without this a source stays as it was when it was started. When LiveKit cannot be asked the
   * stored state stands.
   */
  async syncStates(): Promise<void> {
    if (this.syncing || !this.ingress.configured()) return;
    this.syncing = true;
    try {
      // The rows are read before LiveKit is asked, so an ingress a row names already exists in the listing.
      // Every team's rows, found through their program links; each is written through its own team's client.
      const links = await this.prisma.externalSourceProgram.findMany({
        where: {
          // Started sources only: a stopped, finished or revoked one is not asked about.
          source: {
            ingressId: { not: null },
            lifecycle: { notIn: ['offline', 'revoked'] },
            revokedAt: null,
          },
        },
        select: {
          source: {
            select: {
              id: true,
              teamId: true,
              ingressId: true,
              lifecycle: true,
              health: true,
              lastConnectedAt: true,
            },
          },
        },
      });
      const rows = [
        ...new Map(links.map(({ source }) => [source.id, source])).values(),
      ];
      if (!rows.length) return;
      const running = await this.ingress.list();
      const now = new Date();
      let changed = false;
      for (const row of rows) {
        const current = running.get(row.ingressId as string);
        const [lifecycle, health] = current
          ? PHASE_STATE[current.phase]
          : ['offline', 'unknown'];
        const seen =
          lifecycle === 'connected' &&
          (!row.lastConnectedAt ||
            now.getTime() - row.lastConnectedAt.getTime() >= CONNECTED_SEEN_MS);
        if (lifecycle === row.lifecycle && health === row.health && !seen)
          continue;
        const written = await this.db(row.teamId).externalSource.updateMany({
          // Only while the same ingress still runs it: a stop or a restart meanwhile wins.
          where: { id: row.id, ingressId: row.ingressId, revokedAt: null },
          data: {
            lifecycle,
            health,
            ...(seen ? { lastConnectedAt: now } : {}),
          },
        });
        if (written.count && lifecycle !== row.lifecycle) changed = true;
      }
      if (changed) {
        this.metrics.recordExternalSource('sync', 'success');
        await this.refreshInventory();
      }
      this.syncFailing = false;
    } catch (error) {
      this.metrics.recordExternalSource('sync', 'failure');
      // Logged once per outage, not every few seconds.
      if (!this.syncFailing)
        this.logger.warn(`source state not synced: ${reason(error)}`);
      this.syncFailing = true;
    } finally {
      this.syncing = false;
    }
  }

  /**
   * The client for a caller's team (gaulatti/alcantara#122): confined to that team's sources, or unscoped for team 0
   * (local). The explicit team filters below stay as they were. The credential transactions and the inventory count
   * keep the base client: a batch transaction takes one client's queries, and the inventory counts every team.
   */
  private db(teamId: number): PrismaService {
    return teamId > 0
      ? (forTeam(this.prisma, teamId) as unknown as PrismaService)
      : this.prisma;
  }

  async list(auth: SourceAuthorization) {
    const rows = await this.db(auth.teamId).externalSource.findMany({
      where: { teamId: auth.teamId },
      include: { programs: true },
      orderBy: [{ revokedAt: 'asc' }, { name: 'asc' }],
    });
    const running = rows.some((row) => row.ingressId)
      ? await this.runningIngresses()
      : null;
    this.metrics.recordExternalSource('read', 'success');
    return rows.map((row) => this.observed(row, running));
  }

  async get(id: string, auth: SourceAuthorization) {
    const row = await this.requireSource(id, auth.teamId);
    const running = row.ingressId ? await this.runningIngresses() : null;
    this.metrics.recordExternalSource('read', 'success');
    return this.observed(row, running);
  }

  async create(
    subject: string,
    body: Record<string, unknown>,
    auth: SourceAuthorization,
  ) {
    const active = await this.db(auth.teamId).externalSource.count({
      where: { teamId: auth.teamId, revokedAt: null },
    });
    if (active >= this.quota()) {
      this.metrics.recordExternalSource('create', 'rejected');
      throw new ConflictException('EXTERNAL_SOURCE_QUOTA_EXCEEDED');
    }
    const id = randomUUID();
    const transport = parseTransport(body.transport);
    const transportConfig = await this.security.validateTransportConfig(
      transport,
      body.transportConfig,
    );
    const encrypted = this.security.encrypt(auth.teamId, id, transportConfig);
    const programIds = await this.programIds(body.programIds);
    const name = bounded(body.name, 'name', 120);
    const normalizationProfile = parseNormalization(body.normalizationProfile);
    const push = transport === 'rtmp' || transport === 'whip';
    const credential = push ? this.issueCredential() : null;
    const created = await this.db(auth.teamId).externalSource.create({
      data: {
        id,
        teamId: auth.teamId,
        name,
        transport,
        lifecycle: push ? 'waiting' : 'unconfigured',
        health: 'unknown',
        normalizationProfile,
        transportConfigCiphertext: encrypted.ciphertext,
        transportConfigNonce: encrypted.nonce,
        configKeyVersion: encrypted.keyVersion,
        credentialVersion: credential ? 1 : 0,
        createdBySubject: subject,
        programs: { create: programIds.map((programId) => ({ programId })) },
        ...(credential
          ? {
              credentials: {
                create: {
                  version: 1,
                  secretHash: this.security.hashCredential(credential),
                },
              },
            }
          : {}),
      },
      include: { programs: true },
    });
    this.metrics.recordExternalSource('create', 'success');
    await this.refreshInventory();
    return {
      ...this.present(created),
      ...(credential ? { credential: { version: 1, secret: credential } } : {}),
    };
  }

  async update(
    id: string,
    body: Record<string, unknown>,
    auth: SourceAuthorization,
  ) {
    const existing = await this.requireSource(id, auth.teamId);
    if (existing.revokedAt) throw new ConflictException('SOURCE_REVOKED');
    const transport =
      body.transport === undefined
        ? parseTransport(existing.transport)
        : parseTransport(body.transport);
    if (transport !== existing.transport)
      throw new ConflictException('SOURCE_TRANSPORT_IMMUTABLE');
    const config =
      body.transportConfig === undefined
        ? this.security.decrypt(
            existing.teamId,
            existing.id,
            existing.transportConfigCiphertext,
            existing.transportConfigNonce,
            existing.configKeyVersion,
          )
        : await this.security.validateTransportConfig(
            transport,
            body.transportConfig,
          );
    const encrypted = this.security.encrypt(
      existing.teamId,
      existing.id,
      config,
    );
    const programIds =
      body.programIds === undefined
        ? null
        : await this.programIds(body.programIds);
    const stopped =
      existing.ingressId &&
      (body.transportConfig !== undefined ||
        (programIds !== null &&
          !(await this.roomStays(existing.ingressId, programIds))));
    if (stopped) await this.deleteIngress(existing);
    const updated = await this.db(auth.teamId).externalSource.update({
      where: { id },
      data: {
        ...(stopped
          ? {
              lifecycle: 'offline',
              health: 'unknown',
              ingressId: null,
              participantIdentity: null,
            }
          : {}),
        ...(body.name === undefined
          ? {}
          : { name: bounded(body.name, 'name', 120) }),
        transport,
        ...(body.normalizationProfile === undefined
          ? {}
          : {
              normalizationProfile: parseNormalization(
                body.normalizationProfile,
              ),
            }),
        transportConfigCiphertext: encrypted.ciphertext,
        transportConfigNonce: encrypted.nonce,
        configKeyVersion: encrypted.keyVersion,
        ...(programIds === null
          ? {}
          : {
              programs: {
                deleteMany: {},
                create: programIds.map((programId) => ({ programId })),
              },
            }),
      },
      include: { programs: true },
    });
    this.metrics.recordExternalSource('update', 'success');
    return this.present(updated);
  }

  async rotateCredential(id: string, auth: SourceAuthorization) {
    const source = await this.requireSource(id, auth.teamId);
    if (source.revokedAt || !['rtmp', 'whip'].includes(source.transport))
      throw new ConflictException('SOURCE_CREDENTIAL_NOT_AVAILABLE');
    await this.deleteIngress(source);
    const secret = this.issueCredential();
    const version = source.credentialVersion + 1;
    await this.prisma.$transaction([
      this.prisma.externalSourceCredential.updateMany({
        where: { sourceId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
      this.prisma.externalSourceCredential.create({
        data: {
          sourceId: id,
          version,
          secretHash: this.security.hashCredential(secret),
        },
      }),
      this.prisma.externalSource.update({
        where: { id },
        data: {
          credentialVersion: version,
          lifecycle: 'waiting',
          health: 'unknown',
          ingressId: null,
          participantIdentity: null,
        },
      }),
    ]);
    this.metrics.recordExternalSource('rotate', 'success');
    return { id, credential: { version, secret } };
  }

  async revoke(id: string, auth: SourceAuthorization) {
    const source = await this.requireSource(id, auth.teamId);
    await this.deleteIngress(source);
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.externalSourceCredential.updateMany({
        where: { sourceId: id, revokedAt: null },
        data: { revokedAt: now },
      }),
      this.prisma.externalSource.update({
        where: { id },
        data: {
          lifecycle: 'revoked',
          health: 'unavailable',
          revokedAt: now,
          ingressId: null,
          participantIdentity: null,
        },
      }),
    ]);
    this.metrics.recordExternalSource('revoke', 'success');
    await this.refreshInventory();
    return { id, lifecycle: 'revoked' };
  }

  async validateRedirect(
    id: string,
    value: unknown,
    auth: SourceAuthorization,
  ) {
    const source = await this.requireSource(id, auth.teamId);
    if (!isPull(source.transport))
      throw new BadRequestException('Push source has no redirects');
    const url = await this.security.validatePullUrl(value, source.transport);
    this.metrics.recordExternalSource('redirect', 'success');
    return { allowed: true, urlFingerprint: this.security.fingerprint(url) };
  }

  async reconcile(
    id: string,
    body: Record<string, unknown>,
    auth: SourceAuthorization,
  ) {
    const source = await this.requireSource(id, auth.teamId);
    if (source.revokedAt) throw new ConflictException('SOURCE_REVOKED');
    if (isPull(source.transport)) {
      const config = this.security.decrypt(
        source.teamId,
        source.id,
        source.transportConfigCiphertext,
        source.transportConfigNonce,
        source.configKeyVersion,
      );
      await this.security.validatePullUrl(config.url, source.transport);
    }
    const lifecycle = boundedEnum(body.lifecycle, 'lifecycle', LIFECYCLES);
    if (lifecycle === 'revoked')
      throw new ForbiddenException('Use the revoke operation');
    const health = boundedEnum(body.health, 'health', HEALTH);
    const ingressId = optionalBounded(body.ingressId, 255);
    const participantIdentity = optionalBounded(body.participantIdentity, 255);
    const updated = await this.db(auth.teamId).externalSource.update({
      where: { id },
      data: {
        lifecycle,
        health,
        ingressId,
        participantIdentity,
        ...(lifecycle === 'connected' ? { lastConnectedAt: new Date() } : {}),
      },
      include: { programs: true },
    });
    this.metrics.recordExternalSource('reconcile', 'success');
    await this.refreshInventory();
    return this.present(updated);
  }

  /**
   * Runs the source in one of its programs' rooms, as participant
   * `source-<id>`. Starting never puts it in Preview or on Program. A push
   * source answers where to publish and the stream key LiveKit checks.
   */
  async start(id: string, programValue: unknown, auth: SourceAuthorization) {
    const source = await this.requireSource(id, auth.teamId);
    if (source.revokedAt) throw this.refused('start', 'SOURCE_REVOKED');
    const transport = parseTransport(source.transport);
    if (!this.ingress.enabled(transport))
      throw this.refused('start', 'SOURCE_TRANSPORT_NOT_ENABLED');
    const programId = bounded(programValue, 'programId', 128);
    if (!source.programs.some((item) => item.programId === programId))
      throw new BadRequestException('Source is not assigned to that program');
    if (!this.ingress.configured()) throw this.unavailable('start');

    if (source.ingressId) {
      const current = (
        await this.ingressCall('start', () => this.ingress.list())
      ).get(source.ingressId);
      if (
        current &&
        current.phase !== 'error' &&
        current.phase !== 'complete'
      ) {
        if (current.roomName !== programRoomName(programId))
          throw this.refused('start', 'SOURCE_IN_USE');
        this.metrics.recordExternalSource('start', 'success');
        return this.started(source, current);
      }
      await this.deleteIngress(source);
    }

    const pullUrl = isPull(transport)
      ? await this.security.resolvePullUrl(
          this.security.decrypt(
            source.teamId,
            source.id,
            source.transportConfigCiphertext,
            source.transportConfigNonce,
            source.configKeyVersion,
          ).url,
          transport,
          {},
          source.normalizationProfile === '1080p30' ? 1080 : 720,
        )
      : undefined;
    const created = await this.ingressCall('start', () =>
      this.ingress.create({
        sourceId: source.id,
        name: source.name,
        programId,
        transport,
        normalizationProfile: source.normalizationProfile,
        pullUrl,
      }),
    );
    const [lifecycle, health] = PHASE_STATE[created.phase];
    const data = {
      lifecycle,
      health,
      ingressId: created.ingressId,
      participantIdentity: sourceParticipantIdentity(source.id),
    };
    // Written only if nothing started or revoked the source meanwhile.
    const claimed = await this.db(auth.teamId).externalSource.updateMany({
      where: {
        id,
        teamId: auth.teamId,
        revokedAt: null,
        ingressId: source.ingressId,
      },
      data: { ...data },
    });
    if (claimed.count !== 1) {
      await this.ingressCall('start', () =>
        this.ingress.delete(created.ingressId),
      );
      throw this.refused('start', 'SOURCE_CHANGED');
    }
    this.metrics.recordExternalSource('start', 'success');
    await this.refreshInventory();
    return this.started({ ...source, ...data }, created);
  }

  async stop(id: string, auth: SourceAuthorization) {
    const source = await this.requireSource(id, auth.teamId);
    if (source.revokedAt) throw this.refused('stop', 'SOURCE_REVOKED');
    if (!source.ingressId) {
      this.metrics.recordExternalSource('stop', 'success');
      return this.observed(source, null);
    }
    await this.deleteIngress(source);
    const updated = await this.db(auth.teamId).externalSource.update({
      where: { id },
      data: {
        lifecycle: 'offline',
        health: 'unknown',
        ingressId: null,
        participantIdentity: null,
      },
      include: { programs: true },
    });
    this.metrics.recordExternalSource('stop', 'success');
    await this.refreshInventory();
    return this.observed(updated, null);
  }

  private started(source: SourceWithPrograms, current: RunningIngress) {
    const push = source.transport === 'rtmp' || source.transport === 'whip';
    return {
      ...this.observed(source, new Map([[current.ingressId, current]])),
      ...(push
        ? { publish: { url: current.url, streamKey: current.streamKey } }
        : {}),
    };
  }

  /**
   * A row as LiveKit sees it now. When LiveKit cannot be asked, the stored
   * state stands; an ingress LiveKit no longer holds reads as offline.
   */
  private observed(
    row: SourceWithPrograms,
    running: Map<string, RunningIngress> | null,
  ) {
    const source = this.present(row);
    if (!row.ingressId || !running) return { ...source, roomProgramId: null };
    const current = running.get(row.ingressId);
    if (!current)
      return {
        ...source,
        lifecycle: 'offline',
        health: 'unknown',
        ingressId: null,
        participantIdentity: null,
        roomProgramId: null,
      };
    const [lifecycle, health] = PHASE_STATE[current.phase];
    return {
      ...source,
      lifecycle,
      health,
      roomProgramId:
        source.programIds.find(
          (programId) => programRoomName(programId) === current.roomName,
        ) ?? null,
    };
  }

  private async runningIngresses() {
    if (!this.ingress.configured()) return null;
    try {
      return await this.ingress.list();
    } catch (error) {
      this.logger.warn(`ingress state unavailable: ${reason(error)}`);
      return null;
    }
  }

  private async roomStays(ingressId: string, programIds: string[]) {
    const current = (await this.runningIngresses())?.get(ingressId);
    return Boolean(
      current &&
      programIds.some(
        (programId) => programRoomName(programId) === current.roomName,
      ),
    );
  }

  /** Removes a source's ingress, if it has one, before the row forgets it. */
  private async deleteIngress(source: ExternalSource) {
    const { ingressId } = source;
    if (!ingressId || !this.ingress.configured()) return;
    await this.ingressCall('stop', () => this.ingress.delete(ingressId));
  }

  private async ingressCall<T>(
    action: 'start' | 'stop',
    call: () => Promise<T>,
  ): Promise<T> {
    try {
      return await call();
    } catch (error) {
      this.logger.warn(`ingress ${action} failed: ${reason(error)}`);
      throw this.unavailable(action);
    }
  }

  private unavailable(action: string) {
    this.metrics.recordExternalSource(action, 'failure');
    return new ServiceUnavailableException('INGRESS_UNAVAILABLE');
  }

  private refused(action: string, code: string) {
    this.metrics.recordExternalSource(action, 'rejected');
    return new ConflictException(code);
  }

  private async requireSource(
    id: string,
    teamId: number,
  ): Promise<SourceWithPrograms> {
    const row = await this.db(teamId).externalSource.findFirst({
      where: { id, teamId },
      include: { programs: true },
    });
    if (!row) {
      this.metrics.recordExternalSource('read', 'not-found');
      throw new NotFoundException('External source not found');
    }
    return row;
  }

  private async programIds(value: unknown): Promise<string[]> {
    if (!Array.isArray(value) || value.length < 1 || value.length > 16)
      throw new BadRequestException('programIds is invalid');
    const ids = [
      ...new Set(value.map((item) => bounded(item, 'programId', 128))),
    ];
    const count = await this.prisma.programState.count({
      where: { programId: { in: ids } },
    });
    if (count !== ids.length) throw new NotFoundException('Program not found');
    return ids;
  }

  private present(row: SourceWithPrograms) {
    return {
      id: row.id,
      teamId: row.teamId,
      name: row.name,
      transport: row.transport,
      lifecycle: row.lifecycle,
      health: row.health,
      normalizationProfile: row.normalizationProfile,
      credentialVersion: row.credentialVersion,
      ingressId: row.ingressId,
      participantIdentity: row.participantIdentity,
      lastConnectedAt: row.lastConnectedAt,
      revokedAt: row.revokedAt,
      programIds: (row.programs ?? []).map(
        (item: { programId: string }) => item.programId,
      ),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private issueCredential() {
    return randomBytes(32).toString('base64url');
  }
  private quota() {
    const value = Number(this.config.get('EXTERNAL_SOURCE_TEAM_QUOTA') ?? 16);
    return Number.isSafeInteger(value) && value >= 1 && value <= 100
      ? value
      : 16;
  }
  private async refreshInventory() {
    const groups = await this.prisma.externalSource.groupBy({
      by: ['transport', 'lifecycle'],
      _count: { _all: true },
    });
    this.metrics.setExternalSourceInventory(
      groups.map((row) => ({
        transport: row.transport,
        lifecycle: row.lifecycle,
        count: row._count._all,
      })),
    );
  }
}

function isPull(transport: string): transport is PullTransport {
  return transport === 'hls' || transport === 'srt' || transport === 'mp4';
}
/** An error's message without any address it may quote. */
function reason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(
    /[a-z][a-z0-9+.-]*:\/\/\S+/gi,
    '[address]',
  );
}
function parseTransport(value: unknown): SourceTransport {
  if (typeof value !== 'string' || !TRANSPORTS.has(value as SourceTransport))
    throw new BadRequestException('transport is invalid');
  return value as SourceTransport;
}
function parseNormalization(value: unknown): string {
  const result = value ?? '720p30';
  if (result !== '720p30' && result !== '1080p30' && result !== 'passthrough')
    throw new BadRequestException('normalizationProfile is invalid');
  return result;
}
function bounded(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    throw new BadRequestException(`${field} is invalid`);
  return value.trim();
}
function optionalBounded(value: unknown, max: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  return bounded(value, 'identity', max);
}
function boundedEnum(
  value: unknown,
  field: string,
  allowed: Set<string>,
): string {
  if (typeof value !== 'string' || !allowed.has(value))
    throw new BadRequestException(`${field} is invalid`);
  return value;
}
