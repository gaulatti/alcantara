import {
  PlayoutLease,
  startWhenActive,
} from '../playout/playout-lease.service';
import { isDeployCandidate } from '../config/deploy-candidate';
import type { SourceKey } from '../routes/routes.contract';
import { TAKE_GATE, type TakeGate } from '../routes/take-gate';
import { guestSlotList } from '../webrtc/public-output';
import {
  heldRouteOf,
  releaseHeldRoute,
  type HeldRoute,
} from '../routes/held-route';
import { ModuleRef } from '@nestjs/core';
import {
  BadRequestException,
  BadGatewayException,
  ConflictException,
  GatewayTimeoutException,
  forwardRef,
  Inject,
  Injectable,
  Optional,
  OnModuleInit,
  OnModuleDestroy,
  NotFoundException,
} from '@nestjs/common';
import { SceneAssetScope } from './scene-asset-scope';
import { MediaAssetKind, Prisma } from '@prisma/client';
import { Subject, Observable, type Subscription } from 'rxjs';
import {
  OperatorChangeRecorder,
  PROGRAM_CHANGE_FIELDS,
  summarizeChange,
} from '../operator-change/operator-change-recorder';
import { INSTANT_CHANGE_FIELDS } from '../operator-change/library-change-fields';
import { PrismaService } from '../prisma.service';
import { ProgramTeamAccess } from '../tenancy/program-team-access';
import { PlayoutSongScope } from '../radio/playout-song-scope';
import { forTeam } from '../tenancy/scoped-prisma';
import {
  OUTBOUND_REFUSAL_MESSAGES,
  OutboundRefusal,
  safeFetch,
  type SafeFetchDeps,
} from '../outbound/safe-fetch';
import { isAudioMediaType } from '../outbound/media-types';
import {
  deleteMediaAsset,
  syncAudioClipAsset,
} from '../media-assets/media-asset-sync';
import { RadioService } from '../radio/radio.service';
import { RadioOutputConfidenceService } from '../radio/radio-output-confidence.service';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { toRadioMixerPayload } from '../radio/radio-mixer.utils';
import {
  SongExecutionEngine,
  type SongEngineEvent,
  type SongEngineTrackEvent,
} from '../radio/song-execution.engine';
import {
  filterProgramSongQueueForSequence,
  normalizeProgramSongQueue,
} from '../radio/song-queue.utils';
import {
  collectHighRotationProgramSongLeaves,
  collectProgramSongLeaves,
  countProgramSongLeavesBySong,
  normalizeProgramSongSequence,
  type ProgramSongSequence,
} from '../radio/song-sequence.utils';
import {
  programSongSequenceVersion,
  ROTATION_CHANGED_MESSAGE,
} from '../radio/song-sequence-version';
import { MAX_HIGH_ROTATION_SONGS } from '../radio/song-rotation.utils';
import {
  projectProgramTemplateSignal,
  projectProgramTemplateState,
  programTemplateChangeEffect,
  programTemplateSchemaVersion,
  publicCoverUrl,
  readProgramTemplateManifest,
  type ProgramTemplateChangeEffect,
  type ProgramTemplateManifest,
  type ProgramTemplateRegistration,
} from './program-template.service';
import { parseProgramLook } from './program-look';
import {
  projectPublicAudioBus,
  projectPublicProgramSignal,
  PUBLIC_PROGRAM_CONTRACT_VERSION,
  projectPublicProgramState,
} from './public-projection';
import { readProgramTeam } from '../tenancy/program-team';

export interface ProgramAudioMeterChannel {
  vu: number;
  peak: number;
  peakHold: number;
}

export interface ProgramAudioMeterLevels {
  song: ProgramAudioMeterChannel;
  instants: ProgramAudioMeterChannel;
  sceneInstant: ProgramAudioMeterChannel;
  stream: ProgramAudioMeterChannel;
  main: ProgramAudioMeterChannel;
  updatedAt: string;
}

export interface BroadcastMixerChannel {
  id: string;
  name: string;
  volume: number;
  muted: boolean;
  solo: boolean;
}

export interface ProgramAudioMixerSettings {
  mainMasterVolume: number;
  songMasterVolume: number;
  instantMasterVolume: number;
  sceneInstantMasterVolume: number;
  streamMasterVolume: number;
  songMuted: boolean;
  instantMuted: boolean;
  sceneInstantMuted: boolean;
  streamMuted: boolean;
  songSolo: boolean;
  instantSolo: boolean;
  sceneInstantSolo: boolean;
  streamSolo: boolean;
  mixerChannels: BroadcastMixerChannel[];
}

export interface ProgramSceneInstantPlayback {
  programId: string;
  sceneId: number | null;
  instantId: number | null;
  mediaAssetId: string | null;
  isPlaying: boolean;
  instant: {
    id: number | null;
    assetId: string | null;
    name: string;
    audioUrl: string;
    volume: number;
  } | null;
  startedAt: string | null;
  updatedAt: string;
}

type ProgramUpdateTopic =
  | 'state'
  | 'audioBus'
  | 'audioMeter'
  | 'songPlayback'
  | 'sceneInstant'
  | 'flight';

/**
 * The track the song engine confirmed on air: an accepted `track.started` of
 * its own song, as the as-run log records it (gaulatti/alcantara#178).
 */
export interface ProgramPlayingTrack {
  playbackId: string;
  title: string | null;
  artist: string | null;
  startedAt: string;
  /** The song record's stored public https cover (gaulatti/alcantara#179). */
  coverUrl?: string;
}

/**
 * Whether writing `next` over `stored` would start a song (gaulatti/alcantara#609): a different
 * song becomes active, or an idle manual rotation switches to Autoplay or Shuffle. Edits that keep
 * the active song, and stopping (no active song), start nothing.
 */
export function startsSongPlayback(
  stored: ProgramSongSequence | null,
  next: ProgramSongSequence | null,
): boolean {
  if (!next) return false;
  if (
    next.activeItemId !== null &&
    next.activeItemId !== (stored?.activeItemId ?? null)
  )
    return true;
  const automatic = (mode: string | undefined) =>
    mode === 'autoplay' || mode === 'shuffle';
  return (
    automatic(next.mode) && !automatic(stored?.mode) && next.items.length > 0
  );
}

/** The refusal of a rename onto the id a deleted program's settings still hold (gaulatti/alcantara#122). */
export const FILLER_ON_AIR_MESSAGE =
  'Its filler is on air. Stop it before renaming.';

export const LEFTOVER_PROGRAM_ID_MESSAGE =
  "That ID belongs to a deleted show's settings. Choose another ID.";

export const ON_AIR_DELETE_MESSAGE =
  'This show is on air. Take it off air before deleting it.';
export const FILLER_ON_AIR_DELETE_MESSAGE =
  'Its filler is on air. Stop it before deleting.';
/** How the refusal to rename a program that is on air begins; the Shows dialog shows such a refusal as it is. */
export const ON_AIR_RENAME_MESSAGE_START = 'This show is on air';

interface OnAirState {
  activeSceneId: number | null;
  fadeToBlack: boolean;
  activeFlightSequenceId: number | null;
}

/** How often a checked save is read and checked again when the row changes under it. */
const AUDIO_BUS_SAVE_ATTEMPTS = 3;

export interface ProgramAudioBusSaved {
  songSequence: unknown;
  sequenceVersion: string;
  songQueue: ReturnType<typeof normalizeProgramSongQueue>;
  mixerSettings: ProgramAudioMixerSettings;
  version: number;
}

/** How long after a playout restart cut a song a newly connected desk is still told. */
const PLAYOUT_CUT_NOTICE_MS = 10 * 60_000;

/** What a version envelope returns: the payload as sent, with its version when it has a topic. */
type BroadcastEnvelope = { version?: unknown; [field: string]: unknown };

/** A take read ahead of time: what it announces, and the state version it was read at. */
export interface PreparedTake {
  programId: string;
  sceneId: number;
  transitionId: string | null;
  version: number;
  state: object;
}

@Injectable()
export class ProgramService implements OnModuleInit, OnModuleDestroy {
  private static readonly DEFAULT_PROGRAM_ID = 'main';
  private static readonly BROADCAST_SETTINGS_ID = 1;
  private broadcastSettingsColumnsEnsured = false;
  private eventSubjects = new Map<string, Subject<any>>();
  private readonly topicVersionByProgramId: Record<
    ProgramUpdateTopic,
    Map<string, number>
  > = {
    state: new Map<string, number>(),
    audioBus: new Map<string, number>(),
    audioMeter: new Map<string, number>(),
    songPlayback: new Map<string, number>(),
    sceneInstant: new Map<string, number>(),
    flight: new Map<string, number>(),
  };
  private globalBroadcastVersion = 0;
  private programAudioMeterByProgramId = new Map<
    string,
    ProgramAudioMeterLevels
  >();
  private programSceneInstantPlaybackByProgramId = new Map<
    string,
    ProgramSceneInstantPlayback
  >();
  private readonly recentPlayoutCuts = new Map<
    string,
    { cut: Record<string, unknown>; until: number }
  >();
  /** The instants fired lately per program, for the guests' return router (it plays them into their ears). */
  private readonly recentInstants = new Map<
    string,
    {
      stoppedAt: string | null;
      instants: {
        id: number;
        audioUrl: string;
        volume: number;
        triggeredAt: string;
      }[];
    }
  >();

  getRecentInstants(programId: string) {
    const recent = this.recentInstants.get(this.normalizeProgramId(programId));
    const since = Date.now() - 15 * 60_000;
    return {
      stoppedAt: recent?.stoppedAt ?? null,
      instants: (recent?.instants ?? []).filter(
        (instant) => Date.parse(instant.triggeredAt) > since,
      ),
    };
  }

  private programSongPlaybackByProgramId = new Map<
    string,
    {
      token: string;
      audioUrl: string;
      title?: string;
      artist?: string;
      coverUrl?: string;
      progress: number;
      currentTimeMs: number;
      durationMs: number | null;
      isPlaying: boolean;
      startedAt?: string;
      updatedAt: string;
      telemetryStale?: boolean;
      introStatus?: 'none' | 'pending' | 'playing' | 'completed' | 'degraded';
      introFailureReason?: string | null;
      queueEntryId?: string | null;
    }
  >();
  /** Confirmed playing track per program; absent when none is on air. */
  private readonly playingTrackByProgramId = new Map<
    string,
    ProgramPlayingTrack
  >();
  private trackEventsSubscription: Subscription | null = null;
  /** Ends every program stream when the process shuts down (alcantara#873). */
  private readonly closing$ = new Subject<void>();
  /** Applies each program's track events in order across cover lookups. */
  private readonly trackEventChains = new Map<string, Promise<void>>();
  private eventListeners:
    | Set<
        (event: {
          scope: 'program' | 'global';
          programId: string | null;
          data: any;
        }) => void
      >
    | undefined;

  constructor(
    private prisma: PrismaService,
    private readonly radioService: RadioService,
    @Inject(forwardRef(() => SongExecutionEngine))
    private readonly songExecutionEngine: SongExecutionEngine,
    @Optional() private readonly metrics?: ManagedMetricsService,
    @Optional()
    private readonly outputConfidence?: RadioOutputConfidenceService,
    @Optional() private readonly recorder?: OperatorChangeRecorder,
    @Optional() private readonly songScope?: PlayoutSongScope,
    @Optional() private readonly sceneAssets?: SceneAssetScope,
    @Optional() private readonly programTeams?: ProgramTeamAccess,
    @Optional() private readonly lease?: PlayoutLease,
    // Looked up when a scene's TAKE needs it: the routes module binds TAKE_GATE to readiness (#900).
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.outputConfidence) {
      throw new Error('Radio output confidence service is required');
    }

    this.songExecutionEngine.setBroadcastHandler((event: SongEngineEvent) => {
      this.handleEngineEvent(event);
    });
    this.trackEventsSubscription =
      this.songExecutionEngine.trackEvents$.subscribe((event) =>
        this.handleTrackEvent(event),
      );
    // A deploy candidate (#223) writes no program state.
    if (isDeployCandidate()) return;
    // Only the instance holding the playout lease (alcantara#873) writes program state.
    await startWhenActive(this.lease, () => this.ensureDefaultProgramState());
  }

  onModuleDestroy(): void {
    this.trackEventsSubscription?.unsubscribe();
    this.trackEventsSubscription = null;
    // Shutting down (alcantara#873): end every program stream, so the server can close and the clients reconnect to
    // the instance that takes over.
    this.closing$.next();
    this.closing$.complete();
  }

  /**
   * Follows the engine's accepted starts and ends, the as-run log's source:
   * a start puts its song on air (an announced song only once its start is
   * accepted, even under the song it follows), and an end clears it only when
   * it ends the song on air. Each change is one `playing_track_update`.
   */
  private handleTrackEvent(event: SongEngineTrackEvent): void {
    if (event.isInstant) return;
    const programId = this.normalizeProgramId(event.programId);
    const previous = this.trackEventChains.get(programId) ?? Promise.resolve();
    this.trackEventChains.set(
      programId,
      previous.then(() => this.applyTrackEvent(programId, event)),
    );
  }

  private async applyTrackEvent(
    programId: string,
    event: SongEngineTrackEvent,
  ): Promise<void> {
    if (event.type === 'track.started') {
      const coverUrl = await this.storedCoverUrl(programId, event.url);
      this.playingTrackByProgramId.set(programId, {
        playbackId: event.playbackRequestId,
        title: event.title,
        artist: event.artist,
        startedAt: event.at.toISOString(),
        ...(coverUrl ? { coverUrl } : {}),
      });
    } else if (
      this.playingTrackByProgramId.get(programId)?.playbackId ===
      event.playbackRequestId
    ) {
      this.playingTrackByProgramId.delete(programId);
    } else {
      return;
    }
    const playingTrack = this.playingTrackByProgramId.get(programId);
    this.broadcastUpdate(programId, {
      type: 'playing_track_update',
      programId,
      ...(playingTrack ? { playingTrack } : {}),
      updatedAt: event.at.toISOString(),
    });
  }

  /**
   * The cover the song record stores for this audio URL, when it is a public
   * https URL (gaulatti/alcantara#179). A miss, a failed lookup or an unsafe
   * value leaves the track without a cover. Each lookup records its result in
   * alcantara_program_playing_track_cover_lookups_total.
   */
  private async storedCoverUrl(
    programId: string,
    audioUrl: string | null,
  ): Promise<string | undefined> {
    if (!audioUrl) return undefined;
    let stored: unknown;
    try {
      const byUrl = (db: PrismaService) =>
        db.song.findFirst({
          where: { audioUrl },
          select: { coverUrl: true },
        });
      const song = this.songScope
        ? await this.songScope.read('cover', programId, byUrl, (row) => !!row)
        : await byUrl(this.prisma);
      stored = song?.coverUrl;
    } catch (error) {
      this.metrics?.recordPlayingTrackCoverLookup('error');
      console.warn(
        `[ProgramService] Cover lookup failed for a playing track: ${String(error)}`,
      );
      return undefined;
    }
    if (stored === undefined || stored === null || stored === '') {
      this.metrics?.recordPlayingTrackCoverLookup('absent');
      return undefined;
    }
    const coverUrl = publicCoverUrl(stored);
    this.metrics?.recordPlayingTrackCoverLookup(
      coverUrl ? 'included' : 'rejected',
    );
    return coverUrl;
  }

  /** A v2 template's state with the confirmed playing track, when there is one. */
  private withTemplatePlayingTrack(
    state: Record<string, unknown>,
    manifest: ProgramTemplateManifest | null,
    programId: string,
  ): Record<string, unknown> {
    const playingTrack = this.playingTrackByProgramId.get(
      this.normalizeProgramId(programId),
    );
    return manifest?.contractVersion === 2 && playingTrack
      ? { ...state, playingTrack }
      : state;
  }

  private async ensureDefaultProgramState(): Promise<void> {
    await this.prisma.programState.upsert({
      where: { programId: ProgramService.DEFAULT_PROGRAM_ID },
      update: {},
      create: {
        programId: ProgramService.DEFAULT_PROGRAM_ID,
        activeSceneId: null,
        audioMixer:
          this.createDefaultProgramAudioMixerSettings() as unknown as Prisma.InputJsonValue,
      },
    });
  }

  private createDefaultBroadcastMixerChannels(): BroadcastMixerChannel[] {
    return [
      { id: 'song', name: 'Song', volume: 1, muted: false, solo: false },
      { id: 'stream', name: 'Stream', volume: 1, muted: false, solo: false },
      {
        id: 'instants',
        name: 'Instants',
        volume: 1,
        muted: false,
        solo: false,
      },
      {
        id: 'sceneInstant',
        name: 'Scene Instant',
        volume: 1,
        muted: false,
        solo: false,
      },
    ];
  }

  private createDefaultProgramAudioMixerSettings(): ProgramAudioMixerSettings {
    return {
      mainMasterVolume: 1,
      songMasterVolume: 1,
      instantMasterVolume: 1,
      sceneInstantMasterVolume: 1,
      streamMasterVolume: 1,
      songMuted: false,
      instantMuted: false,
      sceneInstantMuted: false,
      streamMuted: false,
      songSolo: false,
      instantSolo: false,
      sceneInstantSolo: false,
      streamSolo: false,
      mixerChannels: this.createDefaultBroadcastMixerChannels(),
    };
  }

  private createEmptyProgramSceneInstantPlayback(
    programId: string,
  ): ProgramSceneInstantPlayback {
    return {
      programId,
      sceneId: null,
      instantId: null,
      mediaAssetId: null,
      isPlaying: false,
      instant: null,
      startedAt: null,
      updatedAt: new Date(0).toISOString(),
    };
  }

  private coerceMasterVolume(value: unknown, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return fallback;
    }
    return Math.max(0, Math.min(1, value));
  }

  private coerceMixerToggle(value: unknown, fallback: boolean): boolean {
    if (typeof value === 'boolean') {
      return value;
    }
    return fallback;
  }

  private normalizeBroadcastMixerChannels(
    value: unknown,
    fallback: BroadcastMixerChannel[],
  ): BroadcastMixerChannel[] {
    if (!Array.isArray(value)) {
      return fallback;
    }

    const byId = new Map<string, BroadcastMixerChannel>();
    for (const fallbackChannel of fallback) {
      byId.set(fallbackChannel.id, { ...fallbackChannel });
    }

    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        continue;
      }
      const record = item as Record<string, unknown>;
      const id = typeof record.id === 'string' ? record.id.trim() : '';
      if (!id) {
        continue;
      }
      const name =
        typeof record.name === 'string' && record.name.trim()
          ? record.name.trim()
          : (byId.get(id)?.name ?? id);
      const volume = this.coerceMasterVolume(
        record.volume,
        byId.get(id)?.volume ?? 1,
      );
      const muted = this.coerceMixerToggle(
        record.muted,
        byId.get(id)?.muted ?? false,
      );
      const solo = this.coerceMixerToggle(
        record.solo,
        byId.get(id)?.solo ?? false,
      );
      byId.set(id, { id, name, volume, muted, solo });
    }

    return [...byId.values()];
  }

  private getBroadcastMixerChannel(
    channels: BroadcastMixerChannel[],
    id: string,
  ): BroadcastMixerChannel {
    const matched = channels.find((channel) => channel.id === id);
    if (matched) {
      return matched;
    }
    return {
      id,
      name: id,
      volume: 1,
      muted: false,
      solo: false,
    };
  }

  private withResolvedBroadcastMixerChannels<T extends Record<string, any>>(
    settings: T,
  ): T & { mixerChannels: BroadcastMixerChannel[] } {
    const legacyChannels: BroadcastMixerChannel[] = [
      {
        id: 'song',
        name: 'Song',
        volume: this.coerceMasterVolume(settings.songMasterVolume, 1),
        muted: this.coerceMixerToggle(settings.songMuted, false),
        solo: this.coerceMixerToggle(settings.songSolo, false),
      },
      {
        id: 'stream',
        name: 'Stream',
        volume: this.coerceMasterVolume(settings.streamMasterVolume, 1),
        muted: this.coerceMixerToggle(settings.streamMuted, false),
        solo: this.coerceMixerToggle(settings.streamSolo, false),
      },
      {
        id: 'instants',
        name: 'Instants',
        volume: this.coerceMasterVolume(settings.instantMasterVolume, 1),
        muted: this.coerceMixerToggle(settings.instantMuted, false),
        solo: this.coerceMixerToggle(settings.instantSolo, false),
      },
      {
        id: 'sceneInstant',
        name: 'Scene Instant',
        volume: this.coerceMasterVolume(settings.sceneInstantMasterVolume, 1),
        muted: this.coerceMixerToggle(settings.sceneInstantMuted, false),
        solo: this.coerceMixerToggle(settings.sceneInstantSolo, false),
      },
    ];

    const normalizedChannels = this.normalizeBroadcastMixerChannels(
      settings.mixerChannels,
      legacyChannels,
    );
    const song = this.getBroadcastMixerChannel(normalizedChannels, 'song');
    const stream = this.getBroadcastMixerChannel(normalizedChannels, 'stream');
    const instants = this.getBroadcastMixerChannel(
      normalizedChannels,
      'instants',
    );
    const sceneInstant = this.getBroadcastMixerChannel(
      normalizedChannels,
      'sceneInstant',
    );

    return {
      ...settings,
      mixerChannels: normalizedChannels,
      songMasterVolume: song.volume,
      streamMasterVolume: stream.volume,
      instantMasterVolume: instants.volume,
      sceneInstantMasterVolume: sceneInstant.volume,
      songMuted: song.muted,
      streamMuted: stream.muted,
      instantMuted: instants.muted,
      sceneInstantMuted: sceneInstant.muted,
      songSolo: song.solo,
      streamSolo: stream.solo,
      instantSolo: instants.solo,
      sceneInstantSolo: sceneInstant.solo,
    };
  }

  private withResolvedProgramAudioMixerSettings(
    value: unknown,
    fallback: ProgramAudioMixerSettings = this.createDefaultProgramAudioMixerSettings(),
  ): ProgramAudioMixerSettings {
    const record =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};

    const fallbackChannels = this.normalizeBroadcastMixerChannels(
      fallback.mixerChannels,
      this.createDefaultBroadcastMixerChannels(),
    );
    let mixerChannels = this.normalizeBroadcastMixerChannels(
      record.mixerChannels,
      fallbackChannels,
    );

    const applyChannelPatch = (
      channelId: 'song' | 'stream' | 'instants' | 'sceneInstant',
      patch: { volume?: number; muted?: boolean; solo?: boolean },
    ) => {
      mixerChannels = mixerChannels.map((channel) => {
        if (channel.id !== channelId) {
          return channel;
        }
        return {
          ...channel,
          ...patch,
        };
      });
    };

    if ('songMasterVolume' in record) {
      applyChannelPatch('song', {
        volume: this.coerceMasterVolume(
          record.songMasterVolume,
          fallback.songMasterVolume,
        ),
      });
    }
    if ('instantMasterVolume' in record) {
      applyChannelPatch('instants', {
        volume: this.coerceMasterVolume(
          record.instantMasterVolume,
          fallback.instantMasterVolume,
        ),
      });
    }
    if ('streamMasterVolume' in record) {
      applyChannelPatch('stream', {
        volume: this.coerceMasterVolume(
          record.streamMasterVolume,
          fallback.streamMasterVolume,
        ),
      });
    }
    if ('sceneInstantMasterVolume' in record) {
      applyChannelPatch('sceneInstant', {
        volume: this.coerceMasterVolume(
          record.sceneInstantMasterVolume,
          fallback.sceneInstantMasterVolume,
        ),
      });
    }
    if ('songMuted' in record) {
      applyChannelPatch('song', {
        muted: this.coerceMixerToggle(record.songMuted, fallback.songMuted),
      });
    }
    if ('instantMuted' in record) {
      applyChannelPatch('instants', {
        muted: this.coerceMixerToggle(
          record.instantMuted,
          fallback.instantMuted,
        ),
      });
    }
    if ('streamMuted' in record) {
      applyChannelPatch('stream', {
        muted: this.coerceMixerToggle(record.streamMuted, fallback.streamMuted),
      });
    }
    if ('sceneInstantMuted' in record) {
      applyChannelPatch('sceneInstant', {
        muted: this.coerceMixerToggle(
          record.sceneInstantMuted,
          fallback.sceneInstantMuted,
        ),
      });
    }
    if ('songSolo' in record) {
      applyChannelPatch('song', {
        solo: this.coerceMixerToggle(record.songSolo, fallback.songSolo),
      });
    }
    if ('instantSolo' in record) {
      applyChannelPatch('instants', {
        solo: this.coerceMixerToggle(record.instantSolo, fallback.instantSolo),
      });
    }
    if ('streamSolo' in record) {
      applyChannelPatch('stream', {
        solo: this.coerceMixerToggle(record.streamSolo, fallback.streamSolo),
      });
    }
    if ('sceneInstantSolo' in record) {
      applyChannelPatch('sceneInstant', {
        solo: this.coerceMixerToggle(
          record.sceneInstantSolo,
          fallback.sceneInstantSolo,
        ),
      });
    }

    const song = this.getBroadcastMixerChannel(mixerChannels, 'song');
    const stream = this.getBroadcastMixerChannel(mixerChannels, 'stream');
    const instants = this.getBroadcastMixerChannel(mixerChannels, 'instants');
    const sceneInstant = this.getBroadcastMixerChannel(
      mixerChannels,
      'sceneInstant',
    );

    return {
      mainMasterVolume: this.coerceMasterVolume(
        record.mainMasterVolume,
        fallback.mainMasterVolume,
      ),
      songMasterVolume: song.volume,
      instantMasterVolume: instants.volume,
      sceneInstantMasterVolume: sceneInstant.volume,
      streamMasterVolume: stream.volume,
      songMuted: song.muted,
      instantMuted: instants.muted,
      sceneInstantMuted: sceneInstant.muted,
      streamMuted: stream.muted,
      songSolo: song.solo,
      instantSolo: instants.solo,
      sceneInstantSolo: sceneInstant.solo,
      streamSolo: stream.solo,
      mixerChannels,
    };
  }

  private async ensureBroadcastSettingsColumns() {
    if (this.broadcastSettingsColumnsEnsured) {
      return;
    }

    await this.prisma.$executeRawUnsafe(`
      ALTER TABLE "BroadcastSettings"
      ADD COLUMN IF NOT EXISTS "mixerChannels" JSONB,
      ADD COLUMN IF NOT EXISTS "streamMasterVolume" DOUBLE PRECISION NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS "streamMuted" BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS "streamSolo" BOOLEAN NOT NULL DEFAULT false;
    `);

    this.broadcastSettingsColumnsEnsured = true;
  }

  private async ensureBroadcastSettings() {
    await this.ensureBroadcastSettingsColumns();

    return this.prisma.broadcastSettings.upsert({
      where: { id: ProgramService.BROADCAST_SETTINGS_ID },
      update: {},
      create: {
        id: ProgramService.BROADCAST_SETTINGS_ID,
        timeOverrideEnabled: false,
        mixerChannels:
          this.createDefaultBroadcastMixerChannels() as unknown as Prisma.InputJsonValue,
        mainMasterVolume: 1,
        songMasterVolume: 1,
        instantMasterVolume: 1,
        streamMasterVolume: 1,
        songMuted: false,
        instantMuted: false,
        streamMuted: false,
        songSolo: false,
        instantSolo: false,
        streamSolo: false,
      },
    });
  }

  async getBroadcastSettings() {
    return {
      ...(await this.currentBroadcastSettings()),
      version: this.getGlobalBroadcastVersion(),
    };
  }

  /** The broadcast settings exactly as broadcast_settings_update carries them in `settings`. */
  private async currentBroadcastSettings(): Promise<Record<string, unknown>> {
    const settings = await this.ensureBroadcastSettings();
    return this.withResolvedBroadcastMixerChannels(settings);
  }

  /**
   * The program state a template sees first. While the broadcast time
   * override is on, a v2 template also gets the current broadcast settings,
   * so a page loaded mid-override starts with it (gaulatti/alcantara#177).
   */
  private async withTemplateBroadcastSettings(
    state: Record<string, unknown>,
    manifest: ProgramTemplateManifest,
  ): Promise<Record<string, unknown>> {
    if (manifest.contractVersion !== 2) return state;
    const settings = await this.currentBroadcastSettings();
    return isActiveTimeOverride(settings)
      ? { ...state, broadcastSettings: settings }
      : state;
  }

  private normalizeOverrideTime(startTime: string): string {
    const normalized = startTime.trim();
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(normalized);
    if (!match) {
      throw new Error('startTime must be in HH:mm format');
    }
    return `${match[1]}:${match[2]}`;
  }

  private normalizeMasterVolume(
    value: unknown,
    fieldName:
      | 'mainMasterVolume'
      | 'songMasterVolume'
      | 'instantMasterVolume'
      | 'streamMasterVolume'
      | 'sceneInstantMasterVolume',
  ): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new BadRequestException(`${fieldName} must be a finite number`);
    }
    return Math.max(0, Math.min(1, value));
  }

  private normalizeMixerToggle(
    value: unknown,
    fieldName:
      | 'songMuted'
      | 'instantMuted'
      | 'streamMuted'
      | 'sceneInstantMuted'
      | 'songSolo'
      | 'instantSolo'
      | 'streamSolo'
      | 'sceneInstantSolo',
  ): boolean {
    if (typeof value !== 'boolean') {
      throw new BadRequestException(`${fieldName} must be a boolean`);
    }
    return value;
  }

  async updateBroadcastSettings(
    data: {
      enabled?: boolean;
      startTime?: string | null;
      mixerChannels?: unknown;
      mainMasterVolume?: number;
      songMasterVolume?: number;
      instantMasterVolume?: number;
      streamMasterVolume?: number;
      sceneInstantMasterVolume?: number;
      songMuted?: boolean;
      instantMuted?: boolean;
      streamMuted?: boolean;
      sceneInstantMuted?: boolean;
      songSolo?: boolean;
      instantSolo?: boolean;
      streamSolo?: boolean;
      sceneInstantSolo?: boolean;
    },
    teamId = 0,
  ) {
    const currentRaw = await this.ensureBroadcastSettings();
    // One row for the whole installation (gaulatti/alcantara#122): only its own team may change it. `0` means no team
    // is configured, which production refuses.
    if (teamId > 0 && currentRaw.teamId !== teamId) {
      throw new NotFoundException('Broadcast settings not found');
    }
    const current = this.withResolvedBroadcastMixerChannels(currentRaw);
    const hasEnabledUpdate = typeof data.enabled === 'boolean';
    const hasStartTimeUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'startTime',
    ) as boolean;
    const hasMixerChannelsUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'mixerChannels',
    ) as boolean;
    const hasSongVolumeUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'songMasterVolume',
    ) as boolean;
    const hasMainVolumeUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'mainMasterVolume',
    ) as boolean;
    const hasInstantVolumeUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'instantMasterVolume',
    ) as boolean;
    const hasStreamVolumeUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'streamMasterVolume',
    ) as boolean;
    const hasSceneInstantVolumeUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'sceneInstantMasterVolume',
    ) as boolean;
    const hasSongMutedUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'songMuted',
    ) as boolean;
    const hasInstantMutedUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'instantMuted',
    ) as boolean;
    const hasStreamMutedUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'streamMuted',
    ) as boolean;
    const hasSceneInstantMutedUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'sceneInstantMuted',
    ) as boolean;
    const hasSongSoloUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'songSolo',
    ) as boolean;
    const hasInstantSoloUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'instantSolo',
    ) as boolean;
    const hasStreamSoloUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'streamSolo',
    ) as boolean;
    const hasSceneInstantSoloUpdate = Object.prototype.hasOwnProperty.call(
      data,
      'sceneInstantSolo',
    ) as boolean;

    if (
      !hasEnabledUpdate &&
      !hasStartTimeUpdate &&
      !hasMixerChannelsUpdate &&
      !hasMainVolumeUpdate &&
      !hasSongVolumeUpdate &&
      !hasInstantVolumeUpdate &&
      !hasStreamVolumeUpdate &&
      !hasSceneInstantVolumeUpdate &&
      !hasSongMutedUpdate &&
      !hasInstantMutedUpdate &&
      !hasStreamMutedUpdate &&
      !hasSceneInstantMutedUpdate &&
      !hasSongSoloUpdate &&
      !hasInstantSoloUpdate &&
      !hasStreamSoloUpdate &&
      !hasSceneInstantSoloUpdate
    ) {
      return current;
    }

    const enabled = hasEnabledUpdate
      ? Boolean(data.enabled)
      : current.timeOverrideEnabled;
    let startTime: string | null = current.timeOverrideStartTime;
    let startedAt: Date | null = current.timeOverrideStartedAt;

    if (enabled) {
      const hasNonEmptyStartTimeUpdate =
        typeof data.startTime === 'string' && data.startTime.trim().length > 0;
      const sourceStartTime = hasNonEmptyStartTimeUpdate
        ? data.startTime
        : current.timeOverrideStartTime;

      if (!sourceStartTime) {
        throw new BadRequestException(
          'startTime is required when enabling time override',
        );
      }

      const normalizedStartTime = this.normalizeOverrideTime(sourceStartTime);
      const shouldResetStartedAt =
        hasEnabledUpdate && Boolean(data.enabled) === true
          ? true
          : hasNonEmptyStartTimeUpdate &&
            normalizedStartTime !== current.timeOverrideStartTime;

      startTime = normalizedStartTime;
      startedAt = shouldResetStartedAt
        ? new Date()
        : (current.timeOverrideStartedAt ?? new Date());
    } else {
      startTime = null;
      startedAt = null;
    }

    const mainMasterVolume = hasMainVolumeUpdate
      ? this.normalizeMasterVolume(data.mainMasterVolume, 'mainMasterVolume')
      : current.mainMasterVolume;
    let mixerChannels = this.normalizeBroadcastMixerChannels(
      current.mixerChannels,
      this.createDefaultBroadcastMixerChannels(),
    );
    if (hasMixerChannelsUpdate) {
      mixerChannels = this.normalizeBroadcastMixerChannels(
        data.mixerChannels,
        mixerChannels,
      );
    }

    const applyChannelPatch = (
      channelId: 'song' | 'stream' | 'instants' | 'sceneInstant',
      patch: { volume?: number; muted?: boolean; solo?: boolean },
    ) => {
      mixerChannels = mixerChannels.map((channel) => {
        if (channel.id !== channelId) {
          return channel;
        }
        return {
          ...channel,
          ...patch,
        };
      });
    };

    if (hasSongVolumeUpdate) {
      applyChannelPatch('song', {
        volume: this.normalizeMasterVolume(
          data.songMasterVolume,
          'songMasterVolume',
        ),
      });
    }
    if (hasInstantVolumeUpdate) {
      applyChannelPatch('instants', {
        volume: this.normalizeMasterVolume(
          data.instantMasterVolume,
          'instantMasterVolume',
        ),
      });
    }
    if (hasStreamVolumeUpdate) {
      applyChannelPatch('stream', {
        volume: this.normalizeMasterVolume(
          data.streamMasterVolume,
          'streamMasterVolume',
        ),
      });
    }
    if (hasSceneInstantVolumeUpdate) {
      applyChannelPatch('sceneInstant', {
        volume: this.normalizeMasterVolume(
          data.sceneInstantMasterVolume,
          'sceneInstantMasterVolume',
        ),
      });
    }
    if (hasSongMutedUpdate) {
      applyChannelPatch('song', {
        muted: this.normalizeMixerToggle(data.songMuted, 'songMuted'),
      });
    }
    if (hasInstantMutedUpdate) {
      applyChannelPatch('instants', {
        muted: this.normalizeMixerToggle(data.instantMuted, 'instantMuted'),
      });
    }
    if (hasStreamMutedUpdate) {
      applyChannelPatch('stream', {
        muted: this.normalizeMixerToggle(data.streamMuted, 'streamMuted'),
      });
    }
    if (hasSceneInstantMutedUpdate) {
      applyChannelPatch('sceneInstant', {
        muted: this.normalizeMixerToggle(
          data.sceneInstantMuted,
          'sceneInstantMuted',
        ),
      });
    }
    if (hasSongSoloUpdate) {
      applyChannelPatch('song', {
        solo: this.normalizeMixerToggle(data.songSolo, 'songSolo'),
      });
    }
    if (hasInstantSoloUpdate) {
      applyChannelPatch('instants', {
        solo: this.normalizeMixerToggle(data.instantSolo, 'instantSolo'),
      });
    }
    if (hasStreamSoloUpdate) {
      applyChannelPatch('stream', {
        solo: this.normalizeMixerToggle(data.streamSolo, 'streamSolo'),
      });
    }
    if (hasSceneInstantSoloUpdate) {
      applyChannelPatch('sceneInstant', {
        solo: this.normalizeMixerToggle(
          data.sceneInstantSolo,
          'sceneInstantSolo',
        ),
      });
    }

    const song = this.getBroadcastMixerChannel(mixerChannels, 'song');
    const stream = this.getBroadcastMixerChannel(mixerChannels, 'stream');
    const instants = this.getBroadcastMixerChannel(mixerChannels, 'instants');
    const songMasterVolume = song.volume;
    const instantMasterVolume = instants.volume;
    const streamMasterVolume = stream.volume;
    const songMuted = song.muted;
    const instantMuted = instants.muted;
    const streamMuted = stream.muted;
    const songSolo = song.solo;
    const instantSolo = instants.solo;
    const streamSolo = stream.solo;

    const client =
      teamId > 0
        ? (forTeam(this.prisma, teamId) as unknown as PrismaService)
        : this.prisma;
    const settings = await client.broadcastSettings.upsert({
      where: { id: ProgramService.BROADCAST_SETTINGS_ID },
      update: {
        timeOverrideEnabled: enabled,
        timeOverrideStartTime: startTime,
        timeOverrideStartedAt: startedAt,
        mixerChannels: mixerChannels as unknown as Prisma.InputJsonValue,
        mainMasterVolume,
        songMasterVolume,
        instantMasterVolume,
        streamMasterVolume,
        songMuted,
        instantMuted,
        streamMuted,
        songSolo,
        instantSolo,
        streamSolo,
      },
      create: {
        id: ProgramService.BROADCAST_SETTINGS_ID,
        timeOverrideEnabled: enabled,
        timeOverrideStartTime: startTime,
        timeOverrideStartedAt: startedAt,
        mixerChannels: mixerChannels as unknown as Prisma.InputJsonValue,
        mainMasterVolume,
        songMasterVolume,
        instantMasterVolume,
        streamMasterVolume,
        songMuted,
        instantMuted,
        streamMuted,
        songSolo,
        instantSolo,
        streamSolo,
      },
    });

    const resolvedSettings = this.withResolvedBroadcastMixerChannels(settings);

    const broadcastPayload = this.broadcastGlobalUpdate({
      type: 'broadcast_settings_update',
      settings: resolvedSettings,
    });

    return {
      ...resolvedSettings,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getGlobalBroadcastVersion(),
    };
  }

  private getEventSubject(programId: string) {
    const existing = this.eventSubjects.get(programId);
    if (existing) {
      return existing;
    }

    const subject = new Subject<any>();
    this.eventSubjects.set(programId, subject);
    return subject;
  }

  private getTopicVersionMap(topic: ProgramUpdateTopic): Map<string, number> {
    return this.topicVersionByProgramId[topic];
  }

  private getProgramTopicVersion(
    programId: string,
    topic: ProgramUpdateTopic,
  ): number {
    return this.getTopicVersionMap(topic).get(programId) ?? 0;
  }

  private bumpProgramTopicVersion(
    programId: string,
    topic: ProgramUpdateTopic,
  ): number {
    const nextVersion = this.getProgramTopicVersion(programId, topic) + 1;
    this.getTopicVersionMap(topic).set(programId, nextVersion);
    return nextVersion;
  }

  getProgramUpdateVersion(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    topic: ProgramUpdateTopic,
  ): number {
    const normalizedProgramId = this.normalizeProgramId(programId);
    return this.getProgramTopicVersion(normalizedProgramId, topic);
  }

  getGlobalBroadcastVersion(): number {
    return this.globalBroadcastVersion;
  }

  private resolveProgramTopicForEventType(
    eventType: unknown,
  ): ProgramUpdateTopic | null {
    if (typeof eventType !== 'string' || !eventType.trim()) {
      return null;
    }

    switch (eventType) {
      case 'scene_change':
      case 'scene_staged':
      case 'scene_update':
      case 'scene_cleared':
      case 'program_scenes_changed':
      case 'program_media_groups_changed':
      case 'program_stingers_changed':
      case 'routes_changed':
      // Carries the whole state; a take prepared before it would undo it.
      case 'fade_to_black':
      case 'program_look':
        return 'state';
      case 'audio_bus_update':
      case 'song_queue_update':
        return 'audioBus';
      case 'audio_meter_update':
        return 'audioMeter';
      case 'song_playback_update':
      case 'song_off_air':
        return 'songPlayback';
      case 'scene_instant_take':
      case 'scene_instant_stop':
      case 'scene_instant_state':
        return 'sceneInstant';
      case 'flight_update':
        return 'flight';
      default:
        return null;
    }
  }

  private withProgramVersionEnvelope(
    programId: string,
    payload: any,
    options?: {
      bumpVersion?: boolean;
    },
  ): BroadcastEnvelope | undefined {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return payload as BroadcastEnvelope | undefined;
    }

    const topic = this.resolveProgramTopicForEventType(
      (payload as { type: string }).type,
    );
    if (!topic) {
      return payload as BroadcastEnvelope;
    }

    const shouldBumpVersion = options?.bumpVersion ?? true;
    const version = shouldBumpVersion
      ? this.bumpProgramTopicVersion(programId, topic)
      : this.getProgramTopicVersion(programId, topic);

    return {
      ...(payload as Record<string, unknown>),
      version,
    };
  }

  private withGlobalVersionEnvelope(
    payload: any,
    options?: {
      bumpVersion?: boolean;
    },
  ): BroadcastEnvelope | undefined {
    const shouldBumpVersion = options?.bumpVersion ?? true;
    const version = shouldBumpVersion
      ? this.globalBroadcastVersion + 1
      : this.globalBroadcastVersion;
    if (shouldBumpVersion) {
      this.globalBroadcastVersion = version;
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        type: 'global_update',
        payload,
        version,
      };
    }

    return {
      ...(payload as Record<string, unknown>),
      version,
    };
  }

  private normalizeProgramId(programId: string): string {
    const normalized = programId.trim();
    if (!normalized) {
      throw new Error('programId is required');
    }
    return normalized;
  }

  private programTemplateUpdateData(
    template: ProgramTemplateRegistration | null,
  ): Record<string, unknown> {
    if (!template) {
      return {
        templateUrl: null,
        // SQL NULL, not JSON null: a plain null writes JSON null to this Json column, which an audio-only
        // (radio) row's check constraint refuses, so no radio show could be created or kept radio.
        templateManifest: Prisma.DbNull,
        templateVerifiedAt: null,
      };
    }
    return {
      templateUrl: template.templateUrl,
      templateManifest: template.templateManifest as any,
      templateVerifiedAt: template.templateVerifiedAt,
    };
  }

  private radioVisualResetData(): Record<string, unknown> {
    return {
      ...this.programTemplateUpdateData(null),
      activeSceneId: null,
      stagedSceneId: null,
      fadeToBlack: false,
      scenes: { deleteMany: {} },
      mediaGroups: { deleteMany: {} },
      stingers: { deleteMany: {} },
    };
  }

  private assertProgramSupportsVisualConfiguration(
    state: { type?: string },
    resource: string,
  ): void {
    if (state.type === 'radio') {
      throw new BadRequestException(
        `Radio programs do not support ${resource}`,
      );
    }
  }

  private readonly sceneBackgroundSettleTokens = new Map<string, number>();

  private async getProgramStateRecord(programId: string) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    let state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      select: { id: true, programId: true, type: true },
    });

    if (!state && normalizedProgramId === ProgramService.DEFAULT_PROGRAM_ID) {
      await this.ensureDefaultProgramState();
      state = await this.prisma.programState.findUnique({
        where: { programId: normalizedProgramId },
        select: { id: true, programId: true, type: true },
      });
    }

    if (!state) {
      throw new Error('Program not found');
    }

    return state;
  }

  private async getProgramStateWithScenes(programId: string) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    let state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      include: {
        activeScene: {
          include: { layout: true },
        },
        scenes: {
          orderBy: { position: 'asc' },
          include: {
            scene: {
              include: { layout: true },
            },
          },
        },
        mediaGroups: {
          orderBy: { position: 'asc' },
          include: {
            mediaGroup: {
              include: {
                mediaItems: {
                  include: { media: true },
                  orderBy: { position: 'asc' },
                },
              },
            },
          },
        },
        stingers: {
          orderBy: { position: 'asc' },
          include: {
            stinger: true,
          },
        },
        flightSequences: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!state && normalizedProgramId === ProgramService.DEFAULT_PROGRAM_ID) {
      await this.ensureDefaultProgramState();
      state = await this.prisma.programState.findUnique({
        where: { programId: normalizedProgramId },
        include: {
          activeScene: {
            include: { layout: true },
          },
          scenes: {
            orderBy: { position: 'asc' },
            include: {
              scene: {
                include: { layout: true },
              },
            },
          },
          mediaGroups: {
            orderBy: { position: 'asc' },
            include: {
              mediaGroup: {
                include: {
                  mediaItems: {
                    include: { media: true },
                    orderBy: { position: 'asc' },
                  },
                },
              },
            },
          },
          stingers: {
            orderBy: { position: 'asc' },
            include: {
              stinger: true,
            },
          },
          flightSequences: {
            orderBy: { createdAt: 'asc' },
          },
        },
      });
    }

    if (!state) {
      throw new Error('Program not found');
    }

    return this.withStagedSceneState(state);
  }

  private withStagedSceneState<T extends { scenes?: unknown }>(
    state: T,
  ): T & { stagedSceneId: number | null; stagedScene: unknown } {
    const sceneEntries: unknown[] = Array.isArray(state.scenes)
      ? state.scenes
      : [];
    const currentStagedSceneId =
      'stagedSceneId' in state
        ? (state as { stagedSceneId?: unknown }).stagedSceneId
        : null;
    const stagedSceneId =
      typeof currentStagedSceneId === 'number' ? currentStagedSceneId : null;
    const stagedSceneEntry =
      stagedSceneId === null
        ? null
        : sceneEntries.find((entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
              return false;
            }
            const record = entry as { sceneId?: unknown };
            return record.sceneId === stagedSceneId;
          });

    if (stagedSceneId !== null && !stagedSceneEntry) {
      return {
        ...(state as object as T),
        stagedSceneId: null,
        stagedScene: null,
      };
    }

    return {
      ...(state as object as T),
      stagedSceneId,
      stagedScene:
        stagedSceneEntry &&
        typeof stagedSceneEntry === 'object' &&
        !Array.isArray(stagedSceneEntry) &&
        'scene' in stagedSceneEntry
          ? ((stagedSceneEntry as { scene?: unknown }).scene ?? null)
          : null,
    };
  }

  async createProgram(
    programId: string,
    type?: string,
    template?: ProgramTemplateRegistration | null,
    teamId?: number,
  ) {
    const normalized = this.normalizeProgramId(programId);
    const programType =
      type === 'radio' || type === 'both' || type === 'tv' ? type : 'tv';
    if (programType === 'radio' && template) {
      throw new BadRequestException(
        'Radio programs do not support visual templates',
      );
    }

    const existing = await this.prisma.programState.findUnique({
      where: { programId: normalized },
      select: { id: true },
    });

    if (existing) {
      throw new ConflictException('Program already exists');
    }

    // gaulatti/alcantara#335: the Program row (which carries the team and owns branding) is created
    // in the same transaction as the ProgramState, so a new program never lacks one.
    await this.prisma.$transaction([
      this.prisma.program.upsert({
        where: { programId: normalized },
        // Team 0 is the test-mode value, not a team: it is stored as no team.
        create: {
          programId: normalized,
          teamId: teamId && teamId > 0 ? teamId : null,
        },
        update: {},
      }),
      this.prisma.programState.create({
        data: {
          programId: normalized,
          type: programType,
          ...this.programTemplateUpdateData(template ?? null),
          activeSceneId: null,
          audioMixer:
            this.createDefaultProgramAudioMixerSettings() as unknown as Prisma.InputJsonValue,
        },
      }),
    ]);
    this.programTeams?.invalidate(normalized);
    return this.getProgramStateWithScenes(normalized);
  }

  /** Whether a rename would leave the program's filler needing preparation again (gaulatti/alcantara#122). */
  async hasPreparedFiller(programId: string): Promise<boolean> {
    const legs = await this.prisma.fillerLeg.count({
      where: {
        programId: this.normalizeProgramId(programId),
        OR: [
          { pendingVersionId: { not: null } },
          { activeVersionId: { not: null } },
        ],
      },
    });
    return legs > 0;
  }

  /**
   * A rename takes the program's filler with it and a delete ends it, so neither is done while that filler is on air:
   * a session holds a version (until its Stop), or Palazzo reports recovery automation running.
   */
  private async refuseWhileFillerAirs(
    programId: string,
    message: string,
  ): Promise<void> {
    const held = await this.prisma.fillerLeg.count({
      where: { programId, activeVersionId: { not: null } },
    });
    if (held || (await this.radioService.isRecoveryRunning(programId)))
      throw new ConflictException(message);
  }

  /**
   * What a program has on air. A rename would move its engines and outputs to another id and a delete would end them,
   * so neither is done while this is not empty: the show would go silent, or lose its output.
   */
  private async onAirReasons(
    programId: string,
    state: OnAirState,
  ): Promise<string[]> {
    // A selected log that is not running airs nothing.
    const log =
      state.activeFlightSequenceId == null
        ? null
        : await this.prisma.flightSequence.findUnique({
            where: { id: state.activeFlightSequenceId },
            select: { isRunning: true },
          });
    return [
      [state.activeSceneId != null, 'a scene is on air'],
      [!!state.fadeToBlack, 'fade to black is on'],
      [!!log?.isRunning, 'a log is running'],
      [
        !!this.programSongPlaybackByProgramId.get(programId)?.isPlaying ||
          !!this.songExecutionEngine.getOnAirView(programId).playbackRequestId,
        'a song is playing',
      ],
      [
        !!this.programSceneInstantPlaybackByProgramId.get(programId)?.isPlaying,
        'a scene instant is playing',
      ],
    ]
      .filter(([holds]) => holds)
      .map(([, reason]) => reason as string);
  }

  private async refuseRenameOnAir(
    programId: string,
    state: OnAirState,
  ): Promise<void> {
    const reasons = await this.onAirReasons(programId, state);
    if (reasons.length === 0) return;
    throw new ConflictException(
      `${ON_AIR_RENAME_MESSAGE_START} (${reasons.join('; ')}). Take it off air before renaming it.`,
    );
  }

  /** The row only while it is still off air, as `state` was read. */
  private offAirRow(state: OnAirState & { id: number }) {
    return {
      id: state.id,
      activeSceneId: null,
      fadeToBlack: false,
      activeFlightSequenceId: state.activeFlightSequenceId,
      flightSequences: {
        none: { id: state.activeFlightSequenceId ?? 0, isRunning: true },
      },
    };
  }

  private requireRecorder(): OperatorChangeRecorder {
    if (!this.recorder) throw new Error('Operator change recorder is required');
    return this.recorder;
  }

  async renameProgram(
    programId: string,
    nextProgramId: string,
    type?: string,
    template?: ProgramTemplateRegistration | null,
  ) {
    const recorder = this.requireRecorder();
    const actor = recorder.actor();
    const current = this.normalizeProgramId(programId);
    const next = this.normalizeProgramId(nextProgramId);
    if (current === next && type === undefined && template === undefined) {
      return this.getProgramStateWithScenes(current);
    }

    const programType =
      type !== undefined &&
      (type === 'radio' || type === 'both' || type === 'tv')
        ? type
        : undefined;

    const existingSource = await this.prisma.programState.findUnique({
      where: { programId: current },
      select: {
        id: true,
        type: true,
        activeSceneId: true,
        fadeToBlack: true,
        activeFlightSequenceId: true,
        templateManifest: true,
      },
    });
    if (!existingSource) {
      throw new Error('Program not found');
    }
    if (current !== next) {
      await this.refuseWhileFillerAirs(current, FILLER_ON_AIR_MESSAGE);
      const existingTarget = await this.prisma.programState.findUnique({
        where: { programId: next },
        select: { id: true },
      });
      if (existingTarget) {
        throw new ConflictException('Target program id already exists');
      }
      // A deleted program leaves its Program row (team and branding) behind. Nothing is removed as a side effect of
      // a rename: the id is refused instead.
      const leftover = await this.prisma.program.findUnique({
        where: { programId: next },
        select: { programId: true },
      });
      const leftoverFiller = await this.prisma.fillerLeg.findFirst({
        where: { programId: next },
        select: { programId: true },
      });
      // A version can be left with no leg, and would otherwise be listed as the renamed program's own.
      const leftoverVersion = await this.prisma.fillerVersion.findFirst({
        where: { programId: next },
        select: { id: true },
      });
      if (leftover || leftoverFiller || leftoverVersion) {
        throw new ConflictException(LEFTOVER_PROGRAM_ID_MESSAGE);
      }
    }

    const effectiveType = programType ?? existingSource.type;
    if (effectiveType === 'radio' && template) {
      throw new BadRequestException(
        'Radio programs do not support visual templates',
      );
    }

    const updateData: Record<string, unknown> = {};
    if (current !== next) {
      updateData.programId = next;
    }
    if (programType) {
      updateData.type = programType;
    }
    if (effectiveType === 'radio') {
      Object.assign(updateData, this.radioVisualResetData());
    } else if (template !== undefined) {
      Object.assign(updateData, this.programTemplateUpdateData(template));
    }

    // The on-air check is the last thing before the write, and the write itself matches the row only while it is
    // still off air, so a scene or a log that starts in between rolls the rename back. A song playing is known only
    // in memory: one that starts between this check and the commit is stopped by the engine's move to the new id.
    if (current !== next) await this.refuseRenameOnAir(current, existingSource);
    const updateState = () =>
      this.prisma.programState.update({
        where:
          current === next
            ? { id: existingSource.id }
            : this.offAirRow(existingSource),
        data: updateData,
      });
    if (current === next) {
      await updateState();
    } else {
      // gaulatti/alcantara#122: the Program row carries the program's team and branding, so it is renamed with the
      // program, or the renamed program would belong to no team.
      // Its filler moves with it, marked as not prepared: Alana and Palazzo hold a prepared version under the old
      // id, so a Start binding it under the new one would be refused. With no pointer, Start behaves as it does
      // with no filler, and the desk says it needs preparing again.
      try {
        await this.prisma.$transaction([
          this.prisma.program.updateMany({
            where: { programId: current },
            data: { programId: next },
          }),
          this.prisma.fillerVersion.updateMany({
            where: { programId: current },
            data: { programId: next },
          }),
          this.prisma.fillerLeg.updateMany({
            where: { programId: current },
            data: {
              programId: next,
              pendingVersionId: null,
              activeVersionId: null,
            },
          }),
          updateState(),
        ]);
      } catch (error) {
        if ((error as { code?: string }).code !== 'P2025') throw error;
        throw new ConflictException(
          `${ON_AIR_RENAME_MESSAGE_START} (it changed while it was being renamed). Take it off air before renaming it.`,
        );
      }
    }
    this.programTeams?.invalidate(current);
    this.programTeams?.invalidate(next);
    await recorder.record({
      actor,
      target: 'program',
      targetId: current,
      programId: next,
      capability: {
        mcp: 'program_rename_program',
        console: 'program.rename',
      },
      summary: summarizeChange(
        PROGRAM_CHANGE_FIELDS,
        {
          programId: current !== next ? next : undefined,
          type: programType,
          templateUrl: template === undefined ? undefined : true,
        },
        { programId: current, type: existingSource.type },
        { programId: next, type: effectiveType },
      ),
    });

    if (current === next) {
      // A new release at the same page address: the page on air is asked to load it. The renderer keeps running,
      // so nothing goes off air (a new address is a new render order, which restarts it).
      if (
        template &&
        effectiveType !== 'radio' &&
        programTemplateChangeEffect(
          existingSource.templateManifest,
          template.templateManifest,
        ) === 'reload'
      ) {
        await this.requestProgramReload(current);
      }
      return this.getProgramStateWithScenes(current);
    }

    const currentSubject = this.eventSubjects.get(current);
    if (currentSubject) {
      this.eventSubjects.set(next, currentSubject);
      this.eventSubjects.delete(current);
    }

    const currentAudioMeter = this.programAudioMeterByProgramId.get(current);
    if (currentAudioMeter) {
      this.programAudioMeterByProgramId.set(next, currentAudioMeter);
      this.programAudioMeterByProgramId.delete(current);
    }
    const currentSongPlayback =
      this.programSongPlaybackByProgramId.get(current);
    if (currentSongPlayback) {
      this.programSongPlaybackByProgramId.set(next, currentSongPlayback);
      this.programSongPlaybackByProgramId.delete(current);
    }
    const currentSceneInstantPlayback =
      this.programSceneInstantPlaybackByProgramId.get(current);
    if (currentSceneInstantPlayback) {
      this.programSceneInstantPlaybackByProgramId.set(next, {
        ...currentSceneInstantPlayback,
        programId: next,
      });
      this.programSceneInstantPlaybackByProgramId.delete(current);
    }
    // The radio engine and Palazzo telemetry take up the new id; without this the renamed show has no engine until
    // its radio is switched off and on.
    await this.songExecutionEngine.renameProgram(current, next);
    return this.getProgramStateWithScenes(next);
  }

  async deleteProgram(programId: string) {
    const normalized = this.normalizeProgramId(programId);
    const existing = await this.prisma.programState.findUnique({
      where: { programId: normalized },
      select: {
        id: true,
        activeSceneId: true,
        fadeToBlack: true,
        activeFlightSequenceId: true,
      },
    });

    if (!existing) {
      throw new Error('Program not found');
    }

    await this.refuseWhileFillerAirs(normalized, FILLER_ON_AIR_DELETE_MESSAGE);
    if ((await this.onAirReasons(normalized, existing)).length)
      throw new ConflictException(ON_AIR_DELETE_MESSAGE);
    // The delete matches the row only while it is still off air, as the rename's write does.
    try {
      await this.prisma.programState.delete({
        where: this.offAirRow(existing),
      });
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2025') throw error;
      throw new ConflictException(ON_AIR_DELETE_MESSAGE);
    }
    this.programTeams?.invalidate(normalized);
    // Without this the engine and its Palazzo client kept running for the deleted program until a restart.
    this.songExecutionEngine.removeProgram(normalized);

    const subject = this.eventSubjects.get(normalized);
    if (subject) {
      subject.complete();
      this.eventSubjects.delete(normalized);
    }
    this.programAudioMeterByProgramId.delete(normalized);
    this.programSongPlaybackByProgramId.delete(normalized);
    this.programSceneInstantPlaybackByProgramId.delete(normalized);
    return { deletedProgramId: normalized };
  }

  async listPrograms() {
    const states = await this.prisma.programState.findMany({
      orderBy: { programId: 'asc' },
      include: {
        activeScene: {
          include: { layout: true },
        },
        scenes: {
          orderBy: { position: 'asc' },
          include: {
            scene: {
              include: { layout: true },
            },
          },
        },
        mediaGroups: {
          orderBy: { position: 'asc' },
          include: {
            mediaGroup: {
              include: {
                mediaItems: {
                  include: { media: true },
                  orderBy: { position: 'asc' },
                },
              },
            },
          },
        },
        stingers: {
          orderBy: { position: 'asc' },
          include: {
            stinger: true,
          },
        },
        flightSequences: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    return states.map((state) => this.withStagedSceneState(state));
  }

  /** gaulatti/alcantara#335: the public station marks of a program, or null when it has none. */
  async getBranding(programId: string) {
    const row = await this.prisma.programBranding.findUnique({
      where: { programId: this.normalizeProgramId(programId) },
    });
    return row ? publicBranding(row) : null;
  }

  /** gaulatti/alcantara#335: create or update a program's station marks (program.manage). */
  async putBranding(programId: string, input: unknown) {
    const normalized = this.normalizeProgramId(programId);
    const marks = parseBrandingInput(input);
    const program = await this.prisma.program.findUnique({
      where: { programId: normalized },
      select: { programId: true },
    });
    if (!program) {
      throw new NotFoundException('Program not found');
    }
    const row = await this.prisma.programBranding.upsert({
      where: { programId: normalized },
      create: { programId: normalized, ...marks },
      update: marks,
    });
    return publicBranding(row);
  }

  async getState(programId: string = ProgramService.DEFAULT_PROGRAM_ID) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.getProgramStateWithScenes(normalizedProgramId);
    return {
      ...state,
      version: this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  async getPublicState(programId: string = ProgramService.DEFAULT_PROGRAM_ID) {
    const state = await this.getState(programId);
    const manifest = readProgramTemplateManifest(state.templateManifest);
    return manifest
      ? projectProgramTemplateState(
          this.withTemplatePlayingTrack(
            await this.withTemplateBroadcastSettings(
              state as Record<string, unknown>,
              manifest,
            ),
            manifest,
            programId,
          ),
          manifest,
        )
      : projectPublicProgramState(state);
  }

  /** The audio bus the public route sends: the mixer and the song sequence cut to what the on-air page reads. */
  async getPublicProgramAudioBus(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    return projectPublicAudioBus(await this.getProgramAudioBus(programId));
  }

  async getStagedScene(programId: string = ProgramService.DEFAULT_PROGRAM_ID) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.getProgramStateWithScenes(normalizedProgramId);
    return {
      programId: state.programId,
      stagedSceneId: state.stagedSceneId ?? null,
      stagedScene: state.stagedScene ?? null,
      version: this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  /**
   * An operator's save replaces the whole stored rotation, so it must be made from the rotation now stored. A desk
   * whose load failed holds an empty one, which would otherwise be written over the real rotation.
   */
  private checkSongSequenceSave(
    data: { songSequence?: unknown; sequenceVersion?: unknown },
    stored: unknown,
    client: 'console' | 'mcp',
  ): 'versioned' | 'unversioned' {
    const sent = data.sequenceVersion;
    const refuse = (result: 'missing' | 'stale' | 'emptying'): never => {
      this.metrics?.recordSongSequenceSave(`refused_${result}`);
      throw new ConflictException(ROTATION_CHANGED_MESSAGE);
    };
    if (sent === undefined) {
      // MCP callers read the tool's description each time, so they are held to the version at once.
      if (client === 'mcp') return refuse('missing');
      // A console or pilot built before the version sends none. It still saves, except to empty a rotation, or
      // leave it one song, which is what a desk that never loaded it does.
      const count = (value: unknown) =>
        collectProgramSongLeaves(normalizeProgramSongSequence(value)).length;
      if (count(stored) > 2 && count(data.songSequence) < 2)
        return refuse('emptying');
      return 'unversioned';
    }
    if (typeof sent !== 'string') return refuse('missing');
    if (sent !== programSongSequenceVersion(stored)) return refuse('stale');
    return 'versioned';
  }

  async getProgramAudioBus(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      select: { songSequence: true, songQueue: true, audioMixer: true },
    });
    if (!state) {
      throw new Error('Program not found');
    }

    const mixerSettings = this.withResolvedProgramAudioMixerSettings(
      state.audioMixer,
    );

    return {
      songSequence: state.songSequence ?? null,
      sequenceVersion: programSongSequenceVersion(state.songSequence),
      // This backend's engine plays `shuffleOrder` and leaves the rows alone (#834). A console that does not read it
      // here saves the shuffled order as the rows, as an older backend needs.
      shuffleKeepsRows: true,
      songQueue: normalizeProgramSongQueue(state.songQueue),
      mixerSettings,
      version: this.getProgramTopicVersion(normalizedProgramId, 'audioBus'),
    };
  }

  /**
   * gaulatti/alcantara#609: an operator's audio-bus write that would start a song on a radio-only
   * program is refused (409, `reason: "engine_unavailable"`) while its engine is off. Scheduled
   * rundown automation does not come through here.
   */
  async refuseOperatorStartWhileEngineUnavailable(
    data: unknown,
    programId: string,
  ): Promise<void> {
    if (
      !data ||
      typeof data !== 'object' ||
      !Object.prototype.hasOwnProperty.call(data, 'songSequence')
    )
      return;
    const normalizedProgramId = this.normalizeProgramId(programId);
    const current = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      select: { type: true, songSequence: true },
    });
    if (current?.type !== 'radio') return;
    if (
      startsSongPlayback(
        normalizeProgramSongSequence(current.songSequence),
        normalizeProgramSongSequence(
          (data as { songSequence?: unknown }).songSequence,
        ),
      )
    )
      await this.radioService.refuseStartWhileEngineUnavailable(
        normalizedProgramId,
      );
  }

  async updateProgramAudioBus(
    data:
      | { songSequence?: unknown; mixerSettings?: unknown }
      | null
      | undefined,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    // Given for a save by an operator, who must have made it from the stored rotation. Automation gives none.
    client?: 'console' | 'mcp',
    attempt = 1,
  ): Promise<ProgramAudioBusSaved> {
    const normalizedProgramId = this.normalizeProgramId(programId);
    if (
      data !== null &&
      data !== undefined &&
      (typeof data !== 'object' || Array.isArray(data))
    ) {
      throw new BadRequestException('audio bus payload must be an object');
    }

    const currentState = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      select: {
        songSequence: true,
        songQueue: true,
        audioMixer: true,
        type: true,
        updatedAt: true,
      },
    });
    if (!currentState) {
      throw new Error('Program not found');
    }

    const hasSongSequenceUpdate = Boolean(
      data && Object.prototype.hasOwnProperty.call(data, 'songSequence'),
    );
    const hasMixerSettingsUpdate = Boolean(
      data && Object.prototype.hasOwnProperty.call(data, 'mixerSettings'),
    );
    const currentMixerSettings = this.withResolvedProgramAudioMixerSettings(
      currentState.audioMixer,
    );

    if (!hasSongSequenceUpdate && !hasMixerSettingsUpdate) {
      return {
        songSequence: currentState.songSequence ?? null,
        sequenceVersion: programSongSequenceVersion(currentState.songSequence),
        songQueue: normalizeProgramSongQueue(currentState.songQueue),
        mixerSettings: currentMixerSettings,
        version: this.getProgramTopicVersion(normalizedProgramId, 'audioBus'),
      };
    }

    const save =
      client && hasSongSequenceUpdate
        ? this.checkSongSequenceSave(
            data as { songSequence?: unknown; sequenceVersion?: unknown },
            currentState.songSequence,
            client,
          )
        : null;

    const nextSongSequence = hasSongSequenceUpdate
      ? ((data as { songSequence?: unknown }).songSequence ?? null)
      : (currentState.songSequence ?? null);
    const normalizedNextSongSequence =
      normalizeProgramSongSequence(nextSongSequence);
    const highRotationCount = collectHighRotationProgramSongLeaves(
      normalizedNextSongSequence,
    ).length;
    if (highRotationCount > MAX_HIGH_ROTATION_SONGS) {
      throw new BadRequestException(
        `High rotation is limited to ${MAX_HIGH_ROTATION_SONGS} songs`,
      );
    }
    if (hasSongSequenceUpdate) {
      // A song is added to a playlist once (gaulatti/alcantara#280). A playlist that already
      // holds a song twice stays editable: only a write that raises a song's leaf count
      // above what is stored (and above one) is refused.
      const stored = countProgramSongLeavesBySong(
        normalizeProgramSongSequence(currentState.songSequence),
      );
      for (const [key, next] of countProgramSongLeavesBySong(
        normalizedNextSongSequence,
      )) {
        if (next.count > Math.max(1, stored.get(key)?.count ?? 0))
          throw new BadRequestException(
            `${next.label} is already in the playlist; a song can be added once`,
          );
      }
    }
    const currentSongQueue = normalizeProgramSongQueue(currentState.songQueue);
    const nextSongQueue = hasSongSequenceUpdate
      ? filterProgramSongQueueForSequence(
          currentSongQueue,
          normalizedNextSongSequence,
        )
      : currentSongQueue;
    const nextMixerSettings = hasMixerSettingsUpdate
      ? this.withResolvedProgramAudioMixerSettings(
          (data as { mixerSettings?: unknown }).mixerSettings,
          currentMixerSettings,
        )
      : currentMixerSettings;

    // A checked save writes only the row it was checked against. When the row changed in between (the engine moving
    // the cursor, or another save) it is read and checked again.
    const write = this.prisma.programState.update({
      where: {
        programId: normalizedProgramId,
        ...(save ? { updatedAt: currentState.updatedAt } : {}),
      },
      data: {
        // A mixer-only change must not write the song sequence back. It was
        // read a moment earlier, so writing it could undo a song that ended in
        // between and put it back on air in the now-playing display.
        ...(hasSongSequenceUpdate
          ? {
              songSequence:
                nextSongSequence as unknown as Prisma.InputJsonValue,
              songQueue: nextSongQueue as unknown as Prisma.InputJsonValue,
            }
          : {}),
        audioMixer: nextMixerSettings as unknown as Prisma.InputJsonValue,
      },
      select: { songSequence: true, songQueue: true, audioMixer: true },
    });
    let updatedState: Awaited<typeof write>;
    try {
      updatedState = await write;
    } catch (error) {
      if (!save || (error as { code?: string }).code !== 'P2025') throw error;
      if (attempt >= AUDIO_BUS_SAVE_ATTEMPTS) {
        this.metrics?.recordSongSequenceSave('refused_stale');
        throw new ConflictException(ROTATION_CHANGED_MESSAGE);
      }
      return this.updateProgramAudioBus(data, programId, client, attempt + 1);
    }
    if (save) this.metrics?.recordSongSequenceSave(save);

    const nextSettings = {
      songSequence: updatedState.songSequence ?? null,
      sequenceVersion: programSongSequenceVersion(updatedState.songSequence),
      songQueue: normalizeProgramSongQueue(updatedState.songQueue),
      mixerSettings: this.withResolvedProgramAudioMixerSettings(
        updatedState.audioMixer,
        nextMixerSettings,
      ),
    };
    if (
      hasMixerSettingsUpdate &&
      (currentState.type === 'radio' || currentState.type === 'both')
    ) {
      await this.radioService.updateMixer(
        normalizedProgramId,
        toRadioMixerPayload(nextSettings.mixerSettings),
      );
    }
    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'audio_bus_update',
      programId: normalizedProgramId,
      settings: nextSettings,
      updatedAt: new Date().toISOString(),
    });

    if (hasSongSequenceUpdate) {
      this.songExecutionEngine.handleSequenceUpdated(
        normalizedProgramId,
        nextSongSequence,
      );
      this.songExecutionEngine.handleQueueUpdated(
        normalizedProgramId,
        nextSongQueue,
      );
    }

    return {
      ...nextSettings,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'audioBus'),
    };
  }

  /**
   * Removes exactly these leaves from a program's playlist (gaulatti/alcantara#327): the engine
   * does the compare-and-swap write against the live cursor, then this broadcasts the same
   * `audio_bus_update` the normal path does. A dry run reports and changes nothing.
   */
  async removeProgramSongLeaves(
    programId: string,
    leafIds: string[],
    options: { keepRotation?: boolean; dryRun?: boolean } = {},
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const dryRun = options.dryRun === true;
    const outcome = await this.songExecutionEngine.removeSongLeaves(
      normalizedProgramId,
      leafIds,
      { keepRotation: options.keepRotation === true, dryRun },
    );
    const summary = {
      removed: outcome.removed.map((leaf) => ({
        id: leaf.id,
        songId: leaf.songId ?? null,
        artist: leaf.artist,
        title: leaf.title,
        highRotation: leaf.highRotation === true,
      })),
      leafCountBefore: outcome.before,
      leafCountAfter: outcome.after,
      cursorMovedTo: outcome.cursorMovedTo,
    };
    if (dryRun) return { dryRun, ...summary, version: null };

    const state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      select: { audioMixer: true },
    });
    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'audio_bus_update',
      programId: normalizedProgramId,
      settings: {
        songSequence: outcome.songSequence,
        sequenceVersion: programSongSequenceVersion(outcome.songSequence),
        songQueue: outcome.songQueue,
        mixerSettings: this.withResolvedProgramAudioMixerSettings(
          state?.audioMixer,
        ),
      },
      updatedAt: new Date().toISOString(),
    });
    this.songExecutionEngine.handleQueueUpdated(
      normalizedProgramId,
      outcome.songQueue,
    );
    return {
      dryRun,
      ...summary,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'audioBus'),
    };
  }

  async enqueueProgramSong(programId: string, itemId: string) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const songQueue = await this.songExecutionEngine.enqueueSong(
      normalizedProgramId,
      itemId,
    );
    return {
      songQueue,
      version: this.getProgramTopicVersion(normalizedProgramId, 'audioBus'),
    };
  }

  async removeQueuedProgramSong(programId: string, entryId: string) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const songQueue = await this.songExecutionEngine.removeQueuedSong(
      normalizedProgramId,
      entryId,
    );
    return {
      songQueue,
      version: this.getProgramTopicVersion(normalizedProgramId, 'audioBus'),
    };
  }

  async reorderProgramSongQueue(programId: string, entryIds: string[]) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const songQueue = await this.songExecutionEngine.reorderSongQueue(
      normalizedProgramId,
      entryIds,
    );
    return {
      songQueue,
      version: this.getProgramTopicVersion(normalizedProgramId, 'audioBus'),
    };
  }

  /** gaulatti/alcantara#124: what the rundown asks before a daypart block takes the air. */
  getRotationOnAir(programId: string): {
    mode: string | null;
    frozen: boolean;
    songOnAir: boolean;
  } {
    const view = this.songExecutionEngine.getOnAirView(
      this.normalizeProgramId(programId),
    );
    return {
      mode: view.mode,
      frozen: view.frozen,
      songOnAir: view.playbackRequestId !== null,
    };
  }

  /** Withdraws the announced next song once a rundown block is to follow the one on air. */
  reviewAnnouncedSong(programId: string): void {
    this.songExecutionEngine.reviewAnnouncement(
      this.normalizeProgramId(programId),
    );
  }

  prepareContinuousRotationResume(programId: string): Promise<void> {
    return this.songExecutionEngine.prepareContinuousRotationResume(
      this.normalizeProgramId(programId),
    );
  }

  resumeContinuousRotation(programId: string): void {
    this.songExecutionEngine.resumeContinuousRotation(
      this.normalizeProgramId(programId),
    );
  }

  takeCatalogSongOnAir(
    programId: string,
    song: {
      id: number;
      audioUrl: string;
      title: string;
      artist: string;
      coverUrl: string | null;
      durationMs: number | null;
    },
    voiceTrack?: {
      instantId: number;
      duckGain?: number;
      fadeInSeconds?: number;
      fadeOutSeconds?: number;
    },
  ): void {
    this.songExecutionEngine.handleManualSong(
      this.normalizeProgramId(programId),
      song.audioUrl,
      song.title,
      song.artist,
      song.durationMs ?? undefined,
      song.coverUrl ?? undefined,
      song.id,
      voiceTrack,
    );
  }

  async getProgramAudioMeter(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    await this.getProgramStateRecord(normalizedProgramId);

    const levels = this.programAudioMeterByProgramId.get(
      normalizedProgramId,
    ) ?? {
      song: { vu: 0, peak: 0, peakHold: 0 },
      instants: { vu: 0, peak: 0, peakHold: 0 },
      sceneInstant: { vu: 0, peak: 0, peakHold: 0 },
      stream: { vu: 0, peak: 0, peakHold: 0 },
      main: { vu: 0, peak: 0, peakHold: 0 },
      updatedAt: new Date(0).toISOString(),
    };
    return {
      ...levels,
      version: this.getProgramTopicVersion(normalizedProgramId, 'audioMeter'),
    };
  }

  private normalizeAudioMeterLevel(value: unknown, fieldName: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new BadRequestException(`${fieldName} must be a finite number`);
    }
    return Math.max(0, Math.min(1, value));
  }

  private normalizeAudioMeterChannel(
    value: unknown,
    fieldName: 'song' | 'instants' | 'sceneInstant' | 'stream' | 'main',
  ): ProgramAudioMeterChannel {
    if (typeof value === 'number' && Number.isFinite(value)) {
      const normalized = Math.max(0, Math.min(1, value));
      return {
        vu: normalized,
        peak: normalized,
        peakHold: normalized,
      };
    }

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new BadRequestException(
        `${fieldName} must be a number or an object with vu/peak/peakHold`,
      );
    }

    const record = value as Record<string, unknown>;
    const vu = this.normalizeAudioMeterLevel(
      record.vu ?? record.level,
      `${fieldName}.vu`,
    );
    const peak = this.normalizeAudioMeterLevel(
      record.peak ?? vu,
      `${fieldName}.peak`,
    );
    const peakHold = this.normalizeAudioMeterLevel(
      record.peakHold ?? peak,
      `${fieldName}.peakHold`,
    );

    return {
      vu,
      peak: Math.max(peak, vu),
      peakHold: Math.max(peakHold, peak, vu),
    };
  }

  async updateProgramAudioMeter(
    data:
      | {
          song?: unknown;
          instants?: unknown;
          sceneInstant?: unknown;
          stream?: unknown;
          main?: unknown;
        }
      | null
      | undefined,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    await this.getProgramStateRecord(normalizedProgramId);

    if (!data || typeof data !== 'object') {
      throw new BadRequestException('audio meter payload must be an object');
    }

    const song = this.normalizeAudioMeterChannel(data.song, 'song');
    const instants = this.normalizeAudioMeterChannel(data.instants, 'instants');
    const sceneInstant = this.normalizeAudioMeterChannel(
      data.sceneInstant ?? 0,
      'sceneInstant',
    );
    const stream = this.normalizeAudioMeterChannel(data.stream ?? 0, 'stream');
    const main = this.normalizeAudioMeterChannel(data.main, 'main');
    const updatedAt = new Date().toISOString();
    const levels = { song, instants, sceneInstant, stream, main, updatedAt };

    this.programAudioMeterByProgramId.set(normalizedProgramId, levels);
    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'audio_meter_update',
      programId: normalizedProgramId,
      levels,
    });

    return {
      ...levels,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'audioMeter'),
    };
  }

  /**
   * For each given song, the programs it is on air in (gaulatti/alcantara#235): the program is playing it now, or
   * has announced it to Palazzo as the next song (an announcement Palazzo has not refused). Every given song has an
   * entry, empty when it is not on air.
   */
  async programsHoldingSongs(
    songs: Array<{ id: number; audioUrl: string }>,
  ): Promise<Map<number, string[]>> {
    const holding = new Map<number, string[]>(
      songs.map((song) => [song.id, []]),
    );
    const states = await this.prisma.programState.findMany({
      select: { programId: true },
    });
    for (const { programId } of states) {
      const playback = await this.getProgramSongPlayback(programId);
      const view = this.songExecutionEngine.getOnAirView(programId);
      for (const song of songs) {
        const playing =
          view.songId === song.id ||
          (playback.isPlaying &&
            playback.audioUrl.trim() === song.audioUrl.trim());
        const next =
          view.nextSongId === song.id &&
          view.next !== null &&
          view.next.status !== 'not-announced';
        if (playing || next) holding.get(song.id)!.push(programId);
      }
    }
    return holding;
  }

  /** The catalog song the playout engine has on air for the program, or null when it knows none. */
  onAirSongId(programId: string): number | null {
    return this.songExecutionEngine.getOnAirView(programId).songId;
  }

  async getProgramSongPlayback(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    await this.getProgramStateRecord(normalizedProgramId);

    const playback = this.programSongPlaybackByProgramId.get(
      normalizedProgramId,
    ) ?? {
      token: '',
      audioUrl: '',
      progress: 0,
      currentTimeMs: 0,
      durationMs: null,
      isPlaying: false,
      updatedAt: new Date(0).toISOString(),
    };
    return {
      ...playback,
      version: this.getProgramTopicVersion(normalizedProgramId, 'songPlayback'),
    };
  }

  async getProgramSceneInstantPlayback(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    await this.getProgramStateRecord(normalizedProgramId);

    const playback =
      this.programSceneInstantPlaybackByProgramId.get(normalizedProgramId) ??
      this.createEmptyProgramSceneInstantPlayback(normalizedProgramId);
    return {
      ...playback,
      version: this.getProgramTopicVersion(normalizedProgramId, 'sceneInstant'),
    };
  }

  private parseSceneBackgroundFromSceneMetadata(
    sceneMetadata: unknown,
  ): { assetId: string | null; instantId: number | null } | null {
    if (sceneMetadata === null || sceneMetadata === undefined) {
      return null;
    }

    try {
      const parsed =
        typeof sceneMetadata === 'string'
          ? sceneMetadata.trim()
            ? (JSON.parse(sceneMetadata) as unknown)
            : null
          : sceneMetadata;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      const sceneInstant =
        'sceneInstant' in parsed
          ? (parsed as Record<string, unknown>).sceneInstant
          : null;
      if (
        !sceneInstant ||
        typeof sceneInstant !== 'object' ||
        Array.isArray(sceneInstant)
      ) {
        return null;
      }
      const assetIdRaw = (sceneInstant as Record<string, unknown>).assetId;
      const assetId =
        typeof assetIdRaw === 'string' && assetIdRaw.trim()
          ? assetIdRaw.trim()
          : null;
      const instantIdRaw = (sceneInstant as Record<string, unknown>).instantId;
      const instantIdNumeric =
        typeof instantIdRaw === 'number' ? instantIdRaw : Number(instantIdRaw);
      const instantId =
        Number.isFinite(instantIdNumeric) &&
        instantIdNumeric > 0 &&
        Number.isInteger(instantIdNumeric)
          ? instantIdNumeric
          : null;
      return assetId || instantId !== null ? { assetId, instantId } : null;
    } catch {
      return null;
    }
  }

  async takeProgramSceneInstant(
    sceneId: number | null | undefined,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    instantIdOverride: number | null | undefined = null,
    mediaAssetIdOverride: string | null | undefined = null,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      include: {
        activeScene: true,
        scenes: {
          include: {
            scene: true,
          },
        },
      },
    });
    if (!state) {
      throw new Error('Program not found');
    }

    const requestedSceneId =
      typeof sceneId === 'number' && Number.isFinite(sceneId)
        ? Math.round(sceneId)
        : null;
    const targetSceneId =
      requestedSceneId !== null
        ? requestedSceneId
        : (state.activeSceneId ?? null);

    if (targetSceneId === null) {
      throw new BadRequestException('No target scene selected');
    }

    const assignedSceneEntry = state.scenes.find(
      (entry) => entry.sceneId === targetSceneId,
    );
    if (!assignedSceneEntry) {
      throw new BadRequestException('Scene is not assigned to this program');
    }

    const normalizedOverrideInstantId =
      typeof instantIdOverride === 'number' &&
      Number.isFinite(instantIdOverride) &&
      Number.isInteger(instantIdOverride) &&
      instantIdOverride > 0
        ? instantIdOverride
        : null;
    const normalizedOverrideAssetId =
      typeof mediaAssetIdOverride === 'string' && mediaAssetIdOverride.trim()
        ? mediaAssetIdOverride.trim()
        : null;
    const configuredBackground = this.parseSceneBackgroundFromSceneMetadata(
      assignedSceneEntry.scene.metadata,
    );
    const hasOverride =
      normalizedOverrideAssetId !== null ||
      normalizedOverrideInstantId !== null;
    const mediaAssetId =
      normalizedOverrideAssetId ??
      (hasOverride ? null : (configuredBackground?.assetId ?? null));
    const sceneInstantId =
      normalizedOverrideInstantId ??
      (hasOverride ? null : (configuredBackground?.instantId ?? null));
    if (mediaAssetId === null && sceneInstantId === null) {
      throw new BadRequestException('Scene has no configured background audio');
    }

    let resolved: {
      instantId: number | null;
      assetId: string | null;
      name: string;
      audioUrl: string;
      volume: number;
    };
    if (mediaAssetId !== null) {
      const read = (db: PrismaService) =>
        db.mediaAsset.findFirst({
          where: {
            id: mediaAssetId,
            enabled: true,
            backgroundAudio: { isNot: null },
          },
          include: { backgroundAudio: true, audioClip: true },
        });
      const asset = this.sceneAssets
        ? await this.sceneAssets.read(normalizedProgramId, read)
        : await read(this.prisma);
      if (!asset || !asset.backgroundAudio) {
        throw new NotFoundException(
          'Configured background audio asset not found',
        );
      }
      resolved = {
        instantId: asset.audioClip?.id ?? null,
        assetId: asset.id,
        name: asset.name,
        audioUrl: asset.sourceUrl,
        volume: asset.backgroundAudio.defaultVolume,
      };
    } else {
      const instant = await this.prisma.instant.findUnique({
        where: { id: sceneInstantId! },
      });
      if (!instant) {
        throw new NotFoundException('Configured scene instant not found');
      }
      if (!instant.enabled) {
        throw new BadRequestException('Configured scene instant is disabled');
      }
      resolved = {
        instantId: instant.id,
        assetId: instant.assetId,
        name: instant.name,
        audioUrl: instant.audioUrl,
        volume: instant.volume,
      };
    }

    const nowIso = new Date().toISOString();
    const playback: ProgramSceneInstantPlayback = {
      programId: normalizedProgramId,
      sceneId: targetSceneId,
      instantId: resolved.instantId,
      mediaAssetId: resolved.assetId,
      isPlaying: true,
      instant: {
        id: resolved.instantId,
        assetId: resolved.assetId,
        name: resolved.name,
        audioUrl: resolved.audioUrl,
        volume: resolved.volume,
      },
      startedAt: nowIso,
      updatedAt: nowIso,
    };
    this.programSceneInstantPlaybackByProgramId.set(
      normalizedProgramId,
      playback,
    );

    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'scene_instant_take',
      sceneId: targetSceneId,
      instant: playback.instant,
      loop: true,
      triggeredAt: nowIso,
    });

    return {
      ...playback,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'sceneInstant'),
    };
  }

  async stopProgramSceneInstant(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    fadeMs: number = 0,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    await this.getProgramStateRecord(normalizedProgramId);

    const nowIso = new Date().toISOString();
    const previous =
      this.programSceneInstantPlaybackByProgramId.get(normalizedProgramId) ??
      this.createEmptyProgramSceneInstantPlayback(normalizedProgramId);
    const playback: ProgramSceneInstantPlayback = {
      ...previous,
      isPlaying: false,
      startedAt: null,
      updatedAt: nowIso,
    };
    this.programSceneInstantPlaybackByProgramId.set(
      normalizedProgramId,
      playback,
    );

    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'scene_instant_stop',
      sceneId: previous.sceneId ?? null,
      instantId: previous.instantId ?? null,
      mediaAssetId: previous.mediaAssetId ?? null,
      triggeredAt: nowIso,
      fadeMs,
    });

    return {
      ...playback,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'sceneInstant'),
    };
  }

  /**
   * A remote audio file for the program page (the loudness envelope), under
   * the outbound-request policy: https to a public address only, GET with no
   * caller headers or cookies, audio types only, at most 100 MiB within 60 s.
   * A refusal is a 400 (the address is not allowed), 502 (the remote failed)
   * or 504 (it did not answer in time), with a plain message, never the URL.
   */
  async proxyAudio(
    url: unknown,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    if (typeof url !== 'string' || !url.trim()) {
      throw new BadRequestException('url is required');
    }
    try {
      const response = await safeFetch(
        url.trim(),
        {
          path: 'program_audio',
          method: 'GET',
          maxBytes: ProgramService.PROXY_AUDIO_MAX_BYTES,
          timeoutMs: ProgramService.PROXY_AUDIO_TIMEOUT_MS,
          maxRedirects: 3,
          allowContentType: isAudioMediaType,
        },
        {
          ...this.outboundDeps,
          record: (path, result) =>
            this.metrics?.recordOutboundFetch(path, result),
        },
      );
      return { buffer: response.body, contentType: response.contentType };
    } catch (error) {
      // safeFetch only ever throws an OutboundRefusal.
      const { reason } = error as OutboundRefusal;
      const message = OUTBOUND_REFUSAL_MESSAGES[reason];
      if (reason === 'timeout') throw new GatewayTimeoutException(message);
      if (reason === 'http_status' || reason === 'network')
        throw new BadGatewayException(message);
      throw new BadRequestException(message);
    }
  }

  // Test seam: the resolver and transport the policy uses (real by default).
  outboundDeps: Omit<SafeFetchDeps, 'record'> = {};

  private static readonly PROXY_AUDIO_MAX_BYTES = 100 * 1024 * 1024;
  private static readonly PROXY_AUDIO_TIMEOUT_MS = 60_000;

  async addSceneToProgram(
    sceneId: number,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const state = await this.getProgramStateRecord(programId);
    this.assertProgramSupportsVisualConfiguration(state, 'scenes');

    const scene = await (
      await this.programLibraryClient(state.programId)
    ).scene.findUnique({
      where: { id: sceneId },
    });
    if (!scene) {
      throw new Error('Scene not found');
    }

    const existing = await this.prisma.programScene.findUnique({
      where: {
        programStateId_sceneId: {
          programStateId: state.id,
          sceneId,
        },
      },
    });

    if (!existing) {
      const currentMaxPosition = await this.prisma.programScene.aggregate({
        where: { programStateId: state.id },
        _max: { position: true },
      });
      const nextPosition = (currentMaxPosition._max.position ?? -1) + 1;

      await this.prisma.programScene.create({
        data: {
          programStateId: state.id,
          sceneId,
          position: nextPosition,
        },
      });
    }

    const normalizedProgramId = this.normalizeProgramId(programId);
    const updated = await this.getProgramStateWithScenes(normalizedProgramId);
    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'program_scenes_changed',
      programId: normalizedProgramId,
      state: updated,
    });
    return {
      ...updated,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  async removeSceneFromProgram(
    sceneId: number,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      select: { id: true, activeSceneId: true, stagedSceneId: true },
    });

    if (!state) {
      throw new Error('Program not found');
    }

    await this.prisma.programScene.deleteMany({
      where: {
        programStateId: state.id,
        sceneId,
      },
    });

    const sceneInstantPlayback =
      this.programSceneInstantPlaybackByProgramId.get(normalizedProgramId);
    if (
      sceneInstantPlayback?.isPlaying &&
      sceneInstantPlayback.sceneId === sceneId
    ) {
      await this.stopProgramSceneInstant(normalizedProgramId);
    }

    if (state.activeSceneId === sceneId || state.stagedSceneId === sceneId) {
      // Removing the scene on air takes it off Program, so a guest route it holds goes back with it.
      const leaving =
        state.activeSceneId === sceneId
          ? await this.heldRouteLeaving(normalizedProgramId, sceneId)
          : null;
      await this.changeProgramScene(
        normalizedProgramId,
        leaving,
        async (tx) => {
          await tx.programState.update({
            where: { id: state.id },
            data: {
              ...(state.activeSceneId === sceneId
                ? { activeSceneId: null }
                : {}),
              ...(state.stagedSceneId === sceneId
                ? { stagedSceneId: null }
                : {}),
            },
          });
        },
      );
    }

    const updated = await this.getProgramStateWithScenes(normalizedProgramId);
    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'program_scenes_changed',
      programId: normalizedProgramId,
      state: updated,
    });
    return {
      ...updated,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  async listProgramMediaGroups(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      include: {
        mediaGroups: {
          orderBy: { position: 'asc' },
          include: {
            mediaGroup: {
              include: {
                mediaItems: {
                  include: { media: true },
                  orderBy: { position: 'asc' },
                },
              },
            },
          },
        },
      },
    });
    if (!state) {
      throw new Error('Program not found');
    }

    return state.mediaGroups.map((entry) => {
      const group = entry.mediaGroup;
      return {
        id: group.id,
        name: group.name,
        description: group.description,
        createdAt: group.createdAt,
        updatedAt: group.updatedAt,
        items: group.mediaItems.map((item) => ({
          id: item.id,
          mediaGroupId: item.mediaGroupId,
          mediaId: item.mediaId,
          position: item.position,
          media: {
            id: item.media.id,
            name: item.media.name,
            imageUrl: item.media.imageUrl,
            createdAt: item.media.createdAt,
            updatedAt: item.media.updatedAt,
          },
        })),
      };
    });
  }

  async addMediaGroupToProgram(
    mediaGroupId: number,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const state = await this.getProgramStateRecord(programId);
    this.assertProgramSupportsVisualConfiguration(state, 'media groups');

    const mediaGroup = await (
      await this.programLibraryClient(state.programId)
    ).mediaGroup.findUnique({
      where: { id: mediaGroupId },
      select: { id: true },
    });
    if (!mediaGroup) {
      throw new Error('Media group not found');
    }

    const existing = await this.prisma.programMediaGroup.findUnique({
      where: {
        programStateId_mediaGroupId: {
          programStateId: state.id,
          mediaGroupId,
        },
      },
    });

    if (!existing) {
      const currentMaxPosition = await this.prisma.programMediaGroup.aggregate({
        where: { programStateId: state.id },
        _max: { position: true },
      });
      const nextPosition = (currentMaxPosition._max.position ?? -1) + 1;

      await this.prisma.programMediaGroup.create({
        data: {
          programStateId: state.id,
          mediaGroupId,
          position: nextPosition,
        },
      });
    }

    const normalizedProgramId = this.normalizeProgramId(programId);
    const updated = await this.getProgramStateWithScenes(normalizedProgramId);
    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'program_media_groups_changed',
      programId: normalizedProgramId,
      state: updated,
    });
    return {
      ...updated,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  async removeMediaGroupFromProgram(
    mediaGroupId: number,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      select: { id: true },
    });
    if (!state) {
      throw new Error('Program not found');
    }

    await this.prisma.programMediaGroup.deleteMany({
      where: {
        programStateId: state.id,
        mediaGroupId,
      },
    });

    const updated = await this.getProgramStateWithScenes(normalizedProgramId);
    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'program_media_groups_changed',
      programId: normalizedProgramId,
      state: updated,
    });
    return {
      ...updated,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  async listProgramStingers(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      include: {
        stingers: {
          orderBy: { position: 'asc' },
          include: {
            stinger: true,
          },
        },
        flightSequences: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!state) {
      throw new Error('Program not found');
    }

    return state.stingers.map((entry) => ({
      id: entry.stinger.id,
      name: entry.stinger.name,
      videoUrl: entry.stinger.videoUrl,
      cutPointMs: entry.stinger.cutPointMs,
      enabled: entry.stinger.enabled,
      position: entry.position,
    }));
  }

  async addStingerToProgram(
    stingerId: number,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const state = await this.getProgramStateRecord(programId);
    this.assertProgramSupportsVisualConfiguration(state, 'stingers');

    const stinger = await (
      await this.programLibraryClient(state.programId)
    ).stinger.findUnique({
      where: { id: stingerId },
      select: { id: true },
    });
    if (!stinger) {
      throw new Error('Stinger not found');
    }

    const existing = await this.prisma.programStinger.findUnique({
      where: {
        programStateId_stingerId: {
          programStateId: state.id,
          stingerId,
        },
      },
    });

    if (!existing) {
      const currentMaxPosition = await this.prisma.programStinger.aggregate({
        where: { programStateId: state.id },
        _max: { position: true },
      });
      const nextPosition = (currentMaxPosition._max.position ?? -1) + 1;

      await this.prisma.programStinger.create({
        data: {
          programStateId: state.id,
          stingerId,
          position: nextPosition,
        },
      });
    }

    const normalizedProgramId = this.normalizeProgramId(programId);
    const updated = await this.getProgramStateWithScenes(normalizedProgramId);
    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'program_stingers_changed',
      programId: normalizedProgramId,
      state: updated,
    });
    return {
      ...updated,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  async removeStingerFromProgram(
    stingerId: number,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      select: { id: true },
    });
    if (!state) {
      throw new Error('Program not found');
    }

    await this.prisma.programStinger.deleteMany({
      where: {
        programStateId: state.id,
        stingerId,
      },
    });

    const updated = await this.getProgramStateWithScenes(normalizedProgramId);
    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'program_stingers_changed',
      programId: normalizedProgramId,
      state: updated,
    });
    return {
      ...updated,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  async stageScene(
    sceneId: number | null,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      include: {
        scenes: {
          orderBy: { position: 'asc' },
          include: {
            scene: {
              include: { layout: true },
            },
          },
        },
      },
    });
    if (!state) {
      throw new Error('Program not found');
    }
    this.assertProgramSupportsVisualConfiguration(state, 'scenes');

    let nextStagedSceneId: number | null = null;
    let stagedScene: unknown = null;

    if (typeof sceneId === 'number' && Number.isFinite(sceneId)) {
      const assignedSceneEntry = state.scenes.find(
        (programScene) => programScene.sceneId === sceneId,
      );
      if (!assignedSceneEntry) {
        throw new BadRequestException('Scene is not assigned to this program');
      }
      nextStagedSceneId = sceneId;
      stagedScene = assignedSceneEntry.scene;
    }

    await this.prisma.programState.update({
      where: { id: state.id },
      data: { stagedSceneId: nextStagedSceneId },
    });

    const payload = {
      type: 'scene_staged',
      programId: normalizedProgramId,
      stagedSceneId: nextStagedSceneId,
      scene: stagedScene,
      updatedAt: new Date().toISOString(),
    };
    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, payload);

    return {
      programId: normalizedProgramId,
      stagedSceneId: nextStagedSceneId,
      stagedScene: stagedScene ?? null,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  /**
   * Called by the on-air page when the countdown clock of the scene on air
   * reaches zero. That page is not signed in, so it cannot name a scene to
   * take: the target and the transition are read from the scene's own
   * settings, and nothing happens unless the scene on air has a countdown.
   */
  async completeSceneCountdown(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const state = await this.getProgramStateWithScenes(programId);
    const target = this.parseSceneCountdownTarget(state.activeScene?.metadata);
    if (!target) {
      throw new BadRequestException(
        'The scene on air has no countdown that switches scenes',
      );
    }
    return this.activateScene(target.sceneId, programId, target.transitionId);
  }

  private parseSceneCountdownTarget(
    sceneMetadata: unknown,
  ): { sceneId: number; transitionId: string } | null {
    let parsed: unknown = sceneMetadata;
    if (typeof sceneMetadata === 'string') {
      try {
        parsed = JSON.parse(sceneMetadata);
      } catch {
        return null;
      }
    }
    const clock = (parsed as Record<string, unknown> | null | undefined)?.[
      'reloj-digital-loop-clock'
    ] as Record<string, unknown> | undefined;
    if (
      !clock ||
      clock.mode !== 'countdown' ||
      !Number.isInteger(clock.countdownTargetSceneId)
    ) {
      return null;
    }
    return {
      sceneId: clock.countdownTargetSceneId as number,
      transitionId:
        typeof clock.countdownTransitionId === 'string'
          ? clock.countdownTransitionId
          : 'cut',
    };
  }

  /**
   * The sources a scene puts on Program: its guest slot and its external source (gaulatti/alcantara#900). A scene with
   * neither has no sources and takes as before. A guest slot that names no valid slot is refused, not ignored.
   */
  sceneTakeSources(scene: {
    metadata: string | null;
    externalSourceId: string | null;
    layout: { componentType: string };
  }): SourceKey[] {
    const components = scene.layout.componentType
      .split(',')
      .map((componentType) => componentType.trim())
      .filter(Boolean);
    const keys: SourceKey[] = [];
    if (components.includes('webrtc-guest')) {
      let metadata: Record<string, unknown> = {};
      try {
        const parsed: unknown = scene.metadata
          ? JSON.parse(scene.metadata)
          : {};
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          metadata = parsed as Record<string, unknown>;
        }
      } catch {
        metadata = {};
      }
      const props = metadata['webrtc-guest'] as
        | { slotNumber?: unknown; slotNumbers?: unknown }
        | undefined;
      // Guests shown together: every one of them goes on Program, so every one must be ready.
      const together = guestSlotList(props?.slotNumbers);
      if (together.length) {
        for (const slot of together) keys.push(`guest:${slot}`);
      } else {
        const slot = Number(props?.slotNumber);
        if (!Number.isInteger(slot) || slot < 1 || slot > 6) {
          throw new ConflictException({
            message:
              "The scene's guest slot is not set; set a slot before taking the scene",
          });
        }
        keys.push(`guest:${slot}`);
      }
    }
    if (scene.externalSourceId) keys.push(`external:${scene.externalSourceId}`);
    return keys;
  }

  /** The TAKE gate, or a refusal: a scene that needs it never takes without it (fail closed). */
  private resolveTakeGate(): TakeGate {
    try {
      const gate = this.moduleRef?.get<TakeGate>(TAKE_GATE, { strict: false });
      if (gate) return gate;
    } catch {
      // Not bound in this application; refused below.
    }
    throw new Error('The TAKE gate is not bound');
  }

  /** Refuses a scene's TAKE, changing nothing, until each guest or external source it puts on Program is ready. */
  private async assertSceneReadyForTake(sceneId: number, programId: string) {
    const scene = await (
      await this.programLibraryClient(programId)
    ).scene.findUnique({
      where: { id: sceneId },
      select: {
        metadata: true,
        externalSourceId: true,
        layout: { select: { componentType: true } },
      },
    });
    if (!scene) throw new Error('Scene not found');
    const sources = this.sceneTakeSources(scene);
    if (!sources.length) return;
    const takeGate = this.resolveTakeGate();
    const checks = await takeGate.check(programId, sources, {
      requireVideo: true,
    });
    for (const check of checks) {
      this.metrics?.recordRoutesTakeGate(
        check.ready ? (check.reason ? 'unchecked' : 'ready') : 'not_ready',
      );
    }
    if (checks.some((check) => !check.ready)) {
      throw new ConflictException({
        message: 'Not every source is ready for TAKE',
        checks,
      });
    }
  }

  private routeReleased?: (
    programId: string,
    sourceKey: string,
  ) => Promise<void>;

  /** Told after a TAKE or going off air put a held guest route back, to announce it. One listener. */
  onRouteReleased(
    listener: (programId: string, sourceKey: string) => Promise<void>,
  ): void {
    this.routeReleased = listener;
  }

  /** The route to put back when `sceneId` leaves Program: a guest scene's, if "Put on air" turned one on. */
  private async heldRouteLeaving(programId: string, sceneId: number | null) {
    if (sceneId === null) return null;
    const library = await this.programLibraryClient(programId);
    const scene = await library.scene.findUnique({
      where: { id: sceneId },
      select: { metadata: true },
    });
    const metadata = this.parseSceneMetadataRecord(scene?.metadata);
    const found = heldRouteOf(metadata, programId);
    return found ? { ...found, sceneId, metadata } : null;
  }

  /**
   * Writes the scene change, and in the same transaction puts back the route the leaving guest scene turned on,
   * however Program left it: its own button, a strip TAKE, a countdown or going off air.
   */
  private async changeProgramScene(
    programId: string,
    leaving: {
      sourceKey: string;
      held: HeldRoute;
      sceneId: number;
      metadata: Record<string, unknown>;
    } | null,
    write: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<void> {
    if (!leaving) return write(this.prisma);
    const released = await this.prisma.$transaction(async (tx) => {
      await write(tx);
      return releaseHeldRoute(tx, programId, leaving.sourceKey, leaving.held);
    });
    // The scene is off Program and its route is back; what follows only tidies and announces.
    try {
      const library = await this.programLibraryClient(programId);
      const built = leaving.metadata.builtInGuest as object;
      await library.scene.update({
        where: { id: leaving.sceneId },
        data: {
          metadata: JSON.stringify({
            ...leaving.metadata,
            builtInGuest: { ...built, route: null },
          }),
        },
      });
      if (released) await this.routeReleased?.(programId, leaving.sourceKey);
    } catch (error) {
      console.warn(
        `Program ${programId}: announcing a released route failed (${error instanceof Error ? error.name : 'unknown'})`,
      );
    }
  }

  private programChanged(): ConflictException {
    return new ConflictException({
      message: 'Program changed while you pressed: look again and retry',
    });
  }

  /**
   * A built-in guest scene returns to what was on before it, however it was taken (its own button, the scene strip,
   * a countdown). So the TAKE that puts it on air records that, here; one guest replacing another keeps the first's.
   */
  private async rememberSceneBeforeGuest(
    sceneId: number,
    activeSceneId: number | null,
    programId: string,
  ): Promise<void> {
    const library = await this.programLibraryClient(programId);
    const read = async (id: number) => {
      const scene = await library.scene.findUnique({
        where: { id },
        select: { metadata: true },
      });
      const metadata = this.parseSceneMetadataRecord(scene?.metadata);
      const built = metadata.builtInGuest as
        | { programId?: unknown; previousSceneId?: unknown }
        | undefined;
      return { metadata, built: built?.programId === programId ? built : null };
    };
    const next = await read(sceneId);
    if (!next.built) return;
    const current = activeSceneId === null ? null : await read(activeSceneId);
    const previousSceneId = current?.built
      ? (current.built.previousSceneId ?? null)
      : activeSceneId;
    await library.scene.update({
      where: { id: sceneId },
      data: {
        metadata: JSON.stringify({
          ...next.metadata,
          builtInGuest: { ...next.built, previousSceneId },
        }),
      },
    });
  }

  private parseSceneMetadataRecord(
    value: string | null | undefined,
  ): Record<string, unknown> {
    try {
      const parsed: unknown = value ? JSON.parse(value) : {};
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  /**
   * Reads everything a take of `sceneId` announces, ahead of time, so the take itself waits for no database. It holds
   * only while nothing else changes the program's state: see `takePrepared`.
   */
  async prepareTake(
    programId: string,
    sceneId: number,
    transitionId: string | null,
  ): Promise<PreparedTake> {
    const id = this.normalizeProgramId(programId);
    // Read first: a change made while the state is read makes the take stale, never silently old.
    const version = this.getProgramTopicVersion(id, 'state');
    await this.assertSceneReadyForTake(sceneId, id);
    const state = await this.getProgramStateWithScenes(id);
    const scene = state.scenes.find(
      (entry) => entry.sceneId === sceneId,
    )?.scene;
    if (!scene) throw new Error('Scene is not assigned to this program');
    return {
      programId: id,
      sceneId,
      transitionId,
      version,
      state: {
        ...state,
        activeSceneId: sceneId,
        activeScene: scene,
        stagedSceneId: state.activeSceneId,
        stagedScene: state.activeScene,
      },
    };
  }

  /** Whether nothing changed the program's state since the take was prepared. */
  isTakeCurrent(take: PreparedTake): boolean {
    return (
      take.version === this.getProgramTopicVersion(take.programId, 'state')
    );
  }

  /**
   * Announces a prepared take at once, then stores it. Only for a take that is still current. When it cannot be stored
   * the pages are given back what is stored, and the error goes to the caller.
   */
  async takePrepared(take: PreparedTake): Promise<void> {
    const { version } = this.broadcastUpdate(take.programId, {
      type: 'scene_change',
      transitionId: take.transitionId,
      state: take.state,
    }) as { version: number };
    try {
      await this.activateScene(
        take.sceneId,
        take.programId,
        take.transitionId,
        undefined,
        version,
      );
    } catch (error) {
      void this.getProgramStateWithScenes(take.programId)
        .then((state) =>
          this.broadcastUpdate(take.programId, {
            type: 'scene_change',
            transitionId: null,
            state,
          }),
        )
        .catch(() => undefined);
      throw error;
    }
  }

  /**
   * A take that keeps the guests who are on air: they go into the new scene, so who is on (and whose mic is open)
   * does not have to be rebuilt at every cut, whoever cuts: the operator, a rundown, the simulcast. A scene that
   * carries guests of its own is left as it is, and a guest who cannot go on is left out: the take already happened.
   */
  async takeKeepingGuests(
    sceneId: number,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    transitionId?: string | null,
  ) {
    type Calls = {
      get(programId: string): Promise<{
        guests: Array<{ slot: number; builtIn: boolean }>;
        featured: number | null;
      }>;
      set(programId: string, slot: number, body: unknown): Promise<unknown>;
      feature(programId: string, slot: number, body: unknown): Promise<unknown>;
    };
    let calls: Calls | undefined;
    let slots: number[] = [];
    let featured: number | null = null;
    try {
      calls = this.moduleRef?.get<Calls>('GUESTS_ON_AIR', { strict: false });
      const state = await calls?.get(programId);
      slots = (state?.guests ?? [])
        .filter((guest) => guest.builtIn)
        .map((guest) => guest.slot);
      featured = state?.featured ?? null;
    } catch {
      slots = [];
    }
    const result = await this.activateScene(sceneId, programId, transitionId);
    if (!calls || !slots.length) return result;
    try {
      if ((await calls.get(programId)).guests.length) return result;
      for (const slot of slots)
        await calls.set(programId, slot, { onAir: true }).catch(() => null);
      if (featured !== null && slots.length > 1)
        await calls
          .feature(programId, featured, { featured: true })
          .catch(() => null);
    } catch {
      // The take stands; the guests can be put on again by hand.
    }
    return result;
  }

  /** The scene on Program, or the one under the guests when the built-in guest scene is on. */
  async sceneUnderGuests(programId: string): Promise<number | null> {
    const state = await this.getState(programId);
    const active = (state as { activeScene?: { metadata?: unknown } | null })
      .activeScene;
    let metadata: unknown = active?.metadata;
    if (typeof metadata === 'string') {
      try {
        metadata = JSON.parse(metadata);
      } catch {
        metadata = null;
      }
    }
    const built = (metadata as { builtInGuest?: { previousSceneId?: unknown } } | null)
      ?.builtInGuest;
    if (built && Number.isInteger(built.previousSceneId))
      return built.previousSceneId as number;
    return state.activeSceneId ?? null;
  }

  async activateScene(
    sceneId: number,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    transitionId?: string | null,
    /** The scene the caller saw on air: the TAKE is refused if Program changed since. */
    expected?: { activeSceneId: number | null },
    /** The state version a prepared take was announced with: it is not announced a second time. */
    announcedVersion?: number,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      include: { scenes: true },
    });
    if (!state) {
      throw new Error('Program not found');
    }
    this.assertProgramSupportsVisualConfiguration(state, 'scenes');

    const isAssigned = state.scenes.some(
      (programScene) => programScene.sceneId === sceneId,
    );
    if (!isAssigned) {
      throw new Error('Scene is not assigned to this program');
    }
    // A scene already on air takes nothing new; a scene that puts a guest or external source on Program must be ready (#900).
    if (sceneId !== state.activeSceneId) {
      await this.assertSceneReadyForTake(sceneId, normalizedProgramId);
    }

    if (sceneId !== state.activeSceneId) {
      await this.rememberSceneBeforeGuest(
        sceneId,
        state.activeSceneId,
        normalizedProgramId,
      );
    }

    const leaving =
      sceneId === state.activeSceneId
        ? null
        : await this.heldRouteLeaving(normalizedProgramId, state.activeSceneId);

    try {
      const data = {
        activeSceneId: sceneId,
        stagedSceneId: state.activeSceneId,
      };
      await this.changeProgramScene(
        normalizedProgramId,
        leaving,
        async (tx) => {
          if (expected) {
            const written = await tx.programState.updateMany({
              where: { id: state.id, activeSceneId: expected.activeSceneId },
              data,
            });
            if (written.count !== 1) throw this.programChanged();
          } else {
            await tx.programState.update({ where: { id: state.id }, data });
          }
        },
      );
      this.metrics?.recordSceneHandoff('success');
    } catch (error) {
      this.metrics?.recordSceneHandoff('failure');
      throw error;
    }
    const updatedState =
      await this.getProgramStateWithScenes(normalizedProgramId);

    const normalizedTransitionId =
      typeof transitionId === 'string' && transitionId.trim()
        ? transitionId.trim()
        : null;
    const sceneBackground = updatedState.activeScene?.metadata
      ? this.parseSceneBackgroundFromSceneMetadata(
          updatedState.activeScene.metadata,
        )
      : null;
    const currentSceneInstantPlayback =
      this.programSceneInstantPlaybackByProgramId.get(normalizedProgramId);
    const shouldFadeOutPreviousSceneInstant =
      currentSceneInstantPlayback?.isPlaying &&
      currentSceneInstantPlayback.sceneId !== sceneId;

    // The cut is announced first. The background audio follows on its own: fading the previous scene's audio
    // takes 1.5 s, and the picture used to wait for it, so a take between two scenes with background audio
    // reached the renderer and the consoles a second and a half late.
    // A second announcement of the same take would cut its transition short on the page.
    const broadcastPayload =
      announcedVersion !== undefined &&
      announcedVersion ===
        this.getProgramTopicVersion(normalizedProgramId, 'state')
        ? { version: announcedVersion }
        : this.broadcastUpdate(normalizedProgramId, {
            type: 'scene_change',
            transitionId: normalizedTransitionId,
            state: updatedState,
          });

    // A later take supersedes this one: its audio must not start after the fade if the program has moved on.
    const settleToken =
      (this.sceneBackgroundSettleTokens.get(normalizedProgramId) ?? 0) + 1;
    this.sceneBackgroundSettleTokens.set(normalizedProgramId, settleToken);
    const superseded = () =>
      this.sceneBackgroundSettleTokens.get(normalizedProgramId) !== settleToken;
    const settleSceneBackground = async () => {
      if (sceneBackground !== null) {
        try {
          if (shouldFadeOutPreviousSceneInstant) {
            await this.stopProgramSceneInstant(normalizedProgramId, 1500);
            await new Promise<void>((resolve) => {
              setTimeout(() => resolve(), 1500);
            });
          }
          if (superseded()) return;
          await this.takeProgramSceneInstant(sceneId, normalizedProgramId);
        } catch (err) {
          console.warn(
            `Could not play background instant for scene ${sceneId}:`,
            err instanceof Error ? err.message : err,
          );
        }
      } else {
        const sceneInstantPlayback =
          this.programSceneInstantPlaybackByProgramId.get(normalizedProgramId);
        if (
          sceneInstantPlayback?.isPlaying &&
          sceneInstantPlayback.sceneId !== sceneId
        ) {
          await this.stopProgramSceneInstant(normalizedProgramId, 1500);
        }
      }
    };
    void settleSceneBackground().catch((err) => {
      console.warn(
        `Could not settle background audio for scene ${sceneId}:`,
        err instanceof Error ? err.message : err,
      );
    });

    return {
      ...updatedState,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  async setFadeToBlack(
    active: boolean,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const existing = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      select: { id: true, type: true, fadeToBlack: true },
    });
    if (!existing) {
      throw new Error('Program not found');
    }
    this.assertProgramSupportsVisualConfiguration(existing, 'fade to black');

    if (existing.fadeToBlack !== active) {
      await this.prisma.programState.update({
        where: { id: existing.id },
        data: { fadeToBlack: active },
      });
    }
    const state = await this.getProgramStateWithScenes(normalizedProgramId);

    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'fade_to_black',
      programId: normalizedProgramId,
      active,
      state: this.withStagedSceneState(state),
      updatedAt: new Date().toISOString(),
    });

    return {
      ...this.withStagedSceneState(state),
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  /** Sets the show-wide look: the clock options that hold for every scene. A key left out goes back to each scene. */
  async setProgramLook(
    body: unknown,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const look = parseProgramLook(body);
    const normalizedProgramId = this.normalizeProgramId(programId);
    const existing = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      select: { id: true, type: true },
    });
    if (!existing) {
      throw new Error('Program not found');
    }
    this.assertProgramSupportsVisualConfiguration(existing, 'a show look');

    await this.prisma.programState.update({
      where: { id: existing.id },
      data: { look: look ?? Prisma.DbNull },
    });
    const state = await this.getProgramStateWithScenes(normalizedProgramId);

    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'program_look',
      programId: normalizedProgramId,
      look,
      state: this.withStagedSceneState(state),
      updatedAt: new Date().toISOString(),
    });

    return {
      ...this.withStagedSceneState(state),
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  async takeProgramOffAir(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    expected?: { activeSceneId: number | null },
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const state = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      include: { scenes: true },
    });
    if (!state) {
      throw new Error('Program not found');
    }

    if (!state.activeSceneId && !state.fadeToBlack) {
      const currentState =
        await this.getProgramStateWithScenes(normalizedProgramId);
      return {
        ...currentState,
        version: this.getProgramTopicVersion(normalizedProgramId, 'state'),
      };
    }

    const offAir = { activeSceneId: null, fadeToBlack: false };
    const leaving = await this.heldRouteLeaving(
      normalizedProgramId,
      state.activeSceneId,
    );
    await this.changeProgramScene(normalizedProgramId, leaving, async (tx) => {
      if (expected) {
        const written = await tx.programState.updateMany({
          where: { id: state.id, activeSceneId: expected.activeSceneId },
          data: offAir,
        });
        if (written.count !== 1) throw this.programChanged();
      } else {
        await tx.programState.update({ where: { id: state.id }, data: offAir });
      }
    });
    const updatedState =
      await this.getProgramStateWithScenes(normalizedProgramId);

    const sceneInstantPlayback =
      this.programSceneInstantPlaybackByProgramId.get(normalizedProgramId);
    if (sceneInstantPlayback?.isPlaying) {
      await this.stopProgramSceneInstant(normalizedProgramId, 1500);
    }

    const broadcastPayload = this.broadcastUpdate(normalizedProgramId, {
      type: 'scene_change',
      transitionId: null,
      state: updatedState,
    });

    return {
      ...updatedState,
      version:
        broadcastPayload && typeof broadcastPayload.version === 'number'
          ? broadcastPayload.version
          : this.getProgramTopicVersion(normalizedProgramId, 'state'),
    };
  }

  /**
   * `flightDriven`: a stop the flight itself makes (a manual flight ending, a
   * failed timed cue, a rundown stopSong cue) stops the song but keeps the
   * rotation's mode; only operator stops halt it (#173).
   */
  /**
   * A single song put on air by hand or by a rundown stays in the show's song slot after it ends on its own, and
   * the on-air page then keeps showing it as playing. When the playout says nothing plays any more, that one song
   * leaves the slot. A rotation (more than one song, or autoplay) is left alone, and so is a slot that already
   * holds another song.
   */
  private async emptyEndedSongSlot(
    programId: string,
    endedAudioUrl: string,
  ): Promise<void> {
    if (!endedAudioUrl) return;
    const state = await this.prisma.programState.findUnique({
      where: { programId },
      select: { songSequence: true, audioMixer: true },
    });
    const sequence = state?.songSequence;
    if (!sequence || typeof sequence !== 'object' || Array.isArray(sequence))
      return;
    const record = sequence as Record<string, unknown>;
    const items = Array.isArray(record.items) ? record.items : [];
    const only = items[0] as Record<string, unknown> | undefined;
    if (
      record.mode !== 'manual' ||
      items.length !== 1 ||
      !only ||
      only.kind === 'sequence' ||
      record.activeItemId !== only.id ||
      only.audioUrl !== endedAudioUrl
    )
      return;
    const updatedSequence = { ...record, activeItemId: null };
    await this.prisma.programState.update({
      where: { programId },
      data: {
        songSequence: updatedSequence as unknown as Prisma.InputJsonValue,
      },
    });
    this.broadcastUpdate(programId, {
      type: 'audio_bus_update',
      programId,
      settings: {
        songSequence: updatedSequence,
        sequenceVersion: programSongSequenceVersion(updatedSequence),
        mixerSettings: this.withResolvedProgramAudioMixerSettings(
          state.audioMixer,
        ),
      },
      updatedAt: new Date().toISOString(),
    });
  }

  takeProgramSongOffAir(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    options: { flightDriven?: boolean } = {},
  ) {
    return this.stopProgramSong(
      programId,
      false,
      options.flightDriven === true,
    );
  }

  /** `fixed_start`: the stop cuts the song for a fixed start, and its as-run end says so (the airing walk). */
  stopProgramSongForTimedBlock(programId: string, cut?: 'fixed_start') {
    return this.stopProgramSong(programId, true, false, cut);
  }

  private async stopProgramSong(
    programId: string,
    preserveRotation: boolean,
    flightDriven = false,
    cut?: 'fixed_start',
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const updatedAt = new Date().toISOString();

    const currentState = await this.prisma.programState.findUnique({
      where: { programId: normalizedProgramId },
      select: { songSequence: true, audioMixer: true },
    });
    if (!currentState) {
      throw new Error('Program not found');
    }
    const currentMixerSettings = this.withResolvedProgramAudioMixerSettings(
      currentState.audioMixer,
    );

    if (
      !preserveRotation &&
      !flightDriven &&
      currentState.songSequence &&
      typeof currentState.songSequence === 'object' &&
      !Array.isArray(currentState.songSequence)
    ) {
      const updatedSequence = {
        ...(currentState.songSequence as Record<string, unknown>),
        mode: 'manual',
        activeItemId: null,
      };
      await this.prisma.programState.update({
        where: { programId: normalizedProgramId },
        data: {
          songSequence: updatedSequence as unknown as Prisma.InputJsonValue,
        },
      });
      this.broadcastUpdate(normalizedProgramId, {
        type: 'audio_bus_update',
        programId: normalizedProgramId,
        settings: {
          songSequence: updatedSequence,
          sequenceVersion: programSongSequenceVersion(updatedSequence),
          mixerSettings: currentMixerSettings,
        },
        updatedAt,
      });
    }

    if (!preserveRotation && !flightDriven) {
      const stoppedSequence = normalizeProgramSongSequence(
        currentState.songSequence,
      );
      if (stoppedSequence)
        this.songExecutionEngine.handleSequenceUpdated(normalizedProgramId, {
          ...stoppedSequence,
          mode: 'manual',
          activeItemId: null,
        });
    }

    const stoppedPlayback = {
      token: '',
      audioUrl: '',
      progress: 0,
      currentTimeMs: 0,
      durationMs: null,
      isPlaying: false,
      updatedAt,
    };
    this.programSongPlaybackByProgramId.set(
      normalizedProgramId,
      stoppedPlayback,
    );

    this.broadcastUpdate(normalizedProgramId, {
      type: 'song_off_air',
      programId: normalizedProgramId,
      triggeredAt: updatedAt,
    });

    this.broadcastUpdate(normalizedProgramId, {
      type: 'song_playback_update',
      programId: normalizedProgramId,
      playback: stoppedPlayback,
    });

    await this.forwardStopSongToRadio(normalizedProgramId);
    console.log(
      `[ProgramService] takeProgramSongOffAir → forwarded stop to radio for ${normalizedProgramId}`,
    );
    // A timed block keeps the rotation and resumes it itself (#173).
    if (preserveRotation)
      this.songExecutionEngine.handleStopSong(normalizedProgramId, {
        keepSequence: true,
        ...(cut ? { endReason: cut } : {}),
      });
    else if (flightDriven)
      this.songExecutionEngine.handleStopSong(normalizedProgramId, {
        keepMode: true,
      });
    else this.songExecutionEngine.handleStopSong(normalizedProgramId);

    return { ok: true, programId: normalizedProgramId };
  }

  /** What registering this template does to the program's renderer (see programTemplateChangeEffect). */
  async templateChangeEffect(
    programId: string,
    template: ProgramTemplateRegistration | null,
  ): Promise<ProgramTemplateChangeEffect> {
    const state = await this.prisma.programState.findUnique({
      where: { programId: this.normalizeProgramId(programId) },
      select: { templateManifest: true },
    });
    return programTemplateChangeEffect(
      state?.templateManifest,
      template?.templateManifest ?? null,
    );
  }

  async requestProgramReload(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    await this.getProgramStateRecord(normalizedProgramId);
    const triggeredAt = new Date().toISOString();

    this.broadcastUpdate(normalizedProgramId, {
      type: 'program_reload',
      programId: normalizedProgramId,
      triggeredAt,
    });

    return {
      ok: true,
      programId: normalizedProgramId,
      triggeredAt,
    };
  }

  async getProgramIdsByActiveScene(sceneId: number) {
    const states = await this.prisma.programState.findMany({
      where: { activeSceneId: sceneId },
      select: { programId: true },
    });
    return states.map((state) => state.programId);
  }

  async clearActiveScene(sceneId: number) {
    const programIds = await this.getProgramIdsByActiveScene(sceneId);
    if (programIds.length === 0) {
      return [];
    }

    // A deleted guest scene gives its route back first, in the same transaction as clearing its program.
    for (const programId of programIds) {
      const leaving = await this.heldRouteLeaving(programId, sceneId);
      if (leaving)
        await this.changeProgramScene(programId, leaving, async (tx) => {
          await tx.programState.updateMany({
            where: { programId, activeSceneId: sceneId },
            data: { activeSceneId: null },
          });
        });
    }

    await this.prisma.programState.updateMany({
      where: { activeSceneId: sceneId },
      data: { activeSceneId: null },
    });

    for (const programId of programIds) {
      const sceneInstantPlayback =
        this.programSceneInstantPlaybackByProgramId.get(programId);
      if (
        sceneInstantPlayback?.isPlaying &&
        sceneInstantPlayback.sceneId === sceneId
      ) {
        await this.stopProgramSceneInstant(programId, 1500);
      }
    }

    return programIds;
  }

  async getProgramIdsByAssignedScene(sceneId: number) {
    const rows = await this.prisma.programScene.findMany({
      where: { sceneId },
      include: {
        programState: {
          select: { programId: true },
        },
      },
    });

    return [...new Set(rows.map((row) => row.programState.programId))];
  }

  /**
   * The library a program may attach (gaulatti/alcantara#122): its team's scenes, media groups and stingers, or every
   * row for a program with no team (local and test programs have none).
   */
  private async programLibraryClient(
    programId: string,
  ): Promise<PrismaService> {
    const teamId = await readProgramTeam(this.prisma, programId);
    return teamId && teamId > 0
      ? (forTeam(this.prisma, teamId) as unknown as PrismaService)
      : this.prisma;
  }

  /**
   * The instants of one team (gaulatti/alcantara#122). `0` means no team is configured, which production refuses, and
   * sees every row. Song-intro relations and the engine's own reads are not scoped here.
   */
  private instantClient(teamId: number): PrismaService {
    return teamId > 0
      ? (forTeam(this.prisma, teamId) as unknown as PrismaService)
      : this.prisma;
  }

  /** The row just written; findUniqueOrThrow is refused on the team-scoped client. */
  private async readBackInstant(
    tx: Prisma.TransactionClient,
    id: number,
    teamId: number,
  ) {
    return teamId > 0
      ? (await tx.instant.findUnique({ where: { id } }))!
      : tx.instant.findUniqueOrThrow({ where: { id } });
  }

  async listInstants(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    teamId = 0,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const instants = await this.instantClient(teamId).instant.findMany({
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
      include: {
        songIntro: { select: { songId: true, programId: true } },
      },
    });
    return instants.map(({ songIntro, ...instant }) => ({
      ...instant,
      availableForSongIntro: songIntro === null,
      assignedSongId:
        songIntro?.programId === normalizedProgramId ? songIntro.songId : null,
    }));
  }

  async createInstant(
    data: {
      name: string;
      audioUrl: string;
      volume?: number;
      enabled?: boolean;
    },
    teamId = 0,
  ) {
    const name = (data.name || '').trim();
    const audioUrl = (data.audioUrl || '').trim();

    if (!name) {
      throw new BadRequestException('name is required');
    }
    if (!audioUrl) {
      throw new BadRequestException('audioUrl is required');
    }

    const maxPosition = await this.prisma.instant.aggregate({
      _max: { position: true },
    });
    const nextPosition = (maxPosition._max.position ?? -1) + 1;

    // The position is unique across teams, so the highest one is read unscoped (gaulatti/alcantara#122).
    return this.instantClient(teamId).$transaction(async (tx) => {
      const instant = await tx.instant.create({
        data: {
          name,
          audioUrl,
          volume:
            typeof data.volume === 'number' && Number.isFinite(data.volume)
              ? Math.min(1, Math.max(0, data.volume))
              : 1,
          enabled: data.enabled !== undefined ? Boolean(data.enabled) : true,
          position: nextPosition,
        },
      });
      await syncAudioClipAsset(tx, instant);
      return this.readBackInstant(tx, instant.id, teamId);
    });
  }

  async updateInstant(
    instantId: number,
    data: {
      name?: string;
      audioUrl?: string;
      volume?: number;
      enabled?: boolean;
    },
    teamId = 0,
  ) {
    const recorder = this.requireRecorder();
    const actor = recorder.actor();
    // The volume and enabled flag before the change, for its record (gaulatti/alcantara#236).
    const instant = await this.instantClient(teamId).instant.findUnique({
      where: { id: instantId },
      select: { id: true, volume: true, enabled: true },
    });

    if (!instant) {
      throw new NotFoundException('Instant not found');
    }

    const updateData: Record<string, unknown> = {};

    if (data.name !== undefined) {
      const name = data.name.trim();
      if (!name) {
        throw new BadRequestException('name cannot be empty');
      }
      updateData.name = name;
    }

    if (data.audioUrl !== undefined) {
      const audioUrl = data.audioUrl.trim();
      if (!audioUrl) {
        throw new BadRequestException('audioUrl cannot be empty');
      }
      updateData.audioUrl = audioUrl;
    }

    if (data.volume !== undefined) {
      if (!Number.isFinite(data.volume)) {
        throw new BadRequestException('volume must be a number');
      }
      updateData.volume = Math.min(1, Math.max(0, data.volume));
    }

    if (data.enabled !== undefined) {
      updateData.enabled = Boolean(data.enabled);
    }

    const result = await this.instantClient(teamId).$transaction(async (tx) => {
      const updated = await tx.instant.update({
        where: { id: instant.id },
        data: updateData,
      });
      await syncAudioClipAsset(tx, updated);
      return this.readBackInstant(tx, instant.id, teamId);
    });
    // The change is final; recording who made it never blocks it (gaulatti/alcantara#236).
    await recorder.record({
      actor,
      target: 'instant',
      targetId: String(instant.id),
      programId: null,
      capability: {
        mcp: 'instant_update_instant',
        console: 'instants.update',
      },
      summary: summarizeChange(INSTANT_CHANGE_FIELDS, data, instant, result),
    });
    return result;
  }

  async deleteInstant(instantId: number, teamId = 0) {
    const instant = await this.instantClient(teamId).instant.findUnique({
      where: { id: instantId },
      select: {
        id: true,
        position: true,
        songIntro: { select: { songId: true } },
      },
    });

    if (!instant) {
      throw new NotFoundException('Instant not found');
    }
    if (instant.songIntro) {
      throw new BadRequestException(
        'Instant is assigned as a song intro; remove the assignment before deleting it',
      );
    }

    // Ownership is settled above. Positions are one sequence across teams, so closing the gap is not scoped.
    const positionShiftOffset = 1_000_000;

    await this.prisma.$transaction(async (tx) => {
      await tx.instant.delete({
        where: { id: instant.id },
      });
      await deleteMediaAsset(tx, MediaAssetKind.AUDIO_CLIP, instant.id);

      // Move trailing rows far away first, then shift them down to close the gap.
      // This avoids transient uniqueness collisions on Instant.position.
      await tx.instant.updateMany({
        where: { position: { gt: instant.position } },
        data: { position: { increment: positionShiftOffset } },
      });

      await tx.instant.updateMany({
        where: { position: { gt: instant.position + positionShiftOffset } },
        data: { position: { decrement: positionShiftOffset + 1 } },
      });
    });

    return { deletedInstantId: instant.id };
  }

  async playInstant(
    instantId: number,
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    teamId = 0,
  ) {
    const instant = await this.instantClient(teamId).instant.findUnique({
      where: { id: instantId },
    });

    if (!instant) {
      throw new NotFoundException('Instant not found');
    }
    if (!instant.enabled) {
      throw new BadRequestException('Instant is disabled');
    }

    const normalizedProgramId = this.normalizeProgramId(programId);
    const fired = this.recentInstants.get(normalizedProgramId) ?? {
      stoppedAt: null,
      instants: [],
    };
    fired.instants = [
      ...fired.instants.slice(-9),
      {
        id: instant.id,
        audioUrl: instant.audioUrl,
        volume: instant.volume,
        triggeredAt: new Date().toISOString(),
      },
    ];
    this.recentInstants.set(normalizedProgramId, fired);

    this.broadcastUpdate(normalizedProgramId, {
      type: 'instant_play',
      instant: {
        id: instant.id,
        name: instant.name,
        audioUrl: instant.audioUrl,
        volume: instant.volume,
      },
      triggeredAt: new Date().toISOString(),
    });

    await this.forwardInstantToRadio(
      normalizedProgramId,
      instant,
      instant.audioUrl,
      instant.volume,
    );

    return { ok: true };
  }

  async stopAllInstants(programId: string = ProgramService.DEFAULT_PROGRAM_ID) {
    const normalizedProgramId = this.normalizeProgramId(programId);

    this.recentInstants.set(normalizedProgramId, {
      stoppedAt: new Date().toISOString(),
      instants: [],
    });

    this.broadcastUpdate(normalizedProgramId, {
      type: 'instant_stop_all',
      triggeredAt: new Date().toISOString(),
    });

    await this.forwardStopInstantsToRadio(normalizedProgramId);

    return { ok: true };
  }

  broadcastUpdate(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    data: any,
  ) {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const payload = this.withProgramVersionEnvelope(normalizedProgramId, data, {
      bumpVersion: true,
    });

    this.getEventSubject(normalizedProgramId).next(payload);
    this.notifyEventListeners({
      scope: 'program',
      programId: normalizedProgramId,
      data: payload,
    });
    return payload;
  }

  private broadcastGlobalUpdate(data: any) {
    const payload = this.withGlobalVersionEnvelope(data, { bumpVersion: true });
    for (const subject of this.eventSubjects.values()) {
      subject.next(payload);
    }
    this.notifyEventListeners({
      scope: 'global',
      programId: null,
      data: payload,
    });
    return payload;
  }

  addEventListener(
    listener: (event: {
      scope: 'program' | 'global';
      programId: string | null;
      data: any;
    }) => void,
  ): () => void {
    if (!this.eventListeners) {
      this.eventListeners = new Set();
    }
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners?.delete(listener);
    };
  }

  private notifyEventListeners(event: {
    scope: 'program' | 'global';
    programId: string | null;
    data: any;
  }): void {
    if (!this.eventListeners) return;
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // no-op
      }
    }
  }

  private async isRadioCapable(programId: string): Promise<boolean> {
    try {
      const settings = await this.radioService.getRadioSettings(programId);
      const capable = !!(settings && settings.enabled);
      console.log(`[ProgramService] isRadioCapable(${programId}) = ${capable}`);
      return capable;
    } catch {
      console.log(
        `[ProgramService] isRadioCapable(${programId}) = false (error)`,
      );
      return false;
    }
  }

  /** The cut a desk connecting now should still be told of, or null. */
  getRecentPlayoutCut(programId: string): Record<string, unknown> | null {
    const recent = this.recentPlayoutCuts.get(
      this.normalizeProgramId(programId),
    );
    return recent && recent.until > Date.now() ? recent.cut : null;
  }

  private handleEngineEvent(event: SongEngineEvent): void {
    this.outputConfidence?.observe(event);
    const programId = event.programId;
    switch (event.type) {
      case 'playback_update': {
        const playback = {
          token: event.playback.token,
          audioUrl: event.playback.audioUrl,
          title: event.playback.title,
          artist: event.playback.artist,
          coverUrl: event.playback.coverUrl,
          progress: event.playback.progress,
          currentTimeMs: event.playback.positionMs,
          durationMs: event.playback.durationMs,
          isPlaying: event.playback.isPlaying,
          startedAt: event.playback.startedAt,
          updatedAt: event.playback.updatedAt,
          telemetryStale: event.playback.telemetryStale,
          introStatus: event.playback.introStatus,
          introFailureReason: event.playback.introFailureReason,
          queueEntryId: event.playback.queueEntryId,
          ...(event.playback.jingle && { jingle: event.playback.jingle }),
          ...(event.playback.jingleNext && {
            jingleNext: event.playback.jingleNext,
          }),
        };
        const normalizedProgramId = this.normalizeProgramId(programId);
        this.programSongPlaybackByProgramId.set(normalizedProgramId, playback);
        this.broadcastUpdate(normalizedProgramId, {
          type: 'song_playback_update',
          programId: normalizedProgramId,
          playback,
        });
        break;
      }
      case 'song_playback_active': {
        const playback = {
          token: event.playback.token,
          audioUrl: event.playback.audioUrl,
          title: event.playback.title,
          artist: event.playback.artist,
          coverUrl: event.playback.coverUrl,
          progress: event.playback.progress,
          currentTimeMs: event.playback.positionMs,
          durationMs: event.playback.durationMs,
          isPlaying: event.playback.isPlaying,
          startedAt: event.playback.startedAt,
          updatedAt: event.playback.updatedAt,
          telemetryStale: event.playback.telemetryStale,
          introStatus: event.playback.introStatus,
          introFailureReason: event.playback.introFailureReason,
          queueEntryId: event.playback.queueEntryId,
          ...(event.playback.jingle && { jingle: event.playback.jingle }),
          ...(event.playback.jingleNext && {
            jingleNext: event.playback.jingleNext,
          }),
        };
        const normalizedProgramId = this.normalizeProgramId(programId);
        this.programSongPlaybackByProgramId.set(normalizedProgramId, playback);
        this.broadcastUpdate(normalizedProgramId, {
          type: 'song_playback_update',
          programId: normalizedProgramId,
          playback,
        });
        break;
      }
      case 'song_off_air': {
        const normalizedProgramId = this.normalizeProgramId(programId);
        const previous =
          this.programSongPlaybackByProgramId.get(normalizedProgramId);
        const playback = {
          token: previous?.token ?? '',
          audioUrl: previous?.audioUrl ?? '',
          title: previous?.title,
          artist: previous?.artist,
          coverUrl: previous?.coverUrl,
          progress: previous?.progress ?? 0,
          currentTimeMs: previous?.currentTimeMs ?? 0,
          durationMs: previous?.durationMs ?? null,
          isPlaying: false,
          startedAt: previous?.startedAt,
          updatedAt: event.triggeredAt,
          telemetryStale: false,
          introStatus: previous?.introStatus ?? 'none',
          introFailureReason: previous?.introFailureReason ?? null,
          queueEntryId: previous?.queueEntryId ?? null,
        };
        this.programSongPlaybackByProgramId.set(normalizedProgramId, playback);
        this.broadcastUpdate(normalizedProgramId, {
          type: 'song_off_air',
          programId: normalizedProgramId,
          triggeredAt: event.triggeredAt,
          playback,
        });
        void this.emptyEndedSongSlot(
          normalizedProgramId,
          previous?.audioUrl ?? '',
        ).catch((error) =>
          console.error(
            `[Program] ended song slot not emptied on ${normalizedProgramId}: ${String(error)}`,
          ),
        );
        break;
      }
      case 'jingle_command': {
        // No song is active under a commanded jingle: the console is told what is on without being told a song plays.
        const normalizedProgramId = this.normalizeProgramId(programId);
        const playback = {
          token: '',
          audioUrl: '',
          progress: 0,
          currentTimeMs: 0,
          durationMs: null,
          isPlaying: false,
          updatedAt: event.at,
          ...(event.name !== null && { jingle: { name: event.name } }),
        };
        this.programSongPlaybackByProgramId.set(normalizedProgramId, playback);
        this.broadcastUpdate(normalizedProgramId, {
          type: 'song_playback_update',
          programId: normalizedProgramId,
          playback,
        });
        break;
      }
      case 'song_queue_update': {
        const normalizedProgramId = this.normalizeProgramId(programId);
        this.broadcastUpdate(normalizedProgramId, {
          type: 'song_queue_update',
          programId: normalizedProgramId,
          songQueue: event.songQueue,
          // The engine writes the stored mode as well as the cursor (a Stop leaves it manual), so the sequence it
          // sends carries its version, or the console's next save would be refused as stale.
          ...(event.songSequence !== undefined
            ? {
                songSequence: event.songSequence,
                sequenceVersion: programSongSequenceVersion(event.songSequence),
              }
            : {}),
        });
        break;
      }
      case 'playout_restart_cut': {
        // For the operator's view: which song the restart cut, and where.
        const normalizedProgramId = this.normalizeProgramId(programId);
        const cut = { ...event, programId: normalizedProgramId };
        // Kept for a desk that connects after it: after a restart of the backend too, none is connected yet.
        this.recentPlayoutCuts.set(normalizedProgramId, {
          cut,
          until: Date.now() + PLAYOUT_CUT_NOTICE_MS,
        });
        this.broadcastUpdate(normalizedProgramId, cut);
        break;
      }
      case 'song_request_failed': {
        // A song Palazzo could not load (#175), for the operator's view.
        const normalizedProgramId = this.normalizeProgramId(programId);
        this.broadcastUpdate(normalizedProgramId, {
          ...event,
          programId: normalizedProgramId,
        });
        break;
      }
      case 'radio_leg_status': {
        const normalizedProgramId = this.normalizeProgramId(programId);
        this.broadcastUpdate(normalizedProgramId, {
          type: 'radio_leg_status',
          programId: normalizedProgramId,
          status: event.status,
        });
        break;
      }
      case 'audio_levels': {
        const normalizedProgramId = this.normalizeProgramId(programId);
        const songVu = Math.max(
          event.levels.song.rms,
          event.levels.intro?.rms ?? 0,
        );
        const songPeak = Math.max(
          event.levels.song.peak,
          event.levels.intro?.peak ?? 0,
        );
        const levels: ProgramAudioMeterLevels = {
          song: { vu: songVu, peak: songPeak, peakHold: songPeak },
          instants: {
            vu: event.levels.instant.rms,
            peak: event.levels.instant.peak,
            peakHold: event.levels.instant.peak,
          },
          sceneInstant: { vu: 0, peak: 0, peakHold: 0 },
          stream: { vu: 0, peak: 0, peakHold: 0 },
          main: {
            vu: event.levels.output.rms,
            peak: event.levels.output.peak,
            peakHold: event.levels.output.peak,
          },
          updatedAt: event.sampledAt,
        };
        this.programAudioMeterByProgramId.set(normalizedProgramId, levels);
        this.broadcastUpdate(normalizedProgramId, {
          type: 'palazzo_audio_levels',
          programId: normalizedProgramId,
          levels: event.levels,
          sampledAt: event.sampledAt,
        });
        this.broadcastUpdate(normalizedProgramId, {
          type: 'audio_meter_update',
          programId: normalizedProgramId,
          levels,
        });
        break;
      }
    }
  }

  private async forwardInstantToRadio(
    programId: string,
    instant: { assetId: string | null; updatedAt: Date },
    audioUrl: string,
    volume: number,
  ): Promise<void> {
    if (!(await this.isRadioCapable(programId))) return;
    await this.radioService.playInstant(
      programId,
      audioUrl,
      volume,
      undefined,
      instant,
    );
  }

  private async forwardStopInstantsToRadio(programId: string): Promise<void> {
    if (!(await this.isRadioCapable(programId))) return;
    await this.radioService.stopAllInstants(programId);
  }

  private async forwardSongToRadio(
    programId: string,
    audioUrl: string,
  ): Promise<void> {
    if (!(await this.isRadioCapable(programId))) return;
    const result = await this.radioService.playSong(programId, audioUrl);
    if (!result.ok) {
      throw new BadGatewayException('Palazzo rejected the song command');
    }
  }

  private async forwardStopSongToRadio(programId: string): Promise<void> {
    if (!(await this.isRadioCapable(programId))) {
      console.log(
        `[ProgramService] forwardStopSongToRadio skipped — radio not capable for ${programId}`,
      );
      return;
    }
    console.log(
      `[ProgramService] forwardStopSongToRadio → calling radioService.stopSong for ${programId}`,
    );
    // The newest playback the engine knows, so the stop is not a no-op right after a command (gaulatti/palazzo#84).
    await this.radioService.stopSong(
      programId,
      this.songExecutionEngine.activeSongPlaybackId(programId) ?? undefined,
    );
  }

  /**
   * A program's event stream. `public` is the renderer's: projected to its template's contract when it registered
   * one. `control` is the signed-in console's: the whole state and every signal, never projected, with a heartbeat.
   */
  getEventStream(
    programId: string = ProgramService.DEFAULT_PROGRAM_ID,
    audience: 'public' | 'control' = 'public',
  ): Observable<{ data: string }> {
    const normalizedProgramId = this.normalizeProgramId(programId);
    const subject = this.getEventSubject(normalizedProgramId);

    return new Observable<{ data: string }>((subscriber) => {
      let snapshotDelivered = false;
      let closed = false;
      let templateManifest: ProgramTemplateManifest | null = null;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      const pendingEvents: unknown[] = [];
      const serialize = (data: unknown) => ({ data: JSON.stringify(data) });
      // The latest broadcast settings this v2 stream has seen, carried on its
      // state-bearing signals too (gaulatti/alcantara#177), with the playing
      // track confirmed at the time of sending (gaulatti/alcantara#178).
      let broadcastSettings: Record<string, unknown> | null = null;
      const withLiveState = (data: unknown): unknown => {
        if (templateManifest?.contractVersion !== 2 || !isObjectRecord(data)) {
          return data;
        }
        if (data.type === 'broadcast_settings_update') {
          broadcastSettings = isActiveTimeOverride(data.settings)
            ? data.settings
            : null;
          return data;
        }
        if (!isObjectRecord(data.state)) return data;
        const state = this.withTemplatePlayingTrack(
          broadcastSettings ? { ...data.state, broadcastSettings } : data.state,
          templateManifest,
          normalizedProgramId,
        );
        return { ...data, state };
      };
      const sendEvent = (data: unknown) => {
        const projected = templateManifest
          ? projectProgramTemplateSignal(withLiveState(data), templateManifest)
          : audience === 'public'
            ? projectPublicProgramSignal(data)
            : data;
        if (projected) subscriber.next(serialize(projected));
      };

      this.metrics?.recordProgramSseConnection(1);
      const closingSubscription = this.closing$.subscribe(() =>
        subscriber.complete(),
      );
      const liveSubscription = subject.subscribe({
        next: (data) => {
          if (snapshotDelivered) {
            sendEvent(data);
            return;
          }
          pendingEvents.push(data);
        },
        error: (error) => subscriber.error(error),
      });

      void this.getState(normalizedProgramId)
        .then(async (state) => {
          if (closed) return;
          const manifest =
            audience === 'control'
              ? null
              : readProgramTemplateManifest(state.templateManifest);
          const templateState = manifest
            ? this.withTemplatePlayingTrack(
                await this.withTemplateBroadcastSettings(
                  state as unknown as Record<string, unknown>,
                  manifest,
                ),
                manifest,
                normalizedProgramId,
              )
            : null;
          if (closed) return;
          templateManifest = manifest;
          if (isActiveTimeOverride(templateState?.broadcastSettings)) {
            broadcastSettings = templateState.broadcastSettings;
          }
          const publicState =
            templateManifest && templateState
              ? projectProgramTemplateState(templateState, templateManifest)
              : audience === 'public'
                ? projectPublicProgramState(state)
                : state;
          subscriber.next(
            serialize({
              type: 'program_state_snapshot',
              programId: normalizedProgramId,
              ...(templateManifest
                ? {
                    schemaVersion:
                      programTemplateSchemaVersion(templateManifest),
                  }
                : audience === 'public'
                  ? { contractVersion: PUBLIC_PROGRAM_CONTRACT_VERSION }
                  : {}),
              state: publicState,
              version: state.version,
            }),
          );
          snapshotDelivered = true;
          for (const event of pendingEvents) {
            sendEvent(event);
          }
          pendingEvents.length = 0;
          if (audience === 'public' && !templateManifest) {
            // The public contract's heartbeat (gaulatti/alcantara#25): it carries no version, so a renderer's version
            // watermark never moves on it, and a renderer that does not read it ignores it.
            heartbeatTimer = setInterval(() => {
              sendEvent({
                type: 'heartbeat',
                programId: normalizedProgramId,
                sentAt: new Date().toISOString(),
              });
            }, PROGRAM_SSE_HEARTBEAT_MS);
          } else if (
            audience === 'control' ||
            templateManifest?.control.signals.includes('heartbeat')
          ) {
            heartbeatTimer = setInterval(() => {
              sendEvent({
                type: 'heartbeat',
                programId: normalizedProgramId,
                version: this.getProgramTopicVersion(
                  normalizedProgramId,
                  'state',
                ),
                sentAt: new Date().toISOString(),
              });
            }, PROGRAM_SSE_HEARTBEAT_MS);
          }
          this.metrics?.recordProgramSseSnapshot('success');
        })
        .catch((error: unknown) => {
          if (closed) return;
          this.metrics?.recordProgramSseSnapshot('failure');
          subscriber.error(error);
        });

      return () => {
        closed = true;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        liveSubscription.unsubscribe();
        closingSubscription.unsubscribe();
        this.metrics?.recordProgramSseConnection(-1);
      };
    });
  }
}

/** How often a program's event stream sends a heartbeat, so its consumer can tell a quiet stream from a dead one. */
export const PROGRAM_SSE_HEARTBEAT_MS = 15_000;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Broadcast settings whose time override is switched on. */
function isActiveTimeOverride(
  settings: unknown,
): settings is Record<string, unknown> {
  return isObjectRecord(settings) && settings.timeOverrideEnabled === true;
}

/** Station marks a program can carry (gaulatti/alcantara#335). Each is an optional string. */
const BRANDING_FIELDS = [
  'displayName',
  'callsign',
  'subtitle',
  'logoUrl',
  'hashtag',
  'siteUrl',
  'defaultChyron',
] as const;
type BrandingField = (typeof BRANDING_FIELDS)[number];
type ProgramBrandingMarks = Partial<Record<BrandingField, string | null>>;

const BRANDING_MAX_LENGTH: Record<BrandingField, number> = {
  displayName: 120,
  callsign: 32,
  subtitle: 120,
  logoUrl: 2048,
  hashtag: 64,
  siteUrl: 2048,
  defaultChyron: 240,
};

/**
 * Validates a branding write. Only the known fields are accepted; each is a string up to its
 * length (or null to clear it). `logoUrl` must be an absolute https URL, so a program cannot point
 * an overlay at an arbitrary scheme. An empty string is stored as null.
 */
export function parseBrandingInput(input: unknown): ProgramBrandingMarks {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new BadRequestException('branding must be an object');
  }
  const record = input as Record<string, unknown>;
  const unknown = Object.keys(record).filter(
    (key) => !(BRANDING_FIELDS as readonly string[]).includes(key),
  );
  if (unknown.length > 0) {
    throw new BadRequestException(`unknown branding field: ${unknown[0]}`);
  }
  const marks: ProgramBrandingMarks = {};
  for (const field of BRANDING_FIELDS) {
    if (!(field in record)) continue;
    const value = record[field];
    if (value === null) {
      marks[field] = null;
      continue;
    }
    if (typeof value !== 'string') {
      throw new BadRequestException(`${field} must be a string or null`);
    }
    const trimmed = value.trim();
    if (trimmed.length > BRANDING_MAX_LENGTH[field]) {
      throw new BadRequestException(
        `${field} is longer than ${BRANDING_MAX_LENGTH[field]} characters`,
      );
    }
    if (field === 'logoUrl' && trimmed !== '' && !isHttpsUrl(trimmed)) {
      throw new BadRequestException('logoUrl must be an absolute https URL');
    }
    marks[field] = trimmed === '' ? null : trimmed;
  }
  return marks;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** The public marks of a branding row: never the program's team or any internal column. */
function publicBranding(row: Record<BrandingField, string | null>) {
  return Object.fromEntries(
    BRANDING_FIELDS.map((field) => [field, row[field] ?? null]),
  );
}
