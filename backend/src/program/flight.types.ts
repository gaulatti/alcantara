export type FlightCueKind =
  | 'scene'
  | 'playSong'
  | 'stopSong'
  | 'wait'
  | 'waitForSongEnd'
  | 'waitForGo'
  | 'sceneUpdate'
  | 'instant'
  | 'mixer'
  // A commercial break (gaulatti/alcantara#922): no instantId; its spots are instant cues.
  | 'break';

export interface FlightMixerChange {
  channelId?: 'main' | 'song' | 'instants' | 'sceneInstant' | 'stream';
  volume?: number;
  muted?: boolean;
  solo?: boolean;
}

/**
 * The recipe use a rundown cue belongs to (gaulatti/alcantara#222, contract C1). A cue of one use
 * shares `useId`; its id is `<useId>.<step>` (C2). Cues carry it for grouping only: the resolver and
 * the executor ignore it.
 */
export interface FlightRecipeUse {
  useId: string;
  recipeId: number;
  recipeRevision: number;
  step: string;
  /** A use is built for a song (`songId`) or for an artist alone (`artist`, an announcement). */
  params: { songId?: number; artist?: string; labelId?: string | null };
}

/** A radio-log rule a song broke to be placed, recorded on its row (gaulatti/alcantara#923). */
export type FlightCueBrokenRule = 'artistWindow' | 'artistSeparation';

export interface FlightCue {
  isFiller?: boolean;
  /**
   * A `scene` cue with no `sceneId` that goes back to the scene on air when its recipe use began (the
   * recipe step `backToPrevious`); without a remembered scene, to the staged scene.
   */
  returnToPrevious?: boolean;
  // A rundown cue's recipe use, when it came from a recipe (gaulatti/alcantara#422).
  recipeUse?: FlightRecipeUse;
  id: string;
  kind: FlightCueKind;
  label?: string;
  // Scheduled radio log: elapsed seconds from the log's scheduled hour.
  clockOffsetSeconds?: number;
  // A recorded link for this log position, distinct from a catalog song intro.
  voiceTrackInstantId?: number;
  voiceDuckGain?: number;
  voiceFadeInSeconds?: number;
  voiceFadeOutSeconds?: number;

  // scene / sceneUpdate
  sceneId?: number;

  // scene only
  transitionId?: string;

  // playSong only
  songId?: number;
  // playSong only: the rule relaxed to place this song; absent when every rule held.
  brokenRule?: FlightCueBrokenRule;

  // sceneUpdate only
  metadataPatch?: Record<string, unknown>;

  // wait only
  durationMs?: number;

  // instant only
  instantId?: number;

  // mixer only
  mixerChange?: FlightMixerChange;
}

export interface FlightSequence {
  id: number;
  programStateId: number;
  name: string;
  items: FlightCue[];
  loop: boolean;
  isRunning: boolean;
  activeItemId: string | null;
  scheduledAt: Date | null;
  publishedAt: Date | null;
  revision: number;
  lastStartedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * A rundown cue that was logged as not aired (gaulatti/alcantara#726). `reason` is the as-run row's
 * end reason, such as `engine_unavailable`.
 */
export interface FlightCueOutcome {
  cueId: string;
  state: 'not-aired';
  reason: string | null;
}

export interface FlightRuntimeState {
  sequenceId: number;
  programId: string;
  items: FlightCue[];
  loop: boolean;
  activeIndex: number;
  isRunning: boolean;
  generation: number;
  timer: NodeJS.Timeout | null;
  waitingForSongEnd: boolean;
  startedAt: number;
  cueStartedAt?: number;
  scheduledAtMs: number | null;
  /** A timed-block cue held through an engine outage (#719): its row and the time its grace runs from. */
  engineRetry?: { index: number; dueAt: number };
  /**
   * The rundown shadow (gaulatti/alcantara#123): off once the run left what the resolver models (an operator's Go,
   * a wait for a song end that timed out), and whether that was counted. Songs' durations as the cues played them.
   */
  shadowOff?: boolean;
  shadowUnsupportedNoted?: boolean;
  songDurationsMs?: Map<number, number>;
  /** A song cue ran since the last shadow observation, so the engine may not have confirmed it yet. */
  songCuedSinceShadow?: boolean;
  /** The rundown sent a song in this run, so the engine's song on air is its own to compare. */
  rundownSentSong?: boolean;
}
