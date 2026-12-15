import { Prisma } from '@prisma/client';
import {
  SIMILARITY_READY_WAIT_MS,
  SongExecutionEngine,
  ANNOUNCED_START_GRACE_MS,
} from './song-execution.engine';
import { Logger } from '@nestjs/common';
import { RadioMetricsService } from './radio-metrics.service';
import { AsRunService } from '../as-run/as-run.service';
import {
  PalazzoInstantRefusedException,
  type RadioService,
} from './radio.service';
import type { FlightService } from '../program/flight.service';
import type { PrismaService } from '../prisma.service';
import type { NowPlayingPublisherService } from './now-playing-publisher.service';
import type { PalazzoPlaybackState } from './palazzo-contract';

// Engine side of gaulatti/palazzo#40: the next song is announced while the
// current one plays, Palazzo starts it itself, and the engine promotes it.
// The fake Palazzo behaves as the pinned contract describes; nothing here
// depends on Palazzo's implementation.

const PROGRAM = 'radio-1';

type Song = {
  id: number;
  itemId: string;
  title: string;
  artist: string;
  url: string;
};

const SONGS: Song[] = Array.from({ length: 6 }, (_, i) => ({
  id: 100 + i,
  itemId: `item-${i + 1}`,
  title: `Track ${i + 1}`,
  artist: `Artist ${i + 1}`,
  url: `https://media.test/track-${i + 1}.mp3`,
}));
const MANUAL = {
  id: 200,
  title: 'Manual Pick',
  artist: 'Operator',
  url: 'https://media.test/manual.mp3',
};

function snapshot(
  bootId: string,
  sequence: number,
  track: { id: string; url: string } | null,
  capabilities?: string[],
): PalazzoPlaybackState {
  return {
    ...(capabilities ? { capabilities } : {}),
    schemaVersion: 1,
    instanceId: 'palazzo-a',
    bootId,
    sequence,
    availability: 'available',
    status: track ? 'playing' : 'idle',
    liquidsoap: {
      running: true,
      connected: true,
      staleSince: null,
      lastSampleAt: new Date().toISOString(),
    },
    track: track
      ? {
          playbackRequestId: track.id,
          title: null,
          artist: null,
          coverUrl: null,
          url: track.url,
          startedAt: new Date().toISOString(),
        }
      : null,
    intro: null,
    icecast: { connected: true },
    positionSeconds: 1,
    remainingSeconds: null,
    levels: {
      song: { rms: 0, peak: 0 },
      instant: { rms: 0, peak: 0 },
      output: { rms: 0, peak: 0 },
    },
  };
}

type AnnounceAnswer = 'accepted' | 'not_ready' | 'rejected' | 'unsupported';

/** Arguments of a recorded Palazzo call; tests read them by position. */
type Args = unknown[];

/** The playout upsert the engine writes; tests read the stored position. */
type Upsert = { update: { positionMs: number } };
type Write = Promise<unknown>;

/** The program-state lookup the heard-playout write goes through. */
type FindArgs = { select?: { id?: boolean } };

/** The slice of the Prisma mock the heard-playout test replaces. */
interface PrismaView {
  radioPlayoutHeard: unknown;
  programState: { findUnique: (args: FindArgs) => Promise<unknown> };
}

/**
 * A Palazzo per the contract, seen through RadioService: a song command and
 * a stop flush the announced song; an announcement replaces the previous one;
 * at the current song's end the announced song starts on its own (before the
 * end under overlap), or is withdrawn `not_ready` if it did not resolve.
 */
class FakePalazzo {
  engine!: SongExecutionEngine;
  current: { id: string; url: string } | null = null;
  queued: {
    id: string;
    url: string;
    bumper?: { playbackId: string; url: string };
  } | null = null;
  /** Spots this Palazzo put on air before an announced song (palazzo#50). */
  spots: string[] = [];
  commands: { url: string; id: string }[] = [];
  announced: {
    id: string;
    url: string;
    body: Record<string, unknown>;
    bumper?: { playbackId: string; url: string };
  }[] = [];
  withdrawals = 0;
  older = false;
  answer: (url: string) => AnnounceAnswer = () => 'accepted';
  notReadyAtEnd = false;
  heldAnswers: (() => void)[] = [];
  holdAnswers = false;
  settings: Record<string, unknown> = { bumperEnabled: false };
  /** An announced song whose gate already opened: it can no longer be replaced. */
  onAirEarly: { id: string; url: string } | null = null;

  readonly radioService = {
    getRadioSettings: jest.fn(() => Promise.resolve(this.settings)),
    playInstant: jest.fn<Promise<void>, Args>().mockResolvedValue(undefined),
    playSong: jest.fn(
      (
        _programId: string,
        url: string,
        _title?: string,
        _artist?: string,
        id?: string,
      ) => {
        this.commands.push({ url, id: id! });
        this.flush();
        this.current = { id: id!, url };
        return Promise.resolve({ ok: true, playbackRequestId: id });
      },
    ),
    announceNext: jest.fn(
      (
        _programId: string,
        song: { playbackId: string; url: string } & Record<string, unknown>,
        bumper?: { playbackId: string; url: string },
      ): Promise<AnnounceAnswer> => {
        if (this.older) return Promise.resolve('unsupported');
        const decide = (): AnnounceAnswer => {
          if (!this.current) return 'rejected';
          const result = this.answer(song.url);
          if (result === 'accepted') {
            this.queued = {
              id: song.playbackId,
              url: song.url,
              ...(bumper ? { bumper } : {}),
            };
          }
          return result;
        };
        this.announced.push({
          id: song.playbackId,
          url: song.url,
          body: song,
          ...(bumper ? { bumper } : {}),
        });
        if (!this.holdAnswers) return Promise.resolve(decide());
        return new Promise((resolve) =>
          this.heldAnswers.push(() => resolve(decide())),
        );
      },
    ),
    withdrawNext: jest.fn(() => {
      this.withdrawals += 1;
      // Too late to replace: a song whose gate opened is on air.
      const removed = this.queued !== null && this.queued !== this.onAirEarly;
      if (removed) this.queued = null;
      return Promise.resolve(removed);
    }),
  };

  releaseAnswers(): void {
    this.holdAnswers = false;
    for (const release of this.heldAnswers.splice(0)) release();
  }

  private flush(): void {
    if (this.queued) {
      this.event('playout.next_withdrawn', {
        playbackId: this.queued.id,
        reason: 'flushed',
      });
    }
    this.queued = null;
  }

  stop(): void {
    this.flush();
    this.current = null;
  }

  event(type: string, data: Record<string, unknown>): void {
    this.engine.handlePalazzoEvent(PROGRAM, { type, data } as never);
  }

  start(track = this.current!): void {
    this.event('track.started', {
      playbackRequestId: track.id,
      url: track.url,
    });
  }

  /** The current song reaches its cue-out. */
  endCurrent(options: { overlap?: boolean } = {}): void {
    const ended = this.current!;
    const next = this.queued;
    this.queued = null;
    if (next && this.notReadyAtEnd) {
      this.event('playout.next_withdrawn', {
        playbackId: next.id,
        reason: 'not_ready',
      });
      this.event('track.ended', { playbackRequestId: ended.id });
      this.current = null;
      return;
    }
    if (next && options.overlap && !next.bumper) this.start(next);
    this.event('track.ended', {
      playbackRequestId: ended.id,
      url: ended.url,
    });
    this.current = next;
    // With a spot announced, the spot plays first and the song at its end.
    if (next?.bumper) {
      this.spots.push(next.bumper.url);
      this.event('instant.started', { playbackId: next.bumper.playbackId });
      this.event('instant.ended', { playbackId: next.bumper.playbackId });
    }
    if (next && (!options.overlap || next.bumper)) this.start(next);
  }
}

function harness(
  options: {
    loop?: boolean;
    items?: Song[];
    clockedLog?: () => boolean;
    /** Library songs the catalogue lookup finds by audio address; without it the harness has no song model. */
    catalog?: {
      id: number;
      title: string;
      artist: string;
      audioUrl: string;
      coverUrl: string | null;
      durationMs: number | null;
    }[];
    metrics?: RadioMetricsService;
    intro?: number;
    similarity?: unknown;
    withoutSongId?: string;
    capabilities?: string[];
    mode?: 'autoplay' | 'shuffle';
    favoriteItemId?: string;
    lease?: { current: string };
    /** A second backend over the same database row and Palazzo, as after a deploy's handover. */
    takeOverFrom?: { palazzo: FakePalazzo; stored: () => unknown };
  } = {},
) {
  const items = options.items ?? SONGS;
  let programState = {
    programId: PROGRAM,
    type: 'radio',
    songSequence: {
      mode: options.mode ?? 'autoplay',
      loop: options.loop ?? true,
      intervalMs: 500,
      items: items.map((song) => ({
        id: song.itemId,
        kind: 'preset',
        title: song.title,
        artist: song.artist,
        coverUrl: '',
        audioUrl: song.url,
        durationMs: 180_000,
        ...(song.itemId === options.withoutSongId ? {} : { songId: song.id }),
        ...(song.itemId === options.favoriteItemId
          ? { highRotation: true }
          : {}),
      })),
    } as Record<string, unknown>,
    songQueue: [] as unknown[],
    songRotation: null as unknown,
    ...((options.takeOverFrom?.stored() ?? {}) as object),
  };
  const prisma = {
    ...(options.catalog
      ? {
          song: {
            findMany: jest.fn(({ where }: { where: { audioUrl: string } }) =>
              Promise.resolve(
                options.catalog!.filter(
                  (song) => song.audioUrl === where.audioUrl,
                ),
              ),
            ),
          },
        }
      : {}),
    asRunRecord: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    radioSettings: {
      findMany: jest.fn(() =>
        Promise.resolve([
          {
            palazzoUrl: 'http://palazzo:3100',
            bumperInterval: null,
            bumperInstantIds: [],
            programState,
          },
        ]),
      ),
    },
    songIntro: {
      findUnique: jest.fn(({ where }: { where: { songId: number } }) =>
        Promise.resolve(
          where.songId === options.intro
            ? {
                programId: PROGRAM,
                instant: {
                  audioUrl: 'https://media.test/intro.mp3',
                  volume: 1,
                  enabled: true,
                },
              }
            : null,
        ),
      ),
    },
    instant: {
      findUnique: jest.fn().mockResolvedValue({
        id: 1,
        name: 'Bumper',
        audioUrl: 'https://media.test/bumper.mp3',
      }),
    },
    radioPlayoutAnnounced: {
      upsert: jest.fn(({ update }: { update: Record<string, unknown> }) => {
        programState = { ...programState, playoutAnnounced: update } as never;
        return Promise.resolve({});
      }),
      deleteMany: jest.fn(() => {
        programState = { ...programState, playoutAnnounced: null } as never;
        return Promise.resolve({ count: 1 });
      }),
    },
    programState: {
      findUnique: jest.fn(() => Promise.resolve({ id: 1, ...programState })),
      update: jest.fn(({ data }: { data: Record<string, unknown> }) => {
        programState = { ...programState, ...data };
        return Promise.resolve(programState);
      }),
    },
  };
  const palazzo = options.takeOverFrom?.palazzo ?? new FakePalazzo();
  const metrics = options.metrics ?? new RadioMetricsService();
  const flight = {
    isClockedLogRunning: jest.fn(() => options.clockedLog?.() ?? false),
    handleSongEnded: jest.fn().mockResolvedValue({ ok: true }),
  };
  const engine = new SongExecutionEngine(
    palazzo.radioService as unknown as RadioService,
    flight as unknown as FlightService,
    prisma as unknown as PrismaService,
    {
      publishPlayback: jest.fn().mockResolvedValue(undefined),
      publishStopped: jest.fn().mockResolvedValue(undefined),
    } as unknown as NowPlayingPublisherService,
    metrics,
    options.similarity as never,
    undefined,
    options.lease as never,
  );
  palazzo.engine = engine;
  engine.setPalazzoTelemetry({ isReconciled: () => true });
  engine.registerRadioProgram(PROGRAM);
  // A backend that takes over reads its rotation from the database instead.
  if (!options.takeOverFrom)
    engine.handleSequenceUpdated(PROGRAM, programState.songSequence);
  let snapshotSequence = options.takeOverFrom ? 100 : 0;
  const idle = (bootId = 'boot-1') =>
    engine.handlePalazzoSnapshot(
      PROGRAM,
      snapshot(bootId, ++snapshotSequence, null, options.capabilities),
    );
  const playing = (track: { id: string; url: string }, bootId = 'boot-1') =>
    engine.handlePalazzoSnapshot(
      PROGRAM,
      snapshot(bootId, ++snapshotSequence, track, options.capabilities),
    );
  const sequence = () => programState.songSequence;
  const stored = () => programState;
  return {
    engine,
    palazzo,
    metrics,
    prisma,
    flight,
    idle,
    playing,
    sequence,
    stored,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    jest.advanceTimersByTime(1_000);
    for (let j = 0; j < 60; j += 1) await Promise.resolve();
  }
}

/** Start the session: the first song by command, started by Palazzo. */
async function onAir(h: ReturnType<typeof harness>) {
  h.idle();
  await settle();
  h.palazzo.start();
  await settle();
}

const urls = (list: { url: string }[]) => list.map((entry) => entry.url);

describe('next-song announcement and handoff', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('announces the successor when the active song starts and hands off without a command', async () => {
    const h = harness();
    await onAir(h);

    expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
    expect(h.palazzo.announced).toHaveLength(1);
    const announcement = h.palazzo.announced[0];
    expect(announcement.body).toEqual({
      playbackId: announcement.id,
      url: SONGS[1].url,
      title: SONGS[1].title,
      artist: SONGS[1].artist,
      coverUrl: '',
    });

    h.palazzo.endCurrent();
    await settle();

    expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[1].url);
    // The promoted song announces its own successor once it plays.
    expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url, SONGS[2].url]);
    expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
  });

  // The radio desk's walk 4: "Status delayed / No live clock" flashed once at a gapless handoff.
  it('does not call a promoted song stale while its start is on its way', async () => {
    const h = harness();
    await onAir(h);

    // The ending song's end arrives before the next song's start, as Palazzo can send them.
    h.engine.handlePalazzoEvent(PROGRAM, {
      type: 'track.ended',
      data: { playbackRequestId: h.palazzo.current!.id },
    });
    for (let j = 0; j < 60; j += 1) await Promise.resolve();

    expect(h.engine.getPlaybackState(PROGRAM)).toMatchObject({
      audioUrl: SONGS[1].url,
      telemetryStale: false,
    });
    // A start that never comes is still reported stale after the window.
    jest.advanceTimersByTime(16_000);
    expect(h.engine.getPlaybackState(PROGRAM)?.telemetryStale).toBe(true);
  });

  // The radio walk: the desk named the song behind a jingle as on air while the jingle played.
  it('says a jingle is chosen, then that it is on in front of the promoted song, then nothing', async () => {
    const h = harness({ capabilities: ['next.bumper'] });
    h.palazzo.settings = {
      bumperEnabled: true,
      bumperInterval: 1,
      bumperInstantIds: [1],
      bumperMode: 'sequential',
    };
    await onAir(h);
    const next = h.palazzo.queued!;
    const spot = { playbackId: next.bumper!.playbackId };
    const playback = () => h.engine.getPlaybackState(PROGRAM)!;
    expect(playback().jingleNext).toEqual({ name: 'Bumper' });
    expect(playback()).not.toHaveProperty('jingle');

    // The spot starts just before the ending song's end: that song is still on air.
    h.palazzo.event('instant.started', spot);
    expect(playback()).not.toHaveProperty('jingle');

    h.palazzo.event('track.ended', {
      playbackRequestId: h.palazzo.current!.id,
    });
    for (let j = 0; j < 60; j += 1) await Promise.resolve();
    expect(playback().audioUrl).toBe(SONGS[1].url);
    expect(playback().jingle).toEqual({ name: 'Bumper' });

    h.palazzo.event('instant.ended', spot);
    expect(playback()).not.toHaveProperty('jingle');
  });

  it.each([false, true])(
    'tells the desk of a commanded jingle, and that it is over unless a song replaced it (%s)',
    async (replaced) => {
      const h = harness();
      h.palazzo.settings = {
        bumperEnabled: true,
        bumperInterval: 1,
        bumperInstantIds: [1],
        bumperMode: 'sequential',
      };
      const jingles: (string | null)[] = [];
      h.engine.setBroadcastHandler((event) => {
        if (event.type === 'jingle_command') jingles.push(event.name);
      });
      await onAir(h);
      const state = h.engine['states'].get(PROGRAM)!;
      const song = state.activeSong;
      // Between two songs, as the commanded spot runs: nothing active.
      state.activeSong = null;
      const done = h.engine['maybeBumper'](PROGRAM);
      for (let j = 0; j < 60; j += 1) await Promise.resolve();
      expect(jingles).toEqual(['Bumper']);
      if (replaced) state.activeSong = song;
      await jest.advanceTimersByTimeAsync(8_000);
      await done;
      expect(jingles).toEqual(replaced ? ['Bumper'] : ['Bumper', null]);
    },
  );

  // gaulatti/alcantara#879 air audit: a Palazzo restart cut "mid-song" and the as-run log read like a natural end.
  describe('a Palazzo restart under a song', () => {
    const watch = (h: ReturnType<typeof harness>) => {
      const ends: { reason?: string; inferred?: true; at: Date }[] = [];
      const cuts: { title: string; cutAtMs: number }[] = [];
      h.engine.trackEvents$.subscribe((event) => {
        if (event.type === 'track.ended')
          ends.push({
            reason: event.endReason,
            inferred: event.inferred,
            at: event.at,
          });
      });
      h.engine.setBroadcastHandler((event) => {
        if (event.type === 'playout_restart_cut') cuts.push(event);
      });
      return { ends, cuts };
    };
    const heard = (h: ReturnType<typeof harness>, seconds: number) =>
      h.palazzo.event('playback.position', {
        playbackRequestId: h.palazzo.current!.id,
        positionSeconds: seconds,
        remainingSeconds: 180 - seconds,
      });

    it('closes the song as cut where it was last heard, tells the desk, and moves on', async () => {
      const h = harness();
      const seen = watch(h);
      await onAir(h);
      heard(h, 115);
      const lastHeard = Date.now();
      jest.advanceTimersByTime(8_000);
      h.palazzo.stop();
      h.idle('boot-2');
      await settle();

      expect(seen.cuts).toMatchObject([
        { title: SONGS[0].title, cutAtMs: 115_000 },
      ]);
      expect(seen.ends).toEqual([
        {
          reason: 'playout_restart',
          inferred: true,
          at: new Date(lastHeard),
        },
      ]);
      // Not sent again from the start: the rotation goes on with the next song.
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[1].url]);
    });

    it('takes a song with only seconds left, or an idle read of the same process, as an ordinary end', async () => {
      for (const [seconds, boot] of [
        [172, 'boot-2'],
        [115, 'boot-1'],
      ] as const) {
        const h = harness();
        const seen = watch(h);
        await onAir(h);
        heard(h, seconds);
        h.palazzo.stop();
        h.idle(boot);
        await settle();
        expect(seen.cuts).toEqual([]);
        expect(seen.ends.map((end) => end.reason)).toEqual([undefined]);
      }
    });

    it('claims no cut for a song Palazzo never reported a position for, or still plays', async () => {
      // Nothing on air when Palazzo restarted.
      const quiet = harness();
      const nothing = watch(quiet);
      quiet.idle();
      quiet.engine['states'].get(PROGRAM)!.activeSong = null;
      quiet.idle('boot-2');
      await settle();
      expect(nothing.cuts).toEqual([]);

      // Commanded, and the restart came before Palazzo reported it at all.
      const silent = harness();
      const seen = watch(silent);
      silent.idle();
      await settle();
      silent.palazzo.stop();
      silent.idle('boot-2');
      await settle();
      expect(seen.cuts).toEqual([]);

      const kept = harness();
      const still = watch(kept);
      await onAir(kept);
      heard(kept, 60);
      kept.playing(kept.palazzo.current!, 'boot-2');
      await settle();
      expect(still.cuts).toEqual([]);
      expect(still.ends).toEqual([]);
    });
  });

  // The backend and Palazzo restarting together (a host reboot): nothing in memory says what was on air.
  describe('a cut noticed by a backend that has just started', () => {
    const heard = (patch: Record<string, unknown> = {}) => ({
      bootId: 'boot-1',
      playbackRequestId: 'req-before',
      positionMs: 115_000,
      durationMs: 180_000,
      title: 'Fictional song',
      artist: 'Fictional artist',
      audioUrl: SONGS[0].url,
      heardAt: new Date(Date.now() - 20_000),
      ...patch,
    });
    const booted = async (
      stored: ReturnType<typeof heard> | null,
      states: string[] | Error = ['started'],
    ) => {
      const h = harness();
      const findMany = jest.fn(() =>
        states instanceof Error
          ? Promise.reject(states)
          : Promise.resolve(states.map((state) => ({ state }))),
      );
      (h.prisma as unknown as Record<string, unknown>).asRunRecord = {
        findMany,
      };
      const ends: { id: string; reason?: string; at: Date }[] = [];
      const cuts: { cutAtMs: number }[] = [];
      h.engine.trackEvents$.subscribe((event) => {
        if (event.type === 'track.ended')
          ends.push({
            id: event.playbackRequestId,
            reason: event.endReason,
            at: event.at,
          });
      });
      h.engine.setBroadcastHandler((event) => {
        if (event.type === 'playout_restart_cut') cuts.push(event);
      });
      await h.engine['recallHeardPlayout'](PROGRAM, stored);
      return { h, ends, cuts, findMany };
    };

    it('closes the stored song as cut when Palazzo is a new process, once', async () => {
      const stored = heard();
      const s = await booted(stored);
      s.h.idle('boot-2');
      s.h.idle('boot-3');
      await settle();
      expect(s.ends.filter((end) => end.id === 'req-before')).toEqual([
        { id: 'req-before', reason: 'playout_restart', at: stored.heardAt },
      ]);
      expect(s.cuts).toMatchObject([{ cutAtMs: 115_000 }]);
      expect(s.findMany).toHaveBeenCalledWith({
        where: { programId: PROGRAM, playbackRequestId: 'req-before' },
        select: { state: true },
      });
    });

    it('claims nothing for the same Palazzo, a song near its end, a closed or unknown play, or an unreadable log', async () => {
      const cases: [Parameters<typeof booted>, string][] = [
        [[heard()], 'boot-1'],
        // Palazzo is a new process but already plays the stored request again.
        [[heard({ playbackRequestId: 'req-before' })], 'playing-it'],
        [[heard({ positionMs: 166_000 })], 'boot-2'],
        [[heard(), ['started', 'ended']], 'boot-2'],
        [[heard(), []], 'boot-2'],
        [[heard(), new Error('down')], 'boot-2'],
        [[null], 'boot-2'],
      ];
      for (const [args, boot] of cases) {
        const s = await booted(...args);
        if (boot === 'playing-it')
          s.h.playing({ id: 'req-before', url: SONGS[0].url }, 'boot-2');
        else s.h.idle(boot);
        await settle();
        expect(s.cuts).toEqual([]);
        expect(s.ends).toEqual([]);
      }
    });

    it('stores what Palazzo reports, at most every 5 s for one song', async () => {
      const h = harness();
      const upsert = jest.fn<Write, [Upsert]>().mockResolvedValue({});
      const prisma = h.prisma as unknown as PrismaView;
      prisma.radioPlayoutHeard = { upsert };
      const find = prisma.programState.findUnique;
      prisma.programState.findUnique = jest.fn((args: FindArgs) =>
        args.select?.id ? Promise.resolve({ id: 7 }) : find(args),
      );
      await onAir(h);
      const report = (seconds: number) =>
        h.palazzo.event('playback.position', {
          playbackRequestId: h.palazzo.current!.id,
          positionSeconds: seconds,
          remainingSeconds: 180 - seconds,
        });
      report(1);
      jest.advanceTimersByTime(2_000);
      report(3);
      jest.advanceTimersByTime(4_000);
      report(7);
      await settle();
      const stored = upsert.mock.calls.map(([call]) => call.update.positionMs);
      expect(stored.at(-1)).toBe(7_000);
      expect(stored).not.toContain(3_000);
      expect(upsert.mock.lastCall![0]).toMatchObject({
        where: { programStateId: 7 },
        create: { programStateId: 7, bootId: 'boot-1', durationMs: 180_000 },
      });

      // A program with no row is not written.
      const writes = upsert.mock.calls.length;
      prisma.programState.findUnique = jest.fn((args: FindArgs) =>
        args.select?.id ? Promise.resolve(null) : find(args),
      );
      jest.advanceTimersByTime(6_000);
      report(9);
      await settle();
      expect(upsert.mock.calls).toHaveLength(writes);
      prisma.programState.findUnique = jest.fn((args: FindArgs) =>
        args.select?.id ? Promise.resolve({ id: 7 }) : find(args),
      );

      // A write that fails is counted, never thrown into the song.
      upsert.mockRejectedValueOnce(new Error('down'));
      const degraded = jest.spyOn(h.metrics, 'recordEngineDegraded');
      jest.advanceTimersByTime(6_000);
      report(13);
      await settle();
      expect(degraded).toHaveBeenCalledWith('playout_heard');
    });
  });

  it('accepts the announced start under overlap and records one start and one end per song', async () => {
    const h = harness();
    const store = asRunStore();
    const asRun = new AsRunService(
      store.prisma as unknown as PrismaService,
      { teamId: 0 } as never,
      h.engine,
    );
    asRun.onModuleInit();
    const events: string[] = [];
    const subscription = h.engine.trackEvents$.subscribe((event) =>
      events.push(`${event.type}:${event.url}`),
    );
    await onAir(h);

    for (let n = 0; n < 4; n += 1) {
      jest.setSystemTime(Date.now() + 180_000);
      h.palazzo.endCurrent({ overlap: n % 2 === 0 });
      await settle();
    }
    asRun.onModuleDestroy();
    subscription.unsubscribe();

    expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
    expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 4 });
    // Overlap: the next start before the previous end; otherwise end, then start.
    expect(events).toEqual([
      `track.started:${SONGS[0].url}`,
      `track.started:${SONGS[1].url}`,
      `track.ended:${SONGS[0].url}`,
      `track.ended:${SONGS[1].url}`,
      `track.started:${SONGS[2].url}`,
      `track.started:${SONGS[3].url}`,
      `track.ended:${SONGS[2].url}`,
      `track.ended:${SONGS[3].url}`,
      `track.started:${SONGS[4].url}`,
    ]);
    const byId = new Map<string, string[]>();
    for (const row of store.rows) {
      byId.set(row.playbackRequestId, [
        ...(byId.get(row.playbackRequestId) ?? []),
        row.state,
      ]);
    }
    // Five songs on air; the last is still playing.
    expect([...byId.values()]).toEqual([
      ['started', 'ended'],
      ['started', 'ended'],
      ['started', 'ended'],
      ['started', 'ended'],
      ['started'],
    ]);
  });

  it('re-announces when the queue changes and promotes the queued song through its claim', async () => {
    const h = harness();
    await onAir(h);

    const [entry] = await h.engine.enqueueSong(PROGRAM, SONGS[4].itemId);
    await settle();
    expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url, SONGS[4].url]);

    // Reordering an unchanged queue keeps the announcement.
    await h.engine.reorderSongQueue(PROGRAM, [entry.id]);
    await settle();
    expect(h.palazzo.announced).toHaveLength(2);

    h.palazzo.endCurrent();
    await settle();

    expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
    expect(h.engine.getPlaybackState(PROGRAM)).toEqual(
      expect.objectContaining({
        audioUrl: SONGS[4].url,
        queueEntryId: entry.id,
      }),
    );
    expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
  });

  // Yakko's pre-read of #804's Play Next fix: an announced queue head is claimed under the announcement's ID at the
  // handoff. An announcement is not a song command, so that ID is never marked as sent and the head is promoted, not
  // dropped as a stale claim.
  it('promotes an announced queue head at the handoff without marking its ID as sent', async () => {
    const h = harness();
    await onAir(h);
    const [entry] = await h.engine.enqueueSong(PROGRAM, SONGS[4].itemId);
    await settle();
    const announcedId = h.palazzo.announced[h.palazzo.announced.length - 1].id;
    h.palazzo.endCurrent();
    await settle();
    expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
    expect(h.engine.getPlaybackState(PROGRAM)).toEqual(
      expect.objectContaining({
        audioUrl: SONGS[4].url,
        queueEntryId: entry.id,
      }),
    );
    const state = (
      h.engine as unknown as {
        states: Map<string, { sentRequestIds?: Set<string> }>;
      }
    ).states.get(PROGRAM)!;
    expect(state.sentRequestIds?.has(announcedId) ?? false).toBe(false);
    expect(
      h.metrics.snapshot().songQueueActions['stale-claim-dropped'],
    ).toBeUndefined();
    expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
  });

  it('withdraws when the successor goes away and announces again when it returns', async () => {
    const h = harness();
    await onAir(h);

    h.engine.handleSequenceUpdated(PROGRAM, {
      ...h.sequence(),
      mode: 'manual',
    });
    await settle();
    expect(h.palazzo.withdrawals).toBe(1);
    expect(h.palazzo.queued).toBeNull();

    // Nothing announced: no second withdrawal.
    h.engine.handleSequenceUpdated(PROGRAM, {
      ...h.sequence(),
      mode: 'manual',
    });
    await settle();
    expect(h.palazzo.withdrawals).toBe(1);

    h.engine.handleSequenceUpdated(PROGRAM, h.sequence());
    await settle();
    expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url, SONGS[1].url]);
    expect(h.palazzo.announced[0].id).not.toBe(h.palazzo.announced[1].id);
  });

  describe('does not announce', () => {
    it('when a bumper is due after the song', async () => {
      const h = harness();
      h.palazzo.settings = {
        bumperEnabled: true,
        bumperInterval: 1,
        bumperInstantIds: [1],
        bumperMode: 'sequential',
      };
      await onAir(h);
      expect(h.palazzo.announced).toEqual([]);
    });

    it('when the successor has an intro', async () => {
      const h = harness({ intro: SONGS[1].id });
      await onAir(h);
      expect(h.palazzo.announced).toEqual([]);
    });

    it('while a clocked flight log runs', async () => {
      let clocked = false;
      const h = harness({ clockedLog: () => clocked });
      await onAir(h);
      expect(h.palazzo.announced).toHaveLength(1);

      clocked = true;
      h.engine.handleSequenceUpdated(PROGRAM, h.sequence());
      await settle();
      expect(h.palazzo.withdrawals).toBe(1);
    });

    // gaulatti/alcantara#124: a block waiting for the song on air decides what follows it.
    it('when the announcement is reviewed for a rundown block', async () => {
      let clocked = false;
      const h = harness({ clockedLog: () => clocked });
      await onAir(h);
      h.engine.reviewAnnouncement('nowhere');
      await settle();
      expect(h.palazzo.withdrawals).toBe(0);

      clocked = true;
      h.engine.reviewAnnouncement(PROGRAM);
      await settle();
      expect(h.palazzo.withdrawals).toBe(1);
    });

    it('when there is no successor', async () => {
      const h = harness({ loop: false, items: SONGS.slice(0, 1) });
      await onAir(h);
      expect(h.palazzo.announced).toEqual([]);
    });

    it('when the queue head is already claimed', async () => {
      const h = harness();
      await onAir(h);
      h.engine.handleQueueUpdated(PROGRAM, [
        {
          id: 'entry-x',
          itemId: SONGS[3].itemId,
          enqueuedAt: 1,
          active: true,
          playbackRequestId: 'other',
        },
      ]);
      await settle();
      expect(h.palazzo.withdrawals).toBe(1);
    });

    it('when the queue head no longer resolves to a playable song', async () => {
      const h = harness();
      await onAir(h);
      h.engine.handleQueueUpdated(PROGRAM, [
        { id: 'entry-x', itemId: 'missing', enqueuedAt: 1 },
      ]);
      await settle();
      expect(h.palazzo.withdrawals).toBe(1);
    });

    it('to an older Palazzo, until its boot changes', async () => {
      const h = harness();
      h.palazzo.older = true;
      await onAir(h);
      expect(h.palazzo.announced).toHaveLength(0);
      expect(h.palazzo.radioService.announceNext).toHaveBeenCalledTimes(1);

      h.engine.handleSequenceUpdated(PROGRAM, h.sequence());
      await settle();
      expect(h.palazzo.radioService.announceNext).toHaveBeenCalledTimes(1);

      // A new boot may be a newer Palazzo.
      h.palazzo.older = false;
      h.playing(h.palazzo.current!, 'boot-2');
      h.engine.handleSequenceUpdated(PROGRAM, h.sequence());
      await settle();
      expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url]);
    });
  });

  describe('operator commands after an announcement', () => {
    it('manual pick: today command, the announced song never plays', async () => {
      const h = harness();
      await onAir(h);
      const announced = h.palazzo.queued!;

      h.engine.handleManualSong(
        PROGRAM,
        MANUAL.url,
        MANUAL.title,
        MANUAL.artist,
        180_000,
      );
      await settle();

      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, MANUAL.url]);
      expect(h.palazzo.queued).toBeNull();
      h.palazzo.start();
      await settle();
      // A late start of the flushed song is not the engine's.
      h.palazzo.start(announced);
      await settle();
      expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(MANUAL.url);
      // The manual song announces the playlist successor again.
      expect(h.palazzo.announced.at(-1)?.id).not.toBe(announced.id);
    });

    it('stop: the announced song never plays and nothing is announced', async () => {
      const h = harness();
      await onAir(h);

      h.palazzo.stop();
      h.engine.handleStopSong(PROGRAM);
      await settle();

      expect(h.palazzo.queued).toBeNull();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
      expect(h.engine.getPlaybackState(PROGRAM)).toBeNull();
      expect(h.palazzo.withdrawals).toBe(0);
    });

    it('skip to the announced song itself: today command under a new ID', async () => {
      const h = harness();
      await onAir(h);
      const announced = h.palazzo.queued!;

      h.engine.handleManualSong(
        PROGRAM,
        SONGS[1].url,
        SONGS[1].title,
        SONGS[1].artist,
        180_000,
      );
      await settle();

      const skip = h.palazzo.commands[1];
      expect(skip.url).toBe(SONGS[1].url);
      expect(skip.id).not.toBe(announced.id);
    });

    it('closes an announced song that already started under overlap', async () => {
      const h = harness();
      const store = asRunStore();
      const asRun = new AsRunService(
        store.prisma as unknown as PrismaService,
        { teamId: 0 } as never,
        h.engine,
      );
      asRun.onModuleInit();
      await onAir(h);
      const announced = h.palazzo.queued!;
      h.palazzo.start(announced);
      await settle();

      h.palazzo.stop();
      h.engine.handleStopSong(PROGRAM);
      await settle();
      asRun.onModuleDestroy();

      expect(
        store.rows
          .filter((row) => row.playbackRequestId === announced.id)
          .map((row) => [row.state, row.endReason]),
      ).toEqual([
        ['started', null],
        ['ended', 'stopped'],
      ]);
    });
  });

  describe('the end race', () => {
    it('commands the chosen song at once and records the announced one as started and preempted, never counted', async () => {
      const h = harness();
      const store = asRunStore();
      const asRun = new AsRunService(
        store.prisma as unknown as PrismaService,
        { teamId: 0 } as never,
        h.engine,
      );
      asRun.onModuleInit();
      await onAir(h);
      const first = h.palazzo.current!;
      const announced = h.palazzo.queued!;

      // A last-moment queue change: its announcement is still unanswered
      // when the song ends, so Palazzo starts the one it already had.
      h.palazzo.holdAnswers = true;
      await h.engine.enqueueSong(PROGRAM, SONGS[4].itemId);
      await settle();
      jest.setSystemTime(Date.now() + 180_000);
      h.palazzo.endCurrent();
      await settle();

      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[4].url]);
      expect(h.metrics.snapshot().handoffs).toEqual({ race_replaced: 1 });
      h.palazzo.releaseAnswers();
      h.palazzo.start();
      await settle();
      asRun.onModuleDestroy();

      expect(
        store.rows
          .filter((row) => row.playbackRequestId === announced.id)
          .map((row) => [row.state, row.endReason]),
      ).toEqual([
        ['started', null],
        ['ended', 'preempted'],
      ]);
      expect(
        store.rows.filter(
          (row) => row.playbackRequestId === first.id && row.state === 'ended',
        ),
      ).toHaveLength(1);
      const sx = await asRun.export(PROGRAM, { format: 'soundexchange' });
      expect(sx).not.toContain(SONGS[1].title);
      expect(sx).toContain(`${SONGS[0].title},,,,1`);
    });

    it('records a start that arrives after the replacing command as started and preempted', async () => {
      const h = harness();
      const store = asRunStore();
      const asRun = new AsRunService(
        store.prisma as unknown as PrismaService,
        { teamId: 0 } as never,
        h.engine,
      );
      asRun.onModuleInit();
      await onAir(h);
      const announced = h.palazzo.queued!;
      h.palazzo.holdAnswers = true;
      await h.engine.enqueueSong(PROGRAM, SONGS[4].itemId);
      await settle();

      // Palazzo has not yet started the announced song when the end arrives.
      h.palazzo.queued = null;
      h.palazzo.endCurrent();
      await settle();
      h.palazzo.start(announced);
      await settle();
      asRun.onModuleDestroy();

      expect(
        store.rows
          .filter((row) => row.playbackRequestId === announced.id)
          .map((row) => [row.state, row.endReason]),
      ).toEqual([
        ['started', null],
        ['ended', 'preempted'],
      ]);
      expect(h.metrics.snapshot().handoffs).toEqual({ race_replaced: 1 });
    });

    it('keeps at most the latest preempted announcements', async () => {
      const h = harness();
      await onAir(h);
      const preempted: string[] = [];
      for (let n = 0; n < 40; n += 1) {
        h.palazzo.holdAnswers = true;
        h.engine.handleSequenceUpdated(PROGRAM, {
          ...h.sequence(),
          mode: 'manual',
        });
        await settle();
        h.engine.handleSequenceUpdated(PROGRAM, h.sequence());
        await settle();
        preempted.push(h.palazzo.announced.at(-1)!.id);
        h.palazzo.queued = null;
        h.palazzo.endCurrent();
        await settle();
        h.palazzo.releaseAnswers();
        h.palazzo.start();
        await settle();
      }
      expect(h.metrics.snapshot().handoffs).toEqual({ command: 40 });

      const recorded: string[] = [];
      const subscription = h.engine.trackEvents$.subscribe((event) =>
        recorded.push(event.playbackRequestId),
      );
      // The oldest preempted IDs were dropped; the latest are still known.
      h.palazzo.start({ id: preempted[0], url: SONGS[1].url });
      h.palazzo.start({ id: preempted[39], url: SONGS[1].url });
      subscription.unsubscribe();
      expect(recorded).toEqual([preempted[39], preempted[39]]);
    });
  });

  describe('an announced song that is late or unreachable', () => {
    it('422: the current song is untouched and the next goes by command at its end', async () => {
      const h = harness();
      h.palazzo.answer = () => 'not_ready';
      await onAir(h);
      expect(h.palazzo.queued).toBeNull();

      h.palazzo.endCurrent();
      await settle();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[1].url]);
      expect(h.metrics.snapshot().handoffs).toEqual({ command: 1 });
    });

    it('not_ready withdrawal before the end: the next goes by command', async () => {
      const h = harness();
      await onAir(h);
      h.palazzo.event('playout.next_withdrawn', {
        playbackId: h.palazzo.queued!.id,
        reason: 'not_ready',
      });
      h.palazzo.queued = null;

      h.palazzo.endCurrent();
      await settle();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[1].url]);
    });

    it('not_ready withdrawal after promotion: the next is commanded at once', async () => {
      const h = harness();
      await onAir(h);
      const announced = h.palazzo.queued!;

      // The end arrives first and the engine promotes before the withdrawal.
      h.palazzo.queued = null;
      h.palazzo.endCurrent();
      await settle();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
      h.palazzo.event('playout.next_withdrawn', {
        playbackId: announced.id,
        reason: 'not_ready',
      });
      await settle();

      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[1].url]);
      expect(h.palazzo.commands[1].id).not.toBe(announced.id);
      h.palazzo.start();
      await settle();
      expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[1].url);
    });

    it('ignores withdrawals for other reasons or other songs', async () => {
      const h = harness();
      await onAir(h);
      h.palazzo.event('playout.next_withdrawn', {
        playbackId: h.palazzo.queued!.id,
        reason: 'replaced',
      });
      h.palazzo.event('playout.next_withdrawn', {
        playbackId: 'unknown',
        reason: 'not_ready',
      });
      h.palazzo.endCurrent();
      await settle();
      expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
    });

    it('not_ready at the end itself: the next goes by command', async () => {
      const h = harness();
      await onAir(h);
      h.palazzo.notReadyAtEnd = true;
      h.palazzo.endCurrent();
      await settle();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[1].url]);
    });
  });

  describe('snapshots', () => {
    it('a playing snapshot of the announced song does not supersede the current one', async () => {
      const h = harness();
      await onAir(h);
      h.playing(h.palazzo.queued!);
      await settle();
      expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[0].url);
      h.palazzo.endCurrent();
      await settle();
      expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
    });

    it('a snapshot of the announced song is its inferred start when the event is missing', async () => {
      const h = harness();
      const store = asRunStore();
      const asRun = new AsRunService(
        store.prisma as unknown as PrismaService,
        { teamId: 0 } as never,
        h.engine,
      );
      asRun.onModuleInit();
      await onAir(h);
      const announced = h.palazzo.queued!;
      // Overlap began, but the start event was lost; the snapshot shows it.
      h.playing(announced);
      h.playing(announced);
      await settle();
      // The late real start adds nothing.
      h.palazzo.start(announced);
      h.palazzo.endCurrent();
      await settle();
      asRun.onModuleDestroy();

      expect(
        store.rows
          .filter((row) => row.playbackRequestId === announced.id)
          .map((row) => [row.state, row.inferred]),
      ).toEqual([['started', true]]);
      expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
    });

    it('a snapshot without a start time infers the start now', async () => {
      const h = harness();
      const events: { inferred?: boolean; at: Date }[] = [];
      const subscription = h.engine.trackEvents$.subscribe((event) =>
        events.push(event),
      );
      await onAir(h);
      const state = snapshot('boot-1', 99, h.palazzo.queued);
      state.track!.startedAt = 'not a time';
      h.engine.handlePalazzoSnapshot(PROGRAM, state);
      subscription.unsubscribe();
      expect(events.at(-1)).toEqual(
        expect.objectContaining({ inferred: true, at: new Date(Date.now()) }),
      );
    });

    it('an idle snapshot drops an announcement that never started', async () => {
      const h = harness();
      await onAir(h);
      h.palazzo.queued = null;
      h.palazzo.current = null;
      h.idle();
      await settle();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[1].url]);
      expect(h.metrics.snapshot().handoffs).toEqual({ command: 1 });
    });

    it("counts a promoted song once when #168's inferred end and a late real end both arrive", async () => {
      const h = harness();
      const store = asRunStore();
      const asRun = new AsRunService(
        store.prisma as unknown as PrismaService,
        { teamId: 0 } as never,
        h.engine,
      );
      asRun.onModuleInit();
      await onAir(h);
      h.palazzo.endCurrent({ overlap: true });
      await settle();
      const promoted = h.palazzo.current!;

      // The promoted song's end is lost; Palazzo later reports idle.
      h.palazzo.current = null;
      h.palazzo.queued = null;
      h.idle();
      await settle();
      h.palazzo.event('track.ended', { playbackRequestId: promoted.id });
      await settle();
      asRun.onModuleDestroy();

      const ended = store.rows.filter(
        (row) => row.playbackRequestId === promoted.id && row.state === 'ended',
      );
      expect(ended).toEqual([expect.objectContaining({ inferred: true })]);
    });
  });

  describe('ends that command nothing themselves', () => {
    it('withdraws the announced song when nothing follows', async () => {
      const h = harness();
      await onAir(h);
      h.engine.handleSequenceUpdated(PROGRAM, {
        ...h.sequence(),
        items: [],
      });
      // The withdrawal of the previous refresh is still pending.
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.withdrawals).toBeGreaterThanOrEqual(1);
      expect(h.palazzo.commands).toHaveLength(1);
    });

    it('withdraws when a clocked log takes over at the end', async () => {
      let clocked = false;
      const h = harness({ clockedLog: () => clocked });
      await onAir(h);
      clocked = true;
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.withdrawals).toBe(1);
      expect(h.metrics.snapshot().handoffs).toEqual({});
    });
  });

  describe('compatibility', () => {
    async function runSession(h: ReturnType<typeof harness>) {
      await onAir(h);
      for (let n = 0; n < 5; n += 1) {
        h.palazzo.endCurrent();
        await settle();
        if (h.palazzo.commands.length > n + 1) {
          h.palazzo.start();
          await settle();
        }
      }
      return h.palazzo.radioService.playSong.mock.calls.map((call) => {
        const args = call as unknown[];
        return [
          args[0],
          args[1],
          args[2],
          args[3],
          typeof args[4],
          args[5],
          args[6],
        ];
      });
    }

    it('a session with no announcement accepted sends exactly the commands of today', async () => {
      const today = harness();
      delete (
        today.palazzo.radioService as Partial<typeof today.palazzo.radioService>
      ).announceNext;
      const rejected = harness();
      rejected.palazzo.answer = () => 'rejected';

      const expected = SONGS.map((song) => [
        PROGRAM,
        song.url,
        song.title,
        song.artist,
        'string',
        '',
        undefined,
      ]);
      expect(await runSession(today)).toEqual(expected);
      expect(await runSession(rejected)).toEqual(expected);
      expect(rejected.metrics.snapshot().handoffs).toEqual({ command: 5 });
    });

    it('an older Palazzo (404) gets exactly the commands of today and one announcement attempt', async () => {
      const older = harness();
      older.palazzo.older = true;
      const commands = await runSession(older);

      expect(commands).toEqual(
        SONGS.map((song) => [
          PROGRAM,
          song.url,
          song.title,
          song.artist,
          'string',
          '',
          undefined,
        ]),
      );
      expect(older.palazzo.radioService.announceNext).toHaveBeenCalledTimes(1);
      expect(older.palazzo.radioService.withdrawNext).not.toHaveBeenCalled();
    });
  });

  describe('metrics', () => {
    it('exposes the two counters with bounded labels only', async () => {
      const h = harness();
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();

      const text = h.metrics.render();
      const lines = text
        .split('\n')
        .filter((line) =>
          /^alcantara_radio_(next_announcements|handoffs)_total/.test(line),
        );
      expect(lines).toEqual([
        'alcantara_radio_next_announcements_total{result="accepted"} 0',
        'alcantara_radio_next_announcements_total{result="not_ready"} 0',
        'alcantara_radio_next_announcements_total{result="rejected"} 0',
        'alcantara_radio_next_announcements_total{result="unsupported"} 0',
        'alcantara_radio_next_announcements_total{result="withdrawn"} 0',
        'alcantara_radio_handoffs_total{path="preloaded"} 1',
        'alcantara_radio_handoffs_total{path="command"} 0',
        'alcantara_radio_handoffs_total{path="race_replaced"} 0',
      ]);
      h.metrics.recordHandoff('other' as never);
      h.metrics.recordNextAnnouncement('other' as never);
      h.metrics.recordNextAnnouncement('accepted');
      expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
      expect(h.metrics.snapshot().nextAnnouncements).toEqual({ accepted: 1 });
    });

    it('a metrics failure never affects the handoff', async () => {
      const metrics = new RadioMetricsService();
      metrics.recordHandoff = () => {
        throw new Error('metrics down');
      };
      const h = harness({ metrics });
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();
      expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[1].url);
    });
  });

  describe('only an order-determined successor is announced', () => {
    function withDurations(h: ReturnType<typeof harness>, startedAt: number) {
      h.engine.handleSequenceUpdated(PROGRAM, {
        ...h.sequence(),
        startedAt,
        items: (h.sequence().items as Record<string, unknown>[]).map(
          (entry) => ({ ...entry, durationMs: 6000 }),
        ),
      });
    }

    it('announces after a normal operator start, the item the end selects', async () => {
      const h = harness();
      withDurations(h, Date.now());
      await onAir(h);
      expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url]);
      h.palazzo.endCurrent();
      await settle();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
      expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
    });

    it('announces the item the end selects even when the song outlasts the playlist timing', async () => {
      const h = harness();
      withDurations(h, Date.now());
      h.idle();
      await settle();
      // An operator takes a playlist song on air with a longer duration than
      // the playlist's own items.
      h.engine.handleManualSong(
        PROGRAM,
        SONGS[2].url,
        SONGS[2].title,
        SONGS[2].artist,
        190_000,
      );
      await settle();
      h.palazzo.start();
      await settle();
      expect(urls(h.palazzo.announced)).toEqual([SONGS[3].url]);
      jest.setSystemTime(Date.now() + 190_000);
      h.palazzo.endCurrent();
      await settle();
      expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
    });

    it('announces through a nested sequence whose cursor the end advances', async () => {
      const h = harness();
      const items = h.sequence().items as Record<string, unknown>[];
      h.engine.handleSequenceUpdated(PROGRAM, {
        ...h.sequence(),
        startedAt: Date.now(),
        items: [
          {
            id: 'block',
            kind: 'sequence',
            label: 'Block',
            sequence: {
              mode: 'autoplay',
              loop: false,
              intervalMs: 500,
              startedAt: Date.now(),
              items: items
                .slice(0, 3)
                .map((entry) => ({ ...entry, durationMs: 6000 })),
            },
          },
          ...items.slice(3).map((entry) => ({ ...entry, durationMs: 6000 })),
        ],
      });
      await onAir(h);
      expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url]);
      h.palazzo.endCurrent();
      await settle();
      expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
    });

    it('announces the cursor item after a queued song, even on an epoch-anchored playlist (#176)', async () => {
      const h = harness();
      // Before #176 the song after a queued one was chosen by elapsed time
      // from the playlist stamp and was not announced. It is now the cursor
      // item by position, so it is order-determined and announced.
      withDurations(h, 0);
      await onAir(h);
      await h.engine.enqueueSong(PROGRAM, SONGS[5].itemId);
      await settle();
      h.palazzo.endCurrent();
      await settle();
      expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[5].url);
      expect(h.palazzo.announced.at(-1)?.url).toBe(SONGS[1].url);
      jest.setSystemTime(Date.now() + 6000);
      h.palazzo.endCurrent();
      await settle();
      expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[1].url);
      expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 2 });
    });

    it('holds the successor chosen for the expected end even when a favourite comes due before a late end', async () => {
      const h = harness();
      const items = (h.sequence().items as Record<string, unknown>[]).map(
        (entry, i) => ({ ...entry, durationMs: 6000, highRotation: i === 0 }),
      );
      h.engine.handleSequenceUpdated(PROGRAM, {
        ...h.sequence(),
        startedAt: Date.now(),
        items,
      });
      // The favorite plays first and is recorded at its start.
      await onAir(h);
      const favoritePlayedAt = Date.now();
      expect(h.palazzo.current?.url).toBe(SONGS[0].url);
      // The next song starts 20 s before the favorite is due again (30 min):
      // it is not due at that song's expected end (6 s later).
      jest.setSystemTime(favoritePlayedAt + 30 * 60_000 - 20_000);
      h.palazzo.endCurrent();
      await settle();
      expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[1].url);
      // The successor chosen for its expected end is announced.
      expect(h.palazzo.announced.at(-1)?.url).toBe(SONGS[2].url);
      // It ends a minute late, after the favorite came due: the held choice
      // plays, with no command, and the favorite waits for the next change.
      jest.setSystemTime(favoritePlayedAt + 30 * 60_000 + 60_000);
      h.palazzo.endCurrent();
      await settle();
      expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[2].url);
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
      expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 2 });
      expect(h.palazzo.announced.at(-1)?.url).toBe(SONGS[0].url);
    });
  });

  describe('edge cases', () => {
    it('an operator pick during the announcement lookup announces nothing for the replaced song', async () => {
      const h = harness();
      h.idle();
      await settle();
      let releaseSettings!: () => void;
      h.palazzo.radioService.getRadioSettings.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseSettings = () => resolve(h.palazzo.settings);
          }),
      );
      h.palazzo.start();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      // The lookup is waiting; the operator takes another song on air.
      h.engine.handleManualSong(
        PROGRAM,
        MANUAL.url,
        MANUAL.title,
        MANUAL.artist,
        180_000,
      );
      releaseSettings();
      await settle();
      expect(h.palazzo.announced).toEqual([]);
    });

    it.each(['not_ready', 'rejected'] as const)(
      'withdraws the accepted announcement at once when a re-announcement is refused (%s)',
      async (answer) => {
        const h = harness();
        const store = asRunStore();
        const asRun = new AsRunService(
          store.prisma as unknown as PrismaService,
          { teamId: 0 } as never,
          h.engine,
        );
        asRun.onModuleInit();
        await onAir(h);
        const accepted = h.palazzo.queued!;
        h.palazzo.answer = () => answer;
        await h.engine.enqueueSong(PROGRAM, SONGS[3].itemId);
        await settle();

        // Palazzo kept the accepted one queued after the refused PUT; the
        // engine withdraws it right away, so it never plays.
        expect(h.palazzo.withdrawals).toBe(1);
        expect(h.palazzo.queued).toBeNull();
        h.palazzo.endCurrent();
        await settle();
        asRun.onModuleDestroy();

        expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[3].url]);
        expect(h.metrics.snapshot().handoffs).toEqual({ command: 1 });
        expect(
          store.rows.filter((row) => row.playbackRequestId === accepted.id),
        ).toEqual([]);
        // Nothing left to withdraw afterwards.
        h.palazzo.start();
        await settle();
        h.engine.handleSequenceUpdated(PROGRAM, {
          ...h.sequence(),
          mode: 'manual',
        });
        await settle();
        expect(h.palazzo.withdrawals).toBe(1);
      },
    );

    it('a failed lookup announces nothing and the handoff goes by command', async () => {
      const h = harness();
      h.palazzo.radioService.getRadioSettings.mockRejectedValueOnce(
        new Error('database unavailable'),
      );
      await onAir(h);
      expect(h.palazzo.announced).toEqual([]);
      h.palazzo.endCurrent();
      await settle();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[1].url]);
    });

    it('too late to replace: an announced song already on air is recorded as started and preempted', async () => {
      const h = harness();
      const store = asRunStore();
      const asRun = new AsRunService(
        store.prisma as unknown as PrismaService,
        { teamId: 0 } as never,
        h.engine,
      );
      asRun.onModuleInit();
      await onAir(h);
      const first = h.palazzo.current!;
      const announced = h.palazzo.queued!;
      // At the cue-out the announced song's gate opens: Palazzo refuses the
      // re-announcement (422) and cannot withdraw it.
      h.palazzo.onAirEarly = announced;
      h.palazzo.answer = () => 'not_ready';
      await h.engine.enqueueSong(PROGRAM, SONGS[4].itemId);
      await settle();
      expect(h.palazzo.withdrawals).toBe(1);
      expect(h.palazzo.queued).toEqual(announced);
      // Its start arrives after the DELETE, then the previous song ends.
      h.palazzo.endCurrent();
      await settle();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[4].url]);
      expect(h.metrics.snapshot().handoffs).toEqual({ race_replaced: 1 });
      h.palazzo.start();
      await settle();
      asRun.onModuleDestroy();

      expect(
        store.rows
          .filter((row) => row.playbackRequestId === announced.id)
          .map((row) => [row.state, row.endReason]),
      ).toEqual([
        ['started', null],
        ['ended', 'preempted'],
      ]);
      expect(
        store.rows.filter((row) => row.playbackRequestId === first.id),
      ).toHaveLength(2);
    });

    it('keeps a not-withdrawn announcement through a further change and withdraws it with the successor', async () => {
      const h = harness();
      await onAir(h);
      h.palazzo.onAirEarly = h.palazzo.queued;
      h.palazzo.answer = () => 'not_ready';
      const [entry] = await h.engine.enqueueSong(PROGRAM, SONGS[3].itemId);
      await settle();
      await h.engine.removeQueuedSong(PROGRAM, entry.id);
      await settle();
      h.engine.handleSequenceUpdated(PROGRAM, {
        ...h.sequence(),
        mode: 'manual',
      });
      await settle();
      // Refused re-announcements each tried a withdrawal; the last one goes
      // with the successor.
      expect(h.palazzo.withdrawals).toBe(3);
    });

    it('withdraws the accepted announcement when the re-announcement fails outright', async () => {
      const h = harness();
      await onAir(h);
      h.palazzo.radioService.announceNext.mockRejectedValueOnce(
        new Error('connection refused'),
      );
      await h.engine.enqueueSong(PROGRAM, SONGS[3].itemId);
      await settle();
      expect(h.palazzo.withdrawals).toBe(1);
      expect(h.palazzo.queued).toBeNull();
    });

    it('keeps an announced song that already started, and closes it at the handoff', async () => {
      for (const clockedAtEnd of [false, true]) {
        let clocked = false;
        const h = harness({ clockedLog: () => clocked });
        const store = asRunStore();
        const asRun = new AsRunService(
          store.prisma as unknown as PrismaService,
          { teamId: 0 } as never,
          h.engine,
        );
        asRun.onModuleInit();
        await onAir(h);
        const accepted = h.palazzo.queued!;
        // A re-announcement is in flight when the accepted song starts under
        // overlap; the re-announcement is then refused.
        h.palazzo.holdAnswers = true;
        h.palazzo.answer = () => 'not_ready';
        await h.engine.enqueueSong(PROGRAM, SONGS[3].itemId);
        await settle();
        h.palazzo.start(accepted);
        await settle();
        h.palazzo.releaseAnswers();
        await settle();
        expect(h.palazzo.withdrawals).toBe(0);
        // Once it started nothing is re-announced.
        await h.engine.enqueueSong(PROGRAM, SONGS[4].itemId);
        await settle();
        expect(h.palazzo.announced).toHaveLength(2);

        clocked = clockedAtEnd;
        h.palazzo.queued = null;
        h.palazzo.endCurrent();
        await settle();
        asRun.onModuleDestroy();
        expect(
          store.rows
            .filter((row) => row.playbackRequestId === accepted.id)
            .map((row) => [row.state, row.endReason]),
        ).toEqual([
          ['started', null],
          ['ended', 'preempted'],
        ]);
      }
    });

    it('an end that commands nothing leaves a not-announced successor alone', async () => {
      const h = harness();
      h.palazzo.answer = () => 'not_ready';
      await onAir(h);
      h.engine.handleSequenceUpdated(PROGRAM, { ...h.sequence(), items: [] });
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.withdrawals).toBe(0);
    });

    it('a failed withdrawal at the end is logged and changes nothing else', async () => {
      let clocked = false;
      const h = harness({ clockedLog: () => clocked });
      await onAir(h);
      h.palazzo.radioService.withdrawNext.mockRejectedValueOnce(
        new Error('palazzo down'),
      );
      clocked = true;
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.radioService.withdrawNext).toHaveBeenCalledTimes(1);
    });

    it('commands a promoted song without a catalog ID when it was not ready', async () => {
      const h = harness({ withoutSongId: SONGS[1].itemId });
      await onAir(h);
      const announced = h.palazzo.queued!;
      h.palazzo.queued = null;
      h.palazzo.endCurrent();
      await settle();
      h.palazzo.event('playout.next_withdrawn', {
        playbackId: announced.id,
        reason: 'not_ready',
      });
      await settle();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[1].url]);
    });

    it('peeks with the similarity picker without recording a decision', async () => {
      const similarity = {
        isReady: () => true,
        whenReady: () => Promise.resolve(),
        getSettings: () => ({ mode: 'shadow' }),
        propose: jest.fn(() => ({
          result: {
            outcome: 'fallback-no-candidate',
            chosen: null,
            runnerUps: [],
            cycleReset: false,
          },
          leaf: null,
        })),
        recordDecision: jest.fn(),
        noteSongStarted: jest.fn(),
      };
      const h = harness({ similarity });
      await onAir(h);
      expect(h.palazzo.announced).toHaveLength(1);
      const decisionsBeforeEnd = similarity.recordDecision.mock.calls.length;
      h.palazzo.endCurrent();
      await settle();

      // Only the real selection at the end records a decision.
      expect(similarity.recordDecision).toHaveBeenCalledTimes(
        decisionsBeforeEnd + 1,
      );
      expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
    });
  });

  // gaulatti/alcantara#232: at a bumper slot, a Palazzo that lists
  // next.bumper is given the successor with the slot's spot; it plays the spot
  // and the song at the spot's end, so there is no fixed sleep and no cold
  // command. Without the capability the slot stays today's path.
  describe('bumper slot (alcantara#232)', () => {
    const BUMPERS = {
      bumperEnabled: true,
      bumperInterval: 2,
      bumperInstantIds: [1, 2],
      bumperMode: 'sequential',
    };
    const metricLine = (h: ReturnType<typeof harness>, prefix: string) =>
      h.metrics
        .render()
        .split('\n')
        .filter((line) => line.startsWith(prefix));

    it('announces the successor with the spot, records the spot from Palazzo, and never sleeps or commands', async () => {
      const h = harness({ capabilities: ['next.bumper'] });
      h.palazzo.settings = BUMPERS;
      await onAir(h);
      // Song 1 ends on an ordinary change; song 2's end is the bumper slot.
      expect(h.palazzo.announced[0].bumper).toBeUndefined();
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.announced).toHaveLength(2);
      const spot = h.palazzo.announced[1].bumper!;
      expect(spot.url).toBe('https://media.test/bumper.mp3');
      expect(h.prisma.instant.findUnique).toHaveBeenCalledWith({
        where: { id: 1 },
      });

      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.spots).toEqual(['https://media.test/bumper.mp3']);
      expect(h.palazzo.radioService.playInstant).not.toHaveBeenCalled();
      // Only the first song was ever commanded; song 3 started from its deck.
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
      expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[2].url);
      expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 2 });
      expect(metricLine(h, 'alcantara_radio_bumpers_total')).toEqual([
        'alcantara_radio_bumpers_total{path="announced",result="sent"} 1',
        'alcantara_radio_bumpers_total{path="announced",result="played"} 1',
        'alcantara_radio_bumpers_total{path="command",result="sent"} 0',
        'alcantara_radio_bumpers_total{path="command",result="played"} 0',
        'alcantara_radio_bumpers_total{path="command",result="failed"} 0',
        'alcantara_radio_bumpers_total{path="command",result="retried"} 0',
      ]);
      // The sequence moved past the spot used: the next slot (song 4's end)
      // is announced with spot 2.
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.announced.at(-1)!.bumper).toBeDefined();
      expect(h.prisma.instant.findUnique).toHaveBeenLastCalledWith({
        where: { id: 2 },
      });
      // An instant Alcantara did not send changes nothing.
      h.palazzo.event('instant.started', { playbackId: 'someone-else' });
      h.palazzo.event('instant.ended', { playbackId: 'someone-else' });
      expect(
        metricLine(
          h,
          'alcantara_radio_bumpers_total{path="announced",result="played"}',
        ),
      ).toEqual([
        'alcantara_radio_bumpers_total{path="announced",result="played"} 1',
      ]);
    });

    it("keeps today's path without the capability: no announcement at the slot, the spot, 8 s, then the song by command", async () => {
      const h = harness();
      h.palazzo.settings = BUMPERS;
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.announced).toHaveLength(1);
      expect(
        metricLine(
          h,
          'alcantara_radio_announcement_skipped_total{reason="bumper_slot"}',
        ),
      ).toEqual([
        'alcantara_radio_announcement_skipped_total{reason="bumper_slot"} 1',
      ]);

      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.radioService.playInstant).toHaveBeenCalledTimes(1);
      const spotId = h.palazzo.radioService.playInstant.mock
        .calls[0][3] as string;
      await jest.advanceTimersByTimeAsync(8_000);
      await settle();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url, SONGS[2].url]);
      expect(h.metrics.snapshot().handoffs).toEqual({
        preloaded: 1,
        command: 1,
      });
      h.palazzo.event('instant.started', { playbackId: spotId });
      expect(
        metricLine(h, 'alcantara_radio_bumpers_total{path="command"'),
      ).toEqual([
        'alcantara_radio_bumpers_total{path="command",result="sent"} 1',
        'alcantara_radio_bumpers_total{path="command",result="played"} 1',
        'alcantara_radio_bumpers_total{path="command",result="failed"} 0',
        'alcantara_radio_bumpers_total{path="command",result="retried"} 0',
      ]);
    });

    it("falls back to today's path when the announcement with the spot is refused", async () => {
      const h = harness({ capabilities: ['next.bumper'] });
      h.palazzo.settings = BUMPERS;
      h.palazzo.answer = (url) =>
        url === SONGS[2].url ? 'rejected' : 'accepted';
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.announced[1].bumper).toBeDefined();
      expect(
        metricLine(
          h,
          'alcantara_radio_announcement_skipped_total{reason="refused"}',
        ),
      ).toEqual([
        'alcantara_radio_announcement_skipped_total{reason="refused"} 1',
      ]);
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.spots).toEqual([]);
      expect(h.palazzo.radioService.playInstant).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(8_000);
      await settle();
      expect(urls(h.palazzo.commands).at(-1)).toBe(SONGS[2].url);
    });

    it('keeps the spot chosen for a slot when the announcement is refreshed', async () => {
      const h = harness({ capabilities: ['next.bumper'] });
      h.palazzo.settings = BUMPERS;
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();
      const calls = h.prisma.instant.findUnique.mock.calls.length;
      const announced = h.palazzo.announced.length;
      h.engine.handleSequenceUpdated(PROGRAM, h.sequence());
      await settle();
      // Same successor and same spot: nothing is re-announced or re-chosen.
      expect(h.palazzo.announced).toHaveLength(announced);
      expect(h.prisma.instant.findUnique.mock.calls.length).toBe(calls);
    });

    it('skips a slot whose spot has no audio, and plays no spot at its end', async () => {
      const h = harness({ capabilities: ['next.bumper'] });
      h.palazzo.settings = BUMPERS;
      h.prisma.instant.findUnique.mockResolvedValue({
        id: 1,
        name: 'Silent',
        audioUrl: '',
      });
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.announced).toHaveLength(1);
      expect(
        metricLine(
          h,
          'alcantara_radio_announcement_skipped_total{reason="bumper_unavailable"}',
        ),
      ).toEqual([
        'alcantara_radio_announcement_skipped_total{reason="bumper_unavailable"} 1',
      ]);
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.radioService.playInstant).not.toHaveBeenCalled();
      expect(urls(h.palazzo.commands).at(-1)).toBe(SONGS[2].url);
    });

    it('counts a slot whose spot is not found as bumper_unavailable, not bumper_slot', async () => {
      const h = harness({ capabilities: ['next.bumper'] });
      h.palazzo.settings = BUMPERS;
      h.prisma.instant.findUnique.mockResolvedValue(null);
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.announced).toHaveLength(1);
      expect(
        metricLine(
          h,
          'alcantara_radio_announcement_skipped_total{reason="bumper',
        ),
      ).toEqual([
        'alcantara_radio_announcement_skipped_total{reason="bumper_slot"} 0',
        'alcantara_radio_announcement_skipped_total{reason="bumper_unavailable"} 1',
      ]);
    });

    it('keeps the spot sequence where it was when the settings cannot be read at the end, or list no spot', async () => {
      for (const atEnd of ['throws', 'empty', 'none'] as const) {
        const h = harness({ capabilities: ['next.bumper'] });
        h.palazzo.settings = BUMPERS;
        await onAir(h);
        h.palazzo.endCurrent();
        await settle();
        expect(h.palazzo.announced[1].bumper).toBeDefined();
        if (atEnd === 'throws')
          h.palazzo.radioService.getRadioSettings.mockRejectedValueOnce(
            new Error('settings unavailable'),
          );
        else if (atEnd === 'empty')
          h.palazzo.settings = { ...BUMPERS, bumperInstantIds: [] };
        else
          h.palazzo.radioService.getRadioSettings.mockResolvedValueOnce(
            null as never,
          );
        h.palazzo.endCurrent();
        await settle();
        expect(h.palazzo.spots).toHaveLength(1);
        expect(
          (
            h.engine as unknown as {
              states: Map<string, { nextBumperIdx: number }>;
            }
          ).states.get(PROGRAM)!.nextBumperIdx,
        ).toBe(0);
      }
    });

    it("never lets another song's accepted spot announcement suppress the slot: the old path plays", async () => {
      const h = harness({ capabilities: ['next.bumper'] });
      h.palazzo.settings = BUMPERS;
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.announced[1].bumper).toBeDefined();
      // The announcement is made stale: it belongs to some other song.
      const states = (
        h.engine as unknown as {
          states: Map<string, { announcement: { forRequestId: string } }>;
        }
      ).states;
      states.get(PROGRAM)!.announcement.forRequestId = 'another-song';
      h.palazzo.queued = null;
      h.palazzo.endCurrent();
      await settle();
      // The old path: the spot by instant command, counted under `command`.
      expect(h.palazzo.radioService.playInstant).toHaveBeenCalledTimes(1);
      expect(
        h.metrics
          .render()
          .split('\n')
          .filter((line) => line.startsWith('alcantara_radio_bumpers_total')),
      ).toContain(
        'alcantara_radio_bumpers_total{path="command",result="sent"} 1',
      );
    });

    it('treats a 50 s announced spot on air as playback: the watchdog neither resyncs nor commands over it', async () => {
      const h = harness({ capabilities: ['next.bumper'] });
      h.palazzo.settings = BUMPERS;
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();
      const next = h.palazzo.queued!;
      expect(next.bumper).toBeDefined();
      // Palazzo idle while the spot plays: no song on air.
      h.engine.setPalazzoTelemetry({
        isReconciled: () => true,
        // Idle, no live input, and the spot's level reading 0 (a quiet
        // passage, or a level that lags): the watchdog's 'nothing on air'.
        currentState: () =>
          Promise.resolve({
            ...snapshot('boot-1', 99, null, ['next.bumper']),
            live: { onAir: false },
          }),
      } as never);
      const ended = h.palazzo.current!;
      h.palazzo.queued = null;
      h.palazzo.event('track.ended', {
        playbackRequestId: ended.id,
        url: ended.url,
      });
      h.palazzo.event('instant.started', {
        playbackId: next.bumper!.playbackId,
      });
      await settle();
      // Watchdog reads at 0, 10, … 50 s: without the guard the 45 s bound
      // would pass and the rotation would be resumed over the spot.
      await h.engine.checkPlayback();
      for (let t = 0; t < 50; t += 10) {
        jest.setSystemTime(Date.now() + 10_000);
        await h.engine.checkPlayback();
      }
      await settle();
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
      expect(h.metrics.render()).toContain(
        'alcantara_radio_engine_resyncs_total{trigger="watchdog",result="resumed"} 0',
      );
      // The spot ends and the announced song starts: one preloaded handoff.
      h.palazzo.event('instant.ended', { playbackId: next.bumper!.playbackId });
      h.palazzo.current = next;
      h.palazzo.start(next);
      await settle();
      expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[2].url);
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
      // Past the bound, a spot whose end never arrived no longer holds the watchdog.
      const states = (
        h.engine as unknown as {
          states: Map<string, { announcedSpotOnAir: unknown }>;
        }
      ).states;
      expect(states.get(PROGRAM)!.announcedSpotOnAir).toBeNull();
    });

    it('lets the watchdog judge again once an announced spot has been on air past the bound', async () => {
      const h = harness({ capabilities: ['next.bumper'] });
      h.palazzo.settings = BUMPERS;
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();
      const next = h.palazzo.queued!;
      h.engine.setPalazzoTelemetry({
        isReconciled: () => true,
        currentState: () =>
          Promise.resolve({
            ...snapshot('boot-1', 99, null, ['next.bumper']),
            live: { onAir: false },
          }),
      } as never);
      const ended = h.palazzo.current!;
      h.palazzo.queued = null;
      h.palazzo.event('track.ended', {
        playbackRequestId: ended.id,
        url: ended.url,
      });
      h.palazzo.event('instant.started', {
        playbackId: next.bumper!.playbackId,
      });
      // Another instant's end does not clear the spot.
      h.palazzo.event('instant.ended', { playbackId: 'someone-else' });
      await settle();
      jest.setSystemTime(Date.now() + 76_000);
      await h.engine.checkPlayback();
      jest.setSystemTime(Date.now() + 46_000);
      await h.engine.checkPlayback();
      await settle();
      expect(h.metrics.render()).toContain(
        'alcantara_radio_engine_resyncs_total{trigger="watchdog",result="resumed"} 1',
      );
    });

    it('logs and counts a command spot only once Palazzo took it; a failed send is counted failed and the song is not held for 8 s', async () => {
      const h = harness();
      h.palazzo.settings = BUMPERS;
      const log = jest.spyOn(
        (h.engine as unknown as { logger: { log: () => void } }).logger,
        'log',
      );
      const warn = jest.spyOn(
        (h.engine as unknown as { logger: { warn: () => void } }).logger,
        'warn',
      );
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();
      h.palazzo.radioService.playInstant.mockRejectedValueOnce(
        new Error('Palazzo is restarting'),
      );
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.radioService.playInstant).toHaveBeenCalledTimes(1);
      // No 8 s wait: the song is commanded within settle()'s 4 s.
      expect(urls(h.palazzo.commands).at(-1)).toBe(SONGS[2].url);
      expect(
        metricLine(h, 'alcantara_radio_bumpers_total{path="command"'),
      ).toEqual([
        'alcantara_radio_bumpers_total{path="command",result="sent"} 0',
        'alcantara_radio_bumpers_total{path="command",result="played"} 0',
        'alcantara_radio_bumpers_total{path="command",result="failed"} 1',
        'alcantara_radio_bumpers_total{path="command",result="retried"} 0',
      ]);
      expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/^Bumper: /));
      expect(warn).toHaveBeenCalledWith(
        `Bumper failed: Bumper on ${PROGRAM}; Palazzo did not take the spot`,
      );
      // A late instant.started for the spot that was never sent counts nothing.
      const spotId = h.palazzo.radioService.playInstant.mock
        .calls[0][3] as string;
      h.palazzo.event('instant.started', { playbackId: spotId });
      expect(
        metricLine(
          h,
          'alcantara_radio_bumpers_total{path="command",result="played"}',
        ),
      ).toEqual([
        'alcantara_radio_bumpers_total{path="command",result="played"} 0',
      ]);
    });

    describe('a spot Palazzo refused as not ready (alcantara#274)', () => {
      const refused = () => new PalazzoInstantRefusedException(true);
      const retriedCount = (h: ReturnType<typeof harness>) =>
        metricLine(
          h,
          'alcantara_radio_bumpers_total{path="command",result="retried"}',
        );

      it('retries once with the same playback id, plays it, advances the index once and the song follows', async () => {
        const h = harness();
        h.palazzo.settings = BUMPERS;
        await onAir(h);
        h.palazzo.endCurrent();
        await settle();
        h.palazzo.radioService.playInstant.mockRejectedValueOnce(refused());
        h.palazzo.endCurrent();
        await settle();
        const calls = h.palazzo.radioService.playInstant.mock.calls;
        expect(calls).toHaveLength(2);
        expect(calls[1][1]).toBe(calls[0][1]);
        expect(calls[1][3]).toBe(calls[0][3]);
        expect(retriedCount(h)).toEqual([
          'alcantara_radio_bumpers_total{path="command",result="retried"} 1',
        ]);
        expect(
          metricLine(
            h,
            'alcantara_radio_bumpers_total{path="command",result="sent"}',
          ),
        ).toEqual([
          'alcantara_radio_bumpers_total{path="command",result="sent"} 1',
        ]);
        expect(
          metricLine(
            h,
            'alcantara_radio_bumpers_total{path="command",result="failed"}',
          ),
        ).toEqual([
          'alcantara_radio_bumpers_total{path="command",result="failed"} 0',
        ]);
        await jest.advanceTimersByTimeAsync(8_000);
        await settle();
        expect(urls(h.palazzo.commands).at(-1)).toBe(SONGS[2].url);
      });

      it('a spot refused on every attempt logs once, counts one failure, keeps the song on time and consumes the slot', async () => {
        const h = harness();
        h.palazzo.settings = BUMPERS;
        const warn = jest.spyOn(
          (h.engine as unknown as { logger: { warn: () => void } }).logger,
          'warn',
        );
        await onAir(h);
        h.palazzo.endCurrent();
        await settle();
        h.palazzo.radioService.playInstant
          .mockRejectedValueOnce(refused())
          .mockRejectedValueOnce(refused());
        h.palazzo.endCurrent();
        await settle();
        expect(h.palazzo.radioService.playInstant).toHaveBeenCalledTimes(2);
        expect(retriedCount(h)).toEqual([
          'alcantara_radio_bumpers_total{path="command",result="retried"} 1',
        ]);
        expect(
          metricLine(
            h,
            'alcantara_radio_bumpers_total{path="command",result="failed"}',
          ),
        ).toEqual([
          'alcantara_radio_bumpers_total{path="command",result="failed"} 1',
        ]);
        expect(
          warn.mock.calls.filter((c) =>
            /^Bumper failed/.test(String((c as unknown[])[0])),
          ),
        ).toHaveLength(1);
        expect(urls(h.palazzo.commands).at(-1)).toBe(SONGS[2].url);
      });

      it.each([
        ['refused as not ready twice goes with an announced song', true, 1],
        ['that failed for another reason is not carried over', false, 0],
      ])('a spot %s', async (_name, retryable, carried) => {
        const h = harness();
        h.palazzo.settings = { ...BUMPERS, bumperInterval: 3 };
        await onAir(h);
        for (let ends = 0; ends < 2; ends += 1) {
          h.palazzo.endCurrent();
          await settle();
        }
        h.palazzo.radioService.playInstant.mockRejectedValue(
          new PalazzoInstantRefusedException(retryable),
        );
        // Song 3's end is the slot, and the spot never goes. This Palazzo does
        // not say it can announce spots yet, so songs are still announced.
        const announcedBefore = h.palazzo.announced.length;
        h.palazzo.endCurrent();
        await settle();
        // Song 4, commanded, starts.
        h.palazzo.start();
        await settle();
        expect(h.palazzo.announced.length).toBeGreaterThan(announcedBefore);
        h.palazzo.radioService.playInstant.mockReset();
        h.palazzo.radioService.playInstant.mockResolvedValue(undefined);
        h.engine.handlePalazzoSnapshot(
          PROGRAM,
          snapshot('boot-1', 99, h.palazzo.current, ['next.bumper']),
        );
        await settle();
        // Neither song 4's nor song 5's end is a slot of its own.
        h.palazzo.endCurrent();
        await settle();
        expect(h.palazzo.queued?.bumper?.url ?? null).toBe(
          carried ? 'https://media.test/bumper.mp3' : null,
        );
        if (!carried) return;
        h.palazzo.endCurrent();
        await settle();
        expect(h.palazzo.spots).toEqual(['https://media.test/bumper.mp3']);
        expect(h.palazzo.radioService.playInstant).not.toHaveBeenCalled();
      });

      // gaulatti/palazzo#74: after a restart only a song makes Palazzo ready,
      // so waiting to send the spot again is silence for nothing.
      it('a spot refused as not ready after a Palazzo restart is not retried, and the song goes at once', async () => {
        const h = harness();
        // Every song end is a break, so the one the restart cuts is too.
        h.palazzo.settings = { ...BUMPERS, bumperInterval: 1 };
        await onAir(h);
        h.palazzo.radioService.playInstant.mockClear();
        h.palazzo.radioService.playInstant.mockRejectedValue(refused());
        const commandedBefore = urls(h.palazzo.commands).length;

        h.palazzo.stop();
        h.idle('boot-2');
        await settle();

        // No timer has moved: one attempt, and the song is already commanded.
        expect(h.palazzo.radioService.playInstant).toHaveBeenCalledTimes(1);
        expect(urls(h.palazzo.commands).length).toBe(commandedBefore + 1);
        expect(retriedCount(h)).toEqual([
          'alcantara_radio_bumpers_total{path="command",result="retried"} 0',
        ]);

        // Once a song is on air, a not-ready refusal is retried as before.
        h.palazzo.start();
        await settle();
        h.palazzo.radioService.playInstant.mockClear();
        h.palazzo.endCurrent();
        await settle();
        await jest.advanceTimersByTimeAsync(2_000);
        await settle();
        expect(h.palazzo.radioService.playInstant).toHaveBeenCalledTimes(2);
      });

      it('does not retry a refusal that is not retryable', async () => {
        const h = harness();
        h.palazzo.settings = BUMPERS;
        await onAir(h);
        h.palazzo.endCurrent();
        await settle();
        h.palazzo.radioService.playInstant.mockRejectedValueOnce(
          new PalazzoInstantRefusedException(false),
        );
        h.palazzo.endCurrent();
        await settle();
        expect(h.palazzo.radioService.playInstant).toHaveBeenCalledTimes(1);
        expect(retriedCount(h)).toEqual([
          'alcantara_radio_bumpers_total{path="command",result="retried"} 0',
        ]);
      });

      it('does not retry an unknown outcome such as a timeout', async () => {
        const h = harness();
        h.palazzo.settings = BUMPERS;
        await onAir(h);
        h.palazzo.endCurrent();
        await settle();
        h.palazzo.radioService.playInstant.mockRejectedValueOnce(
          new Error('timeout'),
        );
        h.palazzo.endCurrent();
        await settle();
        expect(h.palazzo.radioService.playInstant).toHaveBeenCalledTimes(1);
        expect(retriedCount(h)).toEqual([
          'alcantara_radio_bumpers_total{path="command",result="retried"} 0',
        ]);
      });

      it('sends nothing more and restores the slot when Palazzo freezes during the wait', async () => {
        const h = harness();
        h.palazzo.settings = BUMPERS;
        await onAir(h);
        h.palazzo.endCurrent();
        await settle();
        h.palazzo.radioService.playInstant.mockImplementationOnce(() => {
          const state = (
            h.engine as unknown as {
              states: Map<string, { frozen?: boolean }>;
            }
          ).states.get(PROGRAM);
          if (state) state.frozen = true;
          return Promise.reject(refused());
        });
        h.palazzo.endCurrent();
        await settle();
        expect(h.palazzo.radioService.playInstant).toHaveBeenCalledTimes(1);
        const state = (
          h.engine as unknown as {
            states: Map<string, { nextBumperIdx?: number }>;
          }
        ).states.get(PROGRAM);
        expect(state?.nextBumperIdx).toBe(0);
      });

      it('sends nothing more, counts no failure and restores the slot when a song became active during the wait', async () => {
        const h = harness();
        h.palazzo.settings = BUMPERS;
        await onAir(h);
        h.palazzo.endCurrent();
        await settle();
        h.palazzo.radioService.playInstant.mockImplementationOnce(() => {
          const state = (
            h.engine as unknown as {
              states: Map<string, { activeSong: unknown }>;
            }
          ).states.get(PROGRAM);
          if (state)
            state.activeSong = {
              token: 'adopted',
              playbackRequestId: 'adopted',
              audioUrl: SONGS[1].url,
              artist: 'A',
              title: 'T',
              coverUrl: '',
              durationMs: 200_000,
              startedAt: Date.now(),
              itemId: 'adopted',
              songId: null,
              introPlaybackId: null,
              introStatus: 'none',
              introFailureReason: null,
              authoritativeStartedAt: Date.now(),
              authoritativePositionMs: 0,
              authoritativeUpdatedAt: Date.now(),
              queueEntryId: null,
              highRotation: false,
            };
          return Promise.reject(refused());
        });
        h.palazzo.endCurrent();
        await settle();
        expect(h.palazzo.radioService.playInstant).toHaveBeenCalledTimes(1);
        expect(
          metricLine(
            h,
            'alcantara_radio_bumpers_total{path="command",result="failed"}',
          ),
        ).toEqual([
          'alcantara_radio_bumpers_total{path="command",result="failed"} 0',
        ]);
        const state = (
          h.engine as unknown as {
            states: Map<string, { nextBumperIdx?: number }>;
          }
        ).states.get(PROGRAM);
        expect(state?.nextBumperIdx).toBe(0);
      });
    });

    it('remembers at most 16 spots awaiting their start', () => {
      const h = harness();
      const engine = h.engine as unknown as {
        rememberBumperSpot: (
          state: { bumperSpotsSent?: Map<string, unknown> },
          id: string,
          name: string,
          path: string,
        ) => void;
      };
      const state: { bumperSpotsSent?: Map<string, unknown> } = {};
      for (let i = 0; i < 17; i += 1)
        engine.rememberBumperSpot(state, `spot-${i}`, 'Spot', 'command');
      expect(state.bumperSpotsSent!.size).toBe(16);
      expect(state.bumperSpotsSent!.has('spot-0')).toBe(false);
    });

    // gaulatti/alcantara#234: the successor's clock probes use Palazzo's
    // last position report when there is one (its remaining is cut at
    // cue-out), else the start plus the duration; both still announce.
    it('works out the successor with or without a position report', async () => {
      const h = harness();
      await onAir(h);
      const states = (
        h.engine as unknown as {
          states: Map<
            string,
            {
              activeSong: {
                authoritativePositionMs: number | null;
                authoritativeUpdatedAt: number | null;
              };
            }
          >;
        }
      ).states;
      states.get(PROGRAM)!.activeSong.authoritativePositionMs = null;
      states.get(PROGRAM)!.activeSong.authoritativeUpdatedAt = null;
      h.palazzo.answer = () => 'accepted';
      h.engine.handleSequenceUpdated(PROGRAM, h.sequence());
      await settle();
      expect(urls(h.palazzo.announced)).toContain(SONGS[1].url);
    });

    it('labels the new counters with bounded values only', () => {
      const h = harness();
      h.metrics.recordAnnouncementSkipped('bogus' as never);
      h.metrics.recordBumper('bogus' as never, 'sent');
      h.metrics.recordBumper('announced', 'bogus' as never);
      for (const reason of [
        'bumper_slot',
        'bumper_unavailable',
        'intro',
        'clocked_log',
        'no_successor',
        'queue_head_active',
        'not_autoplay',
        'unsupported',
        'superseded',
        'refused',
      ])
        expect(
          metricLine(
            h,
            `alcantara_radio_announcement_skipped_total{reason="${reason}"}`,
          ),
        ).toEqual([
          `alcantara_radio_announcement_skipped_total{reason="${reason}"} 0`,
        ]);
      expect(
        metricLine(h, 'alcantara_radio_bumpers_total').every((line) =>
          line.endsWith(' 0'),
        ),
      ).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// In-memory as-run store with the migration's unique key.
// ---------------------------------------------------------------------------

type Row = {
  id: number;
  programId: string;
  songId: number | null;
  assetId: string | null;
  state: string;
  isInstant: boolean;
  at: Date;
  createdAt: Date;
  playbackRequestId: string;
  inferred: boolean;
  reviewFlag: string | null;
  endReason: string | null;
};

function asRunStore() {
  const rows: Row[] = [];
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(
      ([key, value]) => key === 'at' || row[key as keyof Row] === value,
    );
  const catalog = [
    ...SONGS.map((song) => ({ ...song, audioUrl: song.url })),
    { ...MANUAL, audioUrl: MANUAL.url },
  ];
  const prisma = {
    asRunRecord: {
      create: jest.fn(
        ({
          data,
        }: {
          data: Omit<Row, 'id' | 'createdAt' | 'endReason'> & {
            endReason?: string;
          };
        }) => {
          if (
            rows.some(
              (row) =>
                row.programId === data.programId &&
                row.playbackRequestId === data.playbackRequestId &&
                row.state === data.state,
            )
          ) {
            return Promise.reject(
              new Prisma.PrismaClientKnownRequestError(
                'Unique constraint failed',
                {
                  code: 'P2002',
                  clientVersion: 'test',
                },
              ),
            );
          }
          const row: Row = {
            ...{ isInstant: false },
            endReason: null,
            ...data,
            id: rows.length + 1,
            createdAt: data.at,
          };
          rows.push(row);
          return Promise.resolve(row);
        },
      ),
      findFirst: jest.fn(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(rows.find((row) => matches(row, where)) ?? null),
      ),
      findMany: jest.fn(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(rows.filter((row) => matches(row, where))),
      ),
    },
    song: {
      findFirst: jest.fn(({ where }: { where: { audioUrl?: string } }) => {
        const song = catalog.find((s) => s.audioUrl === where.audioUrl);
        return Promise.resolve(song ? { id: song.id, assetId: null } : null);
      }),
      findUnique: jest.fn(({ where }: { where: { id: number } }) =>
        Promise.resolve(
          catalog.some((s) => s.id === where.id)
            ? { id: where.id, assetId: null }
            : null,
        ),
      ),
      findMany: jest.fn(({ where }: { where: { id: { in: number[] } } }) =>
        Promise.resolve(
          catalog
            .filter((s) => where.id.in.includes(s.id))
            .map((s) => ({ id: s.id, title: s.title, artist: s.artist })),
        ),
      ),
    },
    mediaAsset: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  return { rows, prisma };
}

// gaulatti/alcantara#233 and the 2026-11-21 01:13Z restart: a backend restart
// in the middle of a song, and a watchdog resume that changes nothing.
describe('restart adoption and watchdog resumes', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('announces the successor of a song adopted mid-song at boot, so its end is a preloaded handoff with no command', async () => {
    const h = harness();
    // As in production, the sequence loaded (and its refresh ran) well
    // before the first snapshot named the inherited track.
    await settle();
    const inherited = { id: 'inherited-before-restart', url: SONGS[0].url };
    h.palazzo.current = inherited;
    h.playing(inherited);
    await settle();
    expect(h.engine.getOnAirView(PROGRAM).playbackRequestId).toBe(inherited.id);
    expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url]);

    h.palazzo.endCurrent();
    await settle();
    expect(h.palazzo.commands).toEqual([]);
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[1].url);
    expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
  });

  it('counts a watchdog resume that commands nothing as resumed_no_command and says why', async () => {
    const h = harness({ clockedLog: () => true });
    const warn = jest.spyOn(
      (h.engine as unknown as { logger: { warn: () => void } }).logger,
      'warn',
    );
    h.idle();
    await settle();
    h.engine.setPalazzoTelemetry({
      isReconciled: () => true,
      currentState: () =>
        Promise.resolve({
          ...snapshot('boot-1', 99, null),
          live: { onAir: false },
        }),
    } as never);
    await h.engine.checkPlayback();
    jest.setSystemTime(Date.now() + 46_000);
    await h.engine.checkPlayback();
    await settle();
    expect(h.palazzo.commands).toEqual([]);
    const rendered = h.metrics.render();
    expect(rendered).toContain(
      'alcantara_radio_engine_resyncs_total{trigger="watchdog",result="resumed_no_command"} 1',
    );
    expect(rendered).toContain(
      'alcantara_radio_engine_resyncs_total{trigger="watchdog",result="resumed"} 0',
    );
    expect(warn).toHaveBeenCalledWith(
      `Watchdog resume commanded nothing on ${PROGRAM}: clocked_log`,
    );
  });

  it('counts a watchdog resume that commands a song as resumed', async () => {
    const h = harness();
    h.idle();
    await settle();
    h.palazzo.stop();
    h.engine.setPalazzoTelemetry({
      isReconciled: () => true,
      currentState: () =>
        Promise.resolve({
          ...snapshot('boot-1', 99, null),
          live: { onAir: false },
        }),
    } as never);
    const before = h.palazzo.commands.length;
    await h.engine.checkPlayback();
    jest.setSystemTime(Date.now() + 46_000);
    await h.engine.checkPlayback();
    await settle();
    expect(h.palazzo.commands.length).toBeGreaterThan(before);
    const rendered = h.metrics.render();
    expect(rendered).toContain(
      'alcantara_radio_engine_resyncs_total{trigger="watchdog",result="resumed"} 1',
    );
    expect(rendered).toContain(
      'alcantara_radio_engine_resyncs_total{trigger="watchdog",result="resumed_no_command"} 0',
    );
  });

  it('names the reason a resume left the rotation as it was', () => {
    const h = harness();
    const engine = h.engine as unknown as {
      resumeIdleReason: (
        programId: string,
        state: Record<string, unknown>,
        before: unknown,
      ) => string | null;
    };
    const song = { playbackRequestId: 'held' };
    const base = {
      transitioning: false,
      pendingRequestIds: new Set<string>(),
      activeSong: null,
      queueBlocked: false,
      busyWithForeignTrack: false,
    };
    const reason = (state: Record<string, unknown>, before: unknown = null) =>
      engine.resumeIdleReason(PROGRAM, { ...base, ...state }, before);
    expect(reason({ transitioning: true })).toBeNull();
    expect(reason({ pendingRequestIds: new Set(['cmd']) })).toBeNull();
    expect(reason({ activeSong: song })).toBeNull();
    expect(reason({ activeSong: song }, song)).toBe('held_song');
    expect(reason({ queueBlocked: true })).toBe('queue_blocked');
    expect(reason({ busyWithForeignTrack: true })).toBe('foreign_track');
    expect(reason({})).toBe('no_successor');
  });
});

// 2026-11-21 01:13Z–01:30Z: the process running 9c896f2 announced nothing.
// Production's settings: shuffle, similarity on (catalog pool, threshold 0.5,
// window 30 s), 12 favourites (one due every 30 min), bumper interval 2. The
// four clock probes (now, end, end+1m, end+10m) disagreed whenever a
// favourite came due inside that 14-min window, about 45% of songs, and with
// the other skips almost nothing was announced. The successor is now chosen
// once, for the expected end, and held through the end.
describe('the successor chosen for the expected end, with production settings', () => {
  const T0 = Date.parse('2026-11-21T01:21:18.568Z');
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(T0);
  });
  afterEach(() => jest.useRealTimers());

  const PRODUCTION_BUMPERS = {
    bumperEnabled: true,
    bumperInterval: 2,
    bumperInstantIds: [1, 2],
    bumperMode: 'sequential',
  };
  const FAVOURITE = SONGS[5];
  const leafOf = (song: Song) => ({
    id: song.itemId,
    kind: 'preset',
    songId: song.id,
    title: song.title,
    artist: song.artist,
    coverUrl: '',
    audioUrl: song.url,
    durationMs: 180_000,
  });
  /**
   * Similarity as production runs it (`on`, catalog pool): a pure pick, the
   * song after the current one among the non-favourites, the first at start.
   */
  const similarityOn = () => ({
    isReady: jest.fn(() => true),
    whenReady: jest.fn(() => Promise.resolve()),
    getSettings: () => ({
      mode: 'on',
      pool: 'catalog',
      threshold: 0.5,
      windowSeconds: 30,
    }),
    propose: jest.fn(
      (_programId: string, input: { currentSongId: number | null }) => {
        const index = SONGS.findIndex(
          (song) => song.id === input.currentSongId,
        );
        const pick = SONGS[(index + 1) % 5];
        return {
          result: {
            outcome: 'selected',
            chosen: { songId: pick.id, itemId: pick.itemId, score: 0.8 },
            runnerUps: [],
            cycleReset: false,
          },
          leaf: leafOf(pick),
        };
      },
    ),
    recordDecision: jest.fn(),
    noteSongStarted: jest.fn(),
  });
  const production = (
    lastFavouritePlay?: number,
    similarity: ReturnType<typeof similarityOn> = similarityOn(),
  ) => {
    const h = harness({
      mode: 'shuffle',
      similarity,
      capabilities: ['next.bumper'],
      favoriteItemId: FAVOURITE.itemId,
    });
    h.palazzo.settings = PRODUCTION_BUMPERS;
    const state = (
      h.engine as unknown as {
        states: Map<string, { rotation: { history: unknown[] } }>;
      }
    ).states.get(PROGRAM)!;
    state.rotation.history =
      lastFavouritePlay === undefined
        ? []
        : [
            {
              requestId: 'earlier-favourite',
              songKey: `song:${FAVOURITE.id}`,
              itemId: FAVOURITE.itemId,
              playedAt: lastFavouritePlay,
            },
          ];
    return h;
  };
  const skipped = (h: ReturnType<typeof harness>) =>
    h.metrics
      .render()
      .split('\n')
      .filter(
        (line) =>
          line.startsWith('alcantara_radio_announcement_skipped_total{') &&
          !line.endsWith(' 0'),
      );
  // onAir: the first song is commanded at T0 + 4 s and starts there, so its
  // expected end is T0 + 184 s.
  const EXPECTED_END = T0 + 4_000 + 180_000;
  const DUE_AFTER = 30 * 60_000;

  it('announces the similarity pick, and the slot with its spot, when no favourite comes due', async () => {
    const h = production(T0 - 5 * 60_000);
    await onAir(h);
    expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
    expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url]);
    h.palazzo.endCurrent();
    await settle();
    // The second song's end is the slot: announced with the spot.
    expect(h.palazzo.announced.at(-1)?.url).toBe(SONGS[2].url);
    expect(h.palazzo.announced.at(-1)?.bumper).toBeDefined();
    expect(skipped(h)).toEqual([]);
    expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
  });

  // #277: right after a restart the similarity index is still loading, every
  // pick falls back to the stored cursor, and that held choice aired at the
  // end (the cursor song replayed after both restarts of 2026-11-22).
  describe('while the similarity index is still loading (#277)', () => {
    const notReady = () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const similarity = similarityOn();
      let ready = false;
      similarity.isReady.mockImplementation(() => ready);
      similarity.whenReady.mockImplementation(() => gate);
      return {
        similarity,
        becomeReady: () => {
          ready = true;
          release();
        },
      };
    };

    it('announces nothing until the index is ready, then announces the similarity pick', async () => {
      const gate = notReady();
      const h = production(T0 - 5 * 60_000, gate.similarity);
      await onAir(h);
      expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
      expect(h.palazzo.announced).toEqual([]);
      // Only the first song's own selection ran; no successor was peeked.
      const proposals = gate.similarity.propose.mock.calls.length;
      gate.becomeReady();
      await settle();
      expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url]);
      expect(gate.similarity.propose.mock.calls.length).toBeGreaterThan(
        proposals,
      );
    });

    it('keeps one pending wait however many times the announcement is refreshed meanwhile, and clears it on destroy', async () => {
      const gate = notReady();
      const h = production(T0 - 5 * 60_000, gate.similarity);
      await onAir(h);
      const engine = h.engine as unknown as {
        refreshAnnouncement: (programId: string) => void;
        states: Map<string, { similarityWait?: { timer: unknown } }>;
      };
      const before = gate.similarity.whenReady.mock.calls.length;
      for (let i = 0; i < 12; i += 1) engine.refreshAnnouncement(PROGRAM);
      await settle();
      const timer = engine.states.get(PROGRAM)!.similarityWait?.timer;
      expect(timer).toBeDefined();
      // 12 refreshes registered at most one more readiness callback.
      expect(
        gate.similarity.whenReady.mock.calls.length - before,
      ).toBeLessThanOrEqual(1);
      gate.becomeReady();
      await settle();
      // The wait fired once: one re-run beyond the callers' own, then cleared.
      expect(engine.states.get(PROGRAM)!.similarityWait).toBeUndefined();
      expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url]);
      const gate2 = notReady();
      const h2 = production(T0 - 5 * 60_000, gate2.similarity);
      await onAir(h2);
      const e2 = h2.engine as unknown as {
        states: Map<string, { similarityWait?: { timer: unknown } }>;
      };
      expect(e2.states.get(PROGRAM)!.similarityWait).toBeDefined();
      h2.engine.onModuleDestroy();
      expect(e2.states.get(PROGRAM)!.similarityWait).toBeUndefined();
    });

    it('announces from the cursor and warns once when the index is not ready after the bound', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      const gate = notReady();
      const h = production(T0 - 5 * 60_000, gate.similarity);
      await onAir(h);
      expect(h.palazzo.announced).toEqual([]);
      jest.advanceTimersByTime(SIMILARITY_READY_WAIT_MS);
      await settle();
      expect(h.palazzo.announced.length).toBeGreaterThan(0);
      expect(
        warn.mock.calls.filter((call) =>
          /Similarity index not ready after 20 s/.test(String(call[0])),
        ),
      ).toHaveLength(1);
      warn.mockRestore();
    });

    it('does not delay the song change: a song that ends inside the window is commanded from the cursor with a warning', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      const gate = notReady();
      const h = production(T0 - 5 * 60_000, gate.similarity);
      await onAir(h);
      h.palazzo.endCurrent();
      await settle();
      expect(h.palazzo.commands.length).toBeGreaterThanOrEqual(2);
      expect(
        warn.mock.calls.some((call) =>
          /Similarity index not ready on radio-1; the playlist cursor chooses this song/.test(
            String(call[0]),
          ),
        ),
      ).toBe(true);
      warn.mockRestore();
    });
  });

  it('chooses and announces a favourite that comes due inside the song', async () => {
    const h = production(T0 + 120_000 - DUE_AFTER);
    await onAir(h);
    expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
    expect(urls(h.palazzo.announced)).toEqual([FAVOURITE.url]);
    h.palazzo.endCurrent();
    await settle();
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(FAVOURITE.url);
    expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
    expect(skipped(h)).toEqual([]);
  });

  it('does not choose a favourite due one second after the expected end, holds that choice through a late end, and makes the favourite the next successor', async () => {
    const h = production(EXPECTED_END + 1_000 - DUE_AFTER);
    await onAir(h);
    expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url]);
    // The song ends 6 s late, after the favourite came due.
    jest.setSystemTime(EXPECTED_END + 6_000);
    h.palazzo.endCurrent();
    await settle();
    // The held choice is what plays: promoted, no command.
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[1].url);
    expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
    expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
    // The favourite is the next song's successor, at the bumper slot.
    expect(h.palazzo.announced.at(-1)?.url).toBe(FAVOURITE.url);
    expect(h.palazzo.announced.at(-1)?.bumper).toBeDefined();
    expect(skipped(h)).toEqual([]);
  });

  it('selects at the held instant for a refresh of the same song', async () => {
    const h = production(EXPECTED_END + 1_000 - DUE_AFTER);
    await onAir(h);
    expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url]);
    // Late in the song, past the favourite's due time, a sequence refresh
    // re-runs the announcement: the choice stands, nothing is re-sent.
    jest.setSystemTime(EXPECTED_END + 2_000);
    h.engine.handleSequenceUpdated(PROGRAM, h.sequence());
    await settle();
    expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url]);
  });

  it('rules out 9c896f2: a commanded song with no position report selects at start + duration, as before', async () => {
    const h = production(T0 - 5 * 60_000);
    const engine = h.engine as unknown as {
      resolveNextPlaylistSong: (...args: unknown[]) => unknown;
    };
    const selection = jest.spyOn(engine, 'resolveNextPlaylistSong');
    await onAir(h);
    // The command's own selection (no held instant), then the announcement's
    // one evaluation, at the expected end: start + durationMs.
    expect(selection.mock.calls.map((call) => call[2])).toEqual([
      undefined,
      EXPECTED_END,
    ]);
  });

  it('holds only the announcement of the song that ended, never a stale one', async () => {
    for (const stale of [false, true]) {
      jest.setSystemTime(T0);
      const h = production(T0 - 5 * 60_000);
      const engine = h.engine as unknown as {
        resolveNextPlaylistSong: (...args: unknown[]) => unknown;
        states: Map<
          string,
          { announcement: { forRequestId: string; selectAt: number } | null }
        >;
      };
      await onAir(h);
      const announcement = engine.states.get(PROGRAM)!.announcement!;
      expect(announcement.selectAt).toBe(EXPECTED_END);
      // An accepted announcement left from another song is never held.
      if (stale) announcement.forRequestId = 'another-song';
      const selection = jest.spyOn(engine, 'resolveNextPlaylistSong');
      jest.setSystemTime(EXPECTED_END + 6_000);
      h.palazzo.endCurrent();
      await settle();
      // Held: the handoff selects nothing, and the first selection after the
      // end is the next song's announcement, at its expected end. Stale: the
      // handoff selects anew, at now.
      expect(selection.mock.calls[0][2]).toBe(
        stale ? undefined : EXPECTED_END + 6_000 + 180_000,
      );
    }
  });

  it('plays the announced song when a new selection at the end would pick another (2026-11-21 01:51Z)', async () => {
    const similarity = similarityOn();
    const h = production(T0 - 5 * 60_000, similarity);
    await onAir(h);
    expect(urls(h.palazzo.announced)).toEqual([SONGS[1].url]);
    // What the selection reads changed after the announcement (at 01:51Z the
    // process had booted three minutes earlier): a new selection would now
    // pick Track 4.
    similarity.propose.mockImplementation(() => ({
      result: {
        outcome: 'selected',
        chosen: { songId: SONGS[3].id, itemId: SONGS[3].itemId, score: 0.9 },
        runnerUps: [],
        cycleReset: false,
      },
      leaf: leafOf(SONGS[3]),
    }));
    const decisions = similarity.recordDecision.mock.calls.length;
    h.palazzo.endCurrent();
    await settle();
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[1].url);
    expect(urls(h.palazzo.commands)).toEqual([SONGS[0].url]);
    expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
    // The held selection's own decision is recorded once, at the handoff,
    // with the song that played; the next announcement's peek records none.
    expect(similarity.recordDecision.mock.calls.slice(decisions)).toEqual([
      [
        PROGRAM,
        expect.objectContaining({
          outcome: 'selected',
          playedSongId: SONGS[1].id,
        }),
      ],
    ]);
  });

  it('holds a catalog pick as is', async () => {
    // A catalog pick (outside the sequence) is held as is.
    const catalog = similarityOn();
    catalog.propose.mockImplementation(() => ({
      result: {
        outcome: 'selected',
        chosen: { songId: 900, itemId: 'catalog:900', score: 0.7 },
        runnerUps: [],
        cycleReset: true,
      },
      leaf: {
        ...leafOf(SONGS[4]),
        id: 'catalog:900',
        songId: 900,
        audioUrl: 'https://media.test/catalog-900.mp3',
      },
    }));
    const h = harness({ mode: 'shuffle', similarity: catalog });
    await onAir(h);
    expect(h.palazzo.announced.at(-1)?.url).toBe(
      'https://media.test/catalog-900.mp3',
    );
    h.palazzo.endCurrent();
    await settle();
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(
      'https://media.test/catalog-900.mp3',
    );
    expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
  });

  it('holds a sequence song only while it is in the sequence with the same audio', () => {
    const h = harness();
    const engine = h.engine as unknown as {
      validHeldLeaf: (sequence: unknown, leaf: unknown) => unknown;
    };
    const sequence = h.sequence() as { items: { id: string }[] };
    const leaf = { id: SONGS[1].itemId, audioUrl: SONGS[1].url };
    expect(engine.validHeldLeaf(sequence, leaf)).toMatchObject(leaf);
    expect(
      engine.validHeldLeaf(sequence, {
        ...leaf,
        audioUrl: 'https://media.test/other.mp3',
      }),
    ).toBeNull();
    expect(
      engine.validHeldLeaf(
        {
          ...sequence,
          items: sequence.items.filter((item) => item.id !== leaf.id),
        },
        leaf,
      ),
    ).toBeNull();
    const catalog = { id: 'catalog:900', audioUrl: 'https://media.test/c.mp3' };
    expect(engine.validHeldLeaf(sequence, catalog)).toBe(catalog);
  });

  it('still plays the held song when a deferred record throws', async () => {
    const similarity = similarityOn();
    const h = harness({ mode: 'shuffle', similarity });
    await onAir(h);
    similarity.recordDecision.mockImplementation(() => {
      throw new Error('decision log down');
    });
    h.palazzo.endCurrent();
    await settle();
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[1].url);
    expect(h.metrics.snapshot().handoffs).toEqual({ preloaded: 1 });
  });

  it('names the reason when nothing resolves, when the sequence has no successor, and when the queue head is on air or unresolved', () => {
    const h = harness();
    const engine = h.engine as unknown as {
      peekSuccessor: (
        programId: string,
        state: Record<string, unknown>,
        song: Record<string, unknown>,
      ) => { skip?: string; detail?: string };
      selectionView: () => { resolveNextPlaylistSong: () => unknown };
    };
    const song = {
      itemId: SONGS[0].itemId,
      queueEntryId: null,
      authoritativeStartedAt: Date.now(),
      authoritativePositionMs: null,
      authoritativeUpdatedAt: null,
      durationMs: 180_000,
      songId: SONGS[0].id,
      artist: SONGS[0].artist,
    };
    const state = (extra: Record<string, unknown>) => ({
      sequence: h.sequence(),
      queue: [],
      ...extra,
    });
    expect(
      engine.peekSuccessor(
        PROGRAM,
        state({ queue: [{ id: 'q1', itemId: SONGS[1].itemId, active: true }] }),
        song,
      ),
    ).toEqual({ skip: 'queue_head_active', detail: 'queue head on air' });
    expect(
      engine.peekSuccessor(
        PROGRAM,
        state({ queue: [{ id: 'q1', itemId: 'missing', active: false }] }),
        song,
      ),
    ).toEqual({ skip: 'no_successor', detail: 'queue head not resolved' });
    expect(
      engine.peekSuccessor(PROGRAM, state({ sequence: null }), song),
    ).toEqual({ skip: 'no_successor', detail: 'sequence has no successor' });
    jest
      .spyOn(engine, 'selectionView')
      .mockReturnValue({ resolveNextPlaylistSong: () => null });
    expect(engine.peekSuccessor(PROGRAM, state({}), song)).toEqual({
      skip: 'no_successor',
      detail: 'nothing resolves at the end',
    });
  });
});

// An accepted successor that never airs left no trace: the as-run only has songs that started.
describe('an announced song that never airs', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  /** The reasons counted so far, after the watchdog's tick past the grace. */
  async function counted(h: ReturnType<typeof harness>) {
    jest.advanceTimersByTime(ANNOUNCED_START_GRACE_MS + 1);
    await h.engine.checkPlayback();
    await settle();
    return Object.fromEntries(
      [
        ...h.metrics
          .render()
          .matchAll(
            /^alcantara_radio_announced_not_aired_total\{reason="(\w+)"\} (\d+)$/gm,
          ),
      ]
        .filter(([, , value]) => value !== '0')
        .map(([, reason, value]) => [reason, Number(value)]),
    );
  }
  const logged = () =>
    (Logger.prototype.log as jest.Mock).mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('Announced song never aired'));

  it('counts nothing across ordinary handoffs, and renders every reason from zero', async () => {
    const h = harness();
    expect(
      h.metrics
        .render()
        .match(/^alcantara_radio_announced_not_aired_total\{/gm),
    ).toHaveLength(8);
    await onAir(h);
    for (let n = 0; n < 3; n += 1) {
      h.palazzo.endCurrent({ overlap: n === 1 });
      await settle();
    }
    expect(await counted(h)).toEqual({});
    expect(logged()).toEqual([]);
  });

  it('counts a Stop as operator, logged once with the playback ID', async () => {
    const h = harness();
    await onAir(h);
    const announced = h.palazzo.queued!;
    h.palazzo.stop();
    h.engine.handleStopSong(PROGRAM);
    await settle();
    // Within the grace a start could still arrive.
    await h.engine.checkPlayback();
    expect(logged()).toEqual([]);
    expect(await counted(h)).toEqual({ operator: 1 });
    expect(await counted(h)).toEqual({ operator: 1 });
    expect(logged()).toEqual([
      `Announced song never aired on ${PROGRAM}: operator (${announced.id})`,
    ]);
  });

  it('counts a replaced announcement as superseded', async () => {
    const h = harness();
    await onAir(h);
    const first = h.palazzo.queued!.id;
    h.engine.handleQueueUpdated(PROGRAM, [
      { id: 'q1', itemId: SONGS[3].itemId, enqueuedAt: 1 },
    ]);
    await settle();
    expect(h.palazzo.queued!.id).not.toBe(first);
    expect(await counted(h)).toEqual({ superseded: 1 });
  });

  it('counts a promoted song with no start as no_start, and a late start as aired', async () => {
    const h = harness();
    await onAir(h);
    h.palazzo.queued = null;
    h.palazzo.endCurrent();
    await settle();
    expect(await counted(h)).toEqual({ no_start: 1 });

    const late = harness();
    await onAir(late);
    const announced = late.palazzo.queued!;
    late.palazzo.queued = null;
    late.palazzo.endCurrent();
    await settle();
    late.palazzo.start(announced);
    await settle();
    expect(await counted(late)).toEqual({});
  });

  it('counts a song Palazzo could not ready as not_ready, before the end or after promotion', async () => {
    for (const afterPromotion of [false, true]) {
      const h = harness();
      await onAir(h);
      const announced = h.palazzo.queued!;
      h.palazzo.queued = null;
      if (afterPromotion) {
        h.palazzo.endCurrent();
        await settle();
      }
      h.palazzo.event('playout.next_withdrawn', {
        playbackId: announced.id,
        reason: 'not_ready',
      });
      await settle();
      expect(await counted(h)).toEqual({ not_ready: 1 });
    }
  });

  it('counts an announcement Palazzo dropped by going idle', async () => {
    const h = harness();
    await onAir(h);
    h.palazzo.queued = null;
    h.palazzo.current = null;
    h.idle();
    await settle();
    expect(await counted(h)).toMatchObject({ palazzo_idle: 1 });
  });

  it('counts a successor the engine withdraws, and one an end releases', async () => {
    const withdrawn = harness();
    await onAir(withdrawn);
    withdrawn.engine.handleQueueUpdated(PROGRAM, [
      { id: 'entry-x', itemId: 'missing', enqueuedAt: 1 },
    ]);
    await settle();
    expect(await counted(withdrawn)).toEqual({ withdrawn: 1 });

    let clocked = false;
    const released = harness({ clockedLog: () => clocked });
    await onAir(released);
    clocked = true;
    released.palazzo.queued = null;
    released.palazzo.endCurrent();
    await settle();
    expect(await counted(released)).toEqual({ released: 1 });
  });
});

// alcantara#873: the old instance frees the playout lease at shutdown, after its engine stopped. A command already in
// flight must not reach Palazzo after that: the new instance drives playout.
describe('after the playout lease is released', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  const BUMPER_EVERY_SONG = {
    bumperEnabled: true,
    bumperInterval: 1,
    bumperInstantIds: [1],
    bumperMode: 'sequential',
  };

  async function run(after: string, scenario: 'bumper' | 'clocked-log') {
    const lease = { current: 'active' };
    let clocked = false;
    const h = harness({ lease, clockedLog: () => clocked });
    if (scenario === 'clocked-log') {
      await onAir(h);
      expect(h.palazzo.announced).toHaveLength(1);
    } else {
      h.palazzo.settings = BUMPER_EVERY_SONG;
      await onAir(h);
    }
    const sent = () => ({
      songs: h.palazzo.radioService.playSong.mock.calls.length,
      announcements: h.palazzo.radioService.announceNext.mock.calls.length,
      withdrawals: h.palazzo.radioService.withdrawNext.mock.calls.length,
      spots: h.palazzo.radioService.playInstant.mock.calls.length,
    });
    const before = sent();
    lease.current = after;
    if (scenario === 'clocked-log') {
      // A clocked log takes over at the end: the engine withdraws the announced song.
      clocked = true;
    } else {
      // The sequence changes, then the song ends with a bumper due.
      h.engine.handleSequenceUpdated(PROGRAM, h.sequence());
      await settle();
    }
    h.palazzo.endCurrent();
    await settle();
    await jest.advanceTimersByTimeAsync(30_000);
    await settle();
    return { before, after: sent() };
  }

  it.each(['bumper', 'clocked-log'] as const)(
    'drives playout while the lease is held (%s)',
    async (scenario) => {
      const { before, after } = await run('active', scenario);
      expect(after).not.toEqual(before);
    },
  );

  it.each(['bumper', 'clocked-log'] as const)(
    'commands nothing once the lease is released (%s)',
    async (scenario) => {
      const { before, after } = await run('standby', scenario);
      expect(after).toEqual(before);
    },
  );
});

// Production 2026-11-27 16:09:00Z (gaulatti/palazzo#75): at the handoff Palazzo reported the announced song started
// and ended 22 ms apart. Nothing of it was heard, so it is no performance.
describe('a song Palazzo ends as it starts', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-27T16:06:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  const at = (type: string, data: Record<string, unknown>, ms: number) => ({
    type,
    data,
    occurredAt: new Date(
      Date.parse('2026-11-27T16:09:00.501Z') + ms,
    ).toISOString(),
  });

  const play = async (endAfterMs: number, startEarly = false) => {
    const h = harness();
    const ends: { id: string; reason?: string }[] = [];
    h.engine.trackEvents$.subscribe((event) => {
      if (event.type === 'track.ended')
        ends.push({ id: event.playbackRequestId, reason: event.endReason });
    });
    await onAir(h);
    const next = h.palazzo.announced.at(-1)!;
    const id = (
      h.engine as unknown as {
        states: Map<string, { announcement: { playbackId: string } }>;
      }
    ).states.get(PROGRAM)!.announcement.playbackId;
    const started = at(
      'track.started',
      { playbackRequestId: id, url: next.url },
      0,
    );
    if (startEarly) h.engine.handlePalazzoEvent(PROGRAM, started as never);
    h.engine.handlePalazzoEvent(
      PROGRAM,
      at(
        'track.ended',
        { playbackRequestId: h.palazzo.current!.id },
        -215,
      ) as never,
    );
    await settle();
    if (!startEarly) h.engine.handlePalazzoEvent(PROGRAM, started as never);
    h.engine.handlePalazzoEvent(
      PROGRAM,
      at('track.ended', { playbackRequestId: id }, endAfterMs) as never,
    );
    await settle();
    return {
      h,
      reason: ends.find((end) => end.id === id)?.reason,
      ended: ends.filter((end) => end.id === id).length,
    };
  };

  it.each([false, true])(
    'closes it as not aired, whether its start came after the handoff or before (%s)',
    async (startEarly) => {
      const { h, reason, ended } = await play(22, startEarly);
      expect(ended).toBe(1);
      expect(reason).toBe('not_aired');
      expect(h.metrics.snapshot().trackTransitions['not-aired']).toBe(1);
    },
  );

  it('keeps an end after more than a second as a play', async () => {
    const { reason, ended } = await play(1_001);
    expect(ended).toBe(1);
    expect(reason).toBeUndefined();
  });
});

// gaulatti/alcantara#873: at a deploy's handover Palazzo already holds the next song. Palazzo drops a queued song
// as soon as it is given another, before the other has resolved, so the backend taking over must keep it.
describe('the next song across a handover', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-28T01:30:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  /** A pure similarity pick: the song `step` after the one that ended. */
  const picker = (step: number) => ({
    isReady: () => true,
    whenReady: () => Promise.resolve(),
    getSettings: () => ({
      mode: 'on',
      pool: 'catalog',
      threshold: 0.5,
      windowSeconds: 30,
    }),
    propose: (_programId: string, input: { currentSongId: number | null }) => {
      const index = SONGS.findIndex((song) => song.id === input.currentSongId);
      const pick = SONGS[(index + step) % SONGS.length];
      return {
        result: {
          outcome: 'selected',
          chosen: { songId: pick.id, itemId: pick.itemId, score: 0.8 },
          runnerUps: [],
          cycleReset: false,
        },
        leaf: {
          id: pick.itemId,
          songId: pick.id,
          title: pick.title,
          artist: pick.artist,
          coverUrl: '',
          audioUrl: pick.url,
          durationMs: 180_000,
        },
      };
    },
    recordDecision: jest.fn(),
    noteSongStarted: jest.fn(),
  });

  const handOver = async () => {
    const old = harness({ mode: 'shuffle', similarity: picker(1) });
    await onAir(old);
    const announced = old.palazzo.queued!;
    old.engine.onModuleDestroy();
    await settle();
    // The new backend would choose differently if it chose again.
    const next = harness({
      mode: 'shuffle',
      similarity: picker(3),
      takeOverFrom: old,
    });
    await next.engine.onModuleInit();
    next.playing(old.palazzo.current!);
    await settle();
    return { old, next, announced };
  };
  const record = (h: ReturnType<typeof harness>) =>
    (h.stored() as { playoutAnnounced?: { announcement: unknown } | null })
      .playoutAnnounced?.announcement as Record<string, unknown> | undefined;

  /** The first backend on air and stopped, with its record changed as asked before the second reads it. */
  const takeOver = async (options: {
    change?: (row: Record<string, unknown>) => Record<string, unknown>;
    queue?: unknown[];
    playingBoot?: string;
    clocked?: () => boolean;
  }) => {
    const old = harness({ mode: 'shuffle', similarity: picker(1) });
    await onAir(old);
    old.engine.onModuleDestroy();
    await settle();
    const announced = old.palazzo.queued!;
    const row = record(old)!;
    const next = harness({
      mode: 'shuffle',
      similarity: picker(3),
      clockedLog: options.clocked,
      takeOverFrom: {
        palazzo: old.palazzo,
        stored: () => ({
          ...old.stored(),
          playoutAnnounced: {
            announcement: options.change ? options.change(row) : row,
          },
          ...(options.queue ? { songQueue: options.queue } : {}),
        }),
      },
    });
    await next.engine.onModuleInit();
    next.playing(old.palazzo.current!, options.playingBoot);
    await settle();
    return { next, announced, row };
  };

  it('records what Palazzo accepted, and nothing once there is nothing to keep', async () => {
    const h = harness();
    await onAir(h);
    expect(record(h)).toMatchObject({
      bootId: 'boot-1',
      playbackId: h.palazzo.queued!.id,
      itemId: SONGS[1].itemId,
      audioUrl: SONGS[1].url,
    });
    h.engine.handleSequenceUpdated(PROGRAM, {
      ...h.sequence(),
      mode: 'manual',
    });
    await settle();
    expect(h.palazzo.queued).toBeNull();
    expect(record(h)).toBeUndefined();
  });

  it('chooses again once an operator changes the rotation', async () => {
    const { next, announced } = await handOver();
    next.engine.handleSequenceUpdated(PROGRAM, next.stored().songSequence);
    await settle();
    expect(next.palazzo.queued).not.toBe(announced);
    expect(next.palazzo.queued?.url).not.toBe(announced.url);
  });

  it('chooses again once an operator changes the queue', async () => {
    const { next, announced } = await handOver();
    next.engine.handleQueueUpdated(PROGRAM, []);
    await settle();
    expect(next.palazzo.queued?.url).not.toBe(announced.url);
  });

  it('withdraws what was held when a rundown block takes over', async () => {
    let clocked = false;
    const { next } = await takeOver({ clocked: () => clocked });
    clocked = true;
    next.engine.reviewAnnouncement(PROGRAM);
    await settle();
    expect(next.palazzo.queued).toBeNull();
  });

  it.each([
    ['another Palazzo process holds nothing of it', { playingBoot: 'boot-2' }],
    [
      'it follows another song',
      {
        change: (row: Record<string, unknown>) => ({
          ...row,
          forRequestId: 'earlier',
        }),
      },
    ],
    [
      'its audio is no longer in the rotation',
      {
        change: (row: Record<string, unknown>) => ({
          ...row,
          audioUrl: 'https://media.test/gone.mp3',
        }),
      },
    ],
    [
      'a request waits in the queue that it is not',
      {
        queue: [
          {
            id: 'entry-1',
            itemId: SONGS[4].itemId,
            enqueuedAt: 1,
          },
        ],
      },
    ],
    [
      'it was a queue entry that is gone',
      {
        change: (row: Record<string, unknown>) => ({
          ...row,
          queueEntryId: 'entry-gone',
        }),
      },
    ],
  ])('chooses again when %s', async (_why, options) => {
    const { next, announced } = await takeOver(options);
    expect(next.palazzo.announced.length).toBeGreaterThan(1);
    expect(next.palazzo.queued).not.toBe(announced);
  });

  describe('a takeover between two songs (2026-11-28 07:07)', () => {
    /**
     * The first backend's song ended at the handover; the next it announced still waits in the same Palazzo (a spot
     * can be on air in front of it), so the second backend's first snapshot is idle.
     */
    const betweenSongs = async (
      options: {
        change?: (row: Record<string, unknown>) => Record<string, unknown>;
        stored?: (old: ReturnType<typeof harness>) => unknown;
        queue?: unknown[];
      } = {},
    ) => {
      const old = harness({ mode: 'shuffle', similarity: picker(1) });
      await onAir(old);
      old.engine.onModuleDestroy();
      await settle();
      const announced = old.palazzo.queued!;
      old.palazzo.current = null;
      const commandsBefore = old.palazzo.commands.length;
      const withdrawalsBefore = old.palazzo.withdrawals;
      const row = record(old)!;
      const stored = () =>
        options.stored
          ? options.stored(old)
          : {
              ...(old.stored() as object),
              playoutAnnounced: {
                announcement: options.change ? options.change(row) : row,
              },
              ...(options.queue ? { songQueue: options.queue } : {}),
            };
      const next = harness({
        mode: 'shuffle',
        similarity: picker(3),
        takeOverFrom: { palazzo: old.palazzo, stored },
      });
      await next.engine.onModuleInit();
      const sent = () => old.palazzo.commands.slice(commandsBefore);
      const withdrawals = () => old.palazzo.withdrawals - withdrawalsBefore;
      const transitions = () => next.metrics.snapshot().trackTransitions;
      /** The withdrawal waits for Palazzo's answer until `answer` is called. */
      const holdWithdrawal = () => {
        let answer: (withdrawn: boolean) => void = () => undefined;
        old.palazzo.radioService.withdrawNext.mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              answer = (withdrawn) => {
                old.palazzo.withdrawals += 1;
                if (withdrawn) old.palazzo.queued = null;
                resolve(withdrawn);
              };
            }),
        );
        return (withdrawn: boolean) => answer(withdrawn);
      };
      /** The started next reaches the air, then ends. */
      const airsAndEnds = async () => {
        old.palazzo.current = { id: announced.id, url: announced.url };
        old.palazzo.queued = null;
        old.palazzo.start();
        await settle();
        old.palazzo.event('track.ended', {
          playbackRequestId: announced.id,
          url: announced.url,
        });
        old.palazzo.current = null;
        await settle();
      };
      return {
        old,
        next,
        announced,
        sent,
        withdrawals,
        transitions,
        holdWithdrawal,
        airsAndEnds,
      };
    };
    const gone = (row: Record<string, unknown>) => ({
      ...row,
      audioUrl: 'https://media.test/gone.mp3',
    });
    const idleState = () =>
      Promise.resolve({
        ...snapshot('boot-1', 900, null, undefined),
        live: { onAir: false },
      });

    it("withdraws the previous backend's next before starting the rotation, so one song airs and its start matches", async () => {
      const { old, next, announced, sent, withdrawals } = await betweenSongs();
      next.idle();
      await settle();

      expect(withdrawals()).toBe(1);
      expect(old.palazzo.queued).toBeNull();
      expect(sent()).toHaveLength(1);
      expect(sent()[0].id).not.toBe(announced.id);
      old.palazzo.start();
      await settle();
      expect(next.engine.getPlaybackState(PROGRAM)?.telemetryStale).toBe(false);
      expect(sent()).toHaveLength(1);
    });

    it('commands as today when the previous backend left no next', async () => {
      const { old, next, sent, withdrawals } = await betweenSongs({
        stored: (previous) => ({
          ...(previous.stored() as object),
          playoutAnnounced: null,
        }),
      });
      old.palazzo.queued = null;
      next.idle();
      await settle();

      expect(withdrawals()).toBe(0);
      expect(sent()).toHaveLength(1);
      old.palazzo.start();
      await settle();
      expect(next.engine.getPlaybackState(PROGRAM)?.telemetryStale).toBe(false);
    });

    it('commands as today when Palazzo does not answer the withdrawal', async () => {
      const { old, next, sent, transitions } = await betweenSongs();
      old.palazzo.radioService.withdrawNext.mockRejectedValueOnce(
        new Error('unavailable'),
      );
      next.idle();
      await settle();

      expect(sent()).toHaveLength(1);
      expect(transitions()['boot-next-unknown']).toBe(1);
    });

    it('adopts the next Palazzo already started (gate open, track start still to come) as the song on air, and commands nothing until it ends', async () => {
      const { old, next, announced, sent, withdrawals, transitions } =
        await betweenSongs();
      // Its gate opened: a withdrawal no longer stops it, and its track start follows (07:07:13 to 07:07:16).
      old.palazzo.onAirEarly = announced;
      next.idle();
      await settle();

      expect(withdrawals()).toBe(1);
      expect(sent()).toHaveLength(0);
      expect(next.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(
        announced.url,
      );
      old.palazzo.current = { id: announced.id, url: announced.url };
      old.palazzo.queued = null;
      old.palazzo.start();
      await settle();
      expect(next.engine.getPlaybackState(PROGRAM)?.telemetryStale).toBe(false);
      expect(sent()).toHaveLength(0);
      expect(transitions()['boot-next-adopted']).toBe(1);

      // At its end the rotation goes on from it: the successor airs, announced or commanded, once.
      old.palazzo.endCurrent();
      await settle();
      const onAir = next.engine.getPlaybackState(PROGRAM);
      expect(onAir?.audioUrl).toBeDefined();
      expect(onAir?.audioUrl).not.toBe(announced.url);
    });

    it('follows a started next it cannot adopt, commands nothing over it, and resumes at its end', async () => {
      const { old, next, announced, sent, transitions, airsAndEnds } =
        await betweenSongs({ change: gone });
      old.palazzo.onAirEarly = announced;
      next.engine.setPalazzoTelemetry({
        isReconciled: () => true,
        currentState: idleState,
      } as never);
      next.idle();
      await settle();

      expect(sent()).toHaveLength(0);
      expect(transitions()['boot-next-followed']).toBe(1);
      await airsAndEnds();
      expect(sent()).toHaveLength(1);
    });

    it('lets the watchdog bound resume a followed next that never starts', async () => {
      const { old, next, announced, sent, transitions } = await betweenSongs({
        change: gone,
      });
      old.palazzo.onAirEarly = announced;
      next.engine.setPalazzoTelemetry({
        isReconciled: () => true,
        currentState: idleState,
      } as never);
      next.idle();
      await settle();
      expect(transitions()['boot-next-followed']).toBe(1);
      old.palazzo.queued = null;

      for (let check = 0; check < 8; check += 1) {
        jest.advanceTimersByTime(10_000);
        await next.engine.checkPlayback();
        await settle();
      }
      expect(sent()).toHaveLength(1);
    });

    it('lets the watchdog bound resume an adopted next that never starts (the accepted residual)', async () => {
      const { old, next, announced, sent, transitions } = await betweenSongs();
      old.palazzo.onAirEarly = announced;
      next.engine.setPalazzoTelemetry({
        isReconciled: () => true,
        currentState: idleState,
      } as never);
      next.idle();
      await settle();
      expect(transitions()['boot-next-adopted']).toBe(1);
      old.palazzo.queued = null;

      for (let check = 0; check < 8; check += 1) {
        jest.advanceTimersByTime(10_000);
        await next.engine.checkPlayback();
        await settle();
      }
      expect(sent()).toHaveLength(1);
      expect(sent()[0].url).not.toBe(announced.url);
    });

    it('follows the started next when the adoption cannot start', async () => {
      const { old, next, announced, sent, transitions } = await betweenSongs();
      old.palazzo.onAirEarly = announced;
      jest
        .spyOn(
          next.engine as unknown as { playNext: () => boolean },
          'playNext',
        )
        .mockReturnValueOnce(false);
      next.idle();
      await settle();

      expect(sent()).toHaveLength(0);
      expect(transitions()['boot-next-followed']).toBe(1);
      expect(next.engine.getPlaybackState(PROGRAM)).toBeNull();
    });

    it('commands nothing while the withdrawal is pending, even when the rotation changes', async () => {
      const { next, sent, holdWithdrawal } = await betweenSongs();
      const answer = holdWithdrawal();
      next.idle();
      await settle();
      next.engine.handleSequenceUpdated(PROGRAM, next.sequence());
      await settle();
      expect(sent()).toHaveLength(0);

      answer(true);
      await settle();
      expect(sent()).toHaveLength(1);
    });

    // Review probes (Yakko, 2026-11-28).
    it('P1: an operator take while the withdrawal is pending stands, and the held next is not claimed as on air', async () => {
      const { old, next, announced, sent, holdWithdrawal, transitions } =
        await betweenSongs();
      old.palazzo.onAirEarly = announced;
      const answer = holdWithdrawal();
      next.idle();
      await settle();
      next.engine.handleManualSong(
        PROGRAM,
        SONGS[4].url,
        SONGS[4].title,
        SONGS[4].artist,
        200_000,
      );
      await settle();
      answer(false);
      await settle();

      expect(transitions()['boot-next-superseded']).toBe(1);
      expect(sent().map((command) => command.url)).toEqual([SONGS[4].url]);
      expect(next.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(
        SONGS[4].url,
      );
    });

    it('P2: an operator stop while the withdrawal is pending stands: nothing is on air after it', async () => {
      const { old, next, announced, sent, holdWithdrawal, transitions } =
        await betweenSongs();
      old.palazzo.onAirEarly = announced;
      const answer = holdWithdrawal();
      next.idle();
      await settle();
      next.engine.handleStopSong(PROGRAM);
      await settle();
      answer(false);
      await settle();

      expect(transitions()['boot-next-superseded']).toBe(1);
      expect(sent()).toHaveLength(0);
      expect(next.engine.getPlaybackState(PROGRAM)).toBeNull();
    });

    it('P3: adopts a started Play Next request instead of commanding the same song over it', async () => {
      const { old, next, announced, sent, transitions } = await betweenSongs({
        change: (row) => ({ ...row, queueEntryId: 'entry-1' }),
        queue: [{ id: 'entry-1', itemId: SONGS[1].itemId, enqueuedAt: 1 }],
      });
      old.palazzo.onAirEarly = announced;
      next.idle();
      await settle();

      expect(sent()).toHaveLength(0);
      expect(transitions()['boot-next-adopted']).toBe(1);
      expect(next.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(
        announced.url,
      );
    });

    it('P5: a request queued while the withdrawal is pending waits for the started next, then airs', async () => {
      const {
        old,
        next,
        announced,
        sent,
        holdWithdrawal,
        transitions,
        airsAndEnds,
      } = await betweenSongs();
      old.palazzo.onAirEarly = announced;
      next.engine.setPalazzoTelemetry({
        isReconciled: () => true,
        currentState: idleState,
      } as never);
      const answer = holdWithdrawal();
      next.idle();
      await settle();
      next.engine.handleQueueUpdated(PROGRAM, [
        { id: 'entry-5', itemId: SONGS[5].itemId, enqueuedAt: 2 },
      ]);
      await settle();
      answer(false);
      await settle();

      expect(sent()).toHaveLength(0);
      expect(transitions()['boot-next-followed']).toBe(1);
      await airsAndEnds();
      expect(sent()).toHaveLength(1);
    });

    it('P6: a takeover during a foreign track judges the stored next then, and a later idle snapshot withdraws nothing', async () => {
      const { old, next, sent, withdrawals } = await betweenSongs();
      old.palazzo.queued = null;
      // Something this rotation does not know is on air at the takeover.
      next.playing({
        id: 'foreign-1',
        url: 'https://media.test/elsewhere.mp3',
      });
      await settle();
      next.idle();
      await settle();

      expect(withdrawals()).toBe(0);
      expect(sent()).toHaveLength(1);
    });

    it('keeps the held next at a takeover during a catalogue song, whose recognition is asynchronous (review, eed51c0a)', async () => {
      const old = harness({ mode: 'shuffle', similarity: picker(1) });
      await onAir(old);
      old.engine.onModuleDestroy();
      await settle();
      const announced = old.palazzo.queued!;
      const announcedBefore = old.palazzo.announced.length;
      // The song on air is a catalogue similarity pick, not a playlist leaf, as production's shuffle runs.
      const pick = {
        id: 'catalog-play',
        url: 'https://media.test/catalogue-pick.mp3',
      };
      old.palazzo.current = pick;
      const row = record(old)!;
      const next = harness({
        mode: 'shuffle',
        similarity: picker(3),
        catalog: [
          {
            id: 900,
            title: 'Catalogue pick',
            artist: 'Someone',
            audioUrl: pick.url,
            coverUrl: null,
            durationMs: 200_000,
          },
        ],
        takeOverFrom: {
          palazzo: old.palazzo,
          stored: () => ({
            ...(old.stored() as object),
            playoutAnnounced: {
              announcement: { ...row, forRequestId: pick.id },
            },
          }),
        },
      });
      await next.engine.onModuleInit();
      next.playing(pick);
      await settle();

      expect(next.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(pick.url);
      expect(old.palazzo.queued).toBe(announced);
      expect(old.palazzo.announced).toHaveLength(announcedBefore);
      expect(old.palazzo.commands.at(-1)?.url).not.toBe(pick.url);
    });

    it('counts a scheduled block that starts while the withdrawal is pending as superseded, adopting nothing', async () => {
      let clocked = false;
      const old = harness({ mode: 'shuffle', similarity: picker(1) });
      await onAir(old);
      old.engine.onModuleDestroy();
      await settle();
      const announced = old.palazzo.queued!;
      old.palazzo.current = null;
      old.palazzo.onAirEarly = announced;
      const next = harness({
        mode: 'shuffle',
        similarity: picker(3),
        clockedLog: () => clocked,
        takeOverFrom: old,
      });
      await next.engine.onModuleInit();
      let answer: (withdrawn: boolean) => void = () => undefined;
      old.palazzo.radioService.withdrawNext.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            answer = resolve;
          }),
      );
      next.idle();
      await settle();
      clocked = true;
      answer(false);
      await settle();

      const transitions = next.metrics.snapshot().trackTransitions;
      expect(transitions['boot-next-superseded']).toBe(1);
      expect(transitions['boot-next-adopted']).toBeUndefined();
      expect(next.engine.getPlaybackState(PROGRAM)).toBeNull();
    });

    it('keeps the engine able to start after a failure past the answer', async () => {
      const { old, next, announced, sent } = await betweenSongs();
      old.palazzo.onAirEarly = announced;
      jest
        .spyOn(
          next.engine as unknown as { playNext: () => boolean },
          'playNext',
        )
        .mockImplementationOnce(() => {
          throw new Error('boom');
        });
      next.idle();
      await settle();
      expect(sent()).toHaveLength(0);

      next.idle();
      await settle();
      expect(sent()).toHaveLength(1);
    });
  });

  it('keeps a queued request that still heads the queue', async () => {
    const { next, announced } = await takeOver({
      change: (row) => ({ ...row, queueEntryId: 'entry-1' }),
      queue: [{ id: 'entry-1', itemId: SONGS[1].itemId, enqueuedAt: 1 }],
    });
    expect(next.palazzo.queued).toBe(announced);
  });

  it('writes nothing once it holds no lease, or for a program that is gone', async () => {
    const lease = { current: 'active' };
    const released = harness({ lease });
    await onAir(released);
    released.prisma.radioPlayoutAnnounced.upsert.mockClear();
    const internals = released.engine as unknown as {
      states: Map<string, object>;
      storeAnnouncement: (id: string, state: object) => Promise<void>;
    };
    lease.current = 'released';
    // A write still owed when the lease goes: the backend taking over owns the record now.
    const state = internals.states.get(PROGRAM)!;
    Object.assign(state, { storedAnnouncement: 'earlier' });
    await internals.storeAnnouncement(PROGRAM, state);
    expect(released.prisma.radioPlayoutAnnounced.upsert).not.toHaveBeenCalled();

    const gone = harness();
    gone.prisma.programState.findUnique.mockResolvedValue(null as never);
    await onAir(gone);
    expect(gone.prisma.radioPlayoutAnnounced.upsert).not.toHaveBeenCalled();
  });

  // The first deploy that carries the record: the backend it replaces wrote none.
  it('announces as before when no announcement was stored', async () => {
    const old = harness({ mode: 'shuffle', similarity: picker(1) });
    await onAir(old);
    old.engine.onModuleDestroy();
    await settle();
    const held = old.palazzo.queued;
    const next = harness({
      mode: 'shuffle',
      similarity: picker(3),
      takeOverFrom: {
        palazzo: old.palazzo,
        stored: () => ({ ...old.stored(), playoutAnnounced: null }),
      },
    });
    await next.engine.onModuleInit();
    next.playing(old.palazzo.current!);
    await settle();
    expect(next.palazzo.announced).toHaveLength(2);
    expect(next.palazzo.queued).not.toBe(held);
    expect(next.palazzo.queued?.url).toBe(SONGS[3].url);
  });

  it('announces for the song on air when the stored one has already played', async () => {
    const old = harness({ mode: 'shuffle', similarity: picker(1) });
    await onAir(old);
    old.engine.onModuleDestroy();
    await settle();
    const stale = record(old)!;
    const next = harness({
      mode: 'shuffle',
      similarity: picker(3),
      takeOverFrom: old,
    });
    // Palazzo reached the cue while no backend listened: the stored song is the one on air now.
    const played = next.palazzo.queued!;
    next.palazzo.current = played;
    next.palazzo.queued = null;
    await next.engine.onModuleInit();
    next.playing(played);
    await settle();
    expect(stale.playbackId).toBe(played.id);
    expect(next.palazzo.announced).toHaveLength(2);
    // Read afresh: the engine has queued another since the line above emptied it.
    const fake: FakePalazzo = next.palazzo;
    const queued = fake.queued;
    expect(queued?.id).not.toBe(played.id);
    expect(record(next)).toMatchObject({
      forRequestId: played.id,
      playbackId: queued!.id,
    });
  });

  it('keeps a catalog pick that is in no playlist', async () => {
    const { next, announced } = await takeOver({
      change: (row) => ({ ...row, itemId: 'catalog:9' }),
    });
    expect(next.palazzo.queued).toBe(announced);
  });

  it('goes on playing when the record cannot be written', async () => {
    const h = harness();
    h.prisma.radioPlayoutAnnounced.upsert.mockRejectedValue(new Error('down'));
    await onAir(h);
    h.palazzo.endCurrent();
    await settle();
    expect(h.palazzo.commands).toHaveLength(1);
  });

  it('keeps the song Palazzo holds and hands off to it with no command', async () => {
    const { next, announced } = await handOver();
    expect(next.palazzo.announced).toHaveLength(1);
    expect(next.palazzo.withdrawals).toBe(0);
    expect(next.palazzo.queued).toBe(announced);

    next.palazzo.endCurrent();
    await settle();
    expect(next.palazzo.commands).toHaveLength(1);
    expect(next.palazzo.current?.id).toBe(announced.id);
  });
});

describe('a playback this backend did not issue (2026-11-28 07:07)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  const foreign = { id: 'previous-backend-next', url: SONGS[2].url };

  /** The rotation commanded its first song, which Palazzo has not reported yet. */
  const commanded = async (read: () => Promise<unknown>) => {
    const h = harness();
    const reads = jest.fn(read);
    h.engine.setPalazzoTelemetry({
      isReconciled: () => true,
      currentState: reads,
    } as never);
    h.idle();
    await settle();
    const own = h.palazzo.commands[0];
    return { h, reads, own };
  };
  const resyncs = (h: ReturnType<typeof harness>) =>
    h.metrics.snapshot().engineResyncs;

  it('reads Palazzo once on a start it did not issue, and adopts what plays', async () => {
    const { h, reads, own } = await commanded(() =>
      Promise.resolve(snapshot('boot-1', 50, foreign)),
    );
    h.palazzo.event('track.started', {
      playbackRequestId: foreign.id,
      url: foreign.url,
    });
    await settle();
    h.palazzo.event('track.started', {
      playbackRequestId: foreign.id,
      url: foreign.url,
    });
    await settle();

    expect(reads).toHaveBeenCalledTimes(1);
    expect(resyncs(h)['unissued_playback:playing']).toBe(1);
    const onAir = h.engine.getPlaybackState(PROGRAM);
    expect(onAir?.audioUrl).toBe(foreign.url);
    expect(onAir?.audioUrl).not.toBe(own.url);
    expect(onAir?.telemetryStale).toBe(false);
  });

  it('reads Palazzo once for a run of positions it did not issue', async () => {
    const { h, reads } = await commanded(() =>
      Promise.resolve(snapshot('boot-1', 50, foreign)),
    );
    for (let second = 1; second <= 5; second += 1)
      h.palazzo.event('playback.position', {
        playbackRequestId: foreign.id,
        positionSeconds: second,
        remainingSeconds: 200 - second,
      });
    await settle();

    expect(reads).toHaveBeenCalledTimes(1);
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(foreign.url);
  });

  it('B2: never acts on an idle read, so an operator take after a foreign track is not ended or commanded over', async () => {
    const h = harness();
    const reads = jest.fn(() =>
      Promise.resolve({
        ...snapshot('boot-1', 60, null),
        live: { onAir: false },
      }),
    );
    h.engine.setPalazzoTelemetry({
      isReconciled: () => true,
      currentState: reads,
    } as never);
    // The engine follows a track this rotation does not know (withheld, not adopted).
    const unknown = {
      id: 'foreign-unknown',
      url: 'https://media.test/elsewhere.mp3',
    };
    h.playing(unknown);
    await settle();
    expect(h.palazzo.commands).toHaveLength(0);
    // The operator takes a song; Palazzo has not started it.
    h.engine.handleManualSong(
      PROGRAM,
      SONGS[4].url,
      SONGS[4].title,
      SONGS[4].artist,
      200_000,
    );
    await settle();
    // One more report of the foreign track while Palazzo reads idle between the two.
    h.palazzo.event('playback.position', {
      playbackRequestId: unknown.id,
      positionSeconds: 199,
    });
    await settle();

    expect(reads).toHaveBeenCalledTimes(1);
    expect(resyncs(h)['unissued_playback:undecided']).toBe(1);
    expect(h.palazzo.commands.map((command) => command.url)).toEqual([
      SONGS[4].url,
    ]);
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[4].url);
  });

  it("B3: an adopted song with no library id is this backend's own, so its late reports never replace a take", async () => {
    const h = harness({ withoutSongId: SONGS[2].itemId });
    const inherited = { id: 'other-backend-play', url: SONGS[2].url };
    const reads = jest.fn(() =>
      Promise.resolve({
        ...snapshot('boot-1', 70, inherited),
        live: { onAir: false },
      }),
    );
    h.engine.setPalazzoTelemetry({
      isReconciled: () => true,
      currentState: reads,
    } as never);
    // Taken over from another backend: its playlist item has no library song id.
    h.playing(inherited);
    await settle();
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(inherited.url);
    h.engine.handleManualSong(
      PROGRAM,
      SONGS[4].url,
      SONGS[4].title,
      SONGS[4].artist,
      200_000,
    );
    await settle();
    // One more report of the replaced song before Palazzo switches.
    h.palazzo.event('playback.position', {
      playbackRequestId: inherited.id,
      positionSeconds: 120,
    });
    await settle();

    expect(reads).not.toHaveBeenCalled();
    expect(h.palazzo.commands.map((command) => command.url)).toEqual([
      SONGS[4].url,
    ]);
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[4].url);
  });

  it('B4: a promoted announced song with no library id is its own, so its late reports never replace a take', async () => {
    // The announced successor of the first song has no library song id.
    const h = harness({ withoutSongId: SONGS[1].itemId });
    const reads = jest.fn(() =>
      Promise.resolve({
        ...snapshot('boot-1', 80, null),
        live: { onAir: false },
      }),
    );
    h.engine.setPalazzoTelemetry({
      isReconciled: () => true,
      currentState: reads,
    } as never);
    await onAir(h);
    const promoted = h.palazzo.queued!;
    expect(promoted.url).toBe(SONGS[1].url);
    // A normal handoff: Palazzo starts the announced song itself, and the engine promotes it.
    h.palazzo.endCurrent();
    await settle();
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[1].url);
    const commandsBefore = h.palazzo.commands.length;
    h.engine.handleManualSong(
      PROGRAM,
      SONGS[4].url,
      SONGS[4].title,
      SONGS[4].artist,
      200_000,
    );
    await settle();
    h.palazzo.event('playback.position', {
      playbackRequestId: promoted.id,
      positionSeconds: 90,
    });
    await settle();

    expect(reads).not.toHaveBeenCalled();
    expect(
      h.palazzo.commands.slice(commandsBefore).map((command) => command.url),
    ).toEqual([SONGS[4].url]);
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[4].url);
  });

  it('changes nothing when Palazzo state cannot be read', async () => {
    const { h, reads, own } = await commanded(() =>
      Promise.reject(new Error('unavailable')),
    );
    const commandsBefore = h.palazzo.commands.length;
    h.palazzo.event('track.started', {
      playbackRequestId: foreign.id,
      url: foreign.url,
    });
    await settle();

    expect(reads).toHaveBeenCalledTimes(1);
    expect(resyncs(h)['unissued_playback:unavailable']).toBe(1);
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(own.url);
    expect(h.palazzo.commands).toHaveLength(commandsBefore);
  });

  it('reads nothing once its own song is confirmed', async () => {
    const { h, reads } = await commanded(() =>
      Promise.resolve(snapshot('boot-1', 50, foreign)),
    );
    h.palazzo.start();
    await settle();
    h.palazzo.event('playback.position', {
      playbackRequestId: foreign.id,
      positionSeconds: 1,
    });
    h.palazzo.event('track.started', {
      playbackRequestId: foreign.id,
      url: foreign.url,
    });
    await settle();

    expect(reads).not.toHaveBeenCalled();
  });

  it("reads nothing for its own earlier song's reports while the next waits for its start", async () => {
    const { h, reads, own } = await commanded(() =>
      Promise.resolve(snapshot('boot-1', 50, foreign)),
    );
    h.palazzo.start();
    await settle();
    // Its end promotes the announced successor, which Palazzo has not reported yet.
    h.palazzo.event('track.ended', { playbackRequestId: own.id, url: own.url });
    await settle();
    // The successor is the song on air, with no report of its own yet.
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).not.toBe(own.url);
    h.palazzo.event('playback.position', {
      playbackRequestId: own.id,
      positionSeconds: 299,
    });
    await settle();

    expect(reads).not.toHaveBeenCalled();
  });
});

describe('what counts as a playback this backend issued', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  type Internals = {
    states: Map<string, { announcement: unknown }>;
    noticeUnissuedPlayback(
      programId: string,
      state: unknown,
      requestId: string,
    ): void;
  };

  /** The rotation's first song commanded and not yet reported, with Palazzo's state read on each notice. */
  const unconfirmed = async () => {
    const h = harness();
    const reads = jest.fn(() => Promise.resolve(null));
    h.engine.setPalazzoTelemetry({
      isReconciled: () => true,
      currentState: reads,
    } as never);
    h.idle();
    await settle();
    const engine = h.engine as unknown as Internals;
    const state = engine.states.get(PROGRAM)!;
    return { engine, state, reads };
  };

  it("never reads for this backend's own announcement, or the one it replaces", async () => {
    const { engine, state, reads } = await unconfirmed();
    state.announcement = {
      playbackId: 'own-next',
      replaces: { playbackId: 'own-replaced' },
    };
    engine.noticeUnissuedPlayback(PROGRAM, state, 'own-next');
    engine.noticeUnissuedPlayback(PROGRAM, state, 'own-replaced');
    await settle();

    expect(reads).not.toHaveBeenCalled();
  });

  it('keeps the playbacks already said bounded, and says an evicted one again', async () => {
    const { engine, state, reads } = await unconfirmed();
    for (let index = 0; index <= 32; index += 1)
      engine.noticeUnissuedPlayback(PROGRAM, state, `unissued-${index}`);
    await settle();
    expect(reads).toHaveBeenCalledTimes(33);

    // The oldest was evicted to keep 32: it is said once more; the newest is not.
    engine.noticeUnissuedPlayback(PROGRAM, state, 'unissued-0');
    engine.noticeUnissuedPlayback(PROGRAM, state, 'unissued-32');
    await settle();
    expect(reads).toHaveBeenCalledTimes(34);
  });
});

describe('an active song gone stale while Palazzo is connected', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  const foreign = { id: 'unseen-play', url: SONGS[2].url };
  const idle = () => ({
    ...snapshot('boot-1', 90, null),
    live: { onAir: false },
  });

  /** The rotation commanded its first song; Palazzo is connected and reports nothing for it. */
  const commanded = async (
    read: () => Promise<unknown>,
    options: { lease?: { current: string } } = {},
  ) => {
    const h = harness(options);
    const refresh = jest.fn();
    h.engine.setPalazzoTelemetry({
      isReconciled: () => true,
      currentState: jest.fn(read),
      refreshAggregateMetrics: refresh,
    } as never);
    h.idle();
    await settle();
    h.engine.handlePalazzoStatus(PROGRAM, { connection: 'connected' } as never);
    const own = h.palazzo.commands[0];
    /** One watchdog tick after `seconds` more. */
    const tick = async (seconds: number) => {
      jest.advanceTimersByTime(seconds * 1000);
      await h.engine.checkPlayback();
      await settle();
    };
    const stale = () =>
      Object.entries(h.metrics.snapshot().engineResyncs)
        .filter(([key]) => key.startsWith('stale_active:'))
        .reduce((sum, [, count]) => sum + count, 0);
    return { h, own, tick, stale, refresh };
  };

  it('reads Palazzo once and adopts the unissued track it plays', async () => {
    const { h, own, tick, stale } = await commanded(() =>
      Promise.resolve(snapshot('boot-1', 90, foreign)),
    );
    await tick(16);
    await tick(10);

    expect(stale()).toBe(1);
    expect(h.metrics.snapshot().engineResyncs['stale_active:playing']).toBe(1);
    const onAir = h.engine.getPlaybackState(PROGRAM);
    expect(onAir?.audioUrl).toBe(foreign.url);
    expect(onAir?.audioUrl).not.toBe(own.url);
  });

  it('takes the missed start when Palazzo plays the active song itself', async () => {
    let ownTrack: { id: string; url: string } = { id: '', url: '' };
    const { h, own, tick } = await commanded(() =>
      Promise.resolve(snapshot('boot-1', 90, ownTrack)),
    );
    ownTrack = own;
    await tick(16);

    const onAir = h.engine.getPlaybackState(PROGRAM);
    expect(onAir?.audioUrl).toBe(own.url);
    expect(onAir?.telemetryStale).toBe(false);
  });

  it('changes nothing on an idle read', async () => {
    const { h, own, tick } = await commanded(() => Promise.resolve(idle()));
    const commands = h.palazzo.commands.length;
    await tick(16);

    expect(h.metrics.snapshot().engineResyncs['stale_active:undecided']).toBe(
      1,
    );
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(own.url);
    expect(h.palazzo.commands).toHaveLength(commands);
  });

  it('changes nothing when Palazzo cannot be read', async () => {
    const { h, own, tick } = await commanded(() =>
      Promise.reject(new Error('unavailable')),
    );
    await tick(16);

    expect(h.metrics.snapshot().engineResyncs['stale_active:unavailable']).toBe(
      1,
    );
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(own.url);
  });

  it('changes nothing on a late read of one of its own earlier songs', async () => {
    let playing: { id: string; url: string } = { id: '', url: '' };
    const { h, tick } = await commanded(() =>
      Promise.resolve(snapshot('boot-1', 90, playing)),
    );
    // The first song airs and ends; its successor is commanded or promoted and reports nothing.
    const first = h.palazzo.commands[0];
    h.palazzo.start();
    await settle();
    h.palazzo.queued = null;
    h.palazzo.event('track.ended', {
      playbackRequestId: first.id,
      url: first.url,
    });
    await settle();
    const successor = h.engine.getPlaybackState(PROGRAM)?.audioUrl;
    playing = first;
    await tick(16);

    expect(h.metrics.snapshot().engineResyncs['stale_active:undecided']).toBe(
      1,
    );
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(successor);
  });

  it('reads nothing within the window, while not connected, or once the lease is released', async () => {
    const lease = { current: 'active' };
    const { h, tick, stale } = await commanded(
      () => Promise.resolve(snapshot('boot-1', 90, foreign)),
      { lease },
    );
    await tick(10);
    expect(stale()).toBe(0);

    h.engine.handlePalazzoStatus(PROGRAM, { connection: 'polling' } as never);
    await tick(10);
    expect(stale()).toBe(0);

    h.engine.handlePalazzoStatus(PROGRAM, {
      connection: 'connected',
    } as never);
    lease.current = 'standby';
    await tick(10);
    expect(stale()).toBe(0);

    lease.current = 'active';
    await tick(10);
    expect(stale()).toBe(1);
  });

  it('refreshes the telemetry gauges on every watchdog tick', async () => {
    const { tick, refresh } = await commanded(() => Promise.resolve(idle()));
    const before = refresh.mock.calls.length;
    await tick(10);
    await tick(10);

    expect(refresh.mock.calls.length - before).toBe(2);
  });
});

describe('the announced next on air with its start and the previous end both lost', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  /** A song on air with its successor announced; Palazzo then moves to it and both events are lost. */
  const movedOnSilently = async () => {
    const h = harness();
    let playing: { id: string; url: string } | null = null;
    h.engine.setPalazzoTelemetry({
      isReconciled: () => true,
      currentState: jest.fn(() =>
        Promise.resolve(
          playing
            ? snapshot('boot-1', 95, playing)
            : { ...snapshot('boot-1', 95, null), live: { onAir: false } },
        ),
      ),
    } as never);
    await onAir(h);
    h.engine.handlePalazzoStatus(PROGRAM, { connection: 'connected' } as never);
    const first = h.palazzo.current!;
    const next = h.palazzo.queued!;
    // Palazzo moves on; neither the end of the first nor the start of the next reaches the engine.
    h.palazzo.current = next;
    h.palazzo.queued = null;
    playing = next;
    const commandsBefore = h.palazzo.commands.length;
    const tick = async (seconds: number) => {
      jest.advanceTimersByTime(seconds * 1000);
      await h.engine.checkPlayback();
      await settle();
    };
    return {
      h,
      first,
      next,
      tick,
      newCommands: () => h.palazzo.commands.slice(commandsBefore),
      setPlaying: (track: { id: string; url: string } | null) => {
        playing = track;
      },
    };
  };

  it('E1: a stale read promotes the announced next as at a handoff, and commands nothing', async () => {
    const { h, first, next, tick, newCommands } = await movedOnSilently();
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(first.url);
    await tick(16);

    expect(h.metrics.snapshot().engineResyncs['stale_active:playing']).toBe(1);
    const onAir = h.engine.getPlaybackState(PROGRAM);
    expect(onAir?.audioUrl).toBe(next.url);
    expect(onAir?.telemetryStale).toBe(false);
    expect(newCommands()).toHaveLength(0);
    // The rotation goes on from it: its own successor is announced.
    expect(h.palazzo.queued?.url).toBeDefined();
    expect(h.palazzo.queued?.url).not.toBe(next.url);
  });

  it('E2: an unissued_playback read promotes it the same way', async () => {
    const { h, next, newCommands } = await movedOnSilently();
    await (
      h.engine as unknown as {
        resync(programId: string, trigger: string): Promise<void>;
      }
    ).resync(PROGRAM, 'unissued_playback');
    await settle();

    expect(
      h.metrics.snapshot().engineResyncs['unissued_playback:playing'],
    ).toBe(1);
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(next.url);
    expect(newCommands()).toHaveLength(0);
  });

  it("E3: an operator's take wins: a stale read of the announced next never replaces it", async () => {
    const { h, next, tick, newCommands } = await movedOnSilently();
    h.engine.handleManualSong(
      PROGRAM,
      SONGS[4].url,
      SONGS[4].title,
      SONGS[4].artist,
      200_000,
    );
    await settle();
    // Palazzo's state still names the announced next while the take has not started.
    h.palazzo.current = next;
    await tick(16);

    expect(newCommands().map((command) => command.url)).toEqual([SONGS[4].url]);
    expect(h.engine.getPlaybackState(PROGRAM)?.audioUrl).toBe(SONGS[4].url);
    expect(
      h.metrics.snapshot().engineResyncs['stale_active:playing'],
    ).toBeUndefined();
  });
});
