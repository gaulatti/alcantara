import { Logger } from '@nestjs/common';
import {
  SongExecutionEngine,
  SONG_START_BOUND_MS,
  NO_PLAYBACK_BOUND_MS,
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
  durationMs: 200_000,
  songId: 11,
};
const SONG_B = {
  id: 'song-b',
  kind: 'preset',
  title: 'Song B',
  artist: 'Artist B',
  coverUrl: '',
  audioUrl: 'https://example.test/b.mp3',
  durationMs: 220_000,
};

function sequenceOf(items: unknown[], mode = 'autoplay', loop = true) {
  return { mode, loop, intervalMs: 500, items };
}

const AUTO = sequenceOf([SONG_A, SONG_B]);

function idle(sequence = 1, bootId = 'boot'): PalazzoPlaybackState {
  return {
    schemaVersion: 1,
    instanceId: 'instance',
    bootId,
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
  };
}

type PlaySongMock = jest.Mock<Promise<unknown>, unknown[]>;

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
    instant: { findUnique: jest.fn().mockResolvedValue(null) },
    programState: {
      findUnique: jest
        .fn()
        .mockImplementation(() => Promise.resolve(store.current)),
      update: jest
        .fn()
        .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          store.current = { ...(store.current ?? {}), ...data };
          return Promise.resolve(store.current);
        }),
    },
  };
  const radioService = {
    playSong: jest.fn().mockResolvedValue({ ok: true }) as PlaySongMock,
    playInstant: jest.fn().mockResolvedValue(undefined),
    getRadioSettings: jest.fn().mockResolvedValue(null),
  };
  const flightService = {
    isClockedLogRunning: jest.fn().mockReturnValue(false),
    handleSongEnded: jest.fn().mockResolvedValue({ ok: true }),
    handleEngineAvailability: jest.fn(),
  };
  const publisher = {
    publishPlayback: jest.fn().mockResolvedValue(undefined),
    publishStopped: jest.fn().mockResolvedValue(undefined),
  };
  const metrics = {
    recordTrackTransition: jest.fn(),
    recordSongRequestFailure: jest.fn(),
    recordCursorWrite: jest.fn(),
    recordInheritedAdoption: jest.fn(),
    recordEngineResync: jest.fn(),
    recordEngineDegraded: jest.fn(),
    recordIntroTransition: jest.fn(),
    recordSongQueueAction: jest.fn(),
    recordSongQueueDepth: jest.fn(),
    recordHighRotationAction: jest.fn(),
    recordShufflePick: jest.fn(),
    recordHighRotationFavorites: jest.fn(),
    recordAutomaticPrograms: jest.fn(),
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
  engine.setPalazzoTelemetry({ isReconciled: () => reconciled });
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
  };
}

async function flush(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

const at = (time: string) => new Date(`2026-11-29T${time}Z`).getTime();

function playing(
  requestId: string,
  sequence: number,
  bootId: string,
  positionSeconds = 3,
): PalazzoPlaybackState {
  return {
    ...idle(sequence, bootId),
    status: 'playing',
    track: {
      playbackRequestId: requestId,
      title: 'Snapshot title',
      artist: 'Snapshot artist',
      coverUrl: null,
      url: 'https://example.test/a.mp3',
      startedAt: new Date().toISOString(),
    },
    positionSeconds,
    remainingSeconds: 100,
  };
}

type Internals = {
  states: Map<
    string,
    {
      activeSong: { playbackRequestId: string } | null;
      pendingRequestIds: Set<string>;
      endedRequestIds: string[];
    }
  >;
};
const stateOf = (engine: SongExecutionEngine) =>
  (engine as unknown as Internals).states.get('radio-1')!;
const activeId = (engine: SongExecutionEngine) =>
  stateOf(engine).activeSong?.playbackRequestId ?? null;

const commanded = (ctx: ReturnType<typeof setup>) =>
  ctx.radioService.playSong.mock.calls.map((call) => call[4] as string);

/** The as-run ends the engine emitted for a playback. */
const endsOf = (ctx: { ended: string[] }, requestId: string) =>
  ctx.ended.filter((id) => id === requestId);

/**
 * A song on air under the old Palazzo process, then the restart: the first
 * idle reading of the new process ends it and commands the next one, as on
 * 2026-11-29 (cut 00:20:43, engine unfrozen 00:20:54).
 */
async function restarted(ctx: ReturnType<typeof setup>) {
  jest.setSystemTime(at('00:19:10.700'));
  ctx.engine.handleSequenceUpdated('radio-1', AUTO);
  ctx.engine.handlePalazzoSnapshot('radio-1', idle(1, 'old'));
  await flush(60);
  const cut = activeId(ctx.engine)!;
  ctx.engine.handlePalazzoEvent('radio-1', {
    type: 'track.started',
    data: { playbackRequestId: cut },
  });
  jest.setSystemTime(at('00:20:43.600'));
  ctx.engine.handlePalazzoSnapshot('radio-1', playing(cut, 2, 'old', 93));

  jest.setSystemTime(at('00:20:56.990'));
  ctx.engine.handlePalazzoSnapshot('radio-1', idle(1, 'new'));
  await flush(60);
  const first = activeId(ctx.engine)!;
  expect(first).not.toBe(cut);
  expect(commanded(ctx)).toEqual([cut, first]);
  return { cut, first };
}

describe('SongExecutionEngine: a commanded song is not over before it starts (#890)', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: at('00:19:00.000') });
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function context() {
    const ctx = { ...setup(), ended: [] as string[] };
    ctx.engine.trackEvents$.subscribe((event) => {
      if (event.type === 'track.ended') ctx.ended.push(event.playbackRequestId);
    });
    ctx.radioService.playSong.mockImplementation((...args: unknown[]) =>
      Promise.resolve({ ok: true, playbackRequestId: args[4] }),
    );
    return ctx;
  }

  it('keeps the first song after a restart through the 00:20:58.6 poll, and it goes on air once', async () => {
    const ctx = context();
    const { first } = await restarted(ctx);

    jest.setSystemTime(at('00:20:58.600'));
    ctx.engine.handlePalazzoSnapshot('radio-1', idle(2, 'new'));
    await flush(60);

    expect(activeId(ctx.engine)).toBe(first);
    expect(stateOf(ctx.engine).pendingRequestIds.has(first)).toBe(true);
    expect(commanded(ctx)).toHaveLength(2);
    expect(endsOf(ctx, first)).toEqual([]);
    expect(ctx.metrics.recordTrackTransition).toHaveBeenCalledWith(
      'ignored-starting',
    );

    jest.setSystemTime(at('00:20:59.140'));
    ctx.engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: first },
    });
    jest.setSystemTime(at('00:21:00.520'));
    ctx.engine.handlePalazzoSnapshot('radio-1', playing(first, 3, 'new'));
    await flush(60);

    expect(activeId(ctx.engine)).toBe(first);
    expect(commanded(ctx)).toHaveLength(2);
    expect(endsOf(ctx, first)).toEqual([]);
  });

  it('does not read a state naming an ended playback as the end of the song still starting', async () => {
    const ctx = context();
    const { cut, first } = await restarted(ctx);
    expect(stateOf(ctx.engine).endedRequestIds).toContain(cut);

    jest.setSystemTime(at('00:20:58.600'));
    ctx.engine.handlePalazzoSnapshot('radio-1', playing(cut, 2, 'new'));
    await flush(60);

    expect(activeId(ctx.engine)).toBe(first);
    expect(commanded(ctx)).toHaveLength(2);
    expect(endsOf(ctx, first)).toEqual([]);
  });

  it('protects it while the command is still unanswered', async () => {
    const ctx = context();
    ctx.radioService.playSong.mockReturnValue(new Promise(() => undefined));
    ctx.engine.handleSequenceUpdated('radio-1', AUTO);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle(1, 'new'));
    await flush(60);
    const first = activeId(ctx.engine)!;

    jest.advanceTimersByTime(9_000);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle(2, 'new'));
    await flush(60);

    expect(activeId(ctx.engine)).toBe(first);
    expect(commanded(ctx)).toEqual([first]);
  });

  it("ends a song that never started once Palazzo's own bound has passed, and moves on", async () => {
    const ctx = context();
    const { first } = await restarted(ctx);

    jest.setSystemTime(at('00:20:56.990') + SONG_START_BOUND_MS - 1);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle(2, 'new'));
    await flush(60);
    expect(activeId(ctx.engine)).toBe(first);

    jest.setSystemTime(at('00:20:56.990') + SONG_START_BOUND_MS);
    ctx.engine.handlePalazzoSnapshot('radio-1', idle(3, 'new'));
    await flush(60);

    expect(activeId(ctx.engine)).not.toBe(first);
    expect(commanded(ctx)).toHaveLength(3);
    expect(endsOf(ctx, first)).toHaveLength(1);
  });

  it('ends it at once when Palazzo restarted again: the command went with the old process', async () => {
    const ctx = context();
    const { first } = await restarted(ctx);

    jest.setSystemTime(at('00:20:58.600'));
    ctx.engine.handlePalazzoSnapshot('radio-1', idle(1, 'newer'));
    await flush(60);

    expect(activeId(ctx.engine)).not.toBe(first);
    expect(commanded(ctx)).toHaveLength(3);
  });

  it('ends it at once when Palazzo says the request failed', async () => {
    const ctx = context();
    const { first } = await restarted(ctx);

    ctx.engine.handlePalazzoEvent('radio-1', {
      type: 'playout.request_failed',
      data: { playbackRequestId: first, reason: 'timeout' },
    });
    await flush(60);

    expect(activeId(ctx.engine)).not.toBe(first);
  });

  it('lets the first reading after an outage judge a command sent before it', async () => {
    const ctx = context();
    const { first } = await restarted(ctx);

    ctx.engine.handlePalazzoStatus('radio-1', {
      connection: 'unavailable',
    } as never);
    ctx.engine.handlePalazzoStatus('radio-1', {
      connection: 'connected',
    } as never);
    jest.setSystemTime(at('00:20:58.600'));
    ctx.engine.handlePalazzoSnapshot('radio-1', idle(2, 'new'));
    await flush(60);

    expect(activeId(ctx.engine)).not.toBe(first);
  });

  it('leaves a lost command to the watchdog, which still recovers it', async () => {
    const ctx = context();
    ctx.engine.setPalazzoTelemetry({
      isReconciled: () => true,
      currentState: () =>
        Promise.resolve({ ...idle(2, 'new'), live: { onAir: false } }),
    });
    const { first } = await restarted(ctx);
    expect(SONG_START_BOUND_MS).toBeLessThan(NO_PLAYBACK_BOUND_MS);

    await ctx.engine.checkPlayback();
    jest.advanceTimersByTime(NO_PLAYBACK_BOUND_MS);
    await ctx.engine.checkPlayback();
    await flush(60);

    expect(activeId(ctx.engine)).not.toBe(first);
    expect(endsOf(ctx, first)).toHaveLength(1);
  });
});
