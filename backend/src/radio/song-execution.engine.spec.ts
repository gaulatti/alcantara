import { config as rxjsConfig } from 'rxjs';
import {
  SongExecutionEngine,
  type SongEngineTrackEvent,
} from './song-execution.engine';
import type { RadioService } from './radio.service';
import type { FlightService } from '../program/flight.service';
import type { PrismaService } from '../prisma.service';
import type { NowPlayingPublisherService } from './now-playing-publisher.service';
import type { RadioMetricsService } from './radio-metrics.service';
import type { PalazzoPlaybackState } from './palazzo-contract';
import { SongSimilarityService } from './song-similarity.service';
import { SIMILARITY_MODEL } from './song-similarity.utils';
import { AsRunService } from '../as-run/as-run.service';

function idleSnapshot(
  instanceId: string,
  bootId: string,
  sequence: number,
): PalazzoPlaybackState {
  return {
    schemaVersion: 1,
    instanceId,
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

function playingSnapshot(
  instanceId: string,
  bootId: string,
  sequence: number,
  playbackRequestId: string,
  url = 'https://example.test/song-1.mp3',
  title = 'Song one',
  artist = 'Artist one',
): PalazzoPlaybackState {
  return {
    ...idleSnapshot(instanceId, bootId, sequence),
    status: 'playing',
    track: {
      playbackRequestId,
      title,
      artist,
      coverUrl: null,
      url,
      startedAt: new Date().toISOString(),
    },
    positionSeconds: 1,
    remainingSeconds: 99,
  };
}

const SEQUENCE = {
  mode: 'autoplay',
  loop: true,
  intervalMs: 500,
  items: [
    {
      id: 'song-1',
      kind: 'preset',
      title: 'Song one',
      artist: 'Artist one',
      coverUrl: 'https://example.test/song-1.jpg',
      audioUrl: 'https://example.test/song-1.mp3',
      durationMs: 1000,
      songId: 101,
    },
  ],
};

const TWO_SONG_SEQUENCE = {
  ...SEQUENCE,
  items: [
    SEQUENCE.items[0],
    {
      id: 'song-2',
      kind: 'preset',
      title: 'Song two',
      artist: 'Artist two',
      coverUrl: 'https://example.test/song-2.jpg',
      audioUrl: 'https://example.test/song-2.mp3',
      durationMs: 1000,
    },
  ],
};

// Typed views of the collaborator mocks whose recorded calls the tests read.
// The engine always sends a request id; tests that need the URL as a string
// cast it, and the tests that read every argument cast the whole call.
type PlaySongParams = Parameters<RadioService['playSong']>;
type PlaySongArgs = [
  programId: string,
  audioUrl: unknown,
  title: string | undefined,
  artist: string | undefined,
  playbackRequestId: string,
  coverUrl?: PlaySongParams[5],
  intro?: PlaySongParams[6],
  songId?: PlaySongParams[7],
  duration?: PlaySongParams[8],
  segue?: PlaySongParams[9],
  loudness?: PlaySongParams[10],
];
type PlaySong = jest.Mock<ReturnType<RadioService['playSong']>, PlaySongArgs>;
type PlayInstant = jest.Mock<
  ReturnType<RadioService['playInstant']>,
  Parameters<RadioService['playInstant']>
>;
type Propose = SongSimilarityService['propose'];
type FindById = jest.Mock<Promise<unknown>, [{ where: { id: number } }]>;

function createEngine(opts: {
  reconciled: boolean;
  radio?: boolean;
  tv?: boolean;
  similarity?: SongSimilarityService;
}) {
  let currentProgramState = {
    programId: opts.tv ? 'tv-1' : 'radio-1',
    type: opts.tv ? 'tv' : 'radio',
    songSequence: TWO_SONG_SEQUENCE as unknown,
    songQueue: [] as unknown[],
    songRotation: null as unknown,
  };
  const prisma = {
    radioSettings: { findMany: jest.fn().mockResolvedValue([]) },
    songIntro: { findUnique: jest.fn().mockResolvedValue(null) },
    instant: { findUnique: jest.fn().mockResolvedValue(null) as FindById },
    programState: {
      findUnique: jest
        .fn()
        .mockImplementation(() => Promise.resolve(currentProgramState)),
      update: jest
        .fn()
        .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          currentProgramState = { ...currentProgramState, ...data };
          return Promise.resolve(currentProgramState);
        }),
    },
  };
  const nowPlayingPublisher = {
    publishPlayback: jest.fn().mockResolvedValue(undefined),
    publishStopped: jest.fn().mockResolvedValue(undefined),
  };
  const radioService = {
    playSong: jest.fn().mockResolvedValue({ ok: true }) as PlaySong,
    playInstant: jest.fn().mockResolvedValue(undefined) as PlayInstant,
    getRadioSettings: jest.fn().mockResolvedValue(null),
  };
  const flightService = {
    isClockedLogRunning: jest.fn().mockReturnValue(false),
    handleEngineAvailability: jest.fn(),
    handleSongEnded: jest.fn().mockResolvedValue({ ok: true }),
  };
  const metrics = {
    recordTrackTransition: jest.fn(),
    recordCursorWrite: jest.fn(),
    recordInheritedAdoption: jest.fn(),
    recordEngineResync: jest.fn(),
    recordEngineDegraded: jest.fn(),
    recordIntroTransition: jest.fn(),
    recordEventIgnored: jest.fn(),
    recordDegradedPrograms: jest.fn(),
    recordStaleTelemetryPrograms: jest.fn(),
    recordSnapshotReconciliation: jest.fn(),
    recordConnectionState: jest.fn(),
    recordReconnectAttempt: jest.fn(),
    recordReconnectFailure: jest.fn(),
    recordSongQueueAction: jest.fn(),
    recordSongQueueDepth: jest.fn(),
    recordHighRotationAction: jest.fn(),
    recordHighRotationFavorites: jest.fn(),
    recordAutomaticPrograms: jest.fn(),
    recordSimilarityAction: jest.fn(),
    recordShufflePick: jest.fn(),
  };
  const engine = new SongExecutionEngine(
    radioService as unknown as RadioService,
    flightService as unknown as FlightService,
    prisma as unknown as PrismaService,
    nowPlayingPublisher as unknown as NowPlayingPublisherService,
    metrics as unknown as RadioMetricsService,
    opts.similarity,
  );
  engine.setPalazzoTelemetry({
    isReconciled: () => opts.reconciled,
  });
  if (opts.radio) engine.registerRadioProgram('radio-1');
  return {
    engine,
    radioService,
    flightService,
    nowPlayingPublisher,
    metrics,
    prisma,
    setPersistedProgramState: (next: Partial<typeof currentProgramState>) => {
      currentProgramState = { ...currentProgramState, ...next };
    },
    getPersistedProgramState: () => currentProgramState,
  };
}

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

describe('continuous filler restoration', () => {
  afterEach(() => jest.useRealTimers());
  it('persists the next base cursor under block ownership and requests exactly one song after release', async () => {
    jest.useFakeTimers();
    const { engine, radioService, flightService, getPersistedProgramState } =
      createEngine({ reconciled: true, radio: true });
    flightService.isClockedLogRunning.mockReturnValue(true);
    engine.handleSequenceUpdated('radio-1', {
      ...TWO_SONG_SEQUENCE,
      loop: true,
    });
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 1),
    );
    expect(radioService.playSong).not.toHaveBeenCalled();
    await engine.prepareContinuousRotationResume('radio-1');
    expect(getPersistedProgramState().songSequence).toMatchObject({
      activeItemId: 'song-2',
      mode: 'autoplay',
      items: TWO_SONG_SEQUENCE.items,
    });
    expect(radioService.playSong).not.toHaveBeenCalled();
    flightService.isClockedLogRunning.mockReturnValue(false);
    engine.resumeContinuousRotation('radio-1');
    engine.resumeContinuousRotation('radio-1');
    await flush(20);
    expect(radioService.playSong).toHaveBeenCalledTimes(1);
    expect(radioService.playSong.mock.calls[0][1]).toBe(
      'https://example.test/song-2.mp3',
    );
    engine.handleStopSong('radio-1');
  });
  it('preserves a manual base without starting it automatically', async () => {
    jest.useFakeTimers();
    const { engine, radioService, getPersistedProgramState } = createEngine({
      reconciled: true,
      radio: true,
    });
    engine.handleSequenceUpdated('radio-1', {
      ...TWO_SONG_SEQUENCE,
      mode: 'manual',
    });
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 1),
    );
    await engine.prepareContinuousRotationResume('radio-1');
    engine.resumeContinuousRotation('radio-1');
    expect(radioService.playSong).not.toHaveBeenCalled();
    expect(getPersistedProgramState().songSequence).toMatchObject({
      items: TWO_SONG_SEQUENCE.items,
    });
  });
});

describe('SongExecutionEngine authoritative playback', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('uses a cue-specific voice track and mix on its song command', async () => {
    const { engine, radioService, prisma } = createEngine({
      reconciled: true,
      radio: true,
    });
    prisma.instant.findUnique.mockResolvedValue({
      audioUrl: 'https://example.test/voice.webm',
      volume: 0.8,
      enabled: true,
    });
    engine.handleManualSong(
      'radio-1',
      'https://example.test/song-1.mp3',
      'Song one',
      'Artist one',
      120_000,
      undefined,
      101,
      { instantId: 77, duckGain: 0.3, fadeInSeconds: 0.2, fadeOutSeconds: 0.4 },
    );
    await flush(12);
    expect(prisma.instant.findUnique).toHaveBeenCalledWith({
      where: { id: 77 },
      select: { audioUrl: true, volume: true, enabled: true },
    });
    expect(radioService.playSong).toHaveBeenCalledWith(
      'radio-1',
      'https://example.test/song-1.mp3',
      'Song one',
      'Artist one',
      expect.any(String),
      undefined,
      expect.objectContaining({
        url: 'https://example.test/voice.webm',
        gain: 0.8,
        duckGain: 0.3,
        fadeInSeconds: 0.2,
        fadeOutSeconds: 0.4,
      }),
    );
    expect(prisma.songIntro.findUnique).not.toHaveBeenCalled();
  });

  it('submits an assigned intro atomically and reconciles its lifecycle without ending the song', async () => {
    const { engine, radioService, flightService, prisma, metrics } =
      createEngine({ reconciled: true, radio: true });
    prisma.songIntro.findUnique.mockResolvedValue({
      programId: 'radio-1',
      instant: {
        audioUrl: 'https://example.test/intro-1.mp3',
        volume: 0.8,
        enabled: true,
      },
    });
    radioService.playSong.mockImplementation(
      (_programId, _url, _title, _artist, requestId, _cover, intro) =>
        Promise.resolve({
          ok: true,
          playbackRequestId: requestId,
          introPlaybackId: intro?.playbackId,
        }),
    );

    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();

    expect(prisma.songIntro.findUnique).toHaveBeenCalledWith({
      where: { songId: 101 },
      include: {
        instant: { select: { audioUrl: true, volume: true, enabled: true } },
      },
    });
    const requestId = radioService.playSong.mock.calls[0][4];
    expect(radioService.playSong.mock.calls[0][6]).toEqual({
      playbackId: `${requestId}:intro`,
      url: 'https://example.test/intro-1.mp3',
      gain: 0.8,
    });

    engine.handlePalazzoEvent('radio-1', {
      type: 'intro.started',
      data: {
        programId: 'radio-1',
        playbackId: `${requestId}:intro`,
        parentPlaybackId: requestId,
      },
    });
    expect(engine.getPlaybackState('radio-1')).toMatchObject({
      introStatus: 'playing',
    });
    engine.handlePalazzoEvent('radio-1', {
      type: 'intro.ended',
      data: {
        programId: 'radio-1',
        playbackId: `${requestId}:intro`,
        parentPlaybackId: requestId,
      },
    });
    expect(engine.getPlaybackState('radio-1')).toMatchObject({
      isPlaying: true,
      introStatus: 'completed',
    });
    expect(flightService.handleSongEnded).not.toHaveBeenCalled();
    expect(metrics.recordIntroTransition).toHaveBeenCalledWith('submitted');
    expect(metrics.recordIntroTransition).toHaveBeenCalledWith('accepted');
    expect(metrics.recordIntroTransition).toHaveBeenCalledWith('started');
    expect(metrics.recordIntroTransition).toHaveBeenCalledWith('ended');
  });

  it('preserves catalog identity when shuffle resolves a song intro', async () => {
    const { engine, prisma } = createEngine({ reconciled: true, radio: true });
    prisma.songIntro.findUnique.mockResolvedValue({
      programId: 'radio-1',
      instant: {
        audioUrl: 'https://example.test/intro-1.mp3',
        volume: 1,
        enabled: true,
      },
    });

    engine.handleSequenceUpdated('radio-1', {
      ...SEQUENCE,
      mode: 'shuffle',
    });
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();

    expect(prisma.songIntro.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { songId: 101 } }),
    );
  });

  it('plays distinct high rotation songs on a 30-minute cadence and resumes the normal playlist between them', async () => {
    jest.setSystemTime(new Date('2026-09-15T12:00:00.000Z'));
    const { engine, radioService, prisma, metrics, getPersistedProgramState } =
      createEngine({ reconciled: true, radio: true });
    const highRotationSequence = {
      mode: 'shuffle',
      loop: true,
      activeItemId: 'normal',
      items: [
        {
          id: 'normal',
          kind: 'preset',
          title: 'Normal song',
          artist: 'Artist',
          coverUrl: '',
          audioUrl: 'https://example.test/normal.mp3',
          durationMs: 1000,
        },
        {
          id: 'favorite-1',
          kind: 'preset',
          songId: 201,
          highRotation: true,
          title: 'Favorite one',
          artist: 'Artist',
          coverUrl: '',
          audioUrl: 'https://example.test/favorite-1.mp3',
          durationMs: 1000,
        },
        {
          id: 'favorite-2',
          kind: 'preset',
          songId: 202,
          highRotation: true,
          title: 'Favorite two',
          artist: 'Artist',
          coverUrl: '',
          audioUrl: 'https://example.test/favorite-2.mp3',
          durationMs: 1000,
        },
      ],
    };

    engine.handleSequenceUpdated('radio-1', highRotationSequence);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();

    const firstCall = radioService.playSong.mock.calls[0] as Parameters<
      RadioService['playSong']
    >;
    expect(firstCall[1]).toBe('https://example.test/favorite-1.mp3');
    const firstRequestId = firstCall[4]!;
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: firstRequestId },
    });
    await flush();
    expect(getPersistedProgramState().songRotation).toMatchObject({
      history: [expect.objectContaining({ songKey: 'song:201' })],
    });

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: firstRequestId },
    });
    await flush(12);
    const normalCall = radioService.playSong.mock.calls[1] as Parameters<
      RadioService['playSong']
    >;
    expect(normalCall[1]).toBe('https://example.test/normal.mp3');
    const normalRequestId = normalCall[4]!;
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: normalRequestId },
    });
    jest.advanceTimersByTime(31 * 60 * 1000);
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: normalRequestId },
    });
    await flush(12);

    const secondCall = radioService.playSong.mock.calls[2] as Parameters<
      RadioService['playSong']
    >;
    expect(secondCall[1]).toBe('https://example.test/favorite-2.mp3');
    const secondRequestId = secondCall[4]!;
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: secondRequestId },
    });
    await flush();
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: secondRequestId },
    });
    await flush(12);

    const resumedCall = radioService.playSong.mock.calls[3] as Parameters<
      RadioService['playSong']
    >;
    expect(resumedCall[1]).toBe('https://example.test/normal.mp3');
    expect(prisma.programState.update).toHaveBeenCalled();
    expect(metrics.recordHighRotationAction).toHaveBeenCalledWith('selected');
    expect(metrics.recordHighRotationAction).toHaveBeenCalledWith('played');
  });

  it('keeps the song active and exposes a bounded degraded state when an intro fails', async () => {
    const { engine, radioService, flightService, prisma } = createEngine({
      reconciled: true,
      radio: true,
    });
    prisma.songIntro.findUnique.mockResolvedValue({
      programId: 'radio-1',
      instant: {
        audioUrl: 'https://example.test/intro-1.mp3',
        volume: 1,
        enabled: true,
      },
    });
    radioService.playSong.mockImplementation(
      (_programId, _url, _title, _artist, requestId, _cover, intro) =>
        Promise.resolve({
          ok: true,
          playbackRequestId: requestId,
          introPlaybackId: intro?.playbackId,
        }),
    );
    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    const requestId = radioService.playSong.mock.calls[0][4];

    engine.handlePalazzoEvent('radio-1', {
      type: 'intro.failed',
      data: {
        programId: 'radio-1',
        playbackId: `${requestId}:intro`,
        parentPlaybackId: requestId,
        reason: 'x'.repeat(500),
      },
    });

    expect(engine.getPlaybackState('radio-1')).toMatchObject({
      isPlaying: true,
      introStatus: 'degraded',
    });
    expect(engine.getPlaybackState('radio-1')?.introFailureReason).toHaveLength(
      200,
    );
    expect(flightService.handleSongEnded).not.toHaveBeenCalled();
  });

  it('does not command playback before a Palazzo snapshot is reconciled', async () => {
    const { engine, radioService } = createEngine({
      reconciled: false,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    await flush();

    expect(radioService.playSong).not.toHaveBeenCalled();
  });

  it('starts the sequence after the first reconciled idle snapshot', async () => {
    const { engine, radioService } = createEngine({
      reconciled: false,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.setPalazzoTelemetry({ isReconciled: () => true });
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();

    expect(radioService.playSong).toHaveBeenCalledTimes(1);
    const [, , , , requestId] = radioService.playSong.mock.calls[0];
    expect(requestId).toEqual(expect.any(String));
    expect(radioService.playSong.mock.calls[0][5]).toBe(
      'https://example.test/song-1.jpg',
    );
  });

  it('adopts an inherited live track and advances to its exact successor', async () => {
    const { engine, radioService, flightService, nowPlayingPublisher } =
      createEngine({
        reconciled: true,
        radio: true,
      });

    // The persisted cursor is still song 1, but Palazzo is already playing
    // song 2 from the previous Alcantara process.
    engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      playingSnapshot(
        'palazzo-a',
        'boot-1',
        1,
        'previous-engine-request',
        'https://example.test/song-2.mp3',
        'Song two',
        'Artist two',
      ),
    );
    await flush();
    expect(radioService.playSong).not.toHaveBeenCalled();
    expect(engine.getPlaybackState('radio-1')).toMatchObject({
      audioUrl: 'https://example.test/song-2.mp3',
      title: 'Song two',
    });
    expect(nowPlayingPublisher.publishPlayback).toHaveBeenCalledTimes(1);

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: 'previous-engine-request' },
    });
    await flush();

    expect(flightService.handleSongEnded).toHaveBeenCalledTimes(1);
    expect(radioService.playSong).toHaveBeenCalledTimes(1);
    expect(radioService.playSong.mock.calls[0][1]).toBe(
      'https://example.test/song-1.mp3',
    );
  });

  it('does not adopt or command an unknown inherited track', async () => {
    const { engine, radioService, flightService } = createEngine({
      reconciled: true,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      playingSnapshot(
        'palazzo-a',
        'boot-1',
        1,
        'foreign-request',
        'https://example.test/unknown.mp3',
      ),
    );
    engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: 'foreign-request' },
    });
    await flush();

    expect(engine.getPlaybackState('radio-1')).toBeNull();
    expect(flightService.handleSongEnded).not.toHaveBeenCalled();
    expect(radioService.playSong).not.toHaveBeenCalled();
  });

  it('does not start an explicit manual sequence from an idle snapshot', async () => {
    const { engine, radioService } = createEngine({
      reconciled: true,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', { ...SEQUENCE, mode: 'manual' });
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();

    expect(radioService.playSong).not.toHaveBeenCalled();
  });

  it('advances exactly once on a matching authoritative track end', async () => {
    const { engine, radioService, flightService } = createEngine({
      reconciled: true,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    const requestId = radioService.playSong.mock.calls[0][4];

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: {
        playbackRequestId: requestId,
        url: 'https://example.test/song-1.mp3',
      },
    });
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: {
        playbackRequestId: requestId,
        url: 'https://example.test/song-1.mp3',
      },
    });
    await flush();

    expect(flightService.handleSongEnded).toHaveBeenCalledTimes(1);
    // The looped sequence commands a successor without publishing stopped.
    expect(radioService.playSong).toHaveBeenCalledTimes(2);
  });

  it('commands the next playlist item after Palazzo reports track end', async () => {
    const { engine, radioService } = createEngine({
      reconciled: true,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    const firstRequestId = radioService.playSong.mock.calls[0][4];

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: firstRequestId },
    });
    await flush();

    expect(radioService.playSong).toHaveBeenCalledTimes(2);
    expect(radioService.playSong.mock.calls[1][1]).toBe(
      'https://example.test/song-2.mp3',
    );
  });

  it('plays a persisted shuffle order once without repeats when loop is off', async () => {
    const { engine, radioService, nowPlayingPublisher } = createEngine({
      reconciled: true,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', {
      ...TWO_SONG_SEQUENCE,
      mode: 'shuffle',
      loop: false,
    });
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    const firstRequestId = radioService.playSong.mock.calls[0][4];

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: firstRequestId },
    });
    await flush();
    const secondRequestId = radioService.playSong.mock.calls[1][4];
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: secondRequestId },
    });
    await flush();

    expect(radioService.playSong.mock.calls.map((call) => call[1])).toEqual([
      'https://example.test/song-1.mp3',
      'https://example.test/song-2.mp3',
    ]);
    expect(nowPlayingPublisher.publishStopped).toHaveBeenCalledTimes(1);
  });

  it('plays the shuffled order over the rows, each song once per cycle and across a restart, leaving the rows alone', async () => {
    const song = (n: number) => ({
      ...TWO_SONG_SEQUENCE.items[1],
      id: `song-${n}`,
      title: `Song ${n}`,
      audioUrl: `https://example.test/song-${n}.mp3`,
    });
    const rows = [song(1), song(2), song(3), song(4)];
    const shuffled = {
      ...TWO_SONG_SEQUENCE,
      mode: 'shuffle',
      loop: true,
      items: rows,
      shuffleOrder: ['song-3', 'song-1', 'song-4', 'song-2'],
      activeItemId: 'song-3',
    };
    const played = (radio: { playSong: PlaySong }) =>
      radio.playSong.mock.calls.map(
        (call) => /song-(\d)/.exec(call[1] as string)![0],
      );
    const start = async (sequence: unknown) => {
      const run = createEngine({ reconciled: true, radio: true });
      run.setPersistedProgramState({ songSequence: sequence });
      // The cursor is written back as the rotation advances.
      Object.assign(run.prisma.programState, {
        updateMany: jest.fn(({ data }: { data: { songSequence: unknown } }) => {
          run.setPersistedProgramState(data);
          return Promise.resolve({ count: 1 });
        }),
      });
      run.engine.handleSequenceUpdated('radio-1', sequence);
      run.engine.handlePalazzoSnapshot(
        'radio-1',
        idleSnapshot('palazzo-a', 'boot-1', 1),
      );
      await flush();
      return run;
    };
    const end = async (run: Awaited<ReturnType<typeof start>>) => {
      run.engine.handlePalazzoEvent('radio-1', {
        type: 'track.ended',
        data: {
          playbackRequestId: run.radioService.playSong.mock.lastCall![4],
        },
      });
      await flush(20);
    };

    const first = await start(shuffled);
    await end(first);
    expect(played(first.radioService)).toEqual(['song-3', 'song-1']);
    // A restart mid-cycle reads what was persisted: the order, and the cursor on the song that was playing.
    const stored = first.getPersistedProgramState().songSequence as {
      items: Array<{ id: string }>;
      shuffleOrder: string[];
      activeItemId: string;
    };
    expect(stored.activeItemId).toBe('song-1');
    expect(stored.shuffleOrder).toEqual(shuffled.shuffleOrder);
    expect(stored.items.map((item) => item.id)).toEqual(
      rows.map((item) => item.id),
    );

    // The restarted engine takes the rotation up after the song that aired.
    const second = await start({ ...stored, activeItemId: 'song-4' });
    await end(second);
    await end(second);
    expect(played(second.radioService)).toEqual(['song-4', 'song-2', 'song-3']);
    expect(second.metrics.recordShufflePick).toHaveBeenCalledWith('shuffled');
  });

  it('uses a fresh idle shuffle clock instead of skipping the selected first item', async () => {
    const { engine, radioService } = createEngine({
      reconciled: true,
      radio: true,
    });
    const now = new Date('2026-09-11T12:00:00.000Z').getTime();
    jest.setSystemTime(now);

    engine.handleSequenceUpdated('radio-1', {
      ...TWO_SONG_SEQUENCE,
      mode: 'manual',
      loop: false,
      activeItemId: 'song-1',
      startedAt: now - 2_500,
    });
    engine.handleSequenceUpdated('radio-1', {
      ...TWO_SONG_SEQUENCE,
      mode: 'shuffle',
      loop: false,
      activeItemId: 'song-1',
      startedAt: now,
    });
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();

    expect(radioService.playSong.mock.calls[0][1]).toBe(
      'https://example.test/song-1.mp3',
    );
  });

  it('clears optimistic radio playback when Palazzo rejects the command', async () => {
    const { engine, radioService, nowPlayingPublisher, metrics } = createEngine(
      {
        reconciled: true,
        radio: true,
      },
    );
    const events: Array<{ type: string }> = [];
    engine.setBroadcastHandler((event) => events.push(event));
    radioService.playSong.mockResolvedValue({ ok: false });

    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();

    expect(engine.getPlaybackState('radio-1')).toBeNull();
    expect(events.at(-1)).toMatchObject({
      type: 'song_off_air',
      programId: 'radio-1',
    });
    expect(nowPlayingPublisher.publishStopped).toHaveBeenCalledTimes(1);
    expect(metrics.recordTrackTransition).toHaveBeenCalledWith(
      'command-failed',
    );
  });

  it('wraps a looped playlist and stops an explicitly non-looped playlist', async () => {
    const looped = createEngine({ reconciled: true, radio: true });
    looped.engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    looped.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    let requestId = looped.radioService.playSong.mock.calls[0][4];
    looped.engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    await flush();
    requestId = looped.radioService.playSong.mock.calls[1][4];
    looped.engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    await flush();
    expect(looped.radioService.playSong.mock.calls[2][1]).toBe(
      'https://example.test/song-1.mp3',
    );

    const nonLooped = createEngine({ reconciled: true, radio: true });
    nonLooped.engine.handleSequenceUpdated('radio-1', {
      ...SEQUENCE,
      loop: false,
    });
    nonLooped.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-b', 'boot-2', 1),
    );
    await flush();
    requestId = nonLooped.radioService.playSong.mock.calls[0][4];
    nonLooped.engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    await flush();
    expect(nonLooped.radioService.playSong).toHaveBeenCalledTimes(1);
    expect(nonLooped.nowPlayingPublisher.publishStopped).toHaveBeenCalledTimes(
      1,
    );
  });

  it('defaults an unspecified radio sequence mode to autoplay', async () => {
    const { engine, radioService } = createEngine({
      reconciled: true,
      radio: true,
    });
    const withoutMode = { ...SEQUENCE };
    Reflect.deleteProperty(withoutMode, 'mode');

    engine.handleSequenceUpdated('radio-1', withoutMode);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();

    expect(radioService.playSong).toHaveBeenCalledTimes(1);
  });

  it('gives a running clocked log sole ownership over an authoritative end and idle reconciliation', async () => {
    const { engine, radioService, flightService, nowPlayingPublisher } =
      createEngine({ reconciled: true, radio: true });
    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    const calls = radioService.playSong.mock.calls as unknown as string[][];
    const requestId = calls[0][4];
    flightService.isClockedLogRunning.mockReturnValue(true);
    engine.handleQueueUpdated('radio-1', [
      { id: 'old-queue', itemId: 'song-1', enqueuedAt: 1 },
    ]);
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    await flush();
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 2),
    );
    await flush();
    expect(flightService.handleSongEnded).toHaveBeenCalledTimes(1);
    expect(radioService.playSong).toHaveBeenCalledTimes(1);
    expect(nowPlayingPublisher.publishStopped).not.toHaveBeenCalled();
  });

  it('ignores duplicate track.ended events for the same request', async () => {
    const { engine, radioService, flightService } = createEngine({
      reconciled: true,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    const requestId = radioService.playSong.mock.calls[0][4];

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    await flush();
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    await flush();

    expect(flightService.handleSongEnded).toHaveBeenCalledTimes(1);
  });

  it('ignores track.ended for a stale or foreign request id', async () => {
    const { engine, radioService, flightService } = createEngine({
      reconciled: true,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: 'not-our-request' },
    });
    await flush();

    expect(flightService.handleSongEnded).not.toHaveBeenCalled();
    expect(radioService.playSong).toHaveBeenCalledTimes(1);
  });

  it('freezes when Palazzo becomes unavailable and never advances or publishes a synthetic stop', async () => {
    const { engine, radioService, flightService, nowPlayingPublisher } =
      createEngine({ reconciled: true, radio: true });

    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    const requestId = radioService.playSong.mock.calls[0][4];

    engine.handlePalazzoStatus('radio-1', {
      programId: 'radio-1',
      programType: 'radio',
      palazzoUrl: 'http://palazzo:3100',
      instanceId: 'palazzo-a',
      connection: 'unavailable',
      lastEventAt: null,
      lastSnapshotAt: null,
      degraded: true,
      detail: 'sse and state endpoint unreachable',
    });

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    await flush();

    expect(flightService.handleSongEnded).not.toHaveBeenCalled();
    expect(nowPlayingPublisher.publishStopped).not.toHaveBeenCalled();
  });

  it('recovers from unavailability by reconciling the authoritative snapshot', async () => {
    const { engine, radioService, flightService } = createEngine({
      reconciled: true,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();

    engine.handlePalazzoStatus('radio-1', {
      programId: 'radio-1',
      programType: 'radio',
      palazzoUrl: 'http://palazzo:3100',
      instanceId: 'palazzo-a',
      connection: 'unavailable',
      lastEventAt: null,
      lastSnapshotAt: null,
      degraded: true,
      detail: null,
    });

    // Palazzo returns: the snapshot is idle, so our command has ended.
    engine.handlePalazzoStatus('radio-1', {
      programId: 'radio-1',
      programType: 'radio',
      palazzoUrl: 'http://palazzo:3100',
      instanceId: 'palazzo-a',
      connection: 'connected',
      lastEventAt: new Date().toISOString(),
      lastSnapshotAt: new Date().toISOString(),
      degraded: false,
      detail: null,
    });
    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 5),
    );
    await flush();

    expect(flightService.handleSongEnded).toHaveBeenCalledTimes(1);
    // The sequence recovers and commands the successor.
    expect(radioService.playSong).toHaveBeenCalledTimes(2);
  });

  it('adopts authoritative position from playing snapshots', async () => {
    const { engine, radioService } = createEngine({
      reconciled: true,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    const requestId = radioService.playSong.mock.calls[0][4];

    engine.handlePalazzoSnapshot(
      'radio-1',
      playingSnapshot('palazzo-a', 'boot-1', 3, requestId),
    );
    const playback = engine.getPlaybackState('radio-1');
    expect(playback).not.toBeNull();
    expect(playback?.telemetryStale).toBe(false);
  });

  it('does not advance a TV-only program from Palazzo state and keeps its timer behavior', async () => {
    const { engine, radioService, flightService } = createEngine({
      reconciled: false,
      tv: true,
    });

    engine.handleSequenceUpdated('tv-1', SEQUENCE);
    await flush();
    expect(radioService.playSong).toHaveBeenCalledTimes(1);

    // Palazzo lifecycle events for a program without telemetry are inert.
    const requestId = radioService.playSong.mock.calls[0][4];
    engine.handlePalazzoEvent('tv-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    await flush();
    expect(flightService.handleSongEnded).not.toHaveBeenCalled();

    // Legacy estimated-duration completion still applies.
    await jest.advanceTimersByTimeAsync(1000);
    expect(flightService.handleSongEnded).toHaveBeenCalledTimes(1);
  });

  it('publishes stopped only when an authoritative manual-song end has no successor', async () => {
    const { engine, radioService, nowPlayingPublisher } = createEngine({
      reconciled: true,
      radio: true,
    });

    engine.handleSequenceUpdated('radio-1', { ...SEQUENCE, mode: 'manual' });
    engine.handleManualSong(
      'radio-1',
      'https://example.test/manual.mp3',
      'Manual song',
      'Manual artist',
      1000,
    );
    await flush();
    const requestId = radioService.playSong.mock.calls[0][4];

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    await flush();

    expect(nowPlayingPublisher.publishStopped).toHaveBeenCalledTimes(1);
  });

  it('keeps manual stop distinct from appliance unavailability', () => {
    const { engine, nowPlayingPublisher } = createEngine({
      reconciled: true,
      radio: true,
    });

    engine.handleManualSong(
      'radio-1',
      'https://example.test/manual.mp3',
      'Manual song',
    );
    engine.handleStopSong('radio-1');

    expect(nowPlayingPublisher.publishStopped).toHaveBeenCalledTimes(1);
  });

  it('plays the persisted FIFO queue before resuming the advanced playlist cursor', async () => {
    const {
      engine,
      radioService,
      prisma,
      setPersistedProgramState,
      getPersistedProgramState,
    } = createEngine({ reconciled: true, radio: true });
    const queue = [{ id: 'queue-1', itemId: 'song-1', enqueuedAt: 1 }];
    setPersistedProgramState({
      songSequence: TWO_SONG_SEQUENCE,
      songQueue: queue,
    });

    engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    engine.handleQueueUpdated('radio-1', queue);
    const playlistRequestId = radioService.playSong.mock.calls[0][4];

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: playlistRequestId },
    });
    await flush(20);

    expect(radioService.playSong.mock.calls.map((call) => call[1])).toEqual([
      'https://example.test/song-1.mp3',
      'https://example.test/song-1.mp3',
    ]);
    expect(engine.getPlaybackState('radio-1')).toMatchObject({
      queueEntryId: 'queue-1',
    });
    expect(prisma.programState.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          songSequence: expect.objectContaining({ activeItemId: 'song-2' }),
        },
      }),
    );

    const queuedRequestId = radioService.playSong.mock.calls[1][4];
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: queuedRequestId },
    });
    await flush(20);

    expect(radioService.playSong.mock.calls.map((call) => call[1])).toEqual([
      'https://example.test/song-1.mp3',
      'https://example.test/song-1.mp3',
      'https://example.test/song-2.mp3',
    ]);
    expect(getPersistedProgramState().songQueue).toEqual([]);
  });

  it('adopts a persisted queue head after restart and consumes it on authoritative end', async () => {
    const { engine, radioService, setPersistedProgramState } = createEngine({
      reconciled: true,
      radio: true,
    });
    const queue = [
      {
        id: 'queue-2',
        itemId: 'song-2',
        enqueuedAt: 2,
        active: true,
        playbackRequestId: 'inherited-queue-request',
      },
    ];
    setPersistedProgramState({
      songSequence: TWO_SONG_SEQUENCE,
      songQueue: queue,
    });
    engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    engine.handleQueueUpdated('radio-1', queue);

    engine.handlePalazzoSnapshot(
      'radio-1',
      playingSnapshot(
        'palazzo-a',
        'boot-1',
        1,
        'inherited-queue-request',
        'https://example.test/song-2.mp3',
      ),
    );
    expect(engine.getPlaybackState('radio-1')).toMatchObject({
      queueEntryId: 'queue-2',
    });

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: 'inherited-queue-request' },
    });
    await flush(20);

    expect(radioService.playSong).toHaveBeenCalledTimes(1);
    expect(radioService.playSong.mock.calls[0][1]).toBe(
      'https://example.test/song-1.mp3',
    );
  });

  it('does not mistake the prior playlist request for an identical claimed queue item after restart', async () => {
    const { engine, radioService, setPersistedProgramState } = createEngine({
      reconciled: true,
      radio: true,
    });
    const queue = [
      {
        id: 'queue-2',
        itemId: 'song-2',
        enqueuedAt: 2,
        active: true,
        playbackRequestId: 'queued-request',
      },
    ];
    setPersistedProgramState({
      songSequence: TWO_SONG_SEQUENCE,
      songQueue: queue,
    });
    engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    engine.handleQueueUpdated('radio-1', queue);

    engine.handlePalazzoSnapshot(
      'radio-1',
      playingSnapshot(
        'palazzo-a',
        'boot-1',
        1,
        'prior-playlist-request',
        'https://example.test/song-2.mp3',
      ),
    );
    expect(engine.getPlaybackState('radio-1')).toMatchObject({
      queueEntryId: null,
    });

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: 'prior-playlist-request' },
    });
    await flush(20);

    expect(radioService.playSong).toHaveBeenCalledTimes(1);
    expect(radioService.playSong.mock.calls[0][4]).toBe('queued-request');
    expect(engine.getPlaybackState('radio-1')).toMatchObject({
      queueEntryId: 'queue-2',
    });
  });

  it('releases a queue claim without consuming it when Palazzo rejects the command', async () => {
    const {
      engine,
      radioService,
      nowPlayingPublisher,
      metrics,
      setPersistedProgramState,
      getPersistedProgramState,
    } = createEngine({ reconciled: true, radio: true });
    const queue = [
      {
        id: 'queue-2',
        itemId: 'song-2',
        enqueuedAt: 2,
        active: true,
        playbackRequestId: 'queue-request',
      },
    ];
    setPersistedProgramState({
      songSequence: TWO_SONG_SEQUENCE,
      songQueue: queue,
    });
    radioService.playSong.mockResolvedValue({ ok: false });
    engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    engine.handleQueueUpdated('radio-1', queue);

    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush(20);

    expect(radioService.playSong).toHaveBeenCalledTimes(1);
    expect(getPersistedProgramState().songQueue).toEqual([
      { id: 'queue-2', itemId: 'song-2', enqueuedAt: 2 },
    ]);
    expect(nowPlayingPublisher.publishStopped).toHaveBeenCalledTimes(1);
    expect(metrics.recordSongQueueAction).toHaveBeenCalledWith('released');
    expect(metrics.recordSongQueueAction).not.toHaveBeenCalledWith('consumed');
  });

  it('releases the active queue claim when an operator stops playback', async () => {
    const {
      engine,
      setPersistedProgramState,
      getPersistedProgramState,
      metrics,
    } = createEngine({ reconciled: true, radio: true });
    const queue = [
      {
        id: 'queue-2',
        itemId: 'song-2',
        enqueuedAt: 2,
        active: true,
        playbackRequestId: 'queued-request',
      },
    ];
    setPersistedProgramState({
      songSequence: TWO_SONG_SEQUENCE,
      songQueue: queue,
    });
    engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    engine.handleQueueUpdated('radio-1', queue);
    engine.handlePalazzoSnapshot(
      'radio-1',
      playingSnapshot(
        'palazzo-a',
        'boot-1',
        1,
        'queued-request',
        'https://example.test/song-2.mp3',
      ),
    );

    engine.handleStopSong('radio-1');
    await flush(20);

    expect(getPersistedProgramState().songQueue).toEqual([
      { id: 'queue-2', itemId: 'song-2', enqueuedAt: 2 },
    ]);
    expect(metrics.recordSongQueueAction).toHaveBeenCalledWith('released');
  });

  it('stops safely without commanding the queue when cursor persistence fails', async () => {
    const {
      engine,
      radioService,
      nowPlayingPublisher,
      metrics,
      prisma,
      setPersistedProgramState,
    } = createEngine({ reconciled: true, radio: true });
    const queue = [{ id: 'queue-1', itemId: 'song-2', enqueuedAt: 1 }];
    setPersistedProgramState({
      songSequence: TWO_SONG_SEQUENCE,
      songQueue: queue,
    });
    engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    engine.handleQueueUpdated('radio-1', queue);
    prisma.programState.update.mockRejectedValueOnce(new Error('db down'));
    const requestId = radioService.playSong.mock.calls[0][4];

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    await flush(20);

    expect(radioService.playSong).toHaveBeenCalledTimes(1);
    expect(nowPlayingPublisher.publishStopped).toHaveBeenCalledTimes(1);
    expect(metrics.recordSongQueueAction).toHaveBeenCalledWith(
      'persistence-failed',
    );
  });

  it('persists duplicate enqueue requests as distinct FIFO entries', async () => {
    const { engine, getPersistedProgramState } = createEngine({
      reconciled: true,
      radio: true,
    });

    const first = await engine.enqueueSong('radio-1', 'song-2');
    const second = await engine.enqueueSong('radio-1', 'song-2');

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(2);
    expect(second[0].id).not.toBe(second[1].id);
    expect(getPersistedProgramState().songQueue).toEqual(second);
  });
});

describe('SongExecutionEngine queue persistence and restart boundaries', () => {
  const engines: SongExecutionEngine[] = [];
  beforeEach(() =>
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z')),
  );
  afterEach(() => {
    for (const engine of engines.splice(0)) engine.onModuleDestroy();
    jest.useRealTimers();
  });
  function fixture(
    options: { reconciled: boolean; radio?: boolean; tv?: boolean } = {
      reconciled: true,
      radio: true,
    },
  ) {
    const f = createEngine(options);
    engines.push(f.engine);
    return f;
  }
  const queued = (id: string, active = false) => ({
    id,
    itemId: 'song-2',
    enqueuedAt: Date.now(),
    ...(active ? { active: true, playbackRequestId: 'active-request' } : {}),
  });

  it('loads enabled radio/simulcast programs at restart without commanding audio before an authoritative snapshot', async () => {
    const f = fixture({ reconciled: true });
    f.prisma.radioSettings.findMany.mockResolvedValue([
      {
        palazzoUrl: '',
        programState: { programId: 'missing-url', type: 'radio' },
      },
      {
        palazzoUrl: 'https://radio.example',
        programState: { programId: 'television', type: 'tv' },
      },
      {
        palazzoUrl: 'https://radio.example',
        programState: {
          programId: 'manual',
          type: 'radio',
          songSequence: { ...SEQUENCE, mode: 'manual' },
          songQueue: [],
          songRotation: null,
        },
      },
      {
        palazzoUrl: 'https://radio.example',
        programState: {
          programId: 'empty',
          type: 'both',
          songSequence: null,
          songQueue: [],
          songRotation: null,
        },
      },
      {
        palazzoUrl: 'https://radio.example',
        programState: {
          programId: 'radio-1',
          type: 'both',
          songSequence: TWO_SONG_SEQUENCE,
          songQueue: [],
          songRotation: null,
        },
      },
    ]);
    await f.engine.onModuleInit();
    expect(f.radioService.playSong).not.toHaveBeenCalled();
    f.engine.handlePalazzoSnapshot(
      'manual',
      idleSnapshot('instance', 'boot', 1),
    );
    f.engine.handlePalazzoSnapshot(
      'empty',
      idleSnapshot('instance', 'boot', 1),
    );
    expect(f.radioService.playSong).not.toHaveBeenCalled();
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 1),
    );
    await flush(20);
    expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
    expect(f.radioService.playSong.mock.calls[0][0]).toBe('radio-1');
  });

  it('releases progress and duration timers during shutdown', async () => {
    const f = fixture({ reconciled: false, tv: true });
    f.engine.handleManualSong(
      'tv-1',
      'https://example.test/manual.mp3',
      undefined,
      undefined,
      undefined,
    );
    await flush();
    expect(f.engine.getPlaybackState('tv-1')).toMatchObject({
      title: '',
      artist: '',
      durationMs: 300000,
    });
    expect(jest.getTimerCount()).toBeGreaterThan(0);
    f.engine.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('rejects blank, unknown and ambiguous playlist identities before persisting a queue', async () => {
    const f = fixture();
    await expect(f.engine.enqueueSong('radio-1', ' ')).rejects.toThrow(
      'itemId is required',
    );
    await expect(f.engine.enqueueSong('radio-1', 'missing')).rejects.toThrow(
      'one playable playlist item',
    );
    f.setPersistedProgramState({
      songSequence: {
        ...SEQUENCE,
        items: [SEQUENCE.items[0], SEQUENCE.items[0]],
      },
    });
    await expect(f.engine.enqueueSong('radio-1', 'song-1')).rejects.toThrow(
      'one playable playlist item',
    );
    expect(f.prisma.programState.update).not.toHaveBeenCalled();
    expect(f.metrics.recordSongQueueAction).toHaveBeenLastCalledWith(
      'rejected',
    );
  });

  it('rejects missing and TV-only programs before changing queue state', async () => {
    const f = fixture({ reconciled: true, tv: true });
    await expect(f.engine.enqueueSong('tv-1', 'song-1')).rejects.toThrow(
      'only for Radio and Simulcast',
    );
    f.prisma.programState.findUnique.mockResolvedValueOnce(null);
    await expect(f.engine.enqueueSong('missing', 'song-1')).rejects.toThrow(
      'Program not found',
    );
    expect(f.prisma.programState.update).not.toHaveBeenCalled();
  });

  it('enforces the complete persisted queue length before accepting another FIFO entry', async () => {
    const f = fixture();
    f.setPersistedProgramState({
      songQueue: Array.from({ length: 100 }, (_, index) =>
        queued(`entry-${index}`),
      ),
    });
    await expect(f.engine.enqueueSong('radio-1', 'song-1')).rejects.toThrow(
      'limited to 100 entries',
    );
    expect(f.prisma.programState.update).not.toHaveBeenCalled();
  });

  it('removes only a pending entry and publishes the committed FIFO state', async () => {
    const f = fixture();
    const broadcast = jest.fn();
    f.engine.setBroadcastHandler(broadcast);
    f.setPersistedProgramState({
      songQueue: [queued('first'), queued('second')],
    });
    expect(await f.engine.removeQueuedSong('radio-1', ' first ')).toEqual([
      queued('second'),
    ]);
    expect(f.getPersistedProgramState().songQueue).toEqual([queued('second')]);
    expect(broadcast).toHaveBeenCalledWith({
      type: 'song_queue_update',
      programId: 'radio-1',
      songQueue: [queued('second')],
    });
    expect(f.metrics.recordSongQueueAction).toHaveBeenLastCalledWith('removed');
  });

  it('refuses blank, missing and playing queue removals while preserving existing entries', async () => {
    const f = fixture();
    const entries = [queued('playing', true), queued('pending')];
    f.setPersistedProgramState({ songQueue: entries });
    await expect(f.engine.removeQueuedSong('radio-1', ' ')).rejects.toThrow(
      'queue entry ID is required',
    );
    await expect(
      f.engine.removeQueuedSong('radio-1', 'unknown'),
    ).rejects.toThrow('Queued song not found');
    await expect(
      f.engine.removeQueuedSong('radio-1', 'playing'),
    ).rejects.toThrow('playing queue entry cannot be removed');
    expect(f.getPersistedProgramState().songQueue).toEqual(entries);
    expect(f.prisma.programState.update).not.toHaveBeenCalled();
  });

  it.each(
    [
      undefined,
      'first',
      [7],
      [''],
      ['first', 'first'],
      ['first'],
      ['first', 'foreign'],
    ].map((value) => [value] as const),
  )(
    'rejects malformed or incomplete queue reorder requests atomically: %p',
    async (entryIds) => {
      const f = fixture();
      f.setPersistedProgramState({
        songQueue: [queued('first'), queued('second')],
      });
      await expect(
        f.engine.reorderSongQueue('radio-1', entryIds as any),
      ).rejects.toThrow();
      expect(f.prisma.programState.update).not.toHaveBeenCalled();
      expect(f.metrics.recordSongQueueAction).toHaveBeenLastCalledWith(
        'rejected',
      );
    },
  );

  it('reorders every pending entry exactly once after the currently playing head', async () => {
    const f = fixture();
    f.setPersistedProgramState({
      songQueue: [queued('playing', true), queued('first'), queued('second')],
    });
    await expect(
      f.engine.reorderSongQueue('radio-1', ['first', 'playing', 'second']),
    ).rejects.toThrow('playing queue entry must remain first');
    const result = await f.engine.reorderSongQueue('radio-1', [
      ' playing ',
      'second',
      'first',
    ]);
    expect(result.map((entry) => entry.id)).toEqual([
      'playing',
      'second',
      'first',
    ]);
    expect(result[0]).toMatchObject({
      active: true,
      playbackRequestId: 'active-request',
    });
    expect(f.getPersistedProgramState().songQueue).toEqual(result);
    expect(f.metrics.recordSongQueueAction).toHaveBeenLastCalledWith(
      'reordered',
    );
  });

  it.each(['enqueue', 'remove', 'reorder'] as const)(
    'keeps %s storage failures visible and releases the serial gate for the next accepted edit',
    async (action) => {
      const f = fixture();
      f.setPersistedProgramState({ songQueue: [queued('first')] });
      const outage = new Error('queue persistence unavailable');
      f.prisma.programState.update.mockRejectedValueOnce(outage);
      const operation =
        action === 'enqueue'
          ? f.engine.enqueueSong('radio-1', 'song-1')
          : action === 'remove'
            ? f.engine.removeQueuedSong('radio-1', 'first')
            : f.engine.reorderSongQueue('radio-1', ['first']);
      await expect(operation).rejects.toBe(outage);
      expect(f.metrics.recordSongQueueAction).toHaveBeenLastCalledWith(
        'persistence-failed',
      );
      expect(await f.engine.enqueueSong('radio-1', 'song-2')).toHaveLength(2);
    },
  );

  it('serializes concurrent FIFO edits so a later enqueue cannot restore an already removed entry', async () => {
    const f = fixture();
    f.setPersistedProgramState({ songQueue: [queued('first')] });
    const [removed, appended] = await Promise.all([
      f.engine.removeQueuedSong('radio-1', 'first'),
      f.engine.enqueueSong('radio-1', 'song-2'),
    ]);
    expect(removed).toEqual([]);
    expect(appended).toHaveLength(1);
    expect(appended[0].id).not.toBe('first');
    expect(f.getPersistedProgramState().songQueue).toEqual(appended);
  });

  it('ignores foreign position events and applies matching authoritative position/remaining values', async () => {
    const f = fixture();
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'playback.position',
      data: { positionSeconds: 1 },
    });
    f.engine.handleManualSong(
      'radio-1',
      'https://example.test/manual.mp3',
      'Manual',
      'Artist',
      30000,
    );
    await flush();
    const requestId = f.radioService.playSong.mock.calls[0][4];
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: {
        playbackRequestId: requestId,
        coverUrl: 'https://example.test/cover.jpg',
      },
    });
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'playback.position',
      data: { playbackRequestId: 'foreign', positionSeconds: 20 },
    });
    expect(f.engine.getPlaybackState('radio-1')?.positionMs).toBe(0);
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'playback.position',
      data: {
        playbackRequestId: requestId,
        positionSeconds: 2,
        remainingSeconds: 8,
      },
    });
    expect(f.engine.getPlaybackState('radio-1')).toMatchObject({
      positionMs: 2000,
      durationMs: 10000,
      coverUrl: 'https://example.test/cover.jpg',
      telemetryStale: false,
    });
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'playback.position',
      data: {
        playbackRequestId: requestId,
        positionSeconds: -1,
        remainingSeconds: -1,
      },
    });
    expect(f.engine.getPlaybackState('radio-1')?.positionMs).toBe(2000);
    await jest.advanceTimersByTimeAsync(16000);
    expect(f.engine.getPlaybackState('radio-1')?.telemetryStale).toBe(true);
  });

  it('publishes explicit stop even when no local runtime exists and forwards estimated renderer end only to Flight', () => {
    const f = fixture();
    f.engine.handleStopSong('unseen');
    f.engine.handleSongEnded('radio-1');
    expect(f.nowPlayingPublisher.publishStopped).toHaveBeenCalledWith('unseen');
    expect(f.flightService.handleSongEnded).toHaveBeenCalledWith('radio-1');
    expect(f.radioService.playSong).not.toHaveBeenCalled();
  });
});

describe('SongExecutionEngine intro degradation and station bumper boundaries', () => {
  const engines: SongExecutionEngine[] = [];
  beforeEach(() =>
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z')),
  );
  afterEach(() => {
    for (const engine of engines.splice(0)) engine.onModuleDestroy();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });
  function fixture() {
    const f = createEngine({ reconciled: true, radio: true });
    engines.push(f.engine);
    return f;
  }
  async function started() {
    const f = fixture();
    f.engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 1),
    );
    await flush(20);
    return f;
  }
  function endCurrent(f: ReturnType<typeof fixture>) {
    const call = f.radioService.playSong.mock.calls.at(-1)!;
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: call[4] },
    });
  }

  it.each([
    null,
    { enabled: false, audioUrl: 'https://media.test/voice.mp3' },
    { enabled: true, audioUrl: ' ' },
  ])(
    'plays the main song with visible degradation when a cue voice clip is unavailable: %p',
    async (clip) => {
      const f = fixture();
      f.prisma.instant.findUnique.mockResolvedValue(clip as any);
      f.engine.handleManualSong(
        'radio-1',
        'https://media.test/song.mp3',
        'Main',
        'Artist',
        30000,
        undefined,
        undefined,
        { instantId: 3 },
      );
      await flush();
      expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
      expect(f.engine.getPlaybackState('radio-1')).toMatchObject({
        introStatus: 'degraded',
        introFailureReason: 'Voice track is unavailable',
      });
      expect(f.metrics.recordIntroTransition).toHaveBeenCalledWith('failed');
    },
  );

  it.each([
    {
      programId: 'other',
      instant: {
        enabled: true,
        audioUrl: 'https://media.test/intro.mp3',
        volume: 1,
      },
      reason: 'Assigned intro belongs to another program',
    },
    {
      programId: 'radio-1',
      instant: {
        enabled: false,
        audioUrl: 'https://media.test/intro.mp3',
        volume: 1,
      },
      reason: 'Assigned intro is unavailable',
    },
    {
      programId: 'radio-1',
      instant: { enabled: true, audioUrl: ' ', volume: 1 },
      reason: 'Assigned intro is unavailable',
    },
  ])(
    'keeps the main song alive when its catalog intro fails program/availability checks: %p',
    async ({ reason, ...assignment }) => {
      const f = fixture();
      f.prisma.songIntro.findUnique.mockResolvedValue(assignment as any);
      f.engine.handleManualSong(
        'radio-1',
        'https://media.test/song.mp3',
        'Main',
        'Artist',
        30000,
        undefined,
        101,
      );
      await flush();
      expect(f.engine.getPlaybackState('radio-1')).toMatchObject({
        introStatus: 'degraded',
        introFailureReason: reason,
      });
      expect(f.radioService.playSong.mock.calls[0][6]).toBeUndefined();
    },
  );

  it('keeps intro lookup failure visible while still sending the main playback command', async () => {
    const f = fixture();
    f.prisma.songIntro.findUnique.mockRejectedValue(
      new Error('catalog unavailable'),
    );
    f.engine.handleManualSong(
      'radio-1',
      'https://media.test/song.mp3',
      'Main',
      'Artist',
      30000,
      undefined,
      101,
    );
    await flush();
    expect(f.engine.getPlaybackState('radio-1')).toMatchObject({
      introStatus: 'degraded',
      introFailureReason: 'Intro assignment lookup failed',
    });
    expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
  });

  it('does not send a delayed intro lookup command after the operator has already stopped its song', async () => {
    const f = fixture();
    let resolveIntro!: (value: any) => void;
    f.prisma.songIntro.findUnique.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveIntro = resolve;
        }),
    );
    f.engine.handleManualSong(
      'radio-1',
      'https://media.test/song.mp3',
      'Main',
      'Artist',
      30000,
      undefined,
      101,
    );
    f.engine.handleStopSong('radio-1');
    resolveIntro({
      programId: 'radio-1',
      instant: {
        enabled: true,
        audioUrl: 'https://media.test/intro.mp3',
        volume: 1,
      },
    });
    await flush();
    expect(f.engine.getPlaybackState('radio-1')).toBeNull();
    expect(f.radioService.playSong).not.toHaveBeenCalled();
  });

  it('requires acknowledgement of the exact submitted intro and adopts the downstream authoritative song id', async () => {
    const f = fixture();
    f.prisma.instant.findUnique.mockResolvedValue({
      enabled: true,
      audioUrl: 'https://media.test/intro.mp3',
      volume: 0.5,
    } as any);
    f.radioService.playSong.mockResolvedValue({
      ok: true,
      playbackRequestId: 'appliance-authoritative',
      introPlaybackId: 'different-intro',
    } as any);
    f.engine.handleManualSong(
      'radio-1',
      'https://media.test/song.mp3',
      'Main',
      'Artist',
      30000,
      undefined,
      undefined,
      { instantId: 3 },
    );
    await flush();
    expect(f.engine.getPlaybackState('radio-1')).toMatchObject({
      introStatus: 'degraded',
      introFailureReason: 'Palazzo did not accept the assigned intro',
    });
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: 'appliance-authoritative' },
    });
    await flush();
    expect(f.engine.getPlaybackState('radio-1')).toBeNull();
    expect(f.metrics.recordTrackTransition).toHaveBeenCalledWith('advanced');
  });

  it('clears optimistic playback when a real command rejects rather than leaving a phantom on-air song', async () => {
    const f = fixture();
    f.radioService.playSong.mockRejectedValue(
      new Error('executor unavailable'),
    );
    f.engine.handleManualSong('radio-1', 'https://media.test/song.mp3');
    await flush();
    expect(f.engine.getPlaybackState('radio-1')).toBeNull();
    expect(f.nowPlayingPublisher.publishStopped).toHaveBeenCalledWith(
      'radio-1',
    );
  });

  it('bounds intro failures, rejects foreign bindings and allows later confirmed intro completion', async () => {
    const f = fixture();
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'intro.started',
      data: {
        programId: 'radio-1',
        playbackId: 'intro',
        parentPlaybackId: 'missing',
      },
    });
    f.engine.handleManualSong('radio-1', 'https://media.test/song.mp3');
    await flush();
    const parentPlaybackId = f.radioService.playSong.mock.calls[0][4];
    const data = {
      programId: 'radio-1',
      playbackId: 'intro',
      parentPlaybackId,
    };
    for (const foreign of [
      { ...data, programId: 'other' },
      { ...data, parentPlaybackId: 'other' },
    ])
      f.engine.handlePalazzoEvent('radio-1', {
        type: 'intro.started',
        data: foreign,
      });
    expect(f.engine.getPlaybackState('radio-1')?.introStatus).toBe('none');
    f.engine.handlePalazzoEvent('radio-1', { type: 'intro.started', data });
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'intro.failed',
      data: { ...data, playbackId: 'other', failureReason: 'foreign' },
    });
    expect(f.engine.getPlaybackState('radio-1')?.introStatus).toBe('playing');
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'intro.failed',
      data: { ...data, failureReason: 'x'.repeat(500) },
    });
    expect(
      f.engine.getPlaybackState('radio-1')?.introFailureReason,
    ).toHaveLength(200);
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'intro.failed',
      data: { ...data, failureReason: ' ' },
    });
    expect(f.engine.getPlaybackState('radio-1')?.introFailureReason).toBe(
      'Intro playback failed',
    );
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'intro.failed',
      data: { ...data, reason: 'Legacy failure' },
    });
    expect(f.engine.getPlaybackState('radio-1')?.introFailureReason).toBe(
      'Legacy failure',
    );
    f.engine.handlePalazzoEvent('radio-1', { type: 'intro.ended', data });
    expect(f.engine.getPlaybackState('radio-1')).toMatchObject({
      introStatus: 'completed',
      introFailureReason: null,
    });
  });

  it('plays sequential station bumpers between songs and waits the actual bumper interval before the next song', async () => {
    const f = await started();
    f.radioService.getRadioSettings.mockResolvedValue({
      bumperEnabled: true,
      bumperInterval: 1,
      bumperInstantIds: [11, 12],
      bumperMode: 'sequential',
    } as any);
    f.prisma.instant.findUnique.mockImplementation(({ where }) =>
      Promise.resolve({
        audioUrl: `https://media.test/${where.id}.mp3`,
        name: 'Station ident',
      } as never),
    );
    endCurrent(f);
    await flush(20);
    expect(f.radioService.playInstant.mock.calls[0][1]).toBe(
      'https://media.test/11.mp3',
    );
    await jest.advanceTimersByTimeAsync(7999);
    expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(f.radioService.playSong).toHaveBeenCalledTimes(2);
    endCurrent(f);
    await flush(20);
    expect(f.radioService.playInstant.mock.calls[1][1]).toBe(
      'https://media.test/12.mp3',
    );
    await jest.advanceTimersByTimeAsync(8000);
    expect(f.radioService.playSong).toHaveBeenCalledTimes(3);
  });

  it('selects the configured random bumper and continues normally when the bumper executor fails', async () => {
    const f = await started();
    jest.spyOn(Math, 'random').mockReturnValue(0.99);
    f.radioService.getRadioSettings.mockResolvedValue({
      bumperEnabled: true,
      bumperInterval: 1,
      bumperInstantIds: [11, 12],
      bumperMode: 'random',
    } as any);
    f.prisma.instant.findUnique.mockResolvedValue({
      audioUrl: 'https://media.test/ident.mp3',
      name: 'Ident',
    } as any);
    f.radioService.playInstant.mockRejectedValue(
      new Error('ident unavailable'),
    );
    endCurrent(f);
    await flush(20);
    expect(f.prisma.instant.findUnique).toHaveBeenCalledWith({
      where: { id: 12 },
    });
    expect(f.radioService.playSong).toHaveBeenCalledTimes(2);
  });

  it.each([
    { bumperEnabled: false, bumperInterval: 1, bumperInstantIds: [11] },
    { bumperEnabled: true, bumperInterval: 0, bumperInstantIds: [11] },
    { bumperEnabled: true, bumperInterval: 1, bumperInstantIds: [] },
    { bumperEnabled: true, bumperInterval: 2, bumperInstantIds: [11] },
  ])(
    'does not invent a station bumper when its configuration/cadence does not call for one: %p',
    async (settings) => {
      const f = await started();
      f.radioService.getRadioSettings.mockResolvedValue(settings as any);
      endCurrent(f);
      await flush(20);
      expect(f.radioService.playInstant).not.toHaveBeenCalled();
      expect(f.radioService.playSong).toHaveBeenCalledTimes(2);
    },
  );

  it('continues after a missing bumper clip or a settings lookup failure', async () => {
    const f = await started();
    f.radioService.getRadioSettings.mockResolvedValue({
      bumperEnabled: true,
      bumperInterval: 1,
      bumperInstantIds: [11],
    } as any);
    endCurrent(f);
    await flush(20);
    expect(f.radioService.playInstant).not.toHaveBeenCalled();
    expect(f.radioService.playSong).toHaveBeenCalledTimes(2);
    f.radioService.getRadioSettings.mockRejectedValue(
      new Error('settings unavailable'),
    );
    endCurrent(f);
    await flush(20);
    expect(f.radioService.playSong).toHaveBeenCalledTimes(3);
  });
});

describe('SongExecutionEngine concurrent queue claims and appliance reconciliation', () => {
  const engines: SongExecutionEngine[] = [];
  beforeEach(() =>
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z')),
  );
  afterEach(() => {
    for (const engine of engines.splice(0)) engine.onModuleDestroy();
    jest.useRealTimers();
  });
  function fixture() {
    const f = createEngine({ reconciled: true, radio: true });
    engines.push(f.engine);
    return f;
  }
  const queueEntry = (id: string, itemId = 'song-2') => ({
    id,
    itemId,
    enqueuedAt: Date.now(),
  });
  async function reconcile(f: ReturnType<typeof fixture>) {
    f.engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 1),
    );
    await flush(30);
  }

  it.each([
    { replacement: [] },
    { replacement: [{ id: 'replacement', itemId: 'song-2', enqueuedAt: 1 }] },
  ])(
    're-reads a concurrently removed/replaced cached queue head before claiming it: %p',
    async ({ replacement }) => {
      const f = fixture();
      f.engine.handleQueueUpdated('radio-1', [queueEntry('old-head')]);
      f.setPersistedProgramState({ songQueue: replacement });
      await reconcile(f);
      expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
      expect(f.engine.getPlaybackState('radio-1')?.queueEntryId).toBe(
        replacement.length ? 'replacement' : null,
      );
      expect(f.metrics.recordSongQueueAction).not.toHaveBeenCalledWith(
        'persistence-failed',
      );
    },
  );

  it('reuses an already persisted active claim rather than issuing a second fresh queue identity', async () => {
    const f = fixture();
    const cached = queueEntry('head');
    f.engine.handleQueueUpdated('radio-1', [cached]);
    f.setPersistedProgramState({
      songQueue: [
        { ...cached, active: true, playbackRequestId: 'persisted-request' },
      ],
    });
    await reconcile(f);
    expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
    expect(f.radioService.playSong.mock.calls[0][4]).toBe('persisted-request');
  });

  it('stops and releases a claimed queue entry whose playlist target no longer exists without playing an unrelated fallback', async () => {
    const f = fixture();
    const entry = queueEntry('orphan', 'removed-song');
    f.setPersistedProgramState({ songQueue: [entry] });
    f.engine.handleQueueUpdated('radio-1', [entry]);
    await reconcile(f);
    expect(f.radioService.playSong).not.toHaveBeenCalled();
    expect(f.nowPlayingPublisher.publishStopped).toHaveBeenCalledWith(
      'radio-1',
    );
    expect(f.getPersistedProgramState().songQueue).toEqual([entry]);
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 2),
    );
    await flush(20);
    expect(f.radioService.playSong).not.toHaveBeenCalled();
  });

  it('does not issue a claimed queued song when a scheduled log acquired ownership during the database read', async () => {
    const f = fixture();
    const entry = queueEntry('head');
    f.setPersistedProgramState({ songQueue: [entry] });
    f.engine.handleQueueUpdated('radio-1', [entry]);
    let releaseRead!: (value: any) => void;
    f.prisma.programState.findUnique.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseRead = resolve;
        }),
    );
    f.engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 1),
    );
    await flush();
    f.flightService.isClockedLogRunning.mockReturnValue(true);
    releaseRead(f.getPersistedProgramState());
    await flush(30);
    expect(f.radioService.playSong).not.toHaveBeenCalled();
  });

  it('preserves a newer manual song when an older pending command confirms or rejects later', async () => {
    const f = fixture();
    let finishOld!: (result: any) => void;
    f.radioService.playSong.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    );
    f.engine.handleManualSong('radio-1', 'https://media.test/old.mp3', 'Old');
    await flush();
    const oldRequest = f.radioService.playSong.mock.calls[0][4];
    f.engine.handleManualSong('radio-1', 'https://media.test/new.mp3', 'New');
    await flush();
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: oldRequest },
    });
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      playingSnapshot(
        'instance',
        'boot',
        2,
        oldRequest,
        'https://media.test/old.mp3',
      ),
    );
    finishOld({ ok: false });
    await flush();
    expect(f.engine.getPlaybackState('radio-1')?.title).toBe('New');
    expect(f.nowPlayingPublisher.publishStopped).not.toHaveBeenCalled();
  });

  it('withholds automation for a foreign track until its real end and a fresh idle reconciliation', async () => {
    const f = fixture();
    f.engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      playingSnapshot(
        'instance',
        'boot',
        1,
        'foreign',
        'https://foreign.test/unrelated.mp3',
      ),
    );
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: '' },
    });
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: 'foreign' },
    });
    await flush();
    expect(f.radioService.playSong).not.toHaveBeenCalled();
    expect(f.metrics.recordTrackTransition).toHaveBeenCalledWith(
      'ignored-mismatch',
    );
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 2),
    );
    await flush();
    expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
  });

  it.each(['playing', 'failed'] as const)(
    'reconciles real matching intro snapshot status %s and fills a previously absent cover',
    async (status) => {
      const f = fixture();
      f.engine.handleManualSong(
        'radio-1',
        'https://media.test/song.mp3',
        'Main',
      );
      await flush();
      const request = f.radioService.playSong.mock.calls[0][4];
      const snapshot = playingSnapshot(
        'instance',
        'boot',
        1,
        request,
        'https://media.test/song.mp3',
      );
      snapshot.track!.coverUrl = 'https://media.test/cover.jpg';
      snapshot.intro = {
        playbackId: 'intro',
        parentPlaybackId: request,
        programId: 'radio-1',
        playbackRequestId: 'intro',
        url: 'https://media.test/intro.mp3',
        startedAt: new Date().toISOString(),
        status,
        failureReason:
          status === 'failed' ? '  Appliance intro failure  ' : undefined,
      };
      f.engine.handlePalazzoSnapshot('radio-1', snapshot);
      expect(f.engine.getPlaybackState('radio-1')).toMatchObject({
        introStatus: status === 'playing' ? 'playing' : 'degraded',
        introFailureReason:
          status === 'failed' ? 'Appliance intro failure' : null,
        coverUrl: 'https://media.test/cover.jpg',
      });
    },
  );

  it('treats an authoritative idle snapshot as a missed lifecycle end and advances exactly once', async () => {
    const f = fixture();
    await reconcile(f);
    // The song started; only its end is lost. Before its start an idle reading
    // is not its end (#890).
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: f.radioService.playSong.mock.calls[0][4] },
    });
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 2),
    );
    await flush(20);
    expect(f.radioService.playSong).toHaveBeenCalledTimes(2);
    expect(f.radioService.playSong.mock.calls[1][1]).toBe(
      'https://example.test/song-2.mp3',
    );
  });

  it('suspends automatic favorites after history persistence fails instead of repeatedly spending the same rotation allowance', async () => {
    const f = fixture();
    const favorite = (id: number) => ({
      ...SEQUENCE.items[0],
      id: `favorite-${id}`,
      songId: id,
      highRotation: true,
      audioUrl: `https://media.test/favorite-${id}.mp3`,
    });
    f.engine.handleSequenceUpdated('radio-1', {
      ...TWO_SONG_SEQUENCE,
      items: [TWO_SONG_SEQUENCE.items[1], favorite(201), favorite(202)],
    });
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 1),
    );
    await flush(20);
    const request = f.radioService.playSong.mock.calls[0][4];
    f.prisma.programState.update.mockRejectedValueOnce(
      new Error('rotation history unavailable'),
    );
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: request },
    });
    await flush(20);
    expect(f.metrics.recordHighRotationAction).toHaveBeenCalledWith(
      'history-persistence-failed',
    );
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: request },
    });
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: request },
    });
    await flush(20);
    expect(f.radioService.playSong.mock.calls.at(-1)![1]).toBe(
      'https://example.test/song-2.mp3',
    );
    expect(f.metrics.recordHighRotationAction).not.toHaveBeenCalledWith(
      'played',
    );
  });

  it('continues real playout commands even if an observer cannot receive a broadcast', async () => {
    const f = fixture();
    f.engine.setBroadcastHandler(() => {
      throw new Error('observer unavailable');
    });
    f.engine.handleManualSong('radio-1', 'https://media.test/song.mp3', 'Main');
    await flush();
    expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
    expect(f.engine.getPlaybackState('radio-1')?.title).toBe('Main');
  });
});

describe('SongExecutionEngine bounded history and delayed successor ownership', () => {
  const engines: SongExecutionEngine[] = [];
  beforeEach(() =>
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z')),
  );
  afterEach(() => {
    for (const engine of engines.splice(0)) engine.onModuleDestroy();
    jest.useRealTimers();
  });
  function fixture() {
    const f = createEngine({ reconciled: true, radio: true });
    engines.push(f.engine);
    return f;
  }

  it('bounds duplicate-end memory while continuing to ignore recent duplicate events', () => {
    const f = fixture();
    f.engine.handleSequenceUpdated('radio-1', null);
    for (let index = 0; index < 130; index++)
      f.engine.handlePalazzoEvent('radio-1', {
        type: 'track.ended',
        data: { playbackRequestId: `foreign-${index}` },
      });
    f.metrics.recordTrackTransition.mockClear();
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: 'foreign-129' },
    });
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: 'foreign-0' },
    });
    expect(f.metrics.recordTrackTransition.mock.calls).toEqual([
      ['ignored-duplicate'],
      ['ignored-no-active'],
    ]);
    expect(f.radioService.playSong).not.toHaveBeenCalled();
  });

  it('does not dispatch telemetry for an uninitialized program and emits bounded audio levels after initialization', () => {
    const f = fixture();
    const broadcast = jest.fn();
    f.engine.setBroadcastHandler(broadcast);
    const levels = idleSnapshot('instance', 'boot', 1).levels;
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'audio.levels',
      data: levels,
    });
    expect(broadcast).not.toHaveBeenCalled();
    f.engine.handleSequenceUpdated('radio-1', null);
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'audio.levels',
      data: levels,
    });
    expect(broadcast).toHaveBeenCalledWith({
      type: 'audio_levels',
      programId: 'radio-1',
      levels,
      sampledAt: new Date().toISOString(),
    });
  });

  it('uses the normal five-minute estimate when a playable playlist does not declare a duration', async () => {
    const f = fixture();
    f.engine.handleSequenceUpdated('radio-1', {
      ...SEQUENCE,
      items: [{ ...SEQUENCE.items[0], durationMs: undefined }],
    });
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 1),
    );
    await flush();
    expect(f.engine.getPlaybackState('radio-1')?.durationMs).toBe(300000);
    expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
  });

  it('waits for the telemetry supervisor to confirm reconciliation before starting automated playback', async () => {
    const f = fixture();
    let reconciled = false;
    f.engine.setPalazzoTelemetry({ isReconciled: () => reconciled });
    f.engine.handleSequenceUpdated('radio-1', SEQUENCE);
    f.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('instance', 'boot', 1),
    );
    await flush();
    expect(f.radioService.playSong).not.toHaveBeenCalled();
    reconciled = true;
    f.engine.resumeContinuousRotation('radio-1');
    await flush();
    expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'does not replay cooling-down favorites when no legal playlist candidate remains: loop=%p',
    async (loop) => {
      const f = fixture();
      const favorite = (id: number) => ({
        ...SEQUENCE.items[0],
        id: `favorite-${id}`,
        songId: id,
        highRotation: true,
        audioUrl: `https://media.test/favorite-${id}.mp3`,
      });
      f.setPersistedProgramState({
        songSequence: {
          ...SEQUENCE,
          loop,
          items: [favorite(201), favorite(202)],
        },
        songRotation: {
          history: [201, 202].map((id) => ({
            requestId: `past-${id}`,
            songKey: `song:${id}`,
            itemId: `favorite-${id}`,
            playedAt: Date.now() - 40 * 60 * 1000,
          })),
        },
      });
      f.prisma.radioSettings.findMany.mockResolvedValue([
        {
          palazzoUrl: 'https://radio.example',
          programState: f.getPersistedProgramState(),
        },
      ]);
      await f.engine.onModuleInit();
      f.engine.handlePalazzoSnapshot(
        'radio-1',
        idleSnapshot('instance', 'boot', 1),
      );
      await flush();
      expect(f.radioService.playSong).not.toHaveBeenCalled();
      expect(f.metrics.recordHighRotationAction).toHaveBeenCalledWith(
        'quota-unmet',
      );
      expect(f.metrics.recordHighRotationAction).toHaveBeenCalledWith(
        'cooldown-skipped',
      );
    },
  );

  it.each(['manual', 'unavailable'] as const)(
    'does not start the former playlist successor when %s takes ownership during a station bumper',
    async (owner) => {
      const f = fixture();
      f.engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
      f.engine.handlePalazzoSnapshot(
        'radio-1',
        idleSnapshot('instance', 'boot', 1),
      );
      await flush();
      f.radioService.getRadioSettings.mockResolvedValue({
        bumperEnabled: true,
        bumperInterval: 1,
        bumperInstantIds: [11],
        bumperMode: 'sequential',
      } as never);
      f.prisma.instant.findUnique.mockResolvedValue({
        audioUrl: 'https://media.test/ident.mp3',
        name: 'Ident',
      } as never);
      const request = f.radioService.playSong.mock.calls[0][4];
      f.engine.handlePalazzoEvent('radio-1', {
        type: 'track.ended',
        data: { playbackRequestId: request },
      });
      await flush(20);
      expect(f.radioService.playInstant).toHaveBeenCalledTimes(1);
      if (owner === 'manual')
        f.engine.handleManualSong(
          'radio-1',
          'https://media.test/operator.mp3',
          'Operator choice',
        );
      else
        f.engine.handlePalazzoStatus('radio-1', {
          programId: 'radio-1',
          programType: 'radio',
          palazzoUrl: 'https://radio.example',
          instanceId: 'instance',
          connection: 'unavailable',
          lastEventAt: null,
          lastSnapshotAt: null,
          degraded: true,
          detail: 'unavailable',
        });
      await jest.advanceTimersByTimeAsync(8000);
      expect(f.radioService.playSong).toHaveBeenCalledTimes(
        owner === 'manual' ? 2 : 1,
      );
      if (owner === 'manual')
        expect(f.engine.getPlaybackState('radio-1')?.title).toBe(
          'Operator choice',
        );
      expect(f.nowPlayingPublisher.publishStopped).not.toHaveBeenCalled();
    },
  );

  it.each(['play', 'storage-failure', 'stale-active-head'] as const)(
    'handles a queue arriving during the station bumper without losing the advanced playlist cursor: %s',
    async (outcome) => {
      const f = fixture();
      f.engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
      f.engine.handlePalazzoSnapshot(
        'radio-1',
        idleSnapshot('instance', 'boot', 1),
      );
      await flush(20);
      f.radioService.getRadioSettings.mockResolvedValue({
        bumperEnabled: true,
        bumperInterval: 1,
        bumperInstantIds: [11],
        bumperMode: 'sequential',
      });
      f.prisma.instant.findUnique.mockResolvedValue({
        audioUrl: 'https://media.test/ident.mp3',
        name: 'Ident',
      });
      f.engine.handlePalazzoEvent('radio-1', {
        type: 'track.ended',
        data: { playbackRequestId: f.radioService.playSong.mock.calls[0][4] },
      });
      await flush(20);
      expect(f.radioService.playInstant).toHaveBeenCalledTimes(1);
      const queue =
        outcome === 'stale-active-head'
          ? [
              {
                id: 'restored-head',
                itemId: 'removed-song',
                enqueuedAt: Date.now(),
                active: true,
                playbackRequestId: 'restored-request',
              },
            ]
          : await f.engine.enqueueSong('radio-1', 'song-1');
      if (outcome === 'stale-active-head') {
        // A persisted queue can outlive a playlist edit or a process restart.
        // Ingest that real serialized state through the public update boundary.
        f.setPersistedProgramState({ songQueue: queue });
        f.engine.handleQueueUpdated('radio-1', queue);
      }
      if (outcome === 'storage-failure')
        f.prisma.programState.update.mockRejectedValueOnce(
          new Error('late cursor write unavailable'),
        );
      expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(8000);
      await flush(30);
      if (outcome === 'play') {
        expect(f.getPersistedProgramState().songSequence).toMatchObject({
          activeItemId: 'song-2',
        });
        expect(
          f.radioService.playSong.mock.calls.map((call) => call[1]),
        ).toEqual([
          'https://example.test/song-1.mp3',
          'https://example.test/song-1.mp3',
        ]);
        expect(f.engine.getPlaybackState('radio-1')).toMatchObject({
          queueEntryId: queue[0].id,
        });
        expect(f.nowPlayingPublisher.publishStopped).not.toHaveBeenCalled();
      } else {
        expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
        expect(f.getPersistedProgramState().songQueue).toEqual(queue);
        expect(f.nowPlayingPublisher.publishStopped).toHaveBeenCalledWith(
          'radio-1',
        );
        if (outcome === 'storage-failure')
          expect(f.metrics.recordSongQueueAction).toHaveBeenCalledWith(
            'persistence-failed',
          );
      }
    },
  );

  it('keeps TV playback independent of Palazzo status, snapshots and levels', async () => {
    const f = createEngine({ reconciled: true, tv: true });
    engines.push(f.engine);
    const broadcast = jest.fn();
    f.engine.setBroadcastHandler(broadcast);
    f.engine.handleManualSong(
      'tv-1',
      'https://media.test/operator.mp3',
      'TV operator',
      undefined,
      2000,
    );
    await flush();
    broadcast.mockClear();
    f.engine.handlePalazzoStatus('tv-1', {
      programId: 'radio-1',
      programType: 'radio',
      palazzoUrl: 'https://radio.example',
      instanceId: 'foreign',
      connection: 'unavailable',
      lastEventAt: null,
      lastSnapshotAt: null,
      degraded: true,
      detail: 'Not a radio leg',
    });
    f.engine.handlePalazzoSnapshot(
      'tv-1',
      playingSnapshot(
        'foreign',
        'boot',
        1,
        'foreign-request',
        'https://media.test/foreign.mp3',
      ),
    );
    f.engine.handlePalazzoEvent('tv-1', {
      type: 'audio.levels',
      data: idleSnapshot('foreign', 'boot', 2).levels,
    });
    expect(f.engine.getPlaybackState('tv-1')).toMatchObject({
      audioUrl: 'https://media.test/operator.mp3',
      title: 'TV operator',
      telemetryStale: false,
    });
    expect(broadcast).not.toHaveBeenCalled();
    expect(f.radioService.playSong).toHaveBeenCalledTimes(1);
  });

  it('ignores a foreign confirmed track id without adopting or commanding an unrelated song', () => {
    const f = fixture();
    f.engine.handleSequenceUpdated('radio-1', null);
    f.engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: 'foreign-confirmed' },
    });
    expect(f.metrics.recordTrackTransition).toHaveBeenCalledWith(
      'ignored-mismatch',
    );
    expect(f.engine.getPlaybackState('radio-1')).toBeNull();
    expect(f.radioService.playSong).not.toHaveBeenCalled();
  });
});

describe('similarity picker in the engine', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  const leaf = (n: number, artist: string) => ({
    id: `item-${n}`,
    kind: 'preset',
    songId: n,
    title: `Song ${n}`,
    artist,
    coverUrl: '',
    audioUrl: `https://example.test/${n}.mp3`,
    durationMs: 1000,
  });
  const SIM_SEQUENCE = {
    mode: 'autoplay',
    loop: true,
    intervalMs: 500,
    items: [leaf(1, 'A'), leaf(2, 'B'), leaf(3, 'C')],
  };
  const W = 30;
  const row = (songId: number, segment: string, vector: number[]) => ({
    songId,
    segment,
    windowSeconds: W,
    vector: `[${vector.join(',')}]`,
  });
  // Song 1 closes like song 3 opens; song 2 opens orthogonally; song 4 only
  // exists in the catalog and also opens like song 1 closes.
  const FULL_ROWS = [
    row(1, 'closing', [1, 0, 0]),
    row(2, 'opening', [0, 1, 0]),
    row(3, 'opening', [1, 0.1, 0]),
    row(4, 'opening', [1, 0.05, 0]),
  ];

  async function build(
    mode: string,
    rows = FULL_ROWS,
    extra: { pool?: string; threshold?: number } = {},
  ) {
    const similarityRows = {
      radioSettings: {
        findMany: jest.fn().mockResolvedValue([
          {
            similarityMode: mode,
            similarityThreshold: extra.threshold ?? 0.8,
            similarityWindowSeconds: W,
            similarityPool: extra.pool ?? 'sequence',
            programState: { programId: 'radio-1', songArtistCycle: null },
          },
        ]),
      },
      $queryRaw: jest.fn().mockResolvedValue(rows),
      song: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 4,
            artist: 'D',
            title: 'Song 4',
            audioUrl: 'https://example.test/4.mp3',
            coverUrl: null,
            durationMs: 1000,
          },
        ]),
      },
      similarityDecision: { create: jest.fn().mockResolvedValue({}) },
      programState: { update: jest.fn().mockResolvedValue({}) },
    };
    const metricsStub = { recordSimilarityAction: jest.fn() };
    const similarity = new SongSimilarityService(
      similarityRows as never,
      metricsStub as never,
      { teamId: 0 } as never,
    );
    similarity.onModuleInit();
    similarity.onModuleDestroy();
    const harness = createEngine({ reconciled: true, radio: true, similarity });
    harness.engine.handleSequenceUpdated('radio-1', SIM_SEQUENCE);
    harness.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    return { ...harness, similarity, similarityRows };
  }

  const playedUrls = (radioService: { playSong: PlaySong }) =>
    radioService.playSong.mock.calls.map((call) => call[1] as string);

  async function endCurrent(
    h: Awaited<ReturnType<typeof build>>,
    callIndex: number,
  ) {
    const requestId = h.radioService.playSong.mock.calls[callIndex][4];
    h.engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: requestId },
    });
    h.engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    await flush(20);
  }

  it('off: follows the cursor and never touches similarity data', async () => {
    const h = await build('off');
    await endCurrent(h, 0);
    expect(playedUrls(h.radioService).slice(0, 2)).toEqual([
      'https://example.test/1.mp3',
      'https://example.test/2.mp3',
    ]);
    expect(h.similarityRows.similarityDecision.create).not.toHaveBeenCalled();
    expect(h.similarityRows.programState.update).not.toHaveBeenCalled();
    expect(h.similarityRows.$queryRaw).not.toHaveBeenCalled();
    expect(h.metrics.recordSimilarityAction).not.toHaveBeenCalled();
  });

  it('without a similarity service the engine behaves as before', async () => {
    const h = createEngine({ reconciled: true, radio: true });
    h.engine.handleSequenceUpdated('radio-1', SIM_SEQUENCE);
    h.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    expect(playedUrls(h.radioService)).toEqual(['https://example.test/1.mp3']);
  });

  it('shadow: plays the cursor song and records the proposal beside it', async () => {
    const h = await build('shadow');
    await endCurrent(h, 0);
    expect(playedUrls(h.radioService).slice(0, 2)).toEqual([
      'https://example.test/1.mp3',
      'https://example.test/2.mp3',
    ]);
    const decisions = h.similarityRows.similarityDecision.create.mock.calls.map(
      (c: [{ data: Record<string, unknown> }]) => c[0].data,
    );
    const second = decisions.at(-1);
    expect(second).toMatchObject({
      programId: 'radio-1',
      mode: 'shadow',
      outcome: 'selected',
      currentSongId: 1,
      proposedSongId: 3,
      playedSongId: 2,
    });
    expect(h.metrics.recordSimilarityAction).toHaveBeenCalledWith(
      'shadow-recorded',
    );
  });

  it('on: plays the closest passing song and resumes the cursor after it', async () => {
    const h = await build('on');
    await endCurrent(h, 0);
    expect(playedUrls(h.radioService)[1]).toBe('https://example.test/3.mp3');
    expect(h.metrics.recordSimilarityAction).toHaveBeenCalledWith('selected');
  });

  it('on: falls back to the cursor when the current song has no embedding', async () => {
    const h = await build(
      'on',
      FULL_ROWS.filter((r) => r.segment !== 'closing'),
    );
    await endCurrent(h, 0);
    expect(playedUrls(h.radioService)[1]).toBe('https://example.test/2.mp3');
    expect(h.metrics.recordSimilarityAction).toHaveBeenCalledWith(
      'fallback-no-embedding',
    );
  });

  it('on: falls back when nothing clears the threshold', async () => {
    const h = await build('on', FULL_ROWS, { threshold: 0.9999999 });
    await endCurrent(h, 0);
    expect(playedUrls(h.radioService)[1]).toBe('https://example.test/2.mp3');
    expect(h.metrics.recordSimilarityAction).toHaveBeenCalledWith(
      'fallback-no-candidate',
    );
  });

  it('on: leaves favorites to the high-rotation quota instead of ranking them', async () => {
    const h = await build('on');
    h.engine.handleSequenceUpdated('radio-1', {
      ...SIM_SEQUENCE,
      items: [
        SIM_SEQUENCE.items[0],
        SIM_SEQUENCE.items[1],
        { ...SIM_SEQUENCE.items[2], highRotation: true },
      ],
    });
    const before = h.metrics.recordSimilarityAction.mock.calls.length;
    await endCurrent(h, 0);
    // The quota (due, empty history) airs the favorite; similarity is not asked.
    expect(h.metrics.recordHighRotationAction).toHaveBeenCalledWith('selected');
    expect(h.metrics.recordSimilarityAction.mock.calls).toHaveLength(before);
  });

  it('on + catalog pool: fills from the catalog and does not skip the cursor successor', async () => {
    // Only song 4 (catalog) opens like song 1 closes.
    const rows = [
      row(1, 'closing', [1, 0, 0]),
      row(2, 'opening', [0, 1, 0]),
      row(3, 'opening', [0, 0, 1]),
      row(4, 'opening', [1, 0.05, 0]),
    ];
    const h = await build('on', rows, { pool: 'catalog' });
    await endCurrent(h, 0);
    expect(playedUrls(h.radioService)[1]).toBe('https://example.test/4.mp3');
    await endCurrent(h, 1);
    expect(playedUrls(h.radioService)[2]).toBe('https://example.test/2.mp3');
  });

  it('on + sequence pool never leaves the playlist', async () => {
    const rows = [
      row(1, 'closing', [1, 0, 0]),
      row(2, 'opening', [0, 1, 0]),
      row(3, 'opening', [0, 0, 1]),
      row(4, 'opening', [1, 0.05, 0]),
    ];
    const h = await build('on', rows);
    await endCurrent(h, 0);
    expect(playedUrls(h.radioService)[1]).toBe('https://example.test/2.mp3');
  });

  it('on: passes a cycle reset to the artist cycle when the picker asks for one', async () => {
    const h = await build('on');
    const original = h.similarity.propose.bind(h.similarity) as Propose;
    jest.spyOn(h.similarity, 'propose').mockImplementation((...args) => {
      const proposal = original(...args);
      return {
        ...proposal,
        result: { ...proposal.result, cycleReset: true },
      };
    });
    const noteStarted = jest.spyOn(h.similarity, 'noteSongStarted');
    await endCurrent(h, 0);
    const requestId = h.radioService.playSong.mock.calls[1][4];
    h.engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: requestId },
    });
    expect(playedUrls(h.radioService)[1]).toBe('https://example.test/3.mp3');
    expect(noteStarted).toHaveBeenLastCalledWith('radio-1', 'C', {
      resetCycle: true,
    });
  });

  describe.each(['shadow', 'on'] as const)(
    '%s: resolution edge cases',
    (mode) => {
      function resolver(
        propose: jest.Mock,
        baseline: unknown = null,
        lastEnded: unknown = null,
      ) {
        const similarity = {
          propose,
          recordDecision: jest.fn(),
        };
        const h = createEngine({
          reconciled: true,
          radio: true,
          similarity: similarity as never,
        });
        const internals = h.engine as unknown as {
          resolveWithSimilarity: (...args: unknown[]) => unknown;
          resolveCursorPlaylistSong: unknown;
        };
        internals.resolveCursorPlaylistSong = jest
          .fn()
          .mockReturnValue(baseline);
        const logger = jest
          .spyOn(
            (h.engine as unknown as { logger: { error: () => void } }).logger,
            'error',
          )
          .mockImplementation();
        const run = (): unknown =>
          internals.resolveWithSimilarity.call(
            h.engine,
            'radio-1',
            { lastEnded, pendingCycleReset: false },
            structuredClone(SIM_SEQUENCE),
            0,
            mode,
            Date.now(),
          );
        return { similarity, h, run, logger };
      }

      it('falls back to the cursor and records nothing when the proposal throws', () => {
        const baseline = { songId: 2 };
        const { similarity, run, logger, h } = resolver(
          jest.fn(() => {
            throw new Error('boom');
          }),
          baseline,
        );
        expect(run()).toBe(baseline);
        expect(logger).toHaveBeenCalledWith(
          expect.stringContaining('using the playlist cursor: Error: boom'),
        );
        expect(similarity.recordDecision).not.toHaveBeenCalled();
        expect(h.metrics.recordSimilarityAction).not.toHaveBeenCalled();
      });

      it('records absent song ids and scores as null when nothing was chosen', () => {
        const { similarity, run } = resolver(
          jest.fn().mockReturnValue({
            leaf: null,
            result: {
              outcome: 'fallback-no-candidate',
              chosen: undefined,
              runnerUps: [],
              cycleReset: false,
            },
          }),
        );
        expect(run()).toBeNull();
        expect(similarity.recordDecision).toHaveBeenCalledWith(
          'radio-1',
          expect.objectContaining({
            mode,
            outcome: 'fallback-no-candidate',
            currentSongId: null,
            proposedSongId: null,
            playedSongId: null,
            score: null,
            runnerUps: [],
          }),
        );
      });
    },
  );

  it('on: records a selected leaf without a catalog song id as null ids', () => {
    const leafWithoutSong = {
      ...leaf(9, 'Z'),
      id: 'item-1',
      songId: undefined,
    };
    const similarity = {
      propose: jest.fn().mockReturnValue({
        leaf: leafWithoutSong,
        result: {
          outcome: 'selected',
          chosen: undefined,
          runnerUps: [{ songId: 5, score: 0.5 }],
          cycleReset: false,
        },
      }),
      recordDecision: jest.fn(),
    };
    const h = createEngine({
      reconciled: true,
      radio: true,
      similarity: similarity as never,
    });
    const resolved = (
      h.engine as unknown as {
        resolveWithSimilarity: (...args: unknown[]) => unknown;
      }
    ).resolveWithSimilarity(
      'radio-1',
      { lastEnded: null, pendingCycleReset: false },
      structuredClone(SIM_SEQUENCE),
      0,
      'on',
      Date.now(),
    );
    expect(resolved).toBe(leafWithoutSong);
    expect(similarity.recordDecision).toHaveBeenCalledWith('radio-1', {
      mode: 'on',
      outcome: 'selected',
      currentSongId: null,
      proposedSongId: null,
      playedSongId: null,
      score: null,
      runnerUps: [{ songId: 5, score: 0.5 }],
    });
  });

  it('shadow: records the runner-ups beside the cursor song', () => {
    const similarity = {
      propose: jest.fn().mockReturnValue({
        leaf: null,
        result: {
          outcome: 'selected',
          chosen: { songId: 3, score: 0.9 },
          runnerUps: [{ songId: 4, score: 0.8 }],
          cycleReset: false,
        },
      }),
      recordDecision: jest.fn(),
    };
    const h = createEngine({
      reconciled: true,
      radio: true,
      similarity: similarity as never,
    });
    const internals = h.engine as unknown as {
      resolveWithSimilarity: (...args: unknown[]) => unknown;
      resolveCursorPlaylistSong: unknown;
    };
    internals.resolveCursorPlaylistSong = jest
      .fn()
      .mockReturnValue({ songId: 2 });
    internals.resolveWithSimilarity.call(
      h.engine,
      'radio-1',
      { lastEnded: { songId: 1 }, pendingCycleReset: false },
      structuredClone(SIM_SEQUENCE),
      0,
      'shadow',
      Date.now(),
    );
    expect(similarity.recordDecision).toHaveBeenCalledWith('radio-1', {
      mode: 'shadow',
      outcome: 'selected',
      currentSongId: 1,
      proposedSongId: 3,
      playedSongId: 2,
      score: 0.9,
      runnerUps: [{ songId: 4, score: 0.8 }],
    });
  });

  it('records the model identity the vectors are matched against', () => {
    expect(SIMILARITY_MODEL.name).toBe('discogs-effnet-bs64-1');
  });
});

describe('SongExecutionEngine track events', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  async function startedEngine() {
    const harness = createEngine({ reconciled: true, radio: true });
    harness.engine.handleSequenceUpdated('radio-1', TWO_SONG_SEQUENCE);
    harness.engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    const firstCall = harness.radioService.playSong.mock.calls[0] as Parameters<
      RadioService['playSong']
    >;
    const requestId = firstCall[4] as string;
    return { ...harness, requestId };
  }

  it('emits exactly one event for each track.started and track.ended, with the pinned fields', async () => {
    const { engine, requestId } = await startedEngine();
    const events: SongEngineTrackEvent[] = [];
    engine.trackEvents$.subscribe((event) => events.push(event));

    jest.setSystemTime(new Date('2026-11-16T10:00:00.000Z'));
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: {
        playbackRequestId: requestId,
        title: 'Song one',
        artist: 'Artist one',
        coverUrl: 'https://example.test/song-1.jpg',
        url: 'https://example.test/song-1.mp3',
      },
    });
    expect(events).toEqual([
      {
        programId: 'radio-1',
        type: 'track.started',
        playbackRequestId: requestId,
        title: 'Song one',
        artist: 'Artist one',
        url: 'https://example.test/song-1.mp3',
        at: new Date('2026-11-16T10:00:00.000Z'),
      },
    ]);

    jest.setSystemTime(new Date('2026-11-16T10:03:00.000Z'));
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId, title: null },
    });
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({
      programId: 'radio-1',
      type: 'track.ended',
      playbackRequestId: requestId,
      title: null,
      artist: null,
      url: null,
      at: new Date('2026-11-16T10:03:00.000Z'),
    });
  });

  it('forwards Palazzo instant starts and ends with optional contract fields', async () => {
    const { engine } = await startedEngine();
    const events: SongEngineTrackEvent[] = [];
    engine.trackEvents$.subscribe((event) => events.push(event));
    engine.handlePalazzoEvent('radio-1', {
      type: 'instant.started',
      data: {
        playbackId: 'play-1',
        instantId: 'inst-1',
        kind: 'bumper',
        durationSeconds: 4,
      },
      occurredAt: '2026-11-16T10:00:00.000Z',
    } as never);
    engine.handlePalazzoEvent('radio-1', {
      type: 'instant.ended',
      data: {
        playbackId: 'play-1',
        instantId: 'inst-1',
        kind: 'bumper',
        durationSeconds: 4,
      },
      occurredAt: '2026-11-16T10:00:04.000Z',
    } as never);
    expect(
      events.map(
        ({ type, playbackRequestId, isInstant, kind, durationSeconds }) => ({
          type,
          playbackRequestId,
          isInstant,
          kind,
          durationSeconds,
        }),
      ),
    ).toEqual([
      {
        type: 'track.started',
        playbackRequestId: 'inst-1',
        isInstant: true,
        kind: 'bumper',
        durationSeconds: 4,
      },
      {
        type: 'track.ended',
        playbackRequestId: 'inst-1',
        isInstant: true,
        kind: 'bumper',
        durationSeconds: 4,
      },
    ]);
  });

  it.each([
    { durationSeconds: 4, durationSource: 'palazzo' },
    { durationSeconds: undefined, durationSource: 'interval' },
  ])(
    'persists both instant rows through trackEvents$ with $durationSource duration',
    async ({ durationSeconds, durationSource }) => {
      const { engine } = await startedEngine();
      const rows: Record<string, unknown>[] = [];
      const prisma = {
        asRunRecord: {
          create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
            rows.push(data);
            return Promise.resolve({ id: rows.length, ...data });
          }),
          findFirst: jest.fn(({ where }: { where: Record<string, unknown> }) =>
            where.state === 'started' && where.isInstant === true && rows[0]
              ? Promise.resolve({ at: rows[0].at })
              : Promise.resolve(null),
          ),
          findMany: jest.fn().mockResolvedValue([]),
        },
        song: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
        },
        mediaAsset: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
        },
        mediaAssetAnalysis: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const asRun = new AsRunService(
        prisma as unknown as PrismaService,
        { teamId: 0 } as never,
        engine,
      );
      asRun.onModuleInit();

      const startedAt = new Date('2026-11-16T10:00:00.000Z');
      const endedAt = new Date('2026-11-16T10:00:04.000Z');
      const contractFields = {
        playbackId: 'play-1',
        instantId: 'inst-1',
        kind: 'bumper',
        ...(durationSeconds === undefined ? {} : { durationSeconds }),
      };
      engine.handlePalazzoEvent('radio-1', {
        type: 'instant.started',
        data: contractFields,
        occurredAt: startedAt.toISOString(),
      } as never);
      engine.handlePalazzoEvent('radio-1', {
        type: 'instant.ended',
        data: contractFields,
        occurredAt: endedAt.toISOString(),
      } as never);
      await Promise.all(
        Array.from(
          (
            asRun as unknown as { recordChains: Map<string, Promise<void>> }
          ).recordChains.values(),
        ),
      );

      expect(rows).toHaveLength(2);
      expect(
        rows.map(
          ({
            state,
            at,
            playbackRequestId,
            isInstant,
            kind,
            durationSeconds: savedDuration,
            durationSource: savedSource,
          }) => ({
            state,
            at,
            playbackRequestId,
            isInstant,
            kind,
            durationSeconds: savedDuration,
            durationSource: savedSource,
          }),
        ),
      ).toEqual([
        {
          state: 'started',
          at: startedAt,
          playbackRequestId: 'inst-1',
          isInstant: true,
          kind: 'bumper',
          durationSeconds: durationSeconds ?? null,
          durationSource: durationSeconds === undefined ? null : durationSource,
        },
        {
          state: 'ended',
          at: endedAt,
          playbackRequestId: 'inst-1',
          isInstant: true,
          kind: 'bumper',
          durationSeconds: 4,
          durationSource,
        },
      ]);
      expect(
        prisma.asRunRecord.findFirst.mock.calls.some(
          ([{ where }]) => where.state === 'ended' && where.isInstant === true,
        ),
      ).toBe(false);
      asRun.onModuleDestroy();
    },
  );

  it('emits a duplicate track.ended for the same request exactly once in total', async () => {
    const { engine, metrics, requestId } = await startedEngine();
    const events: SongEngineTrackEvent[] = [];
    engine.trackEvents$.subscribe((event) => events.push(event));

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: requestId },
    });
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });

    expect(metrics.recordTrackTransition).toHaveBeenCalledWith(
      'ignored-duplicate',
    );
    expect(
      events.map((event) => [event.type, event.playbackRequestId]),
    ).toEqual([
      ['track.started', requestId],
      ['track.ended', requestId],
    ]);
  });

  it('emits no start for a command a manual song already replaced, and records the manual song as usual', async () => {
    const { engine, metrics, radioService, requestId } = await startedEngine();
    // A manual song takes over before Palazzo confirms the first command.
    engine.handleManualSong(
      'radio-1',
      'https://example.test/manual.mp3',
      'Manual',
      'Artist',
      120_000,
    );
    await flush();
    const manualCall = radioService.playSong.mock.calls[1] as Parameters<
      RadioService['playSong']
    >;
    const manualRequestId = manualCall[4] as string;
    const events: SongEngineTrackEvent[] = [];
    engine.trackEvents$.subscribe((event) => events.push(event));

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: requestId },
    });
    expect(metrics.recordTrackTransition).toHaveBeenCalledWith('adopted');
    expect(events).toEqual([]);

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: manualRequestId },
    });
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: manualRequestId },
    });
    expect(
      events.map((event) => [event.type, event.playbackRequestId]),
    ).toEqual([
      ['track.started', manualRequestId],
      ['track.ended', manualRequestId],
    ]);
  });

  it('emits an inferred end at the advance time when an idle snapshot ends the song, and ignores the late real end', async () => {
    const { engine, metrics, requestId } = await startedEngine();
    const events: SongEngineTrackEvent[] = [];
    engine.trackEvents$.subscribe((event) => events.push(event));

    jest.setSystemTime(new Date('2026-11-16T10:00:00.000Z'));
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: requestId },
    });
    // The track.ended never arrives; Palazzo later reports idle.
    jest.setSystemTime(new Date('2026-11-16T10:03:10.000Z'));
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 2),
    );
    expect(metrics.recordTrackTransition).toHaveBeenCalledWith('advanced');
    expect(events[1]).toEqual({
      programId: 'radio-1',
      type: 'track.ended',
      playbackRequestId: requestId,
      title: 'Song one',
      artist: 'Artist one',
      url: 'https://example.test/song-1.mp3',
      at: new Date('2026-11-16T10:03:10.000Z'),
      inferred: true,
    });

    jest.setSystemTime(new Date('2026-11-16T10:03:20.000Z'));
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });
    expect(metrics.recordTrackTransition).toHaveBeenCalledWith(
      'ignored-duplicate',
    );
    expect(events.map((event) => event.type)).toEqual([
      'track.started',
      'track.ended',
    ]);
  });

  it('emits nothing for transitions the engine ignores', async () => {
    const { engine, metrics, requestId } = await startedEngine();
    const events: SongEngineTrackEvent[] = [];
    engine.trackEvents$.subscribe((event) => events.push(event));

    // Mismatched start.
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: 'foreign-request' },
    });
    // End without a request id.
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: '' },
    });
    // End for a request that is not the active song.
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: 'foreign-request' },
    });
    // End while frozen.
    engine.handlePalazzoStatus('radio-1', {
      programId: 'radio-1',
      programType: 'radio',
      palazzoUrl: 'http://palazzo:3100',
      instanceId: 'palazzo-a',
      connection: 'unavailable',
      lastEventAt: null,
      lastSnapshotAt: null,
      degraded: true,
      detail: 'sse and state endpoint unreachable',
    });
    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });

    for (const outcome of [
      'ignored-mismatch',
      'ignored-no-active',
      'ignored-frozen',
    ]) {
      expect(metrics.recordTrackTransition).toHaveBeenCalledWith(outcome);
    }
    expect(events).toEqual([]);
  });

  it('emits nothing for a track.ended when no song is active', async () => {
    const { engine, metrics } = createEngine({ reconciled: true, radio: true });
    engine.handlePalazzoSnapshot(
      'radio-1',
      idleSnapshot('palazzo-a', 'boot-1', 1),
    );
    await flush();
    const events: SongEngineTrackEvent[] = [];
    engine.trackEvents$.subscribe((event) => events.push(event));

    engine.handlePalazzoEvent('radio-1', {
      type: 'track.ended',
      data: { playbackRequestId: 'some-request' },
    });

    expect(engine.getPlaybackState('radio-1')).toBeNull();
    expect(metrics.recordTrackTransition).toHaveBeenCalledWith(
      'ignored-no-active',
    );
    expect(events).toEqual([]);
  });

  it('emits nothing for playback.position, audio levels, intro events or unhandled programs', async () => {
    const { engine, requestId } = await startedEngine();
    const events: SongEngineTrackEvent[] = [];
    engine.trackEvents$.subscribe((event) => events.push(event));

    engine.handlePalazzoEvent('radio-1', {
      type: 'playback.position',
      data: { playbackRequestId: requestId, positionSeconds: 5 },
    });
    engine.handlePalazzoEvent('radio-1', {
      type: 'audio.levels',
      data: {
        song: { rms: 0, peak: 0 },
        instant: { rms: 0, peak: 0 },
        output: { rms: 0, peak: 0 },
      },
    });
    engine.handlePalazzoEvent('radio-1', {
      type: 'intro.started',
      data: {
        programId: 'radio-1',
        playbackId: `${requestId}:intro`,
        parentPlaybackId: requestId,
      },
    });
    // Not a registered radio program, and a radio program with no state yet.
    engine.handlePalazzoEvent('tv-1', {
      type: 'track.started',
      data: { playbackRequestId: requestId },
    });
    engine.registerRadioProgram('radio-2');
    engine.handlePalazzoEvent('radio-2', {
      type: 'track.ended',
      data: { playbackRequestId: requestId },
    });

    expect(events).toEqual([]);
  });

  it('keeps handling this event and the next one when a subscriber throws', async () => {
    const previous = rxjsConfig.onUnhandledError;
    const unhandled = jest.fn();
    rxjsConfig.onUnhandledError = unhandled;
    try {
      const { engine, radioService, flightService, metrics, requestId } =
        await startedEngine();
      const received: SongEngineTrackEvent[] = [];
      engine.trackEvents$.subscribe(() => {
        throw new Error('subscriber failed');
      });
      engine.trackEvents$.subscribe((event) => received.push(event));

      expect(() =>
        engine.handlePalazzoEvent('radio-1', {
          type: 'track.started',
          data: { playbackRequestId: requestId },
        }),
      ).not.toThrow();
      expect(engine.getPlaybackState('radio-1')).toMatchObject({
        isPlaying: true,
        audioUrl: 'https://example.test/song-1.mp3',
      });

      expect(() =>
        engine.handlePalazzoEvent('radio-1', {
          type: 'track.ended',
          data: { playbackRequestId: requestId },
        }),
      ).not.toThrow();
      expect(metrics.recordTrackTransition).toHaveBeenCalledWith('adopted');
      expect(metrics.recordTrackTransition).toHaveBeenCalledWith('advanced');
      await flush(12);
      expect(flightService.handleSongEnded).toHaveBeenCalledTimes(1);
      expect(radioService.playSong).toHaveBeenCalledTimes(2);
      expect(received.map((event) => event.type)).toEqual([
        'track.started',
        'track.ended',
      ]);
      jest.runOnlyPendingTimers();
      expect(unhandled).toHaveBeenCalledWith(new Error('subscriber failed'));
    } finally {
      rxjsConfig.onUnhandledError = previous;
    }
  });

  it('catches a subscriber error that RxJS rethrows synchronously', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    rxjsConfig.useDeprecatedSynchronousErrorHandling = true;
    try {
      const { engine, requestId } = await startedEngine();
      engine.trackEvents$.subscribe(() => {
        throw new Error('subscriber failed');
      });

      expect(() =>
        engine.handlePalazzoEvent('radio-1', {
          type: 'track.started',
          data: { playbackRequestId: requestId },
        }),
      ).not.toThrow();
      expect(engine.getPlaybackState('radio-1')).toMatchObject({
        isPlaying: true,
        audioUrl: 'https://example.test/song-1.mp3',
      });
    } finally {
      rxjsConfig.useDeprecatedSynchronousErrorHandling = false;
      warn.mockRestore();
    }
  });

  it('adds no awaited work: handling returns before a subscriber settles', async () => {
    const { engine, requestId } = await startedEngine();
    let settled = false;
    const pending = new Promise<void>(() => {});
    engine.trackEvents$.subscribe(() => {
      void pending.then(() => {
        settled = true;
      });
    });

    const result = engine.handlePalazzoEvent('radio-1', {
      type: 'track.started',
      data: { playbackRequestId: requestId },
    }) as unknown;
    expect(result).toBeUndefined();
    await Promise.resolve(result);
    expect(engine.getPlaybackState('radio-1')).toMatchObject({
      isPlaying: true,
    });
    expect(settled).toBe(false);
  });
});
