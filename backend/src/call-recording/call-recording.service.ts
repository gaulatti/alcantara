import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CallRecording, CallRecordingTrack } from '@prisma/client';
import {
  DirectFileOutput,
  EgressClient,
  EgressStatus,
  RoomServiceClient,
  TrackSource,
} from 'livekit-server-sdk';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import {
  PlayoutLease,
  startWhenActive,
} from '../playout/playout-lease.service';
import { PrismaService } from '../prisma.service';
import { validProgramId } from '../program/program-id';
import { hostMicIdentity } from '../webrtc/webrtc.service';

export const RECONCILE_MS = 5_000;
/** A recording with no source in the room for this long stops itself. */
export const IDLE_STOP_MS = 10 * 60_000;
/** How many egresses of one track may run and end badly before it is left alone. */
export const MAX_ATTEMPTS = 5;
/**
 * An egress that LiveKit still calls active but that has not been in the room for this long is dead: a killed Egress
 * never reports its end. A running one is in the room as a hidden participant named by its egress id.
 */
export const LOST_EGRESS_MS = 20_000;
/** A claim with no egress id after this long was lost (the instance died while starting it). */
export const STALE_START_MS = 30_000;
const LIVE = ['starting', 'recording'];

type Track = {
  participantIdentity: string;
  trackId: string;
  source: string;
};

/**
 * Whose published tracks are recorded: guests in the program room (so already admitted), the host's microphone, the
 * desktop program feed and external sources brought in by LiveKit Ingress. Not the operator's talkback, which is private, and not the return router or renderers,
 * which only carry copies.
 */
export function isRecordedSource(programId: string, identity: string): boolean {
  return (
    identity.startsWith('guest-') ||
    identity === hostMicIdentity(programId) ||
    identity.startsWith('desktop-program-feed-') ||
    // sourceParticipantIdentity (external-sources/external-source.ingress.ts).
    identity.startsWith('source-')
  );
}

const SOURCE_NAMES: Partial<Record<TrackSource, string>> = {
  [TrackSource.CAMERA]: 'camera',
  [TrackSource.MICROPHONE]: 'microphone',
  [TrackSource.SCREEN_SHARE]: 'screen',
  [TrackSource.SCREEN_SHARE_AUDIO]: 'screen-audio',
};

/** `calls/<program>/<UTC start>-<recording>/<participant>/<source>-<track>-<attempt>`; Egress adds the extension. */
export function objectKey(
  recording: Pick<CallRecording, 'id' | 'programId' | 'startedAt'>,
  track: Track,
  attempt: number,
): string {
  const safe = (part: string) => part.replace(/[^A-Za-z0-9._-]/g, '_');
  const startedAt = recording.startedAt
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
    .replace(/[-:]/g, '');
  return [
    'calls',
    safe(recording.programId),
    `${startedAt}-${recording.id}`,
    safe(track.participantIdentity),
    `${track.source}-${safe(track.trackId)}-${attempt}`,
  ].join('/');
}

/**
 * Records a program's call, one Track Egress per published source track (gaulatti/alcantara#897). The database holds
 * what should be recording; the reconciler makes LiveKit match it, so late sources are picked up, a restarted backend
 * carries on and an egress that failed is started again.
 */
@Injectable()
export class CallRecordingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CallRecordingService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  /** Live files whose egress was not in the room, by row id: since when. */
  private readonly absent = new Map<string, number>();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly metrics: ManagedMetricsService,
    @Optional() private readonly lease?: PlayoutLease,
  ) {}

  onModuleInit() {
    void startWhenActive(this.lease, () => {
      this.timer = setInterval(() => {
        // LiveKit or the database being away is retried at the next turn.
        void this.reconcile().catch(() => undefined);
      }, RECONCILE_MS);
      this.timer.unref();
    });
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async status(programIdValue: unknown) {
    const programId = this.programId(programIdValue);
    const recording = await this.prisma.callRecording.findFirst({
      where: { programId },
      orderBy: { startedAt: 'desc' },
      include: { tracks: { orderBy: { createdAt: 'asc' } } },
    });
    return {
      programId,
      recording: recording && {
        id: recording.id,
        active: !recording.stoppedAt,
        startedAt: recording.startedAt.toISOString(),
        stoppedAt: recording.stoppedAt?.toISOString() ?? null,
        files: recording.tracks.map((track) => ({
          participantIdentity: track.participantIdentity,
          source: track.source,
          attempt: track.attempt,
          status: track.status,
          objectKey: track.objectKey,
        })),
      },
    };
  }

  /** Opens a recording; a program already recording keeps the one it has. */
  async start(programIdValue: unknown, subject: string) {
    const programId = this.programId(programIdValue);
    if (!this.configured()) {
      this.metrics.recordCallRecordingCommand('start', 'unavailable');
      throw new ServiceUnavailableException('WebRTC is not configured.');
    }
    // Egress must be reachable now, or the operator would see "recording" with nothing being written.
    try {
      await this.egress.listEgress({ roomName: this.roomName(programId) });
    } catch {
      this.metrics.recordCallRecordingCommand('start', 'unavailable');
      throw new ServiceUnavailableException('Recording is unavailable.');
    }
    const open = await this.openRecording(programId);
    if (!open) {
      try {
        await this.prisma.callRecording.create({
          data: { programId, startedBy: subject },
        });
        this.logger.log('Call recording started');
      } catch (error) {
        // Two operators at once: the index keeps one.
        if (!isUniqueViolation(error)) throw error;
      }
    }
    this.metrics.recordCallRecordingCommand(
      'start',
      open ? 'unchanged' : 'success',
    );
    await this.reconcile().catch(() => undefined);
    return this.status(programId);
  }

  async stop(programIdValue: unknown, subject: string) {
    const programId = this.programId(programIdValue);
    const { count } = await this.prisma.callRecording.updateMany({
      where: { programId, stoppedAt: null },
      data: { stoppedAt: new Date(), stoppedBy: subject },
    });
    this.metrics.recordCallRecordingCommand(
      'stop',
      count ? 'success' : 'unchanged',
    );
    await this.reconcile().catch(() => undefined);
    return this.status(programId);
  }

  /** One pass at a time: a second caller waits for the pass in progress, then runs its own. */
  async reconcile(): Promise<void> {
    while (this.running) await this.running.catch(() => undefined);
    this.running = this.pass();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  private async pass() {
    if (!this.configured()) return;
    const recordings = await this.prisma.callRecording.findMany({
      where: {
        OR: [
          { stoppedAt: null },
          { tracks: { some: { status: { in: LIVE } } } },
        ],
      },
      include: { tracks: true },
    });
    this.metrics.setCallRecordingsActive(
      recordings.filter((recording) => !recording.stoppedAt).length,
    );
    for (const recording of recordings) {
      try {
        await this.settle(recording);
      } catch (error) {
        // One program's trouble does not hold up the others.
        this.logger.warn(
          `Call recording check failed: ${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
    }
  }

  private async settle(
    recording: CallRecording & { tracks: CallRecordingTrack[] },
  ) {
    const roomName = this.roomName(recording.programId);
    const egresses = await this.egress.listEgress({ roomName });
    const byId = new Map(egresses.map((info) => [info.egressId, info]));
    const participants = await this.participants(roomName);
    const present = new Set(participants.map((p) => p.identity));
    for (const track of recording.tracks) {
      if (!LIVE.includes(track.status)) continue;
      const info = track.egressId ? byId.get(track.egressId) : undefined;
      let status: 'complete' | 'failed' | null = null;
      if (info?.status === EgressStatus.EGRESS_COMPLETE) status = 'complete';
      else if (
        info?.status === EgressStatus.EGRESS_FAILED ||
        info?.status === EgressStatus.EGRESS_ABORTED ||
        info?.status === EgressStatus.EGRESS_LIMIT_REACHED
      )
        status = 'failed';
      else if (!info && Date.now() - track.createdAt.getTime() > STALE_START_MS)
        status = 'failed';
      else if (info && this.lost(track.id, info, present)) status = 'failed';
      // Also asked of an egress taken for lost, in case it is only cut off from the room.
      if (info && (recording.stoppedAt || status === 'failed'))
        // Refused while Egress is already ending it; the next pass reads how it ended.
        await this.egress.stopEgress(info.egressId).catch(() => undefined);
      if (status) await this.finish(track, status);
    }
    if (recording.stoppedAt) return;

    const sources = this.sources(recording.programId, participants);
    if (sources.length) {
      await this.prisma.callRecording.update({
        where: { id: recording.id },
        data: { lastSourceAt: new Date() },
      });
    } else if (Date.now() - recording.lastSourceAt.getTime() > IDLE_STOP_MS) {
      await this.prisma.callRecording.updateMany({
        where: { id: recording.id, stoppedAt: null },
        data: { stoppedAt: new Date(), stoppedBy: 'idle' },
      });
      this.metrics.recordCallRecordingCommand('idle_stop', 'success');
      return;
    }
    for (const source of sources) await this.record(recording, source);
  }

  /** Whether a file's egress has been missing from the room long enough. Ending ones have left it to upload. */
  private lost(
    rowId: string,
    info: { egressId: string; status: EgressStatus },
    present: Set<string>,
  ): boolean {
    if (
      present.has(info.egressId) ||
      (info.status !== EgressStatus.EGRESS_STARTING &&
        info.status !== EgressStatus.EGRESS_ACTIVE)
    ) {
      this.absent.delete(rowId);
      return false;
    }
    const since = this.absent.get(rowId) ?? Date.now();
    this.absent.set(rowId, since);
    return Date.now() - since >= LOST_EGRESS_MS;
  }

  private async record(
    recording: CallRecording & { tracks: CallRecordingTrack[] },
    source: Track,
  ) {
    const attempts = recording.tracks.filter(
      (track) => track.trackId === source.trackId,
    );
    if (attempts.some((track) => LIVE.includes(track.status))) return;
    const attempt = attempts.reduce((n, t) => Math.max(n, t.attempt), 0) + 1;
    if (attempt > MAX_ATTEMPTS) return;
    // Read again: Stop may have been pressed while this pass was running.
    const open = await this.openRecording(recording.programId);
    if (open?.id !== recording.id) return;
    const key = objectKey(recording, source, attempt);
    let claim: CallRecordingTrack;
    try {
      claim = await this.prisma.callRecordingTrack.create({
        data: { ...source, recordingId: recording.id, attempt, objectKey: key },
      });
    } catch (error) {
      if (isUniqueViolation(error)) return;
      throw error;
    }
    try {
      const info = await this.egress.startTrackEgress(
        this.roomName(recording.programId),
        new DirectFileOutput({ filepath: key }),
        source.trackId,
      );
      await this.prisma.callRecordingTrack.update({
        where: { id: claim.id },
        data: { egressId: info.egressId, status: 'recording' },
      });
      this.metrics.recordCallRecordingEgress('started');
    } catch (error) {
      // Nothing ran, so the attempt is not used up: Egress being down is retried until it returns.
      await this.prisma.callRecordingTrack.delete({ where: { id: claim.id } });
      this.metrics.recordCallRecordingEgress('start_failed');
      this.logger.warn(
        `Track egress did not start: ${error instanceof Error ? error.name : 'unknown'}`,
      );
    }
  }

  private async finish(
    track: CallRecordingTrack,
    status: 'complete' | 'failed',
  ) {
    // Counted once, whoever else is reconciling.
    const { count } = await this.prisma.callRecordingTrack.updateMany({
      where: { id: track.id, status: { in: LIVE } },
      data: { status },
    });
    track.status = status;
    this.absent.delete(track.id);
    if (count)
      this.metrics.recordCallRecordingEgress(
        status === 'complete' ? 'completed' : 'failed',
      );
  }

  private async participants(roomName: string) {
    try {
      return await this.rooms.listParticipants(roomName);
    } catch (error) {
      // No room means nobody in it; anything else is LiveKit trouble.
      if (/not found|does not exist/i.test(String(error))) return [];
      throw error;
    }
  }

  private sources(
    programId: string,
    participants: Awaited<ReturnType<RoomServiceClient['listParticipants']>>,
  ): Track[] {
    return participants
      .filter((participant) =>
        isRecordedSource(programId, participant.identity),
      )
      .flatMap((participant) =>
        participant.tracks.map((track) => ({
          participantIdentity: participant.identity,
          trackId: track.sid,
          source: SOURCE_NAMES[track.source] ?? 'track',
        })),
      );
  }

  private openRecording(programId: string) {
    return this.prisma.callRecording.findFirst({
      where: { programId, stoppedAt: null },
    });
  }

  private programId(value: unknown): string {
    const programId = validProgramId(value);
    if (!programId) throw new BadRequestException('programId is invalid.');
    return programId;
  }

  private roomName(programId: string) {
    return `alcantara-${programId}`;
  }

  private configured() {
    return Boolean(this.apiUrl && this.apiKey && this.apiSecret);
  }
  private get apiUrl() {
    return (
      this.config.get<string>('LIVEKIT_API_URL') ??
      (this.config.get<string>('LIVEKIT_WS_URL') ?? '')
        .replace(/^wss:/, 'https:')
        .replace(/^ws:/, 'http:')
    );
  }
  private get apiKey() {
    return this.config.get<string>('LIVEKIT_API_KEY') ?? '';
  }
  private get apiSecret() {
    return this.config.get<string>('LIVEKIT_API_SECRET') ?? '';
  }
  private get egress() {
    return new EgressClient(this.apiUrl, this.apiKey, this.apiSecret);
  }
  private get rooms() {
    return new RoomServiceClient(this.apiUrl, this.apiKey, this.apiSecret);
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'P2002';
}
