import type { ProgramLook } from "../utils/programRow";

export interface Layout {
  id: number;
  name: string;
  componentType: string;
  settings: string;
}

export interface Scene {
  id: number;
  name: string;
  layoutId: number;
  layout: Layout;
  chyronText: string | null;
  metadata: string | null;
  /** The external source a `video-stream` scene shows instead of its URL. */
  externalSourceId?: string | null;
}

export interface ProgramSceneEntry {
  id: number;
  sceneId: number;
  position: number;
  scene: Scene;
}

export interface ProgramMediaGroupEntry {
  id: number;
  mediaGroupId: number;
  position: number;
  mediaGroup: MediaGroup;
}

export interface ProgramState {
  id: number;
  programId: string;
  type?: "tv" | "radio" | "both";
  activeSceneId: number | null;
  activeScene?: Scene | null;
  stagedSceneId?: number | null;
  stagedScene?: Scene | null;
  fadeToBlack: boolean;
  /** The show-wide look: clock options set for every scene. Null or absent: every option is per scene. */
  look?: ProgramLook | null;
  scenes: ProgramSceneEntry[];
  mediaGroups: ProgramMediaGroupEntry[];
}

export type RecordingState =
  | "disabled"
  | "idle"
  | "requested"
  | "active"
  | "finalizing"
  | "complete"
  | "failed";

export interface TapeStatus {
  tape: { enabled: boolean; active: boolean; pipelineHealthy: boolean };
  recording: RecordingStatus;
  commandResult?: {
    action: "start" | "stop";
    status: number;
    result: string;
    duplicate: boolean;
  };
}

/** One recorded part of a program recorded by Croccante (a recording normally has several: one an hour, and one more after a deploy). */
export interface RecordingPart {
  id: string;
  recordingId: string;
  state: "recording" | "finalizing" | "complete" | "partial" | "failed";
  startedAt: string | null;
  endedAt: string | null;
  bytes: number;
  durationSeconds: number;
  sha256: string | null;
  downloadable: boolean;
}

/** One whole recording of a program recorded by Croccante: every part of one taping, downloaded as one file. */
export interface WholeRecording {
  /** The recording's id: what a download names. */
  id: string;
  state: RecordingPart["state"];
  startedAt: string | null;
  endedAt: string | null;
  bytes: number;
  durationSeconds: number;
  /** How many parts the recording has. */
  parts: number;
  /** The joins in the file where the capture did not run on: the picture may jump there. */
  discontinuities: number;
  /** The parts' ids, oldest first. */
  partIds: string[];
  downloadable: boolean;
}

export interface RecordingStatus {
  /** Set for a program on air through Condell orders: Croccante records it. Absent: Alana does. */
  recorder?: "croccante";
  /** The recording wanted now (Croccante only). */
  recordingId?: string | null;
  /** The recorded parts, newest first (Croccante only). */
  recordings?: RecordingPart[];
  /** The whole recordings, newest first. Absent when Croccante does not join the parts yet: the parts are then listed. */
  wholeRecordings?: WholeRecording[];
  enabled: boolean;
  state: RecordingState;
  requestedAt: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  finalizedAt: string | null;
  updatedAt: string | null;
  segmentCount: number;
  bytes: number;
  durationSeconds: number;
  droppedFrames: number;
  errors: number;
  restarts: number;
  finalizationState: "not-requested" | "pending" | "verified" | "failed";
  finalBytes: number;
  error: string | null;
  disk: {
    freeBytes: number;
    usageBytes: number;
    quotaBytes: number;
    minimumFreeBytes: number;
  } | null;
  commandResult?: {
    action: "start" | "stop";
    status: number;
    result: string;
    duplicate: boolean;
  };
}

export interface InstantItem {
  id: number;
  assetId?: string;
  name: string;
  audioUrl: string;
  volume: number;
  enabled: boolean;
  position: number;
  availableForSongIntro?: boolean;
  assignedSongId?: number | null;
}

export interface SongIntroAssignment {
  id: number;
  songId: number;
  instantId: number;
  programId: string;
  instant: InstantItem;
}

export interface InstantPlaybackState {
  startedAtMs: number;
  endsAtMs: number | null;
}

export interface SongCatalogItem {
  id: number;
  assetId?: string;
  artist: string;
  title: string;
  audioUrl: string;
  coverUrl: string | null;
  durationMs: number | null;
  earoneSongId: string | null;
  earoneRank: string | null;
  earoneSpins: string | null;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
  intro?: SongIntroAssignment | null;
}

export interface PaginationMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  catalogTotal: number;
  catalogEnabled: number;
  catalogTotalDurationMs: number;
  catalogKnownDurationCount: number;
}

export interface PaginatedResponse<T> {
  data: T[];
  meta: PaginationMeta;
}

export interface MediaItem {
  id: number;
  assetId?: string;
  name: string;
  imageUrl: string;
}

export interface MediaGroupItem {
  id: number;
  mediaGroupId: number;
  mediaId: number;
  position: number;
  media: MediaItem;
}

export interface MediaGroup {
  id: number;
  name: string;
  description: string | null;
  items: MediaGroupItem[];
}

export interface MediaLabelAsset {
  position: number;
  asset: {
    id: string;
    mediaType: "IMAGE" | "AUDIO" | "VIDEO";
    name: string;
    sourceUrl: string;
  };
}

export interface MediaLabel {
  id: string;
  name: string;
  description: string | null;
  assetCount: number;
  assets: MediaLabelAsset[];
}

export interface BackgroundAudioAsset {
  id: string;
  name: string;
  sourceUrl: string;
  enabled: boolean;
  background: { defaultVolume: number };
  instant: { id: number; volume: number } | null;
}

export interface ProgramAudioBusSettings {
  songSequence: unknown | null;
  sequenceVersion?: string;
  songQueue?: ProgramSongQueueEntry[];
  mixerSettings?: unknown | null;
}

export interface ProgramSongQueueEntry {
  id: string;
  itemId: string;
  enqueuedAt: number;
}

export interface BroadcastSettings {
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
  mixerChannels: MixerChannelSetting[];
}

export interface MixerChannelSetting {
  id: string;
  name: string;
  volume: number;
  muted: boolean;
  solo: boolean;
}

export interface ProgramAudioMeterLevels {
  song: { vu: number; peak: number; peakHold: number };
  instants: { vu: number; peak: number; peakHold: number };
  sceneInstant: { vu: number; peak: number; peakHold: number };
  main: { vu: number; peak: number; peakHold: number };
  updatedAt: string;
}

export interface SceneInstantPlaybackState {
  sceneId: number | null;
  instantId: number | null;
  mediaAssetId: string | null;
  instantName: string;
  isPlaying: boolean;
  updatedAt: string;
}

export interface ProgramSongPlaybackState {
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
  introStatus?: "none" | "pending" | "playing" | "completed" | "degraded";
  introFailureReason?: string | null;
  queueEntryId?: string | null;
  /** A jingle is on the air in front of this song. */
  jingle?: { name: string } | null;
  /** A jingle plays when this song ends. */
  jingleNext?: { name: string } | null;
}

export type ComponentPropsMap = Record<string, any>;
export type SceneAttributeSavePayload = {
  sceneId: number;
  props: ComponentPropsMap;
  signature: string;
  revision: number;
};
export type ProgramUpdateTopic =
  | "state"
  | "audioBus"
  | "audioMeter"
  | "songPlayback"
  | "sceneInstant"
  | "flight";

export type FlightCueKind =
  | "scene"
  | "playSong"
  | "stopSong"
  | "wait"
  | "waitForSongEnd"
  | "waitForGo"
  | "sceneUpdate"
  | "instant"
  | "mixer";

export interface FlightMixerChange {
  channelId?: "main" | "song" | "instants" | "sceneInstant" | "stream";
  volume?: number;
  muted?: boolean;
  solo?: boolean;
}

/** The recipe use a rundown cue belongs to (gaulatti/alcantara#222, contract C1). */
export interface FlightRecipeUse {
  useId: string;
  recipeId: number;
  recipeRevision: number;
  step: string;
  /** A use is for a song (`songId`) or, for an announcement before the song is known, an artist alone (`artist`). */
  params: { songId?: number; artist?: string; labelId?: string | null };
}

export interface FlightCue {
  /** A scene cue with no scene: back to the scene on air when its recipe use began (`backToPrevious`). */
  returnToPrevious?: boolean;
  isFiller?: boolean;
  // The recipe use this cue belongs to, when it came from a recipe (gaulatti/alcantara#422).
  recipeUse?: FlightRecipeUse;
  id: string;
  kind: FlightCueKind;
  clockOffsetSeconds?: number;
  voiceTrackInstantId?: number;
  voiceDuckGain?: number;
  voiceFadeInSeconds?: number;
  voiceFadeOutSeconds?: number;
  label?: string;
  sceneId?: number;
  transitionId?: string;
  songId?: number;
  metadataPatch?: Record<string, unknown>;
  durationMs?: number;
  instantId?: number;
  mixerChange?: FlightMixerChange;
}

export interface FlightSequence {
  id: number;
  name: string;
  items: FlightCue[];
  loop: boolean;
  isRunning: boolean;
  activeItemId: string | null;
  scheduledAt: string | null;
  publishedAt: string | null;
  revision: number;
  lastStartedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Present on a block made from a daypart clock (gaulatti/alcantara#124). */
  daypart?: {
    clockId: number;
    start: string | null;
    outcome: string | null;
  };
  /**
   * The cues the as-run logged as not aired (gaulatti/alcantara#726). Absent from a backend that
   * predates it; the rundown then marks rows by position alone.
   */
  cueOutcomes?: FlightCueOutcome[];
}

export interface FlightCueOutcome {
  cueId: string;
  state: "not-aired";
  reason: string | null;
}

export interface FlightRuntime {
  sequenceId: number;
  activeIndex: number;
  isRunning: boolean;
  waitingForSongEnd: boolean;
  activeItemId: string | null;
  totalItems: number;
  loop: boolean;
}
export type MixerTakeChannelKey =
  | "song"
  | "stream"
  | "instants"
  | "sceneInstant"
  | "main";
export type MixerTakePresetSide = "a" | "b";
export type MixerTakePresetDbMap = Record<
  MixerTakeChannelKey,
  { aDb: number; bDb: number }
>;
export type MixerTakeApplyingMap = Record<MixerTakeChannelKey, boolean>;
export type MixerTakeTimerMap = Record<MixerTakeChannelKey, number | null>;
export type MixerTakeRunIdMap = Record<MixerTakeChannelKey, number>;
