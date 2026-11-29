import { DEPLOY_CANDIDATE_ENV } from '../config/deploy-candidate';
import type { PlayoutLease } from '../playout/playout-lease.service';
import { Logger } from '@nestjs/common';
import {
  COMMAND_RETRY_BASE_MS,
  COMMAND_RETRY_MAX_MS,
  NO_PLAYBACK_BOUND_MS,
  SongExecutionEngine,
  type SongEngineEvent,
} from './song-execution.engine';
import type { RadioService } from './radio.service';
import type { FlightService } from '../program/flight.service';
import type { PrismaService } from '../prisma.service';
import type { NowPlayingPublisherService } from './now-playing-publisher.service';
import type { RadioMetricsService } from './radio-metrics.service';
import type { PalazzoPlaybackState } from './palazzo-contract';

const SONG_A = {
  id: 'song-a',
  kind: 'preset',
  title: 'Song A',
  artist: 'Artist A',
  coverUrl: 'https://example.test/a.jpg',
  audioUrl: 'https://example.test/a.mp3',
  durationMs: 1000,
  songId: 11,
};
const SONG_B = {
  id: 'song-b',
  kind: 'preset',
  title: 'Song B',
  artist: 'Artist B',
  coverUrl: '',
  audioUrl: 'https://example.test/b.mp3',
  durationMs: 2000,
};
const NO_AUDIO = {
  id: 'no-audio',
  kind: 'preset',
  title: 'Silent',
  artist: 'Nobody',
  coverUrl: '',
};

function sequenceOf(items: unknown[], mode = 'autoplay', loop = true) {
  return { mode, loop, intervalMs: 500, items };
}

const AUTO = sequenceOf([SONG_A, SONG_B]);

function idle(sequence = 1): PalazzoPlaybackState {
  return {
    schemaVersion: 1,
    instanceId: 'instance',
    bootId: 'boot',
    sequence,
    availability: 'available',
    status: 'idle',
    liquidsoap: {
      running: true,
      connected: true,
      staleSince: null,
      lastSampleAt: new Date().toISOString(),
    },
    track: null,
    intro: null,
    icecast: { connected: true },
    positionSeconds: 0,
    remainingSeconds: null,
    levels: {
      song: { rms: 0, peak: 0 },
      instant: { rms: 0, peak: 0 },
      output: { rms: 0, peak: 0 },
    },
    live: { onAir: false },
  };
}

function playing(
  requestId: string,
  url: string,
  sequence = 2,
): PalazzoPlaybackState {
  return {
    ...idle(sequence),
    status: 'playing',
    track: {
      playbackRequestId: requestId,
      url,
      title: 'Fictional',
      artist: 'Fictional',
      coverUrl: null,
      startedAt: new Date().toISOString(),
    } as unknown as PalazzoPlaybackState['track'],
    positionSeconds: 30,
    remainingSeconds: 60,
  };
}

type InstantMock = jest.Mock<Promise<unknown>, unknown[]>;
type UpdateArgs = [{ data: Record<string, unknown> }];

function setup(
  persisted: {
    type?: string;
    songSequence?: unknown;
    songQueue?: unknown;
    songRotation?: unknown;
  } | null = {},
) {
  const store: { current: Record<string, unknown> | null } = {
    current: persisted
      ? {
          programId: 'radio-1',
          type: 'radio',
          songSequence: AUTO,
          songQueue: [],
          songRotation: null,
          ...persisted,
        }
      : null,
  };
  const prisma = {
    radioSettings: { findMany: jest.fn().mockResolvedValue([]) },
    songIntro: { findUnique: jest.fn().mockResolvedValue(null) },
    radioBumperPosition: { upsert: jest.fn().mockResolvedValue({}) },
    instant: { findUnique: jest.fn().mockResolvedValue(null) },
    // What the as-run log last saw start; none unless a test says so.
    asRunRecord: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    programState: {
      findUnique: jest
        .fn()
        .mockImplementation(() => Promise.resolve(store.current)),
      update: jest
        .fn<Promise<unknown>, UpdateArgs>()
        .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          store.current = { ...(store.current ?? {}), ...data };
          return Promise.resolve(store.current);
        }),
    },
  };
  const radioService = {
    playSong: jest.fn().mockResolvedValue({ ok: true }),
    playInstant: jest.fn().mockResolvedValue(undefined) as InstantMock,
    getRadioSettings: jest.fn().mockResolvedValue(null),
  };
  const flightService = {
    isClockedLogRunning: jest.fn().mockReturnValue(false),
    handleEngineAvailability: jest.fn(),
    handleSongEnded: jest.fn().mockResolvedValue({ ok: true }),
  };
  const publisher = {
    publishPlayback: jest.fn().mockResolvedValue(undefined),
    publishStopped: jest.fn().mockResolvedValue(undefined),
  };
  const metrics = {
    recordTrackTransition: jest.fn(),
    recordCursorWrite: jest.fn(),
    recordInheritedAdoption: jest.fn(),
    recordIntroTransition: jest.fn(),
    recordSongQueueAction: jest.fn(),
    recordSongQueueDepth: jest.fn(),
    recordHighRotationAction: jest.fn(),
    recordShufflePick: jest.fn(),
    recordHighRotationFavorites: jest.fn(),
    recordAutomaticPrograms: jest.fn(),
    recordEngineResync: jest.fn(),
    recordEngineDegraded: jest.fn(),
  };
  const engine = new SongExecutionEngine(
    radioService as unknown as RadioService,
    flightService as unknown as FlightService,
    prisma as unknown as PrismaService,
    publisher as unknown as NowPlayingPublisherService,
    metrics as unknown as RadioMetricsService,
  );
  const events: SongEngineEvent[] = [];
  engine.setBroadcastHandler((event) => events.push(event));
  let reconciled = true;
  // What Palazzo reports when the engine asks for its state (#230).
  const palazzo: { state: PalazzoPlaybackState | null } = { state: null };
  const currentState = jest.fn(() => Promise.resolve(palazzo.state));
  engine.setPalazzoTelemetry({
    isReconciled: () => reconciled,
    currentState,
  });
  engine.registerRadioProgram('radio-1');
  return {
    engine,
    prisma,
    radioService,
    flightService,
    publisher,
    metrics,
    events,
    store,
    setTelemetryReconciled: (value: boolean) => {
      reconciled = value;
    },
    palazzo,
    currentState,
  };
}

async function flush(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

interface EngineActiveSong {
  playbackRequestId: string;
  queueEntryId: string | null;
  coverUrl: string;
  [key: string]: unknown;
}

interface EngineState {
  sequence: { activeItemId: string | null; items: unknown[] } | null;
  queue: Array<Record<string, unknown>>;
  rotation: { history: Array<Record<string, unknown>> };
  rotationHistoryHealthy: boolean;
  activeSong: EngineActiveSong | null;
  pendingRequestIds: Set<string>;
  endedRequestIds: string[];
  frozen: boolean;
  reconciled: boolean;
  busyWithForeignTrack: boolean;
  transitioning: boolean;
  queueBlocked: boolean;
  songCount: number;
  nextBumperIdx: number;
  noPlaybackSince: number | null;
  commandRetryTimer: ReturnType<typeof setTimeout> | null;
  commandRetries: number;
}

interface EngineInternals {
  states: Map<string, EngineState>;
  claimQueueHead(
    programId: string,
    entryId: string,
    requestId: string,
  ): Promise<boolean>;
  releaseQueueClaim(programId: string, entryId: string): Promise<void>;
  resolveNextPlaylistSong(
    programId: string,
    state: Partial<EngineState>,
  ): unknown;
  setTimer(programId: string, durationMs: number): void;
}

function internals(engine: SongExecutionEngine): EngineInternals {
  return engine as unknown as EngineInternals;
}

function stateOf(engine: SongExecutionEngine, programId = 'radio-1') {
  const state = internals(engine).states.get(programId);
  if (!state) throw new Error(`no engine state for ${programId}`);
  return state;
}

function activeRequestId(engine: SongExecutionEngine, programId = 'radio-1') {
  const song = stateOf(engine, programId).activeSong;
  if (!song) throw new Error('no active song');
  return song.playbackRequestId;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Starts the first automatic song and returns its playback request id. */
async function startAutomatic(
  ctx: ReturnType<typeof setup>,
  sequence: unknown = AUTO,
): Promise<string> {
  ctx.engine.handleSequenceUpdated('radio-1', sequence);
  ctx.engine.handlePalazzoSnapshot('radio-1', idle());
  await flush(60);
  return activeRequestId(ctx.engine);
}

let logSpy: jest.SpyInstance<void, unknown[]>;
let warnSpy: jest.SpyInstance<void, unknown[]>;
let errorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-15T12:00:00.000Z'));
  logSpy = jest
    .spyOn(Logger.prototype, 'log')
    .mockImplementation(() => undefined);
  warnSpy = jest
    .spyOn(Logger.prototype, 'warn')
    .mockImplementation(() => undefined);
  errorSpy = jest
    .spyOn(Logger.prototype, 'error')
    .mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const INTERVAL = 30 * 60 * 1000;
const NODUR = {
  id: 'nodur',
  kind: 'preset',
  title: 'No duration',
  artist: 'Nobody',
  coverUrl: '',
  audioUrl: 'https://example.test/nodur.mp3',
};
const NORMAL = {
  id: 'normal',
  kind: 'preset',
  title: 'Normal',
  artist: 'Artist',
  coverUrl: '',
  audioUrl: 'https://example.test/normal.mp3',
  durationMs: 1000,
};
const FAV_1 = {
  id: 'f1',
  kind: 'preset',
  songId: 1,
  highRotation: true,
  title: 'Favorite 1',
  artist: 'Artist',
  coverUrl: '',
  audioUrl: 'https://example.test/f1.mp3',
  durationMs: 1000,
};
const FAV_2 = {
  ...FAV_1,
  id: 'f2',
  songId: 2,
  title: 'Favorite 2',
  audioUrl: 'https://example.test/f2.mp3',
};

function played(songId: number, ago: number) {
  return {
    requestId: `req-${songId}-${ago}`,
    songKey: `song:${songId}`,
    itemId: `f${songId}`,
    playedAt: Date.now() - ago,
  };
}

function playedUrls(ctx: ReturnType<typeof setup>): string[] {
  return ctx.radioService.playSong.mock.calls.map(
    (call: unknown[]) => call[1] as string,
  );
}

function highRotationActions(ctx: ReturnType<typeof setup>): string[] {
  return ctx.metrics.recordHighRotationAction.mock.calls.map(
    (call: unknown[]) => call[0] as string,
  );
}

async function startWithRotation(
  ctx: ReturnType<typeof setup>,
  sequence: unknown,
  history: Array<Record<string, unknown>>,
  healthy = true,
) {
  ctx.engine.handleSequenceUpdated('radio-1', sequence);
  const state = stateOf(ctx.engine);
  state.rotation = { history };
  state.rotationHistoryHealthy = healthy;
  ctx.engine.handlePalazzoSnapshot('radio-1', idle());
  await flush(60);
}

async function startQueued(
  ctx: ReturnType<typeof setup>,
  queue: Array<Record<string, unknown>> = [
    { id: 'q1', itemId: 'song-a', enqueuedAt: 1 },
    { id: 'q2', itemId: 'song-b', enqueuedAt: 2 },
  ],
  sequence: unknown = AUTO,
) {
  ctx.store.current!.songQueue = queue;
  ctx.engine.handleSequenceUpdated('radio-1', sequence);
  ctx.engine.handleQueueUpdated('radio-1', queue);
  ctx.engine.handlePalazzoSnapshot('radio-1', idle());
  await flush(80);
}

function end(ctx: ReturnType<typeof setup>, requestId: string) {
  ctx.engine.handlePalazzoEvent('radio-1', {
    type: 'track.ended',
    data: { playbackRequestId: requestId },
  });
}

describe('SongExecutionEngine Play Next claims', () => {
  it('claims the queue head, plays it and consumes it on end', async () => {
    const ctx = setup();
    await startQueued(ctx);
    expect(playedUrls(ctx)).toEqual(['https://example.test/a.mp3']);
    expect(ctx.store.current?.songQueue).toEqual([
      expect.objectContaining({ id: 'q1', active: true }),
      { id: 'q2', itemId: 'song-b', enqueuedAt: 2 },
    ]);
    end(ctx, activeRequestId(ctx.engine));
    await flush(80);
    expect(playedUrls(ctx)).toEqual([
      'https://example.test/a.mp3',
      'https://example.test/b.mp3',
    ]);
    expect(ctx.store.current?.songQueue).toEqual([
      expect.objectContaining({ id: 'q2', active: true }),
    ]);
  });

  // #814 review: a Take now that landed while the Play Next claim was being written was cut by the claim's
  // continuation, which commanded the queued song over it.
  it('gives the claim back instead of commanding over a song taken while the claim was being written', async () => {
    const ctx = setup();
    const queue = [{ id: 'q1', itemId: 'song-a', enqueuedAt: 1 }];
    ctx.store.current!.songQueue = queue;
    const write = deferred<unknown>();
    const update = ctx.prisma.programState.update.getMockImplementation()!;
    ctx.prisma.programState.update.mockImplementationOnce(
      (args: { data: Record<string, unknown> }) =>
        write.promise.then(() => update(args)),
    );
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.engine.handleQueueUpdated('radio-1', queue);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    await flush(20);
    ctx.engine.handleManualSong('radio-1', 'https://example.test/taken.mp3');
    write.resolve(undefined);
    await flush(120);
    expect(playedUrls(ctx)).toEqual(['https://example.test/taken.mp3']);
    expect(ctx.engine.getPlaybackState('radio-1')).toMatchObject({
      audioUrl: 'https://example.test/taken.mp3',
    });
    expect(ctx.store.current?.songQueue).toEqual(queue);
    expect(ctx.metrics.recordSongQueueAction).toHaveBeenCalledWith('released');
  });

  // Walk part 5: a Stop that landed while the Play Next claim was being written was overridden by the claim's
  // continuation, which commanded the queued song after the Stop. The Stop wins.
  it('starts nothing and gives the claim back when a Stop lands while the claim is being written', async () => {
    const ctx = setup();
    const queue = [{ id: 'q1', itemId: 'song-a', enqueuedAt: 1 }];
    ctx.store.current!.songQueue = queue;
    const write = deferred<unknown>();
    const update = ctx.prisma.programState.update.getMockImplementation()!;
    ctx.prisma.programState.update.mockImplementationOnce(
      (args: { data: Record<string, unknown> }) =>
        write.promise.then(() => update(args)),
    );
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.engine.handleQueueUpdated('radio-1', queue);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    await flush(20);
    ctx.engine.handleStopSong('radio-1');
    write.resolve(undefined);
    await flush(120);
    expect(playedUrls(ctx)).toEqual([]);
    expect(ctx.engine.getPlaybackState('radio-1')).toBeNull();
    // The entry is given back and stays at the head for the operator's next start.
    expect(ctx.store.current?.songQueue).toEqual(queue);
    expect(ctx.metrics.recordSongQueueAction).toHaveBeenCalledWith('released');
  });

  it('reports the claim result from the persisted queue head', async () => {
    const ctx = setup({
      songQueue: [
        {
          id: 'q1',
          itemId: 'song-a',
          enqueuedAt: 1,
          active: true,
          playbackRequestId: 'req-1',
        },
        { id: 'q2', itemId: 'song-b', enqueuedAt: 2 },
      ],
    });
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    const engine = internals(ctx.engine);
    await expect(engine.claimQueueHead('radio-1', 'q1', 'req-1')).resolves.toBe(
      true,
    );
    await expect(engine.claimQueueHead('radio-1', 'q1', 'other')).resolves.toBe(
      false,
    );
    await expect(engine.claimQueueHead('radio-1', 'q2', 'req-2')).resolves.toBe(
      false,
    );
    ctx.store.current!.songQueue = [];
    await expect(engine.claimQueueHead('radio-1', 'q1', 'req-1')).resolves.toBe(
      false,
    );
    expect(stateOf(ctx.engine).queue).toEqual([]);
  });

  it('releases only the claimed entry and refreshes the queue otherwise', async () => {
    const ctx = setup({
      songQueue: [
        {
          id: 'q1',
          itemId: 'song-a',
          enqueuedAt: 1,
          active: true,
          playbackRequestId: 'req-1',
        },
        { id: 'q2', itemId: 'song-b', enqueuedAt: 2 },
      ],
    });
    const engine = internals(ctx.engine);
    await engine.releaseQueueClaim('radio-1', 'q2');
    expect(ctx.prisma.programState.update).not.toHaveBeenCalled();
    await engine.releaseQueueClaim('radio-1', 'q1');
    expect(ctx.store.current?.songQueue).toEqual([
      { id: 'q1', itemId: 'song-a', enqueuedAt: 1 },
      { id: 'q2', itemId: 'song-b', enqueuedAt: 2 },
    ]);
    expect(ctx.metrics.recordSongQueueAction).toHaveBeenCalledWith('released');
  });

  it('releases the claim when playback is stopped', async () => {
    const ctx = setup();
    await startQueued(ctx);
    ctx.engine.handleStopSong('radio-1');
    expect(stateOf(ctx.engine).transitioning).toBe(true);
    await flush(40);
    expect(stateOf(ctx.engine).transitioning).toBe(false);
    expect(stateOf(ctx.engine).queueBlocked).toBe(false);
    expect(ctx.store.current?.songQueue).toEqual([
      { id: 'q1', itemId: 'song-a', enqueuedAt: 1 },
      { id: 'q2', itemId: 'song-b', enqueuedAt: 2 },
    ]);
  });

  it('blocks the queue without a second stop publication when the release fails', async () => {
    const ctx = setup();
    await startQueued(ctx);
    ctx.prisma.programState.findUnique.mockRejectedValue(new Error('db down'));
    ctx.engine.handleStopSong('radio-1');
    await flush(40);
    expect(stateOf(ctx.engine).queueBlocked).toBe(true);
    expect(stateOf(ctx.engine).transitioning).toBe(false);
    expect(ctx.publisher.publishStopped).toHaveBeenCalledTimes(1);
    expect(ctx.metrics.recordSongQueueAction).toHaveBeenCalledWith(
      'persistence-failed',
    );
  });

  it('falls back to the playlist when the persisted queue no longer has the head', async () => {
    const ctx = setup();
    ctx.store.current!.songQueue = [];
    ctx.engine.handleSequenceUpdated('radio-1', {
      ...AUTO,
      activeItemId: 'song-b',
    });
    ctx.engine.handleQueueUpdated('radio-1', [
      { id: 'q1', itemId: 'song-a', enqueuedAt: 1 },
    ]);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    await flush(80);
    expect(playedUrls(ctx)).toEqual(['https://example.test/b.mp3']);
    expect(stateOf(ctx.engine).queue).toEqual([]);
  });

  it('stops and releases when the claimed item cannot be resolved', async () => {
    const ctx = setup();
    ctx.store.current!.songQueue = [
      { id: 'q1', itemId: 'song-a', enqueuedAt: 1 },
    ];
    ctx.prisma.programState.update.mockImplementationOnce(
      ({ data }: { data: Record<string, unknown> }) => {
        ctx.engine.handleSequenceUpdated('radio-1', null);
        ctx.store.current = { ...ctx.store.current, ...data };
        return Promise.resolve(ctx.store.current);
      },
    );
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.engine.handleQueueUpdated('radio-1', ctx.store.current!.songQueue);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    await flush(80);
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
    expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('radio-1');
    expect(stateOf(ctx.engine).queueBlocked).toBe(true);
    expect(ctx.store.current?.songQueue).toEqual([
      { id: 'q1', itemId: 'song-a', enqueuedAt: 1 },
    ]);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Claimed Play Next item could not be resolved'),
    );
  });

  it('does not play after claiming when a clocked log took ownership', async () => {
    const ctx = setup();
    ctx.prisma.programState.update.mockImplementationOnce(
      ({ data }: { data: Record<string, unknown> }) => {
        ctx.flightService.isClockedLogRunning.mockReturnValue(true);
        ctx.store.current = { ...ctx.store.current, ...data };
        return Promise.resolve(ctx.store.current);
      },
    );
    await startQueued(ctx);
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
    expect(ctx.publisher.publishStopped).not.toHaveBeenCalled();
  });

  it('blocks the queue when claiming fails', async () => {
    const ctx = setup();
    ctx.prisma.programState.update.mockRejectedValueOnce(new Error('db down'));
    await startQueued(ctx);
    expect(stateOf(ctx.engine).queueBlocked).toBe(true);
    expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('radio-1');
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
  });
});

describe('SongExecutionEngine playNext guards', () => {
  const playNext = (engine: SongExecutionEngine) =>
    (
      engine as unknown as {
        playNext(programId: string, state: unknown): boolean;
      }
    ).playNext(
      'radio-1',
      (
        engine as unknown as { ensureState(programId: string): unknown }
      ).ensureState('radio-1'),
    );

  it('reports success without commanding while a clocked log owns the program', () => {
    const ctx = setup();
    ctx.flightService.isClockedLogRunning.mockReturnValue(true);
    expect(playNext(ctx.engine)).toBe(true);
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
  });

  it('refuses without a sequence or while the queue is blocked', () => {
    const ctx = setup();
    expect(playNext(ctx.engine)).toBe(false);
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    stateOf(ctx.engine).queueBlocked = true;
    expect(playNext(ctx.engine)).toBe(false);
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
  });

  it('returns no song when the program has no sequence', () => {
    const ctx = setup();
    expect(
      internals(ctx.engine).resolveNextPlaylistSong('radio-1', {
        sequence: null,
      }),
    ).toBeNull();
  });

  it('does not command a playlist item without audio', async () => {
    const ctx = setup();
    await startAutomatic(ctx, sequenceOf([NO_AUDIO])).catch(() => undefined);
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
    expect(ctx.events.map((e) => e.type)).not.toContain('song_playback_active');
  });

  it('defaults a missing song duration to five minutes', async () => {
    const ctx = setup();
    await startAutomatic(ctx, sequenceOf([NODUR]));
    expect(ctx.engine.getPlaybackState('radio-1')?.durationMs).toBe(300000);
  });

  it('stays idle while the telemetry source has not reconciled the program', async () => {
    const ctx = setup();
    ctx.setTelemetryReconciled(false);
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    await flush();
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
  });

  it('stays idle when no telemetry source was registered', async () => {
    const ctx = setup();
    const engine = new SongExecutionEngine(
      ctx.radioService as unknown as RadioService,
      ctx.flightService as unknown as FlightService,
      ctx.prisma as unknown as PrismaService,
      ctx.publisher as unknown as NowPlayingPublisherService,
      ctx.metrics as unknown as RadioMetricsService,
    );
    engine.registerRadioProgram('radio-1');
    engine.handleSequenceUpdated('radio-1', AUTO);
    engine.handlePalazzoSnapshot('radio-1', idle());
    await flush();
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
  });
});

describe('SongExecutionEngine high rotation selection', () => {
  const HR = (
    active: string,
    loop = true,
    items: unknown[] = [NORMAL, FAV_1, FAV_2],
  ) => ({
    ...sequenceOf(items, 'autoplay', loop),
    activeItemId: active,
  });

  it('skips favorites that are cooling down and reports the unmet quota', async () => {
    const ctx = setup();
    await startWithRotation(ctx, HR('f1'), [
      played(1, 1.5 * INTERVAL),
      played(2, 1.5 * INTERVAL),
    ]);
    expect(playedUrls(ctx)).toEqual(['https://example.test/normal.mp3']);
    expect(highRotationActions(ctx)).toEqual([
      'quota-unmet',
      'cooldown-skipped',
      'cooldown-skipped',
    ]);
  });

  it('steps over an eligible favorite that is not due yet', async () => {
    const ctx = setup();
    await startWithRotation(ctx, HR('f1'), [played(2, 10 * 60 * 1000)]);
    expect(playedUrls(ctx)).toEqual(['https://example.test/normal.mp3']);
    expect(highRotationActions(ctx)).toEqual(['cooldown-skipped']);
  });

  it('ignores rotation history while it is unhealthy', async () => {
    const ctx = setup();
    await startWithRotation(ctx, HR('f1'), [], false);
    expect(playedUrls(ctx)).toEqual(['https://example.test/normal.mp3']);
    expect(highRotationActions(ctx)).toEqual([]);
  });

  // GM's rule (walk part 5): a cleared cursor fills only on an explicit switch into Autoplay or Shuffle. An update
  // that keeps the mode leaves it cleared, and nothing plays.
  it('plays nothing when an update that keeps the mode clears the cursor', async () => {
    const ctx = setup();
    const cleared = { ...sequenceOf([NORMAL, SONG_B]), activeItemId: null };
    ctx.engine.handleSequenceUpdated('radio-1', cleared);
    ctx.engine.handleSequenceUpdated('radio-1', cleared);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    await flush(40);
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
  });

  it('plays nothing when a non-looping playlist ends on a cooling favorite', async () => {
    const ctx = setup();
    await startWithRotation(ctx, HR('f2', false, [FAV_1, FAV_2]), [
      played(1, 1.5 * INTERVAL),
      played(2, 1.5 * INTERVAL),
    ]);
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
  });

  it('reports when no legally playable song remains in a looping playlist', async () => {
    const ctx = setup();
    await startWithRotation(ctx, HR('f1', true, [FAV_1, FAV_2]), [
      played(1, 1.5 * INTERVAL),
      played(2, 1.5 * INTERVAL),
    ]);
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('No legally playable playlist song remains'),
    );
  });
});

describe('SongExecutionEngine authoritative track end', () => {
  // gaulatti/alcantara#230: the backend restarted while Palazzo played a track
  // the new engine could not adopt (here an announced song outside the
  // sequence), so it withheld commands. When that track ended, it waited for an
  // idle snapshot that Palazzo only sends on a new SSE connection: the radio
  // played no programmed song for ten hours. The end must end the wait.
  it('resumes the rotation when a foreign track that a restart found on air ends', async () => {
    const ctx = setup();
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.engine.handlePalazzoSnapshot(
      'radio-1',
      playing('inherited-intro-song', 'https://example.test/announced.mp3'),
    );
    await flush(40);
    expect(stateOf(ctx.engine).busyWithForeignTrack).toBe(true);
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();

    // The foreign track ends; the connection stays up, so no snapshot comes by
    // itself. Asked for its state, Palazzo reports idle.
    ctx.palazzo.state = idle(3);
    end(ctx, 'inherited-intro-song');
    await flush(80);

    expect(ctx.currentState).toHaveBeenCalledWith('radio-1');
    expect(ctx.metrics.recordEngineResync).toHaveBeenCalledWith(
      'foreign_ended',
      'resumed',
    );
    expect(playedUrls(ctx)).toEqual(['https://example.test/a.mp3']);
  });

  // 2026-11-21 00:28Z: a deploy restarted the backend mid-song. The track was
  // foreign at boot (no sequence loaded yet) and ended 12 s later. The state
  // read for the foreign end still named the ended track; the engine adopted
  // it, and every watchdog resume after that ignored it as an already-ended
  // song, so the filler held the air for five minutes.
  it('never adopts a track whose end it accepted, even when the state read after the end still names it', async () => {
    const ctx = setup();
    ctx.engine.handlePalazzoSnapshot(
      'radio-1',
      playing('inherited', 'https://example.test/b.mp3'),
    );
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    await flush(40);
    expect(stateOf(ctx.engine).busyWithForeignTrack).toBe(true);
    // The end arrives; Palazzo's state read still names the ended track.
    ctx.palazzo.state = playing('inherited', 'https://example.test/b.mp3', 3);
    end(ctx, 'inherited');
    await flush(80);
    expect(
      (
        ctx.engine.getPlaybackState('radio-1') as {
          playbackRequestId?: string;
        } | null
      )?.playbackRequestId,
    ).not.toBe('inherited');
    expect(playedUrls(ctx)).toHaveLength(1);
  });

  it('drops an ended song held as active and commands one when Palazzo is idle past the watchdog bound', async () => {
    const ctx = setup();
    ctx.engine.handlePalazzoSnapshot(
      'radio-1',
      playing('inherited', 'https://example.test/b.mp3'),
    );
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    await flush(40);
    // Simulates the state before the fix: the ended track was adopted, so the
    // engine holds an active song whose id it has already seen end.
    ctx.palazzo.state = playing('inherited', 'https://example.test/b.mp3', 3);
    end(ctx, 'inherited');
    await flush(80);
    const held = stateOf(ctx.engine);
    held.activeSong = {
      ...(held.activeSong ?? {}),
      playbackRequestId: 'inherited',
      audioUrl: 'https://example.test/b.mp3',
    } as never;
    ctx.radioService.playSong.mockClear();
    // Palazzo idle (no live input) for longer than the bound.
    ctx.palazzo.state = { ...idle(4), live: { onAir: false } };
    await ctx.engine.checkPlayback();
    jest.setSystemTime(Date.now() + 46_000);
    await ctx.engine.checkPlayback();
    await flush(80);
    expect(ctx.metrics.recordEngineResync).toHaveBeenCalledWith(
      'watchdog',
      'resumed',
    );
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
    expect(
      (
        ctx.engine.getPlaybackState('radio-1') as {
          playbackRequestId?: string;
        } | null
      )?.playbackRequestId,
    ).not.toBe('inherited');
  });

  it('ignores an end event without a request id', async () => {
    const ctx = setup();
    await startAutomatic(ctx);
    end(ctx, '');
    expect(ctx.metrics.recordTrackTransition).toHaveBeenLastCalledWith(
      'ignored-mismatch',
    );
    expect(ctx.engine.getPlaybackState('radio-1')).not.toBeNull();
  });

  it('remembers a bounded window of ended request ids', () => {
    const ctx = setup();
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    for (let index = 0; index < 130; index += 1) end(ctx, `id-${index}`);
    expect(stateOf(ctx.engine).endedRequestIds).toHaveLength(128);
    end(ctx, 'id-0');
    expect(ctx.metrics.recordTrackTransition).toHaveBeenLastCalledWith(
      'ignored-no-active',
    );
    end(ctx, 'id-129');
    expect(ctx.metrics.recordTrackTransition).toHaveBeenLastCalledWith(
      'ignored-duplicate',
    );
  });

  it('clears the foreign-track guard when the foreign track ends', () => {
    const ctx = setup();
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    stateOf(ctx.engine).busyWithForeignTrack = true;
    end(ctx, 'foreign');
    expect(stateOf(ctx.engine).busyWithForeignTrack).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Foreign track ended'),
    );
    warnSpy.mockClear();
    end(ctx, 'another');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('keeps the foreign-track guard when another song is active', async () => {
    const ctx = setup();
    await startAutomatic(ctx);
    stateOf(ctx.engine).busyWithForeignTrack = true;
    end(ctx, 'unrelated');
    expect(stateOf(ctx.engine).busyWithForeignTrack).toBe(true);
  });

  it('logs a missing sequence and publishes stopped when nothing can follow', async () => {
    const ctx = setup();
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    ctx.engine.handleManualSong('radio-1', 'https://example.test/m.mp3');
    end(ctx, activeRequestId(ctx.engine));
    await flush(40);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'source=playlist mode=none loop=false cursor=none successor=false',
      ),
    );
    expect(ctx.flightService.handleSongEnded).toHaveBeenCalledWith('radio-1');
    expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('radio-1');
    expect(ctx.events.map((e) => e.type)).toContain('song_off_air');
  });

  it('describes the queue source and cursor of a queue-driven end', async () => {
    const ctx = setup();
    await startQueued(ctx, [{ id: 'q1', itemId: 'song-a', enqueuedAt: 1 }]);
    end(ctx, activeRequestId(ctx.engine));
    await flush(80);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'source=queue mode=autoplay loop=true cursor=song-a successor=true',
      ),
    );
    expect(playedUrls(ctx)).toEqual([
      'https://example.test/a.mp3',
      'https://example.test/a.mp3',
    ]);
  });

  it('does not continue a manual-mode playlist after a song ends', async () => {
    const ctx = setup();
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    ctx.engine.handleSequenceUpdated('radio-1', sequenceOf([SONG_A], 'manual'));
    ctx.engine.handleManualSong('radio-1', SONG_A.audioUrl);
    end(ctx, activeRequestId(ctx.engine));
    await flush(40);
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
    expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('radio-1');
  });

  it('stops safely when the successor cannot be resolved', async () => {
    const ctx = setup();
    const requestId = await startAutomatic(ctx, sequenceOf([SONG_A, NO_AUDIO]));
    end(ctx, requestId);
    await flush(40);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Successor could not be resolved'),
    );
    expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('radio-1');
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
  });

  describe('while the bumper settings load', () => {
    async function endWithPendingSettings() {
      const ctx = setup();
      const requestId = await startAutomatic(ctx);
      const settings = deferred<unknown>();
      ctx.radioService.getRadioSettings.mockReturnValueOnce(settings.promise);
      end(ctx, requestId);
      await flush();
      return { ctx, settings };
    }

    it('does not publish stopped when the program froze meanwhile', async () => {
      const { ctx, settings } = await endWithPendingSettings();
      ctx.engine.handlePalazzoStatus('radio-1', {
        programId: 'radio-1',
        connection: 'unavailable',
      } as never);
      settings.resolve(null);
      await flush(40);
      expect(ctx.publisher.publishStopped).not.toHaveBeenCalled();
      expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
    });

    it('does not publish stopped when another song became active', async () => {
      const { ctx, settings } = await endWithPendingSettings();
      ctx.engine.handleManualSong('radio-1', 'https://example.test/m.mp3');
      settings.resolve(null);
      await flush(40);
      expect(ctx.publisher.publishStopped).not.toHaveBeenCalled();
      expect(ctx.engine.getPlaybackState('radio-1')?.audioUrl).toBe(
        'https://example.test/m.mp3',
      );
    });

    it('persists the playlist cursor for a queue that arrived meanwhile and claims it', async () => {
      const { ctx, settings } = await endWithPendingSettings();
      ctx.store.current!.songQueue = [
        { id: 'q1', itemId: 'song-b', enqueuedAt: 1 },
      ];
      ctx.engine.handleQueueUpdated('radio-1', ctx.store.current!.songQueue);
      ctx.prisma.programState.update.mockClear();
      settings.resolve(null);
      await flush(80);
      expect(
        ctx.prisma.programState.update.mock.calls[0][0].data,
      ).toHaveProperty('songSequence');
      expect(playedUrls(ctx)).toEqual([
        'https://example.test/a.mp3',
        'https://example.test/b.mp3',
      ]);
    });

    it('blocks the queue when that late cursor persistence fails', async () => {
      const { ctx, settings } = await endWithPendingSettings();
      ctx.engine.handleQueueUpdated('radio-1', [
        { id: 'q1', itemId: 'song-b', enqueuedAt: 1 },
      ]);
      ctx.prisma.programState.update.mockRejectedValueOnce(
        new Error('db down'),
      );
      settings.resolve(null);
      await flush(80);
      expect(stateOf(ctx.engine).queueBlocked).toBe(true);
      expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('radio-1');
      expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
    });

    // A queued head that cannot be resolved goes through its claim ("stops and releases when the claimed item cannot
    // be resolved"), and one already claimed under an ID sent before is dropped ("Play Next after Take now"); what is
    // left for this branch is a queue that cannot be played at all.
    it('stops without falling through when the queue cannot be played', async () => {
      const ctx = setup();
      await startQueued(ctx);
      const settings = deferred<unknown>();
      ctx.radioService.getRadioSettings.mockReturnValueOnce(settings.promise);
      // A Play Next song ends (no cursor write follows it), and the queue is blocked while the bumper settings load.
      end(ctx, activeRequestId(ctx.engine));
      await flush(80);
      stateOf(ctx.engine).queueBlocked = true;
      settings.resolve(null);
      await flush(80);
      expect(stateOf(ctx.engine).queueBlocked).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Queued playlist item could not be resolved'),
      );
      expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('radio-1');
      expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
    });
  });
});

describe('SongExecutionEngine bumpers', () => {
  const bumperSettings = (overrides: Record<string, unknown> = {}) => ({
    bumperEnabled: true,
    bumperInterval: 1,
    bumperInstantIds: [10, 11],
    bumperMode: 'sequential',
    ...overrides,
  });

  async function endFirstSong(ctx: ReturnType<typeof setup>) {
    const requestId = await startAutomatic(ctx);
    end(ctx, requestId);
    await flush(40);
  }

  it.each([
    ['no settings', null],
    ['disabled bumpers', bumperSettings({ bumperEnabled: false })],
    ['zero interval', bumperSettings({ bumperInterval: 0 })],
    ['no instants', bumperSettings({ bumperInstantIds: [] })],
    ['an interval that has not elapsed', bumperSettings({ bumperInterval: 2 })],
  ])('plays no bumper for %s', async (_name, settings) => {
    const ctx = setup();
    ctx.radioService.getRadioSettings.mockResolvedValue(settings);
    await endFirstSong(ctx);
    expect(ctx.radioService.playInstant).not.toHaveBeenCalled();
    expect(ctx.prisma.instant.findUnique).not.toHaveBeenCalled();
    expect(playedUrls(ctx)).toHaveLength(2);
  });

  // Counted in memory alone, every deploy delayed a bumper by a song and started the spots over.
  describe('across a restart', () => {
    const SETTINGS = bumperSettings({ bumperInterval: 2 });

    function bumpered() {
      const ctx = setup();
      ctx.radioService.getRadioSettings.mockResolvedValue(SETTINGS);
      ctx.prisma.instant.findUnique.mockImplementation(
        ({ where }: { where: { id: number } }) =>
          Promise.resolve({
            name: `i${where.id}`,
            audioUrl: `https://example.test/${where.id}.mp3`,
          }),
      );
      ctx.prisma.programState.findUnique.mockImplementation(() =>
        Promise.resolve({ ...ctx.store.current, id: 7 }),
      );
      return ctx;
    }

    /** A process booting with this row stored, then one song to its end. */
    async function bootAndEndOneSong(
      bumperPosition: unknown,
      setting: Record<string, unknown> = {},
    ) {
      const ctx = bumpered();
      ctx.prisma.radioSettings.findMany.mockResolvedValue([
        {
          palazzoUrl: 'http://palazzo',
          bumperInterval: 2,
          bumperInstantIds: [10, 11],
          ...setting,
          programState: {
            programId: 'radio-1',
            type: 'radio',
            songSequence: AUTO,
            songQueue: [],
            songRotation: null,
            bumperPosition,
          },
        },
      ]);
      await ctx.engine.onModuleInit();
      ctx.engine.handlePalazzoSnapshot('radio-1', idle());
      await flush(60);
      end(ctx, activeRequestId(ctx.engine));
      await flush(60);
      const spots = ctx.radioService.playInstant.mock.calls.map(
        (call) => call[1],
      );
      ctx.engine.onModuleDestroy();
      return spots;
    }

    it('keeps the count and the next spot, so the bumper falls where it would have', async () => {
      const first = bumpered();
      end(first, await startAutomatic(first));
      await flush(60);
      expect(first.radioService.playInstant).not.toHaveBeenCalled();
      const stored = {
        songCount: 1,
        nextBumperIdx: 0,
        interval: 2,
        instantIds: [10, 11],
      };
      expect(first.prisma.radioBumperPosition.upsert).toHaveBeenCalledWith({
        where: { programStateId: 7 },
        create: { programStateId: 7, ...stored },
        update: stored,
      });
      first.engine.onModuleDestroy();

      expect(await bootAndEndOneSong(stored)).toEqual([
        'https://example.test/10.mp3',
      ]);
      expect(
        await bootAndEndOneSong({ ...stored, songCount: 3, nextBumperIdx: 1 }),
      ).toEqual(['https://example.test/11.mp3']);
    });

    it('starts the count at zero with nothing stored, or a position of another interval or other instants', async () => {
      const stored = {
        songCount: 1,
        nextBumperIdx: 1,
        interval: 2,
        instantIds: [10, 11],
      };
      expect(await bootAndEndOneSong(null)).toEqual([]);
      expect(await bootAndEndOneSong(undefined)).toEqual([]);
      expect(await bootAndEndOneSong(stored, { bumperInterval: 3 })).toEqual(
        [],
      );
      expect(
        await bootAndEndOneSong(stored, { bumperInstantIds: [11, 10] }),
      ).toEqual([]);
    });

    it('plays on when the position cannot be stored', async () => {
      const ctx = bumpered();
      ctx.prisma.radioBumperPosition.upsert.mockRejectedValue(
        new Error('disk full'),
      );
      end(ctx, await startAutomatic(ctx));
      await flush(60);
      expect(playedUrls(ctx)).toHaveLength(2);
      expect(ctx.metrics.recordEngineDegraded).toHaveBeenCalledWith(
        'bumper_position',
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Bumper position not stored on radio-1'),
      );
      // A program deleted meanwhile has no row to store against.
      ctx.prisma.programState.findUnique.mockResolvedValue(null);
      ctx.prisma.radioBumperPosition.upsert.mockClear();
      end(ctx, activeRequestId(ctx.engine));
      await flush(60);
      expect(ctx.prisma.radioBumperPosition.upsert).not.toHaveBeenCalled();
    });
  });

  it('plays a random bumper and waits before the next song', async () => {
    const ctx = setup();
    jest.spyOn(Math, 'random').mockReturnValue(0.99);
    ctx.radioService.getRadioSettings.mockResolvedValue(
      bumperSettings({ bumperMode: 'random' }),
    );
    ctx.prisma.instant.findUnique.mockResolvedValue({
      name: 'Jingle',
      audioUrl: 'https://example.test/jingle.mp3',
    });
    await endFirstSong(ctx);
    expect(ctx.prisma.instant.findUnique).toHaveBeenCalledWith({
      where: { id: 11 },
    });
    expect(ctx.radioService.playInstant).toHaveBeenCalledWith(
      'radio-1',
      'https://example.test/jingle.mp3',
      undefined,
      expect.any(String),
    );
    expect(stateOf(ctx.engine).nextBumperIdx).toBe(0);
    expect(playedUrls(ctx)).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(8000);
    await flush(40);
    expect(playedUrls(ctx)).toHaveLength(2);
  });

  it('rotates sequentially through the configured instants', async () => {
    const ctx = setup();
    ctx.radioService.getRadioSettings.mockResolvedValue(bumperSettings());
    ctx.prisma.instant.findUnique.mockImplementation(
      ({ where }: { where: { id: number } }) =>
        Promise.resolve({
          name: `i${where.id}`,
          audioUrl: `https://example.test/${where.id}.mp3`,
        }),
    );
    await endFirstSong(ctx);
    await jest.advanceTimersByTimeAsync(8000);
    await flush(40);
    end(ctx, activeRequestId(ctx.engine));
    await flush(40);
    await jest.advanceTimersByTimeAsync(8000);
    expect(
      ctx.prisma.instant.findUnique.mock.calls.map(
        ([arg]: [{ where: { id: number } }]) => arg.where.id,
      ),
    ).toEqual([10, 11]);
  });

  it.each([
    ['a missing instant', null],
    ['an instant without audio', { name: 'Silent', audioUrl: '' }],
  ])('skips the bumper for %s', async (_name, instant) => {
    const ctx = setup();
    ctx.radioService.getRadioSettings.mockResolvedValue(bumperSettings());
    ctx.prisma.instant.findUnique.mockResolvedValue(instant);
    await endFirstSong(ctx);
    expect(ctx.radioService.playInstant).not.toHaveBeenCalled();
    expect(playedUrls(ctx)).toHaveLength(2);
  });

  it('swallows bumper errors and continues with the playlist', async () => {
    const ctx = setup();
    ctx.radioService.getRadioSettings.mockRejectedValue(
      new Error('no settings'),
    );
    await endFirstSong(ctx);
    expect(playedUrls(ctx)).toHaveLength(2);
  });

  it('plays no bumper when the program state vanished while loading settings', async () => {
    const ctx = setup();
    const requestId = await startAutomatic(ctx);
    const settings = deferred<unknown>();
    ctx.radioService.getRadioSettings.mockReturnValueOnce(settings.promise);
    end(ctx, requestId);
    await flush();
    internals(ctx.engine).states.delete('radio-1');
    settings.resolve(bumperSettings());
    await flush(40);
    expect(ctx.radioService.playInstant).not.toHaveBeenCalled();
  });
});

describe('SongExecutionEngine TV-only duration timer', () => {
  it('advances the playlist from the estimated duration', async () => {
    const ctx = setup();
    ctx.engine.handleSequenceUpdated('tv-1', AUTO);
    await flush();
    expect(playedUrls(ctx)).toEqual(['https://example.test/a.mp3']);
    await jest.advanceTimersByTimeAsync(1000);
    await flush(40);
    expect(ctx.flightService.handleSongEnded).toHaveBeenCalledWith('tv-1');
    expect(playedUrls(ctx)).toEqual([
      'https://example.test/a.mp3',
      'https://example.test/b.mp3',
    ]);
  });

  it('publishes stopped when a manual TV song ends without a sequence', async () => {
    const ctx = setup();
    ctx.engine.handleManualSong(
      'tv-1',
      'https://example.test/m.mp3',
      'T',
      'A',
      500,
    );
    await jest.advanceTimersByTimeAsync(500);
    await flush(40);
    expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('tv-1');
  });

  it('does not advance a manual-mode TV sequence', async () => {
    const ctx = setup();
    ctx.engine.handleSequenceUpdated('tv-1', sequenceOf([SONG_A], 'manual'));
    ctx.engine.handleManualSong('tv-1', SONG_A.audioUrl, 'T', 'A', 500);
    await jest.advanceTimersByTimeAsync(500);
    await flush(40);
    expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('tv-1');
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
  });

  describe('while the bumper settings load', () => {
    async function endWithPendingSettings(sequence: unknown) {
      const ctx = setup();
      ctx.engine.handleSequenceUpdated('tv-1', sequence);
      await flush();
      const settings = deferred<unknown>();
      ctx.radioService.getRadioSettings.mockReturnValueOnce(settings.promise);
      jest.advanceTimersByTime(1000);
      await flush();
      return { ctx, settings };
    }

    it('keeps a song that became active', async () => {
      const { ctx, settings } = await endWithPendingSettings(AUTO);
      ctx.engine.handleManualSong('tv-1', 'https://example.test/m.mp3');
      settings.resolve(null);
      await flush(40);
      expect(ctx.publisher.publishStopped).not.toHaveBeenCalled();
    });

    it('stops when the sequence stopped being automatic', async () => {
      const { ctx, settings } = await endWithPendingSettings(AUTO);
      ctx.engine.handleSequenceUpdated('tv-1', sequenceOf([SONG_A], 'manual'));
      settings.resolve(null);
      await flush(40);
      expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('tv-1');
    });

    it('stops when the sequence was removed', async () => {
      const { ctx, settings } = await endWithPendingSettings(AUTO);
      ctx.engine.handleSequenceUpdated('tv-1', null);
      settings.resolve(null);
      await flush(40);
      expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('tv-1');
    });

    it('stops when the next song cannot be started', async () => {
      const { ctx, settings } = await endWithPendingSettings(AUTO);
      ctx.flightService.isClockedLogRunning.mockReturnValue(true);
      settings.resolve(null);
      await flush(40);
      expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('tv-1');
      expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
    });
  });
});

describe('SongExecutionEngine playback reporting', () => {
  it('interpolates authoritative progress and flags stale radio telemetry', async () => {
    const ctx = setup();
    const requestId = await startAutomatic(ctx, sequenceOf([NODUR]));
    ctx.engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: requestId },
    });
    jest.advanceTimersByTime(2000);
    expect(ctx.engine.getPlaybackState('radio-1')).toMatchObject({
      positionMs: 2000,
      telemetryStale: false,
      isPlaying: true,
    });
    jest.advanceTimersByTime(14_000);
    expect(ctx.engine.getPlaybackState('radio-1')?.telemetryStale).toBe(true);
  });

  it('never marks a TV program as stale', () => {
    const ctx = setup();
    ctx.engine.handleManualSong('tv-1', 'https://example.test/m.mp3');
    jest.advanceTimersByTime(60_000);
    expect(ctx.engine.getPlaybackState('tv-1')?.telemetryStale).toBe(false);
  });

  it('reports a TV playlist song under the token the output page plays it with', () => {
    const ctx = setup();
    ctx.engine.handleSequenceUpdated('tv-1', sequenceOf([SONG_A], 'manual'));
    ctx.engine.handleManualSong('tv-1', SONG_A.audioUrl, 'T', 'A', 1000);
    const token = `manual:${SONG_A.id}:${SONG_A.audioUrl}`;
    expect(ctx.engine.getPlaybackState('tv-1')?.token).toBe(token);
    jest.advanceTimersByTime(250);
    expect(ctx.events.at(-1)).toMatchObject({
      type: 'playback_update',
      playback: { token },
    });
  });

  it.each([
    ['a radio program', 'radio-1', 'manual'],
    ['an automatic TV playlist', 'tv-1', 'autoplay'],
  ])('keeps its own token for %s', (_, programId, mode) => {
    const ctx = setup();
    ctx.engine.handleSequenceUpdated(programId, sequenceOf([SONG_A], mode));
    ctx.engine.handleManualSong(programId, SONG_A.audioUrl, 'T', 'A', 1000);
    expect(ctx.engine.getPlaybackState(programId)?.token).not.toMatch(
      /^manual:/,
    );
  });

  it('reports playlist metadata for a manual song that is in the playlist', () => {
    const ctx = setup();
    ctx.engine.handleSequenceUpdated('radio-1', FAVORITES_FOR_MANUAL);
    ctx.engine.handleManualSong(
      'radio-1',
      SONG_A.audioUrl,
      'T',
      'A',
      1000,
      '',
      11,
    );
    const song = stateOf(ctx.engine).activeSong as unknown as {
      itemId: string;
      songId: number | null;
      highRotation: boolean;
    };
    expect(song).toMatchObject({
      itemId: 'fav',
      songId: 11,
      highRotation: true,
    });
  });
});

const FAVORITES_FOR_MANUAL = sequenceOf([
  { ...SONG_A, id: 'fav', highRotation: true },
  SONG_B,
]);

// gaulatti/alcantara#230: a watchdog on Palazzo's own report of no playback.
describe('SongExecutionEngine playback watchdog', () => {
  const tick = async (ctx: ReturnType<typeof setup>) => {
    await ctx.engine.checkPlayback();
    await flush(80);
  };

  it('starts the sequence when an empty engine and an idle Palazzo stay that way past the bound', async () => {
    const ctx = setup();
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.palazzo.state = idle(5);
    await tick(ctx);
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS - 1);
    await tick(ctx);
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await tick(ctx);
    expect(playedUrls(ctx)).toEqual(['https://example.test/a.mp3']);
    expect(ctx.metrics.recordEngineResync).toHaveBeenCalledWith(
      'watchdog',
      'resumed',
    );
  });

  it('ends a song the engine still believes in when Palazzo reports no playback, and starts the next', async () => {
    const ctx = setup();
    const first = await startAutomatic(ctx);
    ctx.palazzo.state = idle(9);
    await tick(ctx);
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
    await tick(ctx);
    expect(activeRequestId(ctx.engine)).not.toBe(first);
    expect(playedUrls(ctx)).toEqual([
      'https://example.test/a.mp3',
      'https://example.test/b.mp3',
    ]);
  });

  it('does nothing while Palazzo reports playback, and restarts the bound when it does', async () => {
    const ctx = setup();
    await startAutomatic(ctx);
    ctx.palazzo.state = idle(9);
    await tick(ctx);
    ctx.palazzo.state = playing(
      activeRequestId(ctx.engine),
      'https://example.test/a.mp3',
      10,
    );
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
    await tick(ctx);
    ctx.palazzo.state = idle(11);
    await tick(ctx);
    expect(playedUrls(ctx)).toEqual(['https://example.test/a.mp3']);
  });

  it('never acts in manual mode, while a command is pending, frozen, or with a stale stream', async () => {
    const manual = setup();
    manual.engine.handleSequenceUpdated(
      'radio-1',
      sequenceOf([SONG_A], 'manual'),
    );
    manual.palazzo.state = idle(5);
    await tick(manual);
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
    await tick(manual);
    expect(manual.radioService.playSong).not.toHaveBeenCalled();

    // A command sent after the first idle read restarts the bound.
    const pending = setup();
    await startAutomatic(pending);
    pending.palazzo.state = idle(5);
    await tick(pending);
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS - 1000);
    stateOf(pending.engine).noPlaybackSince = null; // as a new command does
    jest.advanceTimersByTime(1000);
    await tick(pending);
    expect(pending.radioService.playSong).toHaveBeenCalledTimes(1);

    const frozen = setup();
    frozen.engine.handleSequenceUpdated('radio-1', AUTO);
    stateOf(frozen.engine).frozen = true;
    frozen.palazzo.state = idle(5);
    await tick(frozen);
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
    await tick(frozen);
    expect(frozen.radioService.playSong).not.toHaveBeenCalled();

    const stale = setup();
    stale.engine.handleSequenceUpdated('radio-1', AUTO);
    stale.setTelemetryReconciled(false);
    stale.palazzo.state = idle(5);
    await tick(stale);
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
    await tick(stale);
    expect(stale.radioService.playSong).not.toHaveBeenCalled();
    expect(stale.currentState).not.toHaveBeenCalled();
  });

  // GM's two conditions on #230: the bound covers a song still being prepared,
  // and nothing on the air (intro, instant, live input) is read as a stall.
  const stays = async (state: PalazzoPlaybackState) => {
    const ctx = setup();
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.palazzo.state = state;
    await tick(ctx);
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS * 3);
    await tick(ctx);
    return ctx;
  };

  it("sits above Palazzo's 29 s song request limit with margin", () => {
    expect(NO_PLAYBACK_BOUND_MS).toBeGreaterThanOrEqual(29_000 + 15_000);
  });

  it('does not act on a song still being prepared within the request limit', async () => {
    const ctx = setup();
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.palazzo.state = idle(5);
    await tick(ctx);
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
    await tick(ctx);
    // The watchdog sent the first song; Palazzo keeps reporting idle while
    // it loads, up to its 29 s limit. No second command in that time.
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
    await tick(ctx);
    jest.advanceTimersByTime(29_000);
    await tick(ctx);
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
  });

  it('takes no action while an intro, an instant or the live input is on the air', async () => {
    const intro = await stays({
      ...idle(5),
      intro: {
        playbackId: 'intro-1',
        parentPlaybackId: 'parent-1',
        programId: 'radio-1',
        playbackRequestId: 'intro-request-1',
        url: 'https://example.test/intro.mp3',
        startedAt: new Date().toISOString(),
        status: 'playing',
      },
    });
    expect(intro.radioService.playSong).not.toHaveBeenCalled();

    const instant = await stays({
      ...idle(5),
      levels: { ...idle(5).levels, instant: { rms: 0.2, peak: 0.4 } },
    });
    expect(instant.radioService.playSong).not.toHaveBeenCalled();
    const instantPeakOnly = await stays({
      ...idle(5),
      levels: { ...idle(5).levels, instant: { rms: 0, peak: 0.1 } },
    });
    expect(instantPeakOnly.radioService.playSong).not.toHaveBeenCalled();

    const live = await stays({ ...idle(5), live: { onAir: true } });
    expect(live.radioService.playSong).not.toHaveBeenCalled();
    expect(live.metrics.recordEngineResync).not.toHaveBeenCalledWith(
      'watchdog',
      'undecided',
    );
  });

  it('holds when Palazzo cannot rule a live show out or reports itself degraded', async () => {
    const older = { ...idle(5) };
    Reflect.deleteProperty(older, 'live');
    const unknown = await stays(older);
    expect(unknown.radioService.playSong).not.toHaveBeenCalled();
    expect(unknown.metrics.recordEngineResync).toHaveBeenCalledWith(
      'watchdog',
      'undecided',
    );

    const degraded = await stays({ ...idle(5), availability: 'degraded' });
    expect(degraded.radioService.playSong).not.toHaveBeenCalled();
    expect(degraded.metrics.recordEngineResync).toHaveBeenCalledWith(
      'watchdog',
      'undecided',
    );
  });

  it('counts a state it cannot read and acts on nothing', async () => {
    const ctx = setup();
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.palazzo.state = null;
    await tick(ctx);
    ctx.currentState.mockRejectedValueOnce(new Error('unreachable'));
    await tick(ctx);
    expect(ctx.metrics.recordEngineResync).toHaveBeenCalledWith(
      'watchdog',
      'unavailable',
    );
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
  });
});

describe('SongExecutionEngine reads of Palazzo state (#230)', () => {
  const foreignThenEnd = async (ctx: ReturnType<typeof setup>) => {
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.engine.handlePalazzoSnapshot(
      'radio-1',
      playing('announced', 'https://example.test/announced.mp3'),
    );
    await flush(40);
    end(ctx, 'announced');
    await flush(80);
  };

  it('counts a state it cannot read after a foreign end and starts nothing', async () => {
    const ctx = setup();
    ctx.currentState.mockRejectedValueOnce(new Error('unreachable'));
    await foreignThenEnd(ctx);
    expect(ctx.metrics.recordEngineResync).toHaveBeenCalledWith(
      'foreign_ended',
      'unavailable',
    );
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
  });

  it('reconciles from a playing state after a foreign end without starting a song', async () => {
    const ctx = setup();
    ctx.palazzo.state = playing('another', 'https://example.test/other.mp3', 9);
    await foreignThenEnd(ctx);
    expect(ctx.metrics.recordEngineResync).toHaveBeenCalledWith(
      'foreign_ended',
      'playing',
    );
    expect(ctx.radioService.playSong).not.toHaveBeenCalled();
  });

  it('treats a telemetry source that cannot read state as unavailable', async () => {
    const ctx = setup();
    ctx.engine.setPalazzoTelemetry({ isReconciled: () => true });
    await foreignThenEnd(ctx);
    expect(ctx.metrics.recordEngineResync).toHaveBeenCalledWith(
      'foreign_ended',
      'unavailable',
    );
    await ctx.engine.checkPlayback();
    expect(ctx.metrics.recordEngineResync).toHaveBeenCalledWith(
      'watchdog',
      'unavailable',
    );
  });

  it('skips a registered radio program that has no engine state yet', async () => {
    const ctx = setup();
    ctx.engine.registerRadioProgram('radio-2');
    await expect(ctx.engine.checkPlayback()).resolves.toBeUndefined();
    expect(ctx.currentState).not.toHaveBeenCalled();
  });
});

// gaulatti/alcantara#230 acceptance: a backend restarted mid-song, with an intro
// and without, resumes the rotation within the bound whether the song ends
// while the backend is down or while it is starting.
describe('SongExecutionEngine after a restart mid-song', () => {
  const withIntro = (state: PalazzoPlaybackState): PalazzoPlaybackState => ({
    ...state,
    intro: {
      playbackId: 'intro-1',
      status: 'ended',
      url: 'https://example.test/intro.mp3',
    } as unknown as PalazzoPlaybackState['intro'],
  });

  for (const intro of [false, true]) {
    const label = intro ? 'with an intro' : 'without an intro';

    it(`song ended while the backend was down (${label}): the connect snapshot is idle and the next song starts`, async () => {
      const ctx = setup();
      ctx.engine.handleSequenceUpdated('radio-1', AUTO);
      ctx.engine.handlePalazzoSnapshot('radio-1', idle(4));
      await flush(60);
      expect(playedUrls(ctx)).toEqual(['https://example.test/a.mp3']);
    });

    it(`song ends while the backend is starting (${label}): an adopted song advances on its end`, async () => {
      const ctx = setup();
      ctx.engine.handleSequenceUpdated('radio-1', AUTO);
      const snap = playing('inherited', 'https://example.test/a.mp3');
      ctx.engine.handlePalazzoSnapshot(
        'radio-1',
        intro ? withIntro(snap) : snap,
      );
      await flush(40);
      end(ctx, 'inherited');
      await flush(80);
      expect(playedUrls(ctx)).toEqual(['https://example.test/b.mp3']);
    });

    it(`song ends while the backend is starting (${label}): a song it cannot adopt still lets the rotation resume`, async () => {
      const ctx = setup();
      ctx.engine.handleSequenceUpdated('radio-1', AUTO);
      const snap = playing('announced', 'https://example.test/announced.mp3');
      ctx.engine.handlePalazzoSnapshot(
        'radio-1',
        intro ? withIntro(snap) : snap,
      );
      await flush(40);
      ctx.palazzo.state = idle(6);
      end(ctx, 'announced');
      await flush(80);
      expect(playedUrls(ctx)).toEqual(['https://example.test/a.mp3']);
    });

    it(`the end event itself is lost (${label}): the watchdog resumes within the bound`, async () => {
      const ctx = setup();
      ctx.engine.handleSequenceUpdated('radio-1', AUTO);
      const snap = playing('announced', 'https://example.test/announced.mp3');
      ctx.engine.handlePalazzoSnapshot(
        'radio-1',
        intro ? withIntro(snap) : snap,
      );
      await flush(40);
      // No track.ended arrives; Palazzo goes idle and says so when asked.
      ctx.palazzo.state = idle(7);
      await ctx.engine.checkPlayback();
      jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
      await ctx.engine.checkPlayback();
      await flush(80);
      expect(playedUrls(ctx)).toEqual(['https://example.test/a.mp3']);
    });
  }

  // gaulatti/alcantara#849: a restart that outlasts both the playing song and the announced one. The cursor song was
  // on air when the backend went down and has already ended: its start is in the as-run log, and Palazzo is idle.
  const restarted = async (
    sequence: unknown,
    lastStarted: { songId: number | null } | null | Error,
  ) => {
    const ctx = setup();
    ctx.prisma.radioSettings.findMany.mockResolvedValue([
      {
        palazzoUrl: 'http://palazzo:3100',
        programState: {
          programId: 'radio-1',
          type: 'radio',
          songSequence: sequence,
          songQueue: [],
          songRotation: null,
        },
      },
    ]);
    if (lastStarted instanceof Error)
      ctx.prisma.asRunRecord.findFirst.mockRejectedValue(lastStarted);
    else ctx.prisma.asRunRecord.findFirst.mockResolvedValue(lastStarted);
    await ctx.engine.onModuleInit();
    ctx.engine.handlePalazzoSnapshot('radio-1', idle(4));
    await flush(80);
    ctx.engine.onModuleDestroy();
    return ctx;
  };
  const SONGS = sequenceOf([
    { ...SONG_A, songId: 1 },
    { ...SONG_B, songId: 2 },
  ]);

  it('plays the successor after a restart that outlasts the cursor song, never the cursor song again', async () => {
    const ctx = await restarted(
      { ...SONGS, activeItemId: 'song-a' },
      { songId: 1 },
    );
    expect(playedUrls(ctx)).toEqual(['https://example.test/b.mp3']);
    expect(ctx.metrics.recordTrackTransition).toHaveBeenCalledWith(
      'aired-cursor-passed',
    );
  });

  it.each([
    ['another song started last', { songId: 2 }],
    ['nothing has aired', null],
    ['the last start has no song', { songId: null }],
    ['the log cannot be read', new Error('down')],
  ])('still sends the cursor song once when %s', async (_name, lastStarted) => {
    const ctx = await restarted(
      { ...SONGS, activeItemId: 'song-a' },
      lastStarted,
    );
    expect(playedUrls(ctx)).toEqual(['https://example.test/a.mp3']);
  });

  it('passes nothing when the rotation has no cursor', async () => {
    const ctx = await restarted(
      { ...SONGS, activeItemId: null },
      { songId: 1 },
    );
    expect(ctx.metrics.recordTrackTransition).not.toHaveBeenCalledWith(
      'aired-cursor-passed',
    );
  });

  it('ends a rotation that does not loop when the aired cursor song was its last', async () => {
    const ctx = await restarted(
      { ...SONGS, loop: false, activeItemId: 'song-b' },
      { songId: 2 },
    );
    expect(playedUrls(ctx)).toEqual([]);
    expect(ctx.metrics.recordTrackTransition).toHaveBeenCalledWith(
      'rotation-ended',
    );
  });
});

// gaulatti/alcantara#230, 2026-11-20 20:13Z: every Palazzo restart unfroze
// automation before Palazzo could play; the first command failed and nothing
// followed it until a person restarted the backend.
describe('SongExecutionEngine after a failed song command', () => {
  const failFirst = async (failures: number) => {
    const ctx = setup();
    for (let i = 0; i < failures; i++)
      ctx.radioService.playSong.mockResolvedValueOnce({ ok: false });
    ctx.palazzo.state = idle(5);
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    await flush(80);
    return ctx;
  };

  it("resumes from Palazzo's state after the base delay", async () => {
    const ctx = await failFirst(1);
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(COMMAND_RETRY_BASE_MS - 1);
    await flush(60);
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    await flush(80);
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(2);
    expect(ctx.metrics.recordEngineResync).toHaveBeenCalledWith(
      'command_failed',
      'resumed',
    );
  });

  it('backs off while commands keep failing, up to the cap', async () => {
    const ctx = await failFirst(5);
    let expected = 1;
    for (const delay of [2_000, 4_000, 8_000, 16_000, COMMAND_RETRY_MAX_MS]) {
      jest.advanceTimersByTime(delay - 1);
      await flush(60);
      expect(ctx.radioService.playSong).toHaveBeenCalledTimes(expected);
      jest.advanceTimersByTime(1);
      await flush(80);
      expected += 1;
      expect(ctx.radioService.playSong).toHaveBeenCalledTimes(expected);
    }
    // The sixth command (the fifth retry) succeeded; no retry is pending.
    expect(stateOf(ctx.engine).commandRetryTimer).toBeNull();
    expect(stateOf(ctx.engine).activeSong).not.toBeNull();
  });

  it('starts the backoff over once a song is on the air', async () => {
    const ctx = await failFirst(1);
    jest.advanceTimersByTime(COMMAND_RETRY_BASE_MS);
    await flush(80);
    const second = activeRequestId(ctx.engine);
    ctx.engine.handlePalazzoSnapshot(
      'radio-1',
      playing(second, 'https://example.test/b.mp3', 6),
    );
    await flush(40);
    expect(stateOf(ctx.engine).commandRetries).toBe(0);
  });

  it('stands down when something else has taken over, and in manual mode', async () => {
    const taken = await failFirst(1);
    taken.engine.handlePalazzoSnapshot('radio-1', idle(6));
    await flush(80);
    const calls = taken.radioService.playSong.mock.calls.length;
    jest.advanceTimersByTime(COMMAND_RETRY_BASE_MS);
    await flush(80);
    expect(taken.radioService.playSong).toHaveBeenCalledTimes(calls);

    const frozen = await failFirst(1);
    stateOf(frozen.engine).frozen = true;
    jest.advanceTimersByTime(COMMAND_RETRY_BASE_MS);
    await flush(80);
    expect(frozen.radioService.playSong).toHaveBeenCalledTimes(1);

    const stale = await failFirst(1);
    stale.setTelemetryReconciled(false);
    jest.advanceTimersByTime(COMMAND_RETRY_BASE_MS);
    await flush(80);
    expect(stale.radioService.playSong).toHaveBeenCalledTimes(1);

    const manual = setup();
    manual.radioService.playSong.mockResolvedValueOnce({ ok: false });
    manual.engine.handleSequenceUpdated(
      'radio-1',
      sequenceOf([SONG_A, SONG_B], 'manual'),
    );
    manual.engine.handlePalazzoSnapshot('radio-1', idle());
    await manual.engine.checkPlayback();
    await flush(80);
    // Manual mode stands down: the automatic check must not start a song.
    expect(manual.radioService.playSong).not.toHaveBeenCalled();
    jest.advanceTimersByTime(COMMAND_RETRY_MAX_MS);
    await flush(80);
    expect(stateOf(manual.engine).commandRetryTimer).toBeNull();
  });

  it('retries in shuffle too, keeps one retry pending, and needs a sequence', async () => {
    const shuffle = setup();
    shuffle.radioService.playSong.mockResolvedValueOnce({ ok: false });
    shuffle.palazzo.state = idle(5);
    shuffle.engine.handleSequenceUpdated(
      'radio-1',
      sequenceOf([SONG_A, SONG_B], 'shuffle'),
    );
    shuffle.engine.handlePalazzoSnapshot('radio-1', idle());
    await flush(80);
    const timer = stateOf(shuffle.engine).commandRetryTimer;
    expect(timer).not.toBeNull();
    // A second failure while the retry waits schedules no second one.
    const engine = shuffle.engine as unknown as {
      scheduleCommandRetry(id: string, state: unknown): void;
    };
    engine.scheduleCommandRetry('radio-1', stateOf(shuffle.engine));
    expect(stateOf(shuffle.engine).commandRetryTimer).toBe(timer);
    expect(stateOf(shuffle.engine).commandRetries).toBe(1);

    const none = setup();
    const bare = {
      sequence: null,
      commandRetryTimer: null,
      commandRetries: 0,
    };
    engine.scheduleCommandRetry.call(none.engine, 'radio-1', bare);
    expect(bare.commandRetryTimer).toBeNull();
    expect(bare.commandRetries).toBe(0);
  });

  // Tonight's case end to end: Palazzo restarts under a playing song, the
  // engine freezes and unfreezes, its first commands land before Palazzo can
  // play and fail, and the retries bring a song on the air with nobody acting.
  const status = (connection: string) =>
    ({ programId: 'radio-1', connection }) as never;

  it('recovers a Palazzo restart: commands fail, freeze, unfreeze, song', async () => {
    const ctx = setup();
    const first = await startAutomatic(ctx);
    ctx.engine.handlePalazzoSnapshot(
      'radio-1',
      playing(first, 'https://example.test/a.mp3', 3),
    );
    await flush(40);

    ctx.engine.handlePalazzoStatus('radio-1', status('unavailable'));
    expect(stateOf(ctx.engine).frozen).toBe(true);
    ctx.engine.handlePalazzoStatus('radio-1', status('connected'));
    ctx.radioService.playSong
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: false });
    ctx.palazzo.state = { ...idle(1), bootId: 'boot-2' };
    ctx.engine.handlePalazzoSnapshot('radio-1', {
      ...idle(1),
      bootId: 'boot-2',
    });
    await flush(80);
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(2);
    expect(stateOf(ctx.engine).activeSong).toBeNull();

    jest.advanceTimersByTime(COMMAND_RETRY_BASE_MS);
    await flush(80);
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(3);
    jest.advanceTimersByTime(COMMAND_RETRY_BASE_MS * 2);
    await flush(80);
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(4);
    const onAir = activeRequestId(ctx.engine);
    ctx.engine.handlePalazzoSnapshot('radio-1', {
      ...playing(onAir, playedUrls(ctx)[3], 2),
      bootId: 'boot-2',
    });
    await flush(40);
    expect(stateOf(ctx.engine).commandRetries).toBe(0);
    expect(stateOf(ctx.engine).commandRetryTimer).toBeNull();
  });

  it('a retry that meets a freeze stands down, and the unfreeze path resumes', async () => {
    const ctx = await failFirst(1);
    ctx.engine.handlePalazzoStatus('radio-1', status('unavailable'));
    jest.advanceTimersByTime(COMMAND_RETRY_BASE_MS);
    await flush(80);
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
    expect(stateOf(ctx.engine).commandRetryTimer).toBeNull();
    // Nothing re-arms the retry; the unfreeze and its snapshot start the song.
    ctx.engine.handlePalazzoStatus('radio-1', status('connected'));
    ctx.engine.handlePalazzoSnapshot('radio-1', idle(9));
    await flush(80);
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(2);
    expect(stateOf(ctx.engine).activeSong).not.toBeNull();
  });

  it('clears a pending retry when the module stops', async () => {
    const ctx = await failFirst(1);
    expect(stateOf(ctx.engine).commandRetryTimer).not.toBeNull();
    ctx.engine.onModuleDestroy();
    expect(stateOf(ctx.engine).commandRetryTimer).toBeNull();
    jest.advanceTimersByTime(COMMAND_RETRY_BASE_MS);
    await flush(80);
    expect(ctx.radioService.playSong).toHaveBeenCalledTimes(1);
  });
});

// gaulatti/alcantara#237: every engine path that degrades instead of failing
// says so once at warn, with the program and the error class only, and counts.
describe('degraded engine paths are logged and counted', () => {
  const degraded = (ctx: ReturnType<typeof setup>) => {
    const warn = jest
      .spyOn(ctx.engine['logger'], 'warn')
      .mockImplementation(() => undefined);
    return warn;
  };

  it('an unreadable Palazzo state at resync', async () => {
    const ctx = setup();
    const warn = degraded(ctx);
    ctx.currentState.mockRejectedValueOnce(new TypeError('secret detail'));
    await ctx.engine['resync']('radio-1', 'watchdog');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Resync could not read Palazzo state for radio-1 (TypeError)',
    );
    expect(ctx.metrics.recordEngineDegraded).toHaveBeenCalledTimes(1);
    expect(ctx.metrics.recordEngineDegraded).toHaveBeenCalledWith(
      'telemetry_state',
    );
    expect(ctx.metrics.recordEngineResync).toHaveBeenCalledWith(
      'watchdog',
      'unavailable',
    );
  });

  it('unreadable radio settings when an announced bumper ends', async () => {
    const ctx = setup();
    const state = ctx.engine['ensureState']('radio-1');
    state.announcement = {
      status: 'accepted',
      forRequestId: 'ended-1',
      bumper: { index: 0, name: 'Spot' },
    } as never;
    state.nextBumperIdx = 4;
    const warn = degraded(ctx);
    ctx.radioService.getRadioSettings.mockRejectedValueOnce(
      new Error('secret detail'),
    );
    await ctx.engine['bumperAtEnd']('radio-1', 'ended-1');
    expect(state.nextBumperIdx).toBe(4);
    expect(
      warn.mock.calls.filter(([message]) =>
        String(message).includes('radio settings unreadable'),
      ),
    ).toEqual([
      [
        'Bumper sequence not advanced on radio-1: radio settings unreadable (Error)',
      ],
    ]);
    expect(ctx.metrics.recordEngineDegraded).toHaveBeenCalledTimes(1);
    expect(ctx.metrics.recordEngineDegraded).toHaveBeenCalledWith(
      'bumper_settings',
    );
  });

  it('a bumper attempt that fails before its send', async () => {
    const ctx = setup();
    const warn = degraded(ctx);
    ctx.radioService.getRadioSettings.mockRejectedValueOnce(
      new RangeError('secret detail'),
    );
    await ctx.engine['maybeBumper']('radio-1');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Bumper attempt failed before its send on radio-1 (RangeError)',
    );
    expect(ctx.metrics.recordEngineDegraded).toHaveBeenCalledTimes(1);
    expect(ctx.metrics.recordEngineDegraded).toHaveBeenCalledWith(
      'bumper_attempt',
    );
    expect(ctx.radioService.playInstant).not.toHaveBeenCalled();
  });

  it('names an Error without a name as Error', async () => {
    const ctx = setup();
    const warn = degraded(ctx);
    const nameless = new Error('secret detail');
    nameless.name = '';
    ctx.currentState.mockRejectedValueOnce(nameless);
    await ctx.engine['resync']('radio-1', 'watchdog');
    expect(warn).toHaveBeenCalledWith(
      'Resync could not read Palazzo state for radio-1 (Error)',
    );
  });

  it('never logs the error message', async () => {
    const ctx = setup();
    const warn = degraded(ctx);
    ctx.currentState.mockRejectedValueOnce('a thrown string');
    await ctx.engine['resync']('radio-1', 'watchdog');
    expect(warn).toHaveBeenCalledWith(
      'Resync could not read Palazzo state for radio-1 (string)',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});

// Walk part 4 (an operator's hour on the radio desk, 2026-11-26): a Play Next song on air was replaced by Take now.
// Its queue claim was never given back, so after the taken song the engine re-sent the claim's playback ID. Palazzo's
// playout journal never replays a playback ID (it answers duplicate:true), nothing aired while the desk said On air,
// and every watchdog resume re-sent the same ID.
describe('SongExecutionEngine Play Next after Take now', () => {
  const sentIds = (ctx: ReturnType<typeof setup>) =>
    ctx.radioService.playSong.mock.calls.map((call: unknown[]) => call[4]);
  const queueActions = (ctx: ReturnType<typeof setup>) =>
    ctx.metrics.recordSongQueueAction.mock.calls.map(
      (call: unknown[]) => call[0],
    );
  const tick = async (ctx: ReturnType<typeof setup>) => {
    await ctx.engine.checkPlayback();
    await flush(80);
  };
  // Palazzo's answer to a song command names the playback ID it accepted, as RadioService returns it.
  const accepting = (
    ctx: ReturnType<typeof setup>,
    extra: Record<string, unknown> = {},
  ) =>
    ctx.radioService.playSong.mockImplementation((...args: unknown[]) =>
      Promise.resolve({ ok: true, playbackRequestId: args[4], ...extra }),
    );
  const sentSet = (ctx: ReturnType<typeof setup>) =>
    (stateOf(ctx.engine) as unknown as { sentRequestIds?: Set<string> })
      .sentRequestIds ?? new Set<string>();
  // Marks a playback ID as already sent by this process, as an earlier airing would have.
  const alreadySent = (ctx: ReturnType<typeof setup>, id: string) => {
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    (
      stateOf(ctx.engine) as unknown as { sentRequestIds?: Set<string> }
    ).sentRequestIds = new Set([id]);
  };

  it('gives the claim back on Take now, and the Play Next song airs again later under a new playback ID', async () => {
    const ctx = setup();
    await startQueued(ctx, [{ id: 'q1', itemId: 'song-a', enqueuedAt: 1 }]);
    const firstAiring = activeRequestId(ctx.engine);
    ctx.engine.handleManualSong(
      'radio-1',
      'https://example.test/library.mp3',
      'Library song',
      'Library artist',
    );
    await flush(80);
    expect(queueActions(ctx)).toContain('preempted');
    expect(ctx.store.current?.songQueue).toEqual([
      { id: 'q1', itemId: 'song-a', enqueuedAt: 1 },
    ]);
    // The taken song ends; the Play Next song is claimed afresh and commanded.
    end(ctx, activeRequestId(ctx.engine));
    await flush(120);
    expect(playedUrls(ctx)).toEqual([
      'https://example.test/a.mp3',
      'https://example.test/library.mp3',
      'https://example.test/a.mp3',
    ]);
    const reAiring = activeRequestId(ctx.engine);
    expect(reAiring).not.toBe(firstAiring);
    expect(new Set(sentIds(ctx)).size).toBe(3);
    expect(ctx.store.current?.songQueue).toEqual([
      expect.objectContaining({
        id: 'q1',
        active: true,
        playbackRequestId: reAiring,
      }),
    ]);
    // Palazzo starts it: it is on air, not held silent.
    ctx.engine.handlePalazzoSnapshot(
      'radio-1',
      playing(reAiring, 'https://example.test/a.mp3', 5),
    );
    expect(activeRequestId(ctx.engine)).toBe(reAiring);
  });

  it('never re-sends a playback ID Palazzo answered as a duplicate when nothing airs: it drops the entry and plays what follows', async () => {
    const ctx = setup();
    accepting(ctx, { duplicate: true });
    await startQueued(ctx, [
      { id: 'q1', itemId: 'song-a', enqueuedAt: 1 },
      { id: 'q2', itemId: 'song-b', enqueuedAt: 2 },
    ]);
    const silent = activeRequestId(ctx.engine);
    // Palazzo stays idle through several watchdog bounds.
    ctx.palazzo.state = idle(9);
    for (let round = 0; round < 4; round += 1) {
      await tick(ctx);
      jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
      await tick(ctx);
    }
    const ids = sentIds(ctx);
    expect(ids.filter((id) => id === silent)).toHaveLength(1);
    expect(new Set(ids).size).toBe(ids.length);
    expect(playedUrls(ctx)[1]).toBe('https://example.test/b.mp3');
  });

  it('sends a claim persisted before a restart once, as designed, and drops it when nothing airs', async () => {
    const ctx = setup();
    // The claim's command may have been lost in the restart, so it is sent once; this one had aired already.
    accepting(ctx, { duplicate: true });
    await startQueued(ctx, [
      {
        id: 'q1',
        itemId: 'song-a',
        enqueuedAt: 1,
        active: true,
        playbackRequestId: 'sent-before-restart',
      },
      { id: 'q2', itemId: 'song-b', enqueuedAt: 2 },
    ]);
    expect(sentIds(ctx)).toEqual(['sent-before-restart']);
    ctx.palazzo.state = idle(9);
    for (let round = 0; round < 4; round += 1) {
      await tick(ctx);
      jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
      await tick(ctx);
    }
    const ids = sentIds(ctx);
    expect(ids.filter((id) => id === 'sent-before-restart')).toHaveLength(1);
    expect(new Set(ids).size).toBe(ids.length);
    expect(playedUrls(ctx)[1]).toBe('https://example.test/b.mp3');
  });

  // gaulatti/alcantara#815: manual mode, where the watchdog otherwise never acts.
  const restored = [
    {
      id: 'q1',
      itemId: 'song-a',
      enqueuedAt: 1,
      active: true,
      playbackRequestId: 'sent-before-restart',
    },
    { id: 'q2', itemId: 'song-b', enqueuedAt: 2 },
  ];
  const watch = async (ctx: ReturnType<typeof setup>) => {
    for (let round = 0; round < 3; round += 1) {
      await tick(ctx);
      jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
      await tick(ctx);
    }
  };
  const manual = (ctx: ReturnType<typeof setup>) => {
    ctx.engine.handleSequenceUpdated('radio-1', {
      ...(ctx.store.current!.songSequence as object),
      mode: 'manual',
    });
    return Promise.resolve();
  };

  it('in manual mode, takes a restored duplicate off air once Palazzo reports nothing, drops it and starts nothing', async () => {
    const ctx = setup();
    accepting(ctx, { duplicate: true });
    await startQueued(ctx, restored);
    await manual(ctx);
    expect(ctx.engine.getOnAirView('radio-1').playbackRequestId).toBe(
      'sent-before-restart',
    );

    ctx.palazzo.state = idle(9);
    await watch(ctx);

    expect(ctx.engine.getOnAirView('radio-1').playbackRequestId).toBeNull();
    expect(sentIds(ctx)).toEqual(['sent-before-restart']);
    expect(ctx.store.current?.songQueue).toEqual([
      expect.objectContaining({ id: 'q2' }),
    ]);
    expect(queueActions(ctx)).toContain('restart-duplicate-dropped');
  });

  it('drops nothing when a Stop lands while Palazzo is being read', async () => {
    const ctx = setup();
    accepting(ctx, { duplicate: true });
    await startQueued(ctx, restored);
    await manual(ctx);
    ctx.palazzo.state = idle(9);
    await tick(ctx);
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
    ctx.currentState.mockImplementationOnce(() => {
      ctx.engine.handleStopSong('radio-1');
      return Promise.resolve(ctx.palazzo.state);
    });
    await expect(ctx.engine.checkPlayback()).resolves.toBeUndefined();
    await flush(80);
    expect(queueActions(ctx)).not.toContain('restart-duplicate-dropped');
  });

  it('in manual mode, blocks the queue when the dropped entry cannot be saved', async () => {
    const ctx = setup();
    accepting(ctx, { duplicate: true });
    await startQueued(ctx, restored);
    await manual(ctx);
    ctx.palazzo.state = idle(9);
    ctx.prisma.programState.update.mockRejectedValue(new Error('disk full'));
    await watch(ctx);
    expect(ctx.engine.getOnAirView('radio-1').playbackRequestId).toBeNull();
    expect(stateOf(ctx.engine).queueBlocked).toBe(true);
  });

  it('in manual mode, leaves a duplicate that Palazzo reports on the air', async () => {
    const ctx = setup();
    accepting(ctx, { duplicate: true });
    await startQueued(ctx, restored);
    await manual(ctx);

    ctx.palazzo.state = { ...idle(9), status: 'playing' } as never;
    await watch(ctx);

    expect(ctx.engine.getOnAirView('radio-1').playbackRequestId).toBe(
      'sent-before-restart',
    );
    expect(queueActions(ctx)).not.toContain('restart-duplicate-dropped');
  });

  it('in manual mode, leaves a restored claim Palazzo accepted as new', async () => {
    const ctx = setup();
    accepting(ctx, {});
    await startQueued(ctx, restored);
    await manual(ctx);

    ctx.palazzo.state = idle(9);
    await watch(ctx);

    expect(ctx.engine.getOnAirView('radio-1').playbackRequestId).toBe(
      'sent-before-restart',
    );
    expect(queueActions(ctx)).not.toContain('restart-duplicate-dropped');
  });

  it('drops a claimed head whose playback ID this process already sent, instead of sending it again', async () => {
    const ctx = setup();
    alreadySent(ctx, 'aired-and-cut');
    await startQueued(ctx, [
      {
        id: 'q1',
        itemId: 'song-a',
        enqueuedAt: 1,
        active: true,
        playbackRequestId: 'aired-and-cut',
      },
      { id: 'q2', itemId: 'song-b', enqueuedAt: 2 },
    ]);
    await flush(120);
    expect(sentIds(ctx)).not.toContain('aired-and-cut');
    expect(queueActions(ctx)).toContain('stale-claim-dropped');
    expect(playedUrls(ctx)).toEqual(['https://example.test/b.mp3']);
    expect(ctx.store.current?.songQueue).toEqual([
      expect.objectContaining({ id: 'q2', active: true }),
    ]);
  });

  it('remembers a bounded window of sent playback IDs', () => {
    const ctx = setup();
    accepting(ctx);
    for (let index = 0; index < 130; index += 1) {
      ctx.engine.handleManualSong(
        'radio-1',
        `https://example.test/${index}.mp3`,
      );
    }
    return flush(200).then(() => {
      const sent = sentSet(ctx);
      expect(sent.size).toBe(128);
      expect(sent.has(activeRequestId(ctx.engine))).toBe(true);
    });
  });

  // Yakko's pre-read: only a song command Palazzo accepted marks its ID as sent.
  it('never marks a command that was skipped because another song took over, or one Palazzo refused', async () => {
    const ctx = setup();
    accepting(ctx);
    const lookup = deferred<null>();
    ctx.prisma.songIntro.findUnique.mockReturnValueOnce(lookup.promise);
    // The first take waits for its intro lookup; a second take replaces it meanwhile.
    ctx.engine.handleManualSong(
      'radio-1',
      'https://example.test/first.mp3',
      'First',
      'Artist',
      1000,
      '',
      41,
    );
    const skipped = activeRequestId(ctx.engine);
    ctx.engine.handleManualSong('radio-1', 'https://example.test/second.mp3');
    const taken = activeRequestId(ctx.engine);
    lookup.resolve(null);
    await flush(80);
    expect(sentIds(ctx)).toEqual([taken]);
    expect(sentSet(ctx).has(skipped)).toBe(false);
    expect(sentSet(ctx).has(taken)).toBe(true);

    // Yakko's review: when Palazzo answers with an ID of its own, the ID Alcantara sent is spent as well.
    ctx.radioService.playSong.mockResolvedValueOnce({
      ok: true,
      playbackRequestId: 'palazzo-own-id',
    });
    ctx.engine.handleManualSong('radio-1', 'https://example.test/renamed.mp3');
    const requested = activeRequestId(ctx.engine);
    await flush(80);
    expect(sentSet(ctx).has(requested)).toBe(true);
    expect(sentSet(ctx).has('palazzo-own-id')).toBe(true);

    ctx.radioService.playSong.mockResolvedValueOnce({ ok: false });
    ctx.engine.handleManualSong('radio-1', 'https://example.test/refused.mp3');
    const refused = activeRequestId(ctx.engine);
    await flush(80);
    expect(sentSet(ctx).has(refused)).toBe(false);
  });

  it('continues an automatic rotation after dropping the last queued entry, and stops a manual one', async () => {
    const stale = [
      {
        id: 'q1',
        itemId: 'song-b',
        enqueuedAt: 1,
        active: true,
        playbackRequestId: 'stale',
      },
    ];
    const automatic = setup();
    alreadySent(automatic, 'stale');
    await startQueued(automatic, stale);
    await flush(120);
    expect(automatic.store.current?.songQueue).toEqual([]);
    expect(playedUrls(automatic)).toHaveLength(1);
    expect(sentIds(automatic)).not.toContain('stale');

    const manual = setup({
      songSequence: sequenceOf([SONG_A, SONG_B], 'manual'),
    });
    manual.store.current!.songQueue = stale;
    alreadySent(manual, 'stale');
    manual.engine.handleSequenceUpdated(
      'radio-1',
      sequenceOf([SONG_A, SONG_B], 'manual'),
    );
    manual.engine.handleQueueUpdated('radio-1', stale);
    // A manual rotation plays the queue at a song's end; here the entry is stale.
    const internalsOf = manual.engine as unknown as {
      playNext(programId: string): boolean;
    };
    expect(internalsOf.playNext('radio-1')).toBe(true);
    await flush(120);
    expect(manual.radioService.playSong).not.toHaveBeenCalled();
    expect(manual.publisher.publishStopped).toHaveBeenCalled();
    expect(manual.store.current?.songQueue).toEqual([]);
  });

  it('leaves a song that started meanwhile alone, and blocks the queue when the drop cannot be saved', async () => {
    const stale = [
      {
        id: 'q1',
        itemId: 'song-b',
        enqueuedAt: 1,
        active: true,
        playbackRequestId: 'stale',
      },
    ];
    const meanwhile = setup();
    const save = deferred<unknown>();
    meanwhile.store.current!.songQueue = stale;
    alreadySent(meanwhile, 'stale');
    meanwhile.engine.handleQueueUpdated('radio-1', stale);
    meanwhile.prisma.programState.update.mockImplementationOnce(
      () => save.promise,
    );
    const internalsOf = meanwhile.engine as unknown as {
      playNext(programId: string): boolean;
    };
    internalsOf.playNext('radio-1');
    await flush(20);
    meanwhile.engine.handleManualSong(
      'radio-1',
      'https://example.test/live.mp3',
    );
    save.resolve({});
    await flush(120);
    expect(playedUrls(meanwhile)).toEqual(['https://example.test/live.mp3']);

    const failing = setup();
    failing.store.current!.songQueue = stale;
    alreadySent(failing, 'stale');
    failing.engine.handleQueueUpdated('radio-1', stale);
    failing.prisma.programState.update.mockRejectedValueOnce(
      new Error('disk full'),
    );
    (
      failing.engine as unknown as { playNext(programId: string): boolean }
    ).playNext('radio-1');
    await flush(120);
    expect(stateOf(failing.engine).queueBlocked).toBe(true);
    expect(failing.radioService.playSong).not.toHaveBeenCalled();
  });

  it('consumes a Play Next song that ends normally, exactly as before', async () => {
    const ctx = setup();
    await startQueued(ctx, [{ id: 'q1', itemId: 'song-a', enqueuedAt: 1 }]);
    end(ctx, activeRequestId(ctx.engine));
    await flush(120);
    expect(ctx.store.current?.songQueue).toEqual([]);
    expect(queueActions(ctx)).not.toContain('stale-claim-dropped');
    expect(queueActions(ctx)).not.toContain('preempted');
    expect(queueActions(ctx)).toContain('consumed');
    // A Play Next song never moved the cursor: the rotation continues from it, under a new playback ID.
    expect(playedUrls(ctx)).toHaveLength(2);
    expect(new Set(sentIds(ctx)).size).toBe(2);
  });
});

// Walk part 4: a rotation that does not loop ran out and sat in Autoplay with nothing to play. Turning Loop on then
// started it at once (the sequence update) or within a minute (the watchdog), and the watchdog logged no_successor
// every minute. The end is now a boundary like a Stop: the rotation turns manual and records endedAt until a start.
describe('SongExecutionEngine when a rotation that does not loop runs out', () => {
  const ONCE = sequenceOf([SONG_A, SONG_B], 'autoplay', false);
  const stored = (ctx: ReturnType<typeof setup>) =>
    ctx.store.current!.songSequence as {
      mode: string;
      endedAt?: number;
      loop: boolean;
    };
  const tick = async (ctx: ReturnType<typeof setup>) => {
    await ctx.engine.checkPlayback();
    await flush(80);
  };
  const runOut = async () => {
    const ctx = setup({ songSequence: ONCE });
    end(ctx, await startAutomatic(ctx, ONCE));
    await flush(80);
    end(ctx, activeRequestId(ctx.engine));
    await flush(120);
    return ctx;
  };

  it('turns the rotation manual, records when it ended, broadcasts it and logs it once', async () => {
    jest.setSystemTime(new Date('2099-01-01T10:00:00.000Z'));
    const ctx = await runOut();
    expect(playedUrls(ctx)).toEqual([
      'https://example.test/a.mp3',
      'https://example.test/b.mp3',
    ]);
    expect(stored(ctx)).toMatchObject({
      mode: 'manual',
      loop: false,
      activeItemId: 'song-a',
    });
    expect(stored(ctx).endedAt).toBe(Date.parse('2099-01-01T10:00:00.000Z'));
    // Rewound, and the top song has not aired since: the desk offers it as next.
    expect(stored(ctx)).toHaveProperty('cuedItemId', 'song-a');
    expect(ctx.metrics.recordTrackTransition).toHaveBeenCalledWith(
      'rotation-ended',
    );
    expect(ctx.events).toContainEqual(
      expect.objectContaining({
        type: 'song_queue_update',
        songSequence: expect.objectContaining({
          mode: 'manual',
          endedAt: expect.any(Number),
        }),
      }),
    );
    expect(ctx.publisher.publishStopped).toHaveBeenCalledWith('radio-1');
    // The watchdog stands down in manual: the end was logged once, and nothing repeats.
    ctx.palazzo.state = idle(9);
    for (let round = 0; round < 3; round += 1) {
      await tick(ctx);
      jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
      await tick(ctx);
    }
    const ended = logSpy.mock.calls.filter((call) =>
      String(call[0]).startsWith('Rotation ended on radio-1'),
    );
    expect(ended).toHaveLength(1);
    expect(
      warnSpy.mock.calls.some((call) =>
        String(call[0]).includes('Watchdog resume'),
      ),
    ).toBe(false);
    expect(playedUrls(ctx)).toHaveLength(2);
  });

  it('starts nothing when Loop is turned on afterwards, from the update or the watchdog', async () => {
    const ctx = await runOut();
    ctx.engine.handleSequenceUpdated('radio-1', { ...stored(ctx), loop: true });
    await flush(80);
    ctx.palazzo.state = idle(9);
    await tick(ctx);
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
    await tick(ctx);
    expect(playedUrls(ctx)).toHaveLength(2);
    expect(stateOf(ctx.engine).sequence).toMatchObject({
      mode: 'manual',
      loop: true,
    });
  });

  it('clears the ended mark at a start: a take, or Autoplay pressed again', async () => {
    const taken = await runOut();
    taken.engine.handleManualSong('radio-1', 'https://example.test/live.mp3');
    await flush(80);
    expect(stored(taken)).not.toHaveProperty('endedAt');
    expect(stateOf(taken.engine).sequence).not.toHaveProperty('endedAt');

    const resumed = await runOut();
    resumed.engine.handleSequenceUpdated('radio-1', {
      ...stored(resumed),
      mode: 'autoplay',
    });
    await flush(120);
    // The end rewound the rotation, so Autoplay plays it from the top.
    expect(playedUrls(resumed)[2]).toBe('https://example.test/a.mp3');
    expect(stored(resumed)).not.toHaveProperty('endedAt');
    expect(stored(resumed).mode).toBe('autoplay');
  });

  it('holds the ended rotation in memory when it cannot be saved, and logs a clear that cannot be saved', async () => {
    const ctx = setup({ songSequence: ONCE });
    end(ctx, await startAutomatic(ctx, ONCE));
    await flush(80);
    ctx.prisma.programState.update.mockRejectedValueOnce(
      new Error('disk full'),
    );
    end(ctx, activeRequestId(ctx.engine));
    await flush(120);
    expect(stateOf(ctx.engine).sequence).toMatchObject({
      mode: 'manual',
      endedAt: expect.any(Number),
    });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Could not save the ended rotation on radio-1'),
    );
    ctx.prisma.programState.update.mockRejectedValueOnce(
      new Error('disk full'),
    );
    ctx.engine.handleManualSong('radio-1', 'https://example.test/live.mp3');
    await flush(80);
    expect(stateOf(ctx.engine).sequence).not.toHaveProperty('endedAt');
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Could not clear the ended or cued rotation on radio-1',
      ),
    );
  });

  it('never ends a rotation that loops, nor a manual one', async () => {
    const looping = setup();
    end(looping, await startAutomatic(looping));
    await flush(120);
    expect(looping.metrics.recordTrackTransition).not.toHaveBeenCalledWith(
      'rotation-ended',
    );
    const manual = setup({
      songSequence: sequenceOf([SONG_A], 'manual', false),
    });
    manual.engine.handleSequenceUpdated(
      'radio-1',
      sequenceOf([SONG_A], 'manual', false),
    );
    manual.engine.handlePalazzoSnapshot('radio-1', idle());
    manual.engine.handleManualSong('radio-1', SONG_A.audioUrl);
    await flush(40);
    end(manual, activeRequestId(manual.engine));
    await flush(120);
    expect(manual.metrics.recordTrackTransition).not.toHaveBeenCalledWith(
      'rotation-ended',
    );
    expect(
      (manual.store.current!.songSequence as { endedAt?: number }).endedAt,
    ).toBeUndefined();
  });
});

// The cursor after a Stop is on a song that has not aired; the desk read it as the last one played and offered the
// song after it, so Cue next and Take skipped one.
describe('SongExecutionEngine cued song', () => {
  const stored = (ctx: ReturnType<typeof setup>) =>
    ctx.store.current!.songSequence as {
      activeItemId?: string;
      cuedItemId?: string;
    };

  it('marks the song a Stop cues, keeps the mark over another take, and clears it when that song starts', async () => {
    const ctx = setup();
    await startAutomatic(ctx);
    ctx.engine.handleStopSong('radio-1');
    await flush(80);
    expect(stored(ctx)).toMatchObject({
      activeItemId: 'song-b',
      cuedItemId: 'song-b',
    });
    expect(ctx.events).toContainEqual(
      expect.objectContaining({
        type: 'song_queue_update',
        songSequence: expect.objectContaining({ cuedItemId: 'song-b' }),
      }),
    );

    ctx.engine.handleManualSong('radio-1', 'https://example.test/live.mp3');
    await flush(80);
    expect(stored(ctx).cuedItemId).toBe('song-b');

    ctx.engine.handleManualSong('radio-1', SONG_B.audioUrl);
    await flush(80);
    expect(stored(ctx)).not.toHaveProperty('cuedItemId');
    expect(stateOf(ctx.engine).sequence).not.toHaveProperty('cuedItemId');
  });

  it("marks the leaf inside a nested block, so the block's next songs do not carry the mark", async () => {
    const block = {
      id: 'block',
      kind: 'sequence',
      label: 'Block',
      sequence: sequenceOf([SONG_A, SONG_B]),
    };
    const nested = sequenceOf([block]);
    const ctx = setup({ songSequence: nested });
    await startAutomatic(ctx, nested);
    ctx.engine.handleStopSong('radio-1');
    await flush(80);
    expect(stored(ctx).cuedItemId).toBe('song-b');
  });

  it('keeps the mark when the cued song airs from Play Next, which leaves the cursor on it', async () => {
    const ctx = setup();
    await startAutomatic(ctx);
    ctx.engine.handleStopSong('radio-1');
    await flush(80);
    const note = ctx.engine as unknown as {
      noteStarted: (
        id: string,
        state: unknown,
        itemId: string,
        movesCursor: boolean,
      ) => void;
    };
    note.noteStarted('radio-1', stateOf(ctx.engine), 'song-b', false);
    await flush(80);
    expect(stored(ctx).cuedItemId).toBe('song-b');
  });

  it('sends a cued song after a restart even when it was the last one to start', () => {
    const ctx = setup();
    const pass = ctx.engine as unknown as {
      passAiredCursorSong: (id: string, state: unknown) => boolean;
    };
    const state = {
      airedAtBoot: SONG_A.songId,
      sequence: {
        ...sequenceOf([SONG_A, SONG_B]),
        activeItemId: 'song-a',
        cuedItemId: 'song-a',
      },
    };
    expect(pass.passAiredCursorSong('radio-1', state)).toBe(true);
    expect(state.sequence.activeItemId).toBe('song-a');
  });

  it('clears the mark when Autoplay starts the cued song', async () => {
    const ctx = setup();
    await startAutomatic(ctx);
    ctx.engine.handleStopSong('radio-1');
    await flush(80);
    ctx.engine.handleSequenceUpdated('radio-1', {
      ...stored(ctx),
      mode: 'autoplay',
    });
    await flush(120);
    expect(playedUrls(ctx)[1]).toBe(SONG_B.audioUrl);
    expect(stored(ctx)).not.toHaveProperty('cuedItemId');
  });

  it('marks nothing when the Stop is on the last song of a rotation that does not loop', async () => {
    const once = sequenceOf([SONG_A], 'autoplay', false);
    const ctx = setup({ songSequence: once });
    await startAutomatic(ctx, once);
    ctx.engine.handleStopSong('radio-1');
    await flush(80);
    expect(stored(ctx)).not.toHaveProperty('cuedItemId');
  });
});

// GM's rule (walk part 5): a Stop leaves the rotation with no cursor. An explicit switch into Autoplay or Shuffle starts
// at the first song in the order that plays, for every client; the watchdog, a restart, an update that keeps the mode
// and Loop start nothing.
describe('a rotation with no cursor', () => {
  const STOPPED = {
    ...sequenceOf([SONG_A, SONG_B], 'manual'),
    activeItemId: null,
  };
  const switchedFromStop = async (next: unknown) => {
    const ctx = setup();
    ctx.engine.handleSequenceUpdated('radio-1', STOPPED);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    await flush(40);
    ctx.engine.handleSequenceUpdated('radio-1', next);
    await flush(60);
    return ctx;
  };

  it('starts at the first song when switched to Autoplay', async () => {
    const ctx = await switchedFromStop({ ...STOPPED, mode: 'autoplay' });
    expect(playedUrls(ctx)).toEqual([SONG_A.audioUrl]);
  });

  it('starts at the first song of the shuffle order when switched to Shuffle', async () => {
    const ctx = await switchedFromStop({
      ...STOPPED,
      mode: 'shuffle',
      shuffleOrder: [SONG_B.id, SONG_A.id],
    });
    expect(playedUrls(ctx)).toEqual([SONG_B.audioUrl]);
  });

  it('starts nothing when switched to Manual', async () => {
    const ctx = await switchedFromStop({ ...STOPPED, loop: false });
    expect(playedUrls(ctx)).toEqual([]);
  });

  it('starts nothing for a Loop change while the mode stays automatic', async () => {
    const ctx = setup();
    const automatic = { ...STOPPED, mode: 'autoplay' };
    // Before Palazzo answers, so the switch itself airs nothing; then the stored rotation comes back cleared.
    ctx.engine.handleSequenceUpdated('radio-1', automatic);
    ctx.engine.handleSequenceUpdated('radio-1', { ...automatic, loop: false });
    ctx.engine.handlePalazzoSnapshot('radio-1', idle());
    await flush(60);
    expect(playedUrls(ctx)).toEqual([]);
  });

  it('starts nothing after a restart, nor at the watchdog bound', async () => {
    const ctx = setup();
    ctx.prisma.radioSettings.findMany.mockResolvedValue([
      {
        palazzoUrl: 'http://palazzo:3100',
        programState: {
          programId: 'radio-1',
          type: 'radio',
          songSequence: { ...STOPPED, mode: 'autoplay' },
          songQueue: [],
          songRotation: null,
        },
      },
    ]);
    ctx.prisma.asRunRecord.findFirst.mockResolvedValue(null);
    await ctx.engine.onModuleInit();
    ctx.engine.handlePalazzoSnapshot('radio-1', idle(4));
    await flush(80);
    ctx.palazzo.state = { ...idle(4), live: { onAir: false } };
    await ctx.engine.checkPlayback();
    jest.setSystemTime(Date.now() + 46_000);
    await ctx.engine.checkPlayback();
    await flush(80);
    ctx.engine.onModuleDestroy();
    expect(playedUrls(ctx)).toEqual([]);
  });
});

// alcantara#873: a standby takes up no program until it holds the playout lease; a deploy candidate loads every
// program read-only, as it always has, and starts no watchdog.
describe('SongExecutionEngine and the playout lease', () => {
  const stored = (ctx: ReturnType<typeof setup>) =>
    ctx.prisma.radioSettings.findMany.mockResolvedValue([
      {
        palazzoUrl: 'http://palazzo',
        bumperInterval: null,
        bumperInstantIds: [],
        programState: {
          programId: 'radio-1',
          type: 'radio',
          songSequence: AUTO,
          songQueue: [],
          songRotation: null,
          bumperPosition: null,
        },
      },
    ]);
  const programs = (engine: SongExecutionEngine) =>
    (engine as unknown as { radioProgramIds: Set<string> }).radioProgramIds;
  const watchdog = (engine: SongExecutionEngine) =>
    (engine as unknown as { watchdog: unknown }).watchdog;

  it('loads every program as a deploy candidate, without a watchdog and without waiting for the lease', async () => {
    const saved = process.env[DEPLOY_CANDIDATE_ENV];
    process.env[DEPLOY_CANDIDATE_ENV] = '1';
    try {
      const ctx = setup();
      stored(ctx);
      const lease = { whenActive: jest.fn() } as unknown as PlayoutLease;
      const engine = new SongExecutionEngine(
        ctx.radioService as unknown as RadioService,
        ctx.flightService as unknown as FlightService,
        ctx.prisma as unknown as PrismaService,
        ctx.publisher as unknown as NowPlayingPublisherService,
        ctx.metrics as unknown as RadioMetricsService,
        undefined,
        undefined,
        lease,
      );
      await engine.onModuleInit();
      expect(programs(engine).has('radio-1')).toBe(true);
      expect(watchdog(engine)).toBeNull();
      expect(Reflect.get(lease, 'whenActive')).not.toHaveBeenCalled();
      engine.onModuleDestroy();
    } finally {
      if (saved === undefined) delete process.env[DEPLOY_CANDIDATE_ENV];
      else process.env[DEPLOY_CANDIDATE_ENV] = saved;
    }
  });

  it('takes up nothing as a standby until the lease is held', async () => {
    const ctx = setup();
    stored(ctx);
    let activate: () => unknown = () => undefined;
    const lease = {
      whenActive: jest.fn((start: () => unknown) => {
        activate = start;
        return undefined;
      }),
    } as unknown as PlayoutLease;
    const engine = new SongExecutionEngine(
      ctx.radioService as unknown as RadioService,
      ctx.flightService as unknown as FlightService,
      ctx.prisma as unknown as PrismaService,
      ctx.publisher as unknown as NowPlayingPublisherService,
      ctx.metrics as unknown as RadioMetricsService,
      undefined,
      undefined,
      lease,
    );
    await engine.onModuleInit();
    expect(programs(engine).has('radio-1')).toBe(false);
    expect(ctx.prisma.radioSettings.findMany).not.toHaveBeenCalled();
    await activate();
    expect(programs(engine).has('radio-1')).toBe(true);
    expect(watchdog(engine)).not.toBeNull();
    engine.onModuleDestroy();
  });
});

// A host reboot: Palazzo is already up, idle, and its first report arrives before the rotation is taken up.
describe('SongExecutionEngine and a Palazzo report ahead of the boot', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('reads Palazzo again once the rotation is taken up, without waiting for the watchdog', async () => {
    const ctx = setup();
    ctx.prisma.radioSettings.findMany.mockResolvedValue([
      {
        palazzoUrl: 'http://palazzo:3100',
        programState: {
          programId: 'radio-1',
          type: 'radio',
          songSequence: AUTO,
          songQueue: [],
          songRotation: null,
        },
      },
    ]);
    ctx.prisma.asRunRecord.findFirst.mockResolvedValue(null);
    ctx.engine.registerRadioProgram('radio-1');
    ctx.palazzo.state = idle(4);
    const booting = ctx.engine.onModuleInit();
    ctx.engine.handlePalazzoSnapshot('radio-1', idle(4));
    expect(playedUrls(ctx)).toEqual([]);

    await booting;
    await flush(80);

    expect(playedUrls(ctx)).toHaveLength(1);
    expect(ctx.metrics.recordEngineResync).toHaveBeenCalledWith(
      'boot',
      'resumed',
    );
    ctx.engine.onModuleDestroy();
  });
});
