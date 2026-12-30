import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import type { SourceRoute as SourceRouteRow } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { ProgramService } from '../program/program.service';
import { WebrtcService } from '../webrtc/webrtc.service';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import {
  type ProgramRoutes,
  type SourceKey,
  type SourceOnline,
  type SourceRoute,
  GUEST_SLOTS,
  guestKey,
  isSourceKey,
  parseSourceKey,
} from './routes.contract';
import { TAKE_GATE, type TakeGate } from './take-gate';
import {
  programOnTake,
  withAudioFollowsVideo,
  type AudioRoute,
} from './audio-follows-video';

/** The Preview fields, set freely; the Program ones, turned off directly and on only by TAKE. */
const PREVIEW_FIELDS = ['previewVideo', 'previewAudio'] as const;
const PROGRAM_FIELDS = ['programVideo', 'programAudio'] as const;
const ROUTE_FIELDS = [
  ...PREVIEW_FIELDS,
  ...PROGRAM_FIELDS,
  'audioFollowsVideo',
] as const;
type RouteField = (typeof ROUTE_FIELDS)[number];

/** An external source's lifecycle, as a source's connection (external-sources.service.ts LIFECYCLES). */
export function externalOnline(
  lifecycle: string | null | undefined,
): SourceOnline {
  if (lifecycle === 'connected' || lifecycle === 'degraded') return 'connected';
  if (lifecycle === 'reconnecting') return 'reconnecting';
  if (typeof lifecycle === 'string') return 'offline';
  return 'unknown';
}

export function guestOnline(state: unknown): SourceOnline {
  return state === 'connected' ||
    state === 'reconnecting' ||
    state === 'offline'
    ? state
    : 'unknown';
}

function toRoute(row: SourceRouteRow): SourceRoute {
  return {
    sourceKey: parseSourceKey(row.sourceKey),
    previewVideo: row.previewVideo,
    previewAudio: row.previewAudio,
    programVideo: row.programVideo,
    programAudio: row.programAudio,
    audioFollowsVideo: row.audioFollowsVideo,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function requireVersion(body: unknown): number {
  const version = (body as { version?: unknown } | null)?.version;
  if (!Number.isInteger(version) || (version as number) < 0) {
    throw new BadRequestException(
      'version is required: the routes version this change starts from',
    );
  }
  return version as number;
}

/**
 * Per-source Preview and Program routes, outside scenes (gaulatti/alcantara#899). A change names the version it
 * starts from: a stale one is a 409 with the current routes, so two operators never overwrite each other. Program is
 * turned on only by `take`, which asks `TAKE_GATE` first and changes every source or none.
 */
export interface ProgramFlags {
  programVideo: boolean;
  programAudio: boolean;
}

@Injectable()
export class RoutesService implements OnModuleInit {
  private readonly logger = new Logger(RoutesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly programs: ProgramService,
    private readonly webrtc: WebrtcService,
    private readonly metrics: ManagedMetricsService,
    @Inject(TAKE_GATE) private readonly gate: TakeGate,
  ) {}

  /** Every known source of the program, its connection, and its route if it has one. */
  async get(programIdValue: unknown): Promise<ProgramRoutes> {
    const programId = this.programIdOf(programIdValue);
    const state = await this.prisma.programState.findUnique({
      where: { programId },
      select: { routesVersion: true },
    });
    if (!state) throw new NotFoundException('Program not found');
    const [rows, invitations, externals, participants] = await Promise.all([
      this.prisma.sourceRoute.findMany({ where: { programId } }),
      this.prisma.guestInvitation.findMany({
        where: { programId, revokedAt: null, slotNumber: { not: null } },
        select: { slotNumber: true },
      }),
      this.prisma.externalSourceProgram.findMany({
        where: { programId },
        select: { sourceId: true, source: { select: { lifecycle: true } } },
      }),
      this.guestConnections(programId),
    ]);
    const online = new Map<SourceKey, SourceOnline>();
    for (const invitation of invitations) {
      const key = guestKey(invitation.slotNumber as number);
      online.set(
        key,
        participants.get(invitation.slotNumber as number) ?? 'unknown',
      );
    }
    for (const external of externals) {
      const key = `external:${external.sourceId}`;
      if (isSourceKey(key))
        online.set(key, externalOnline(external.source?.lifecycle));
    }
    const routes = new Map(
      rows.map((row) => [row.sourceKey, toRoute(row)] as const),
    );
    const keys = [
      ...new Set<SourceKey>([
        ...online.keys(),
        ...[...routes.keys()].filter(isSourceKey),
      ]),
    ].sort();
    return {
      programId,
      version: state.routesVersion,
      sources: keys.map((sourceKey) => ({
        sourceKey,
        online: online.get(sourceKey) ?? 'unknown',
        route: routes.get(sourceKey) ?? null,
      })),
    };
  }

  /** Sets a source's Preview fields or AFV freely, and takes it off Program; never puts it on Program. */
  async update(
    programIdValue: unknown,
    sourceKeyValue: unknown,
    body: unknown,
  ): Promise<ProgramRoutes> {
    const programId = this.programIdOf(programIdValue);
    const sourceKey = parseSourceKey(sourceKeyValue);
    const version = requireVersion(body);
    const changes = this.changesOf(body);
    if (!Object.keys(changes).length)
      throw new BadRequestException('Nothing to change');
    const action = PROGRAM_FIELDS.some((field) => field in changes)
      ? 'program_off'
      : 'preview';
    // Audio follows video (#904): the audio the flag moves with the changes is written in the same version bump.
    const row = await this.inVersion(programId, version, async (tx) => {
      const where = { programId_sourceKey: { programId, sourceKey } };
      const current: AudioRoute = (await tx.sourceRoute.findUnique({
        where,
      })) ?? {
        previewVideo: false,
        previewAudio: false,
        programVideo: false,
        programAudio: false,
        audioFollowsVideo: false,
      };
      const write = withAudioFollowsVideo(current, changes);
      return tx.sourceRoute.upsert({
        where,
        create: { programId, sourceKey, ...write },
        update: write,
      });
    });
    this.metrics.recordRoutesChange(action);
    return this.changed(programId, [row]);
  }

  /**
   * Copies each source's Preview fields into its Program fields: the listed sources, or every source with a Preview
   * field on. The gate is asked first; one source not ready refuses the whole TAKE and nothing changes.
   */
  async take(programIdValue: unknown, body: unknown): Promise<ProgramRoutes> {
    const programId = this.programIdOf(programIdValue);
    const version = requireVersion(body);
    const listed = (body as { sourceKeys?: unknown } | null)?.sourceKeys;
    if (listed !== undefined && !Array.isArray(listed)) {
      throw new BadRequestException('sourceKeys is a list of sources');
    }
    const rows = await this.prisma.sourceRoute.findMany({
      where: { programId },
    });
    const byKey = new Map(rows.map((row) => [row.sourceKey, row] as const));
    const targets: SourceKey[] = listed
      ? [...new Set(listed.map(parseSourceKey))]
      : rows
          .filter((row) => row.previewVideo || row.previewAudio)
          .map((row) => parseSourceKey(row.sourceKey));
    if (!targets.length)
      throw new BadRequestException('Nothing on Preview to take');
    const checks = await this.gate.check(programId, targets);
    for (const check of checks)
      this.metrics.recordRoutesTakeGate(
        check.ready ? (check.reason ? 'unchecked' : 'ready') : 'not_ready',
      );
    const refused = checks.filter((check) => !check.ready);
    if (refused.length || checks.length !== targets.length) {
      this.metrics.recordRoutesChange('take_refused');
      throw new ConflictException({
        message: 'Not every source is ready for TAKE',
        checks,
      });
    }
    const updated = await this.inVersion(programId, version, async (tx) => {
      const written: SourceRouteRow[] = [];
      // One query at a time: an interactive transaction runs its queries in order.
      for (const sourceKey of targets) {
        const row = byKey.get(sourceKey);
        const program = programOnTake(row);
        written.push(
          await tx.sourceRoute.upsert({
            where: { programId_sourceKey: { programId, sourceKey } },
            create: { programId, sourceKey, ...program },
            update: program,
          }),
        );
      }
      return written;
    });
    this.metrics.recordRoutesChange('take');
    return this.changed(programId, updated);
  }

  /**
   * A guest's sound on Program, on or off, and nothing else: the Callers panel's Mute. Unlike `update` it may turn the
   * sound back on, and it never hides the picture: a guest with no route yet gets one with the picture on, as it
   * showed before. The other guests' returns do not follow routes, so the callers keep hearing each other. No client
   * version and no readiness gate: only this one field of one guest is written.
   */
  async setGuestProgramAudio(
    programIdValue: unknown,
    slotValue: unknown,
    body: unknown,
  ): Promise<ProgramRoutes> {
    const programId = this.programIdOf(programIdValue);
    const slot =
      typeof slotValue === 'string' && /^[1-9]\d*$/.test(slotValue)
        ? Number(slotValue)
        : slotValue;
    if (!Number.isInteger(slot) || !isSourceKey(`guest:${slot as number}`))
      throw new BadRequestException(`A guest slot is 1 to ${GUEST_SLOTS}`);
    const sourceKey = guestKey(slot as number);
    const on = (body as { on?: unknown } | null)?.on;
    if (typeof on !== 'boolean')
      throw new BadRequestException('on is true or false');
    const exists = await this.prisma.programState.findUnique({
      where: { programId },
      select: { programId: true },
    });
    if (!exists) throw new NotFoundException('Program not found');
    const row = await this.prisma.$transaction(async (tx) => {
      const written = await tx.sourceRoute.upsert({
        where: { programId_sourceKey: { programId, sourceKey } },
        create: {
          programId,
          sourceKey,
          previewVideo: false,
          previewAudio: false,
          programVideo: true,
          programAudio: on,
          audioFollowsVideo: false,
        },
        update: { programAudio: on },
      });
      await tx.programState.update({
        where: { programId },
        data: { routesVersion: { increment: 1 } },
      });
      return written;
    });
    this.metrics.recordRoutesChange(on ? 'take' : 'program_off');
    return this.changed(programId, [row]);
  }

  /**
   * Puts a routed source's picture on Program, for the guest's "Put on air". A source with no route already shows.
   * Audio moves only if it follows video. Answers what the route held before, to restore it, or null if unchanged.
   */
  async showPicture(
    programId: string,
    sourceKey: SourceKey,
  ): Promise<ProgramFlags | null> {
    const current = await this.prisma.sourceRoute.findUnique({
      where: { programId_sourceKey: { programId, sourceKey } },
    });
    if (!current || current.programVideo) return null;
    // The picture only: audio that follows video moves in followVideoAudio, once the scene is on air, so Program
    // never hears a guest it does not show yet.
    await this.writeProgram(
      programId,
      sourceKey,
      { programVideo: true },
      'take',
    );
    return {
      programVideo: current.programVideo,
      programAudio: current.programAudio,
    };
  }

  /** After the TAKE that shows a source: Program audio follows its Program video, where the route says it does. */
  async followVideoAudio(
    programId: string,
    sourceKey: SourceKey,
  ): Promise<void> {
    const current = await this.prisma.sourceRoute.findUnique({
      where: { programId_sourceKey: { programId, sourceKey } },
    });
    if (!current?.audioFollowsVideo) return;
    const write = withAudioFollowsVideo(current, {
      programVideo: current.programVideo,
    });
    if (
      write.programAudio === undefined ||
      write.programAudio === current.programAudio
    )
      return;
    await this.writeProgram(
      programId,
      sourceKey,
      { programAudio: write.programAudio },
      'take',
    );
  }

  /**
   * Puts back what `showPicture` turned on, and nothing an operator changed since: only a field still holding the
   * value written then. Audio was written only where it follows video, so otherwise it is never touched.
   */
  async restoreProgram(
    programId: string,
    sourceKey: SourceKey,
    held: ProgramFlags,
  ): Promise<void> {
    const current = await this.prisma.sourceRoute.findUnique({
      where: { programId_sourceKey: { programId, sourceKey } },
    });
    if (!current?.programVideo) return;
    await this.writeProgram(
      programId,
      sourceKey,
      {
        programVideo: held.programVideo,
        ...(current.audioFollowsVideo && current.programAudio
          ? { programAudio: held.programAudio }
          : {}),
      },
      'program_off',
    );
  }

  private async writeProgram(
    programId: string,
    sourceKey: SourceKey,
    data: Partial<ProgramFlags>,
    action: 'take' | 'program_off',
  ): Promise<void> {
    const [row] = await this.prisma.$transaction([
      this.prisma.sourceRoute.update({
        where: { programId_sourceKey: { programId, sourceKey } },
        data,
      }),
      this.prisma.programState.update({
        where: { programId },
        data: { routesVersion: { increment: 1 } },
      }),
    ]);
    this.metrics.recordRoutesChange(action);
    await this.changed(programId, [row]);
  }

  /** Announces a route that a scene change put back (see `releaseHeldRoute`). */
  async announceRoute(programId: string, sourceKey: string): Promise<void> {
    const row = await this.prisma.sourceRoute.findUnique({
      where: { programId_sourceKey: { programId, sourceKey } },
    });
    if (!row) return;
    this.metrics.recordRoutesChange('program_off');
    await this.changed(programId, [row]);
  }

  /** The fields a PATCH may set: booleans only, and a Program field only to false. */
  private changesOf(body: unknown): Partial<Record<RouteField, boolean>> {
    // Only after requireVersion, so the body is an object.
    const record = body as Record<string, unknown>;
    const changes: Partial<Record<RouteField, boolean>> = {};
    for (const field of ROUTE_FIELDS) {
      if (record[field] === undefined) continue;
      if (typeof record[field] !== 'boolean')
        throw new BadRequestException(`${field} is true or false`);
      if (
        (PROGRAM_FIELDS as readonly string[]).includes(field) &&
        record[field] === true
      ) {
        throw new BadRequestException(`${field} goes on only through TAKE`);
      }
      changes[field] = record[field];
    }
    return changes;
  }

  /** Runs `write` only if the routes are still at `version`, and bumps it; a stale version is a 409. */
  private async inVersion<T>(
    programId: string,
    version: number,
    write: (tx: Pick<PrismaService, 'sourceRoute'>) => Promise<T>,
  ): Promise<T> {
    const result = await this.prisma.$transaction(async (tx) => {
      const bumped = await tx.programState.updateMany({
        where: { programId, routesVersion: version },
        data: { routesVersion: { increment: 1 } },
      });
      if (bumped.count !== 1) return { stale: true as const };
      return { stale: false as const, value: await write(tx) };
    });
    if (result.stale) {
      const exists = await this.prisma.programState.findUnique({
        where: { programId },
        select: { programId: true },
      });
      if (!exists) throw new NotFoundException('Program not found');
      throw new ConflictException({
        message: 'The routes changed: start from the current version',
        routes: await this.get(programId),
      });
    }
    return result.value;
  }

  /** The bus gauge from the stored routes, once the process starts (gaulatti/alcantara#903). */
  async onModuleInit(): Promise<void> {
    await this.countBuses();
  }

  /**
   * Tells every stream what changed, and answers with the routes as they are now. The on-air list follows Program audio
   * (gaulatti/alcantara#903), so its streams send it again too.
   */
  private async changed(programId: string, rows: SourceRouteRow[]) {
    const current = await this.get(programId);
    this.programs.broadcastUpdate(programId, {
      type: 'routes_changed',
      programId,
      version: current.version,
      routes: rows.map(toRoute),
    });
    this.webrtc.onAirChanged(programId);
    await this.countBuses();
    return current;
  }

  /** Counts the routed sources on each bus across all programs. A failed count keeps the last values: it never fails a change. */
  private async countBuses(): Promise<void> {
    try {
      const [program, preview] = await Promise.all([
        this.prisma.sourceRoute.count({ where: { programAudio: true } }),
        this.prisma.sourceRoute.count({ where: { previewAudio: true } }),
      ]);
      this.metrics.setAudioBusSources('program', program);
      this.metrics.setAudioBusSources('preview', preview);
    } catch {
      this.logger.warn(
        'The audio bus count could not be read; the gauge keeps its last values.',
      );
    }
  }

  /** Each guest slot's connection, from the call room; unknown when the room can't be read. */
  private async guestConnections(
    programId: string,
  ): Promise<Map<number, SourceOnline>> {
    const connections = new Map<number, SourceOnline>();
    try {
      const { participants } = await this.webrtc.listParticipants(programId);
      for (const participant of participants) {
        if (typeof participant.slotNumber === 'number') {
          connections.set(
            participant.slotNumber,
            guestOnline(participant.connectionState),
          );
        }
      }
    } catch {
      // The call room is unavailable (no LiveKit here, or it is down): every guest reads as unknown, not as offline.
    }
    return connections;
  }

  private programIdOf(value: unknown): string {
    const programId = typeof value === 'string' ? value.trim() : '';
    if (!programId) throw new BadRequestException('programId is required');
    return programId;
  }
}
