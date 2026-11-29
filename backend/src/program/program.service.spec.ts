import { MediaAssetKind, MediaAssetType, Prisma } from '@prisma/client';
import { noRecorder } from '../operator-change/operator-change-recorder.testing';
import { ProgramService } from './program.service';
import { ManagedMetricsService } from '../observability/managed-metrics.service';

describe('ProgramService switcher state', () => {
  const scene = {
    id: 7,
    name: 'Camera one',
    layoutId: 2,
    layout: {
      id: 2,
      name: 'Camera',
      componentType: 'video-stream',
      settings: '{}',
    },
    chyronText: null,
    metadata: null,
  };

  const buildService = (programState: Record<string, unknown>) => {
    let currentState = programState;
    const prisma = {
      scene: {
        findUnique: jest.fn().mockResolvedValue({
          metadata: null,
          externalSourceId: null,
          layout: { componentType: 'chyron' },
        }),
      },
      program: { findUnique: jest.fn().mockResolvedValue({ teamId: null }) },
      programState: {
        findUnique: jest
          .fn()
          .mockImplementation(() => Promise.resolve(currentState)),
        update: jest
          .fn()
          .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
            currentState = { ...currentState, ...data };
            if ('activeSceneId' in data) {
              const scenes = Array.isArray(currentState.scenes)
                ? (currentState.scenes as Array<{
                    sceneId: number;
                    scene: unknown;
                  }>)
                : [];
              currentState.activeScene =
                scenes.find((entry) => entry.sceneId === data.activeSceneId)
                  ?.scene ?? null;
            }
            return Promise.resolve(currentState);
          }),
      },
    };
    const metrics = new ManagedMetricsService();
    const service = new ProgramService(
      prisma as never,
      {} as never,
      {} as never,
      metrics,
      undefined,
      noRecorder(),
    );
    return { service, prisma, metrics };
  };

  it.each(['cut', 'crescendo-prism'])(
    'swaps both buses and broadcasts the persisted pair using %s',
    async (transitionId) => {
      const previous = { ...scene, id: 8, name: 'Previous Program' };
      const { service, prisma, metrics } = buildService({
        id: 1,
        programId: 'main',
        type: 'tv',
        activeSceneId: previous.id,
        activeScene: previous,
        stagedSceneId: scene.id,
        fadeToBlack: false,
        scenes: [
          { sceneId: scene.id, scene },
          { sceneId: previous.id, scene: previous },
        ],
      });
      const events: Array<Record<string, unknown>> = [];
      service.addEventListener((event) => events.push(event.data));
      const first = await service.activateScene(scene.id, 'main', transitionId);
      expect(prisma.programState.update).toHaveBeenLastCalledWith({
        where: { id: 1 },
        data: { activeSceneId: scene.id, stagedSceneId: previous.id },
      });
      expect(first).toMatchObject({
        activeSceneId: scene.id,
        activeScene: scene,
        stagedSceneId: previous.id,
        stagedScene: previous,
      });
      expect(events.at(-1)).toMatchObject({
        type: 'scene_change',
        transitionId,
        state: {
          activeSceneId: scene.id,
          stagedSceneId: previous.id,
          stagedScene: previous,
        },
      });
      expect(await service.getState('main')).toMatchObject({
        activeSceneId: scene.id,
        stagedSceneId: previous.id,
      });
      const second = await service.activateScene(
        first.stagedSceneId!,
        'main',
        transitionId,
      );
      expect(second).toMatchObject({
        activeSceneId: previous.id,
        activeScene: previous,
        stagedSceneId: scene.id,
        stagedScene: scene,
      });
      expect(await metrics.render('')).toContain(
        'alcantara_scene_handoffs_total{result="success"} 2',
      );
    },
  );

  it('leaves Preview empty when taking the first scene to an empty Program', async () => {
    const { service } = buildService({
      id: 1,
      programId: 'main',
      type: 'tv',
      activeSceneId: null,
      stagedSceneId: scene.id,
      scenes: [{ sceneId: scene.id, scene }],
    });
    expect(await service.activateScene(scene.id, 'main')).toMatchObject({
      activeSceneId: scene.id,
      stagedSceneId: null,
      stagedScene: null,
    });
  });

  it('keeps both buses and sends no scene change when the handoff cannot persist', async () => {
    const previous = { ...scene, id: 8 };
    const { service, prisma, metrics } = buildService({
      id: 1,
      programId: 'main',
      type: 'tv',
      activeSceneId: previous.id,
      stagedSceneId: scene.id,
      scenes: [
        { sceneId: scene.id, scene },
        { sceneId: previous.id, scene: previous },
      ],
    });
    const events: unknown[] = [];
    service.addEventListener((event) => events.push(event.data));
    prisma.programState.update.mockRejectedValueOnce(
      new Error('Database unavailable'),
    );
    await expect(service.activateScene(scene.id, 'main')).rejects.toThrow(
      'Database unavailable',
    );
    expect(await service.getState('main')).toMatchObject({
      activeSceneId: previous.id,
      stagedSceneId: scene.id,
    });
    expect(events).toEqual([]);
    expect(await metrics.render('')).toContain(
      'alcantara_scene_handoffs_total{result="failure"} 1',
    );
  });

  it('persists the selected Preview scene before broadcasting it', async () => {
    const programState = {
      id: 1,
      programId: 'main',
      activeSceneId: null,
      stagedSceneId: null,
      fadeToBlack: false,
      scenes: [{ sceneId: scene.id, scene }],
    };
    const { service, prisma } = buildService(programState);

    const result = await service.stageScene(scene.id, 'main');

    expect(prisma.programState.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { stagedSceneId: scene.id },
    });
    expect(result).toMatchObject({
      stagedSceneId: scene.id,
      stagedScene: scene,
    });
  });

  it('persists fade-to-black without clearing Program or Preview', async () => {
    const programState = {
      id: 1,
      programId: 'main',
      activeSceneId: scene.id,
      stagedSceneId: scene.id,
      fadeToBlack: false,
      activeScene: scene,
      scenes: [{ sceneId: scene.id, scene }],
    };
    const { service, prisma } = buildService(programState);

    const result = await service.setFadeToBlack(true, 'main');

    expect(prisma.programState.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        data: { fadeToBlack: true },
      }),
    );
    expect(result).toMatchObject({
      activeSceneId: scene.id,
      stagedSceneId: scene.id,
      fadeToBlack: true,
    });
  });

  it('treats off-air as an explicit Program and FTB clear while preserving Preview', async () => {
    const programState = {
      id: 1,
      programId: 'main',
      activeSceneId: scene.id,
      stagedSceneId: scene.id,
      fadeToBlack: true,
      activeScene: scene,
      scenes: [{ sceneId: scene.id, scene }],
    };
    const { service, prisma } = buildService(programState);

    const result = await service.takeProgramOffAir('main');

    expect(prisma.programState.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { activeSceneId: null, fadeToBlack: false },
    });
    expect(result).toMatchObject({
      activeSceneId: null,
      stagedSceneId: scene.id,
      fadeToBlack: false,
    });
  });

  it('stores and fans out authoritative Palazzo playback, stop, and meter feedback', async () => {
    const { service } = buildService({
      id: 1,
      programId: 'radio-1',
      type: 'radio',
      activeSceneId: null,
      stagedSceneId: null,
      fadeToBlack: false,
      scenes: [],
    });
    const events: Array<Record<string, unknown>> = [];
    service.addEventListener((event) => events.push(event.data));
    const internal = service as unknown as {
      handleEngineEvent: (event: Record<string, unknown>) => void;
    };

    internal.handleEngineEvent({
      type: 'playback_update',
      programId: 'radio-1',
      playback: {
        token: 'song-1:https://example.test/song.mp3',
        audioUrl: 'https://example.test/song.mp3',
        title: 'Song one',
        artist: 'Artist one',
        coverUrl: 'https://example.test/cover.jpg',
        durationMs: 60_000,
        isPlaying: true,
        positionMs: 12_000,
        progress: 0.2,
        startedAt: '2026-09-11T12:00:00.000Z',
        updatedAt: '2026-09-11T12:00:12.000Z',
        telemetryStale: true,
        introStatus: 'none',
        introFailureReason: null,
      },
    });
    internal.handleEngineEvent({
      type: 'audio_levels',
      programId: 'radio-1',
      levels: {
        song: { rms: 0.2, peak: 0.4 },
        intro: { rms: 0.3, peak: 0.5 },
        instant: { rms: 0.1, peak: 0.25 },
        output: { rms: 0.35, peak: 0.6 },
      },
      sampledAt: '2026-09-11T12:00:13.000Z',
    });

    expect(await service.getProgramSongPlayback('radio-1')).toMatchObject({
      title: 'Song one',
      currentTimeMs: 12_000,
      isPlaying: true,
      telemetryStale: true,
    });
    expect(await service.getProgramAudioMeter('radio-1')).toMatchObject({
      song: { vu: 0.3, peak: 0.5, peakHold: 0.5 },
      instants: { vu: 0.1, peak: 0.25, peakHold: 0.25 },
      main: { vu: 0.35, peak: 0.6, peakHold: 0.6 },
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'song_playback_update' }),
        expect.objectContaining({ type: 'palazzo_audio_levels' }),
        expect.objectContaining({ type: 'audio_meter_update' }),
      ]),
    );

    internal.handleEngineEvent({
      type: 'song_off_air',
      programId: 'radio-1',
      triggeredAt: '2026-09-11T12:01:00.000Z',
    });

    expect(await service.getProgramSongPlayback('radio-1')).toMatchObject({
      isPlaying: false,
      updatedAt: '2026-09-11T12:01:00.000Z',
    });
    expect(events.at(-1)).toMatchObject({
      type: 'song_off_air',
      playback: { isPlaying: false },
    });
  });

  it('removes visual configuration when a show becomes radio-only', async () => {
    const { service, prisma } = buildService({
      id: 1,
      programId: 'show-1',
      type: 'tv',
      templateUrl: 'https://example.test/template.json',
      activeSceneId: scene.id,
      stagedSceneId: scene.id,
      fadeToBlack: true,
      scenes: [{ sceneId: scene.id, scene }],
      mediaGroups: [{ mediaGroupId: 3 }],
      stingers: [{ stingerId: 4 }],
    });

    await service.renameProgram('show-1', 'show-1', 'radio', null);

    expect(prisma.programState.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({
        type: 'radio',
        templateUrl: null,
        templateManifest: Prisma.DbNull,
        templateVerifiedAt: null,
        activeSceneId: null,
        stagedSceneId: null,
        fadeToBlack: false,
        scenes: { deleteMany: {} },
        mediaGroups: { deleteMany: {} },
        stingers: { deleteMany: {} },
      }),
    });
  });

  it('rejects visual assignments for radio-only shows', async () => {
    const { service } = buildService({
      id: 1,
      programId: 'radio-1',
      type: 'radio',
      scenes: [],
    });

    await expect(
      service.addSceneToProgram(scene.id, 'radio-1'),
    ).rejects.toThrow('Radio programs do not support scenes');
    await expect(service.addMediaGroupToProgram(3, 'radio-1')).rejects.toThrow(
      'Radio programs do not support media groups',
    );
    await expect(service.addStingerToProgram(4, 'radio-1')).rejects.toThrow(
      'Radio programs do not support stingers',
    );
    await expect(service.stageScene(null, 'radio-1')).rejects.toThrow(
      'Radio programs do not support scenes',
    );
    await expect(service.activateScene(scene.id, 'radio-1')).rejects.toThrow(
      'Radio programs do not support scenes',
    );
    await expect(service.setFadeToBlack(true, 'radio-1')).rejects.toThrow(
      'Radio programs do not support fade to black',
    );
  });

  it('applies persisted radio mixer changes to Palazzo', async () => {
    let currentState = {
      programId: 'palazzo',
      type: 'radio',
      songSequence: null,
      audioMixer: null,
    };
    const prisma = {
      scene: {
        findUnique: jest.fn().mockResolvedValue({
          metadata: null,
          externalSourceId: null,
          layout: { componentType: 'chyron' },
        }),
      },
      programState: {
        findUnique: jest
          .fn()
          .mockImplementation(() => Promise.resolve(currentState)),
        update: jest
          .fn()
          .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
            currentState = { ...currentState, ...data } as typeof currentState;
            return Promise.resolve(currentState);
          }),
      },
    };
    const radioService = {
      updateMixer: jest.fn().mockResolvedValue(undefined),
    };
    const songExecutionEngine = { handleSequenceUpdated: jest.fn() };
    const service = new ProgramService(
      prisma as never,
      radioService as never,
      songExecutionEngine as never,
    );

    await service.updateProgramAudioBus(
      {
        mixerSettings: {
          mainMasterVolume: 1,
          mixerChannels: [
            {
              id: 'song',
              name: 'Song',
              volume: 0.5,
              muted: false,
              solo: false,
            },
            {
              id: 'instants',
              name: 'Instants',
              volume: 0.72,
              muted: true,
              solo: false,
            },
          ],
        },
      },
      'palazzo',
    );

    expect(radioService.updateMixer).toHaveBeenCalledWith(
      'palazzo',
      expect.objectContaining({
        mainVolume: 1,
        songVolume: expect.closeTo(0.177828, 6),
        instantMuted: true,
      }),
    );
  });

  it('removes Play Next references when their playlist item is removed', async () => {
    let currentState = {
      programId: 'radio-1',
      type: 'radio',
      songSequence: {
        mode: 'shuffle',
        items: [
          {
            id: 'song-1',
            kind: 'preset',
            title: 'One',
            artist: 'Artist',
            coverUrl: '',
            audioUrl: 'https://example.test/one.mp3',
          },
          {
            id: 'song-2',
            kind: 'preset',
            title: 'Two',
            artist: 'Artist',
            coverUrl: '',
            audioUrl: 'https://example.test/two.mp3',
          },
        ],
      },
      songQueue: [
        { id: 'queue-1', itemId: 'song-1', enqueuedAt: 1 },
        { id: 'queue-2', itemId: 'song-2', enqueuedAt: 2 },
      ],
      audioMixer: null,
    };
    const prisma = {
      scene: {
        findUnique: jest.fn().mockResolvedValue({
          metadata: null,
          externalSourceId: null,
          layout: { componentType: 'chyron' },
        }),
      },
      programState: {
        findUnique: jest.fn().mockImplementation(() => currentState),
        update: jest
          .fn()
          .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
            currentState = { ...currentState, ...data } as typeof currentState;
            return currentState;
          }),
      },
    };
    const songExecutionEngine = {
      handleSequenceUpdated: jest.fn(),
      handleQueueUpdated: jest.fn(),
    };
    const service = new ProgramService(
      prisma as never,
      {} as never,
      songExecutionEngine as never,
    );

    const result = await service.updateProgramAudioBus(
      {
        songSequence: {
          mode: 'shuffle',
          items: [currentState.songSequence.items[0]],
        },
      },
      'radio-1',
    );

    expect(result.songQueue).toEqual([
      { id: 'queue-1', itemId: 'song-1', enqueuedAt: 1 },
    ]);
    expect(songExecutionEngine.handleQueueUpdated).toHaveBeenCalledWith(
      'radio-1',
      [{ id: 'queue-1', itemId: 'song-1', enqueuedAt: 1 }],
    );
  });

  it('rejects a thirteenth high rotation song without changing the playlist', async () => {
    const currentState = {
      programId: 'radio-1',
      type: 'radio',
      songSequence: { mode: 'shuffle', items: [] },
      songQueue: [],
      audioMixer: null,
    };
    const prisma = {
      scene: {
        findUnique: jest.fn().mockResolvedValue({
          metadata: null,
          externalSourceId: null,
          layout: { componentType: 'chyron' },
        }),
      },
      programState: {
        findUnique: jest.fn().mockResolvedValue(currentState),
        update: jest.fn(),
      },
    };
    const songExecutionEngine = {
      handleSequenceUpdated: jest.fn(),
      handleQueueUpdated: jest.fn(),
    };
    const service = new ProgramService(
      prisma as never,
      {} as never,
      songExecutionEngine as never,
    );

    await expect(
      service.updateProgramAudioBus(
        {
          songSequence: {
            mode: 'shuffle',
            items: Array.from({ length: 13 }, (_, index) => ({
              id: `song-${index}`,
              kind: 'preset',
              highRotation: true,
              artist: 'Artist',
              title: `Song ${index}`,
              coverUrl: '',
              audioUrl: `https://example.test/${index}.mp3`,
            })),
          },
        },
        'radio-1',
      ),
    ).rejects.toThrow('High rotation is limited to 12 songs');
    expect(prisma.programState.update).not.toHaveBeenCalled();
  });

  it('delegates Play Next mutations to the radio engine', async () => {
    const songQueue = [{ id: 'queue-1', itemId: 'song-1', enqueuedAt: 1 }];
    const songExecutionEngine = {
      enqueueSong: jest.fn().mockResolvedValue(songQueue),
      removeQueuedSong: jest.fn().mockResolvedValue([]),
      reorderSongQueue: jest.fn().mockResolvedValue(songQueue),
    };
    const service = new ProgramService(
      {} as never,
      {} as never,
      songExecutionEngine as never,
    );

    await expect(
      service.enqueueProgramSong('radio-1', 'song-1'),
    ).resolves.toMatchObject({
      songQueue,
    });
    await expect(
      service.removeQueuedProgramSong('radio-1', 'queue-1'),
    ).resolves.toMatchObject({ songQueue: [] });
    await expect(
      service.reorderProgramSongQueue('radio-1', ['queue-1']),
    ).resolves.toMatchObject({ songQueue });
  });

  it('prevents deletion of an Instant assigned as a song intro', async () => {
    const prisma = {
      scene: {
        findUnique: jest.fn().mockResolvedValue({
          metadata: null,
          externalSourceId: null,
          layout: { componentType: 'chyron' },
        }),
      },
      instant: {
        findUnique: jest.fn().mockResolvedValue({
          id: 12,
          position: 1,
          songIntro: { songId: 42 },
        }),
      },
      $transaction: jest.fn(),
    };
    const service = new ProgramService(
      prisma as never,
      {} as never,
      {} as never,
    );

    await expect(service.deleteInstant(12)).rejects.toThrow(
      'remove the assignment before deleting it',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('creates an audio clip and its common asset identity atomically', async () => {
    const audioClip = {
      id: 12,
      assetId: 'audio-clip:12',
      name: 'Station ID',
      audioUrl: 'https://media.test/station-id.mp3',
      volume: 0.8,
      enabled: true,
      position: 3,
    };
    const tx = {
      instant: {
        create: jest.fn().mockResolvedValue({ ...audioClip, assetId: null }),
        update: jest.fn().mockResolvedValue(audioClip),
        findUniqueOrThrow: jest.fn().mockResolvedValue(audioClip),
      },
      mediaAsset: { upsert: jest.fn() },
    };
    const prisma = {
      scene: {
        findUnique: jest.fn().mockResolvedValue({
          metadata: null,
          externalSourceId: null,
          layout: { componentType: 'chyron' },
        }),
      },
      instant: {
        aggregate: jest.fn().mockResolvedValue({ _max: { position: 2 } }),
      },
      $transaction: jest.fn((operation: (client: typeof tx) => unknown) =>
        operation(tx),
      ),
    };
    const service = new ProgramService(
      prisma as never,
      {} as never,
      {} as never,
    );

    await expect(
      service.createInstant({
        name: ' Station ID ',
        audioUrl: ' https://media.test/station-id.mp3 ',
        volume: 0.8,
      }),
    ).resolves.toEqual(audioClip);

    expect(tx.mediaAsset.upsert).toHaveBeenCalledWith({
      where: { id: 'audio-clip:12' },
      create: {
        id: 'audio-clip:12',
        kind: MediaAssetKind.AUDIO_CLIP,
        mediaType: MediaAssetType.AUDIO,
        name: 'Station ID',
        sourceUrl: 'https://media.test/station-id.mp3',
        enabled: true,
      },
      update: {
        kind: MediaAssetKind.AUDIO_CLIP,
        mediaType: MediaAssetType.AUDIO,
        name: 'Station ID',
        sourceUrl: 'https://media.test/station-id.mp3',
        enabled: true,
      },
    });
  });

  it('plays a background-only audio asset from canonical scene metadata', async () => {
    const backgroundAsset = {
      id: 'media:background-1',
      name: 'Weather bed',
      sourceUrl: 'https://media.test/weather-bed.mp3',
      enabled: true,
      audioClip: null,
      backgroundAudio: { defaultVolume: 0.65 },
    };
    const prisma = {
      scene: {
        findUnique: jest.fn().mockResolvedValue({
          metadata: null,
          externalSourceId: null,
          layout: { componentType: 'chyron' },
        }),
      },
      programState: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          programId: 'tv-1',
          activeSceneId: 7,
          scenes: [
            {
              sceneId: 7,
              scene: {
                ...scene,
                metadata: JSON.stringify({
                  sceneInstant: { assetId: backgroundAsset.id },
                }),
              },
            },
          ],
        }),
      },
      mediaAsset: { findFirst: jest.fn().mockResolvedValue(backgroundAsset) },
    };
    const service = new ProgramService(
      prisma as never,
      {} as never,
      {} as never,
    );

    await expect(
      service.takeProgramSceneInstant(7, 'tv-1'),
    ).resolves.toMatchObject({
      sceneId: 7,
      instantId: null,
      mediaAssetId: backgroundAsset.id,
      isPlaying: true,
      instant: {
        id: null,
        assetId: backgroundAsset.id,
        name: 'Weather bed',
        audioUrl: 'https://media.test/weather-bed.mp3',
        volume: 0.65,
      },
    });
    expect(prisma.mediaAsset.findFirst).toHaveBeenCalledWith({
      where: {
        id: backgroundAsset.id,
        enabled: true,
        backgroundAudio: { isNot: null },
      },
      include: { backgroundAudio: true, audioClip: true },
    });
  });

  it('keeps legacy instant-backed scene backgrounds playable', async () => {
    const prisma = {
      scene: {
        findUnique: jest.fn().mockResolvedValue({
          metadata: null,
          externalSourceId: null,
          layout: { componentType: 'chyron' },
        }),
      },
      programState: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          programId: 'tv-1',
          activeSceneId: 7,
          scenes: [
            {
              sceneId: 7,
              scene: {
                ...scene,
                metadata: JSON.stringify({ sceneInstant: { instantId: 12 } }),
              },
            },
          ],
        }),
      },
      instant: {
        findUnique: jest.fn().mockResolvedValue({
          id: 12,
          assetId: 'audio-clip:12',
          name: 'Legacy bed',
          audioUrl: 'https://media.test/legacy-bed.mp3',
          volume: 0.75,
          enabled: true,
        }),
      },
    };
    const service = new ProgramService(
      prisma as never,
      {} as never,
      {} as never,
    );

    await expect(
      service.takeProgramSceneInstant(7, 'tv-1'),
    ).resolves.toMatchObject({
      instantId: 12,
      mediaAssetId: 'audio-clip:12',
      instant: { id: 12, assetId: 'audio-clip:12', name: 'Legacy bed' },
    });
  });

  it('hydrates every SSE subscriber before delivering queued live updates', async () => {
    const { service } = buildService({
      id: 1,
      programId: 'modoitaliano',
      activeSceneId: scene.id,
      stagedSceneId: null,
      fadeToBlack: false,
    });
    let resolveState: ((state: Record<string, unknown>) => void) | undefined;
    const statePromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveState = resolve;
    });
    jest
      .spyOn(service, 'getState')
      .mockImplementation(() => statePromise as never);

    const first: Array<Record<string, unknown>> = [];
    const second: Array<Record<string, unknown>> = [];
    const firstSubscription = service
      .getEventStream('modoitaliano')
      .subscribe((event) => first.push(JSON.parse(event.data)));
    const secondSubscription = service
      .getEventStream('modoitaliano')
      .subscribe((event) => second.push(JSON.parse(event.data)));

    service.broadcastUpdate('modoitaliano', {
      type: 'scene_change',
      programId: 'modoitaliano',
      state: { activeSceneId: 8 },
    });
    expect(first).toEqual([]);
    expect(second).toEqual([]);

    resolveState?.({
      programId: 'modoitaliano',
      activeSceneId: scene.id,
      version: 0,
    });
    await new Promise((resolve) => setImmediate(resolve));

    for (const events of [first, second]) {
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        type: 'program_state_snapshot',
        programId: 'modoitaliano',
        state: { activeSceneId: scene.id },
        version: 0,
      });
      expect(events[1]).toMatchObject({
        type: 'scene_change',
        programId: 'modoitaliano',
        version: 1,
      });
    }

    firstSubscription.unsubscribe();
    secondSubscription.unsubscribe();
  });

  it('projects registered template snapshots and forwards only declared signals', async () => {
    const { service } = buildService({
      id: 1,
      programId: 'fifthbell',
      activeSceneId: scene.id,
      stagedSceneId: null,
      fadeToBlack: false,
    });
    const templateManifest = {
      kind: 'alcantara.program-template',
      contractVersion: 1,
      id: 'fifthbell.live-program',
      name: 'Fifthbell Live Program',
      package: '@fifthbell/brokaw',
      bundleVersion: '0.1.65',
      schemaVersion: 1,
      entrypoint: 'index.html',
      entrypointUrl:
        'https://cdn.fifthbell.com/html/program-releases/0.1.65/index.html',
      capabilities: ['scene.configuration'],
      control: {
        protocol: 'alcantara.program.v1',
        transport: 'server-sent-events',
        snapshotPath: 'state',
        eventsPath: 'events',
        runtimeParameters: {
          programId: 'programId',
          apiBaseUrl: 'apiBaseUrl',
        },
        signals: ['program_state_snapshot', 'scene_change'],
      },
    };
    jest.spyOn(service, 'getState').mockResolvedValue({
      id: 1,
      programId: 'fifthbell',
      activeSceneId: scene.id,
      activeScene: scene,
      stagedSceneId: null,
      stagedScene: null,
      fadeToBlack: false,
      updatedAt: '2026-09-08T18:00:00.000Z',
      version: 0,
      templateManifest,
      operatorQueue: [{ secret: true }],
    } as never);

    const events: Array<Record<string, unknown>> = [];
    const subscription = service
      .getEventStream('fifthbell')
      .subscribe((event) => events.push(JSON.parse(event.data)));
    await new Promise((resolve) => setImmediate(resolve));

    service.broadcastUpdate('fifthbell', {
      type: 'operator_snapshot',
      secret: true,
    });
    service.broadcastUpdate('fifthbell', {
      type: 'scene_change',
      programId: 'fifthbell',
      state: {
        id: 1,
        programId: 'fifthbell',
        activeSceneId: scene.id,
        activeScene: scene,
        stagedSceneId: null,
        stagedScene: null,
        fadeToBlack: false,
        updatedAt: '2026-09-08T18:01:00.000Z',
        secret: true,
      },
      secret: true,
    });

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'program_state_snapshot',
      schemaVersion: 1,
      state: { programId: 'fifthbell', activeSceneId: scene.id },
    });
    expect(events[0].state).not.toHaveProperty('operatorQueue');
    expect(events[1]).toMatchObject({
      type: 'scene_change',
      schemaVersion: 1,
      state: { programId: 'fifthbell', activeSceneId: scene.id },
    });
    expect(events[1]).not.toHaveProperty('secret');
    expect(events[1].state).not.toHaveProperty('secret');

    subscription.unsubscribe();
  });
});

describe('ProgramService timed-block audio cuts', () => {
  const sequence = {
    mode: 'shuffle',
    loop: true,
    activeItemId: 'filler',
    items: [
      {
        id: 'filler',
        kind: 'preset',
        title: 'Filler',
        audioUrl: 'https://example.test/filler.mp3',
      },
    ],
  };
  function setup() {
    const prisma = {
      scene: {
        findUnique: jest.fn().mockResolvedValue({
          metadata: null,
          externalSourceId: null,
          layout: { componentType: 'chyron' },
        }),
      },
      programState: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ songSequence: sequence, audioMixer: null }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const engine = {
      handleStopSong: jest.fn(),
      handleSequenceUpdated: jest.fn(),
    };
    const service = new ProgramService(
      prisma as never,
      {} as never,
      engine as never,
    );
    jest
      .spyOn(service as any, 'forwardStopSongToRadio')
      .mockResolvedValue(undefined);
    return { service, prisma, engine };
  }
  it('cuts physical audio without clearing the persisted filler cursor or mode', async () => {
    const { service, prisma, engine } = setup();
    await service.stopProgramSongForTimedBlock('radio-1');
    expect(prisma.programState.update).not.toHaveBeenCalled();
    expect(engine.handleSequenceUpdated).not.toHaveBeenCalled();
    expect(engine.handleStopSong).toHaveBeenCalledWith('radio-1', {
      keepSequence: true,
    });
  });
  it("names a fixed start's cut as the song's end reason (the airing walk)", async () => {
    const { service, engine } = setup();
    await service.stopProgramSongForTimedBlock('radio-1', 'fixed_start');
    expect(engine.handleStopSong).toHaveBeenCalledWith('radio-1', {
      keepSequence: true,
      endReason: 'fixed_start',
    });
  });
  it('keeps the rotation mode on a stop the flight drives, cueing the engine past the song (#173)', async () => {
    const { service, prisma, engine } = setup();
    await service.takeProgramSongOffAir('radio-1', { flightDriven: true });
    expect(prisma.programState.update).not.toHaveBeenCalled();
    expect(engine.handleSequenceUpdated).not.toHaveBeenCalled();
    expect(engine.handleStopSong).toHaveBeenCalledWith('radio-1', {
      keepMode: true,
    });
  });
  it('makes an explicit operator stop persist Manual so idle snapshots cannot restart playback', async () => {
    const { service, prisma, engine } = setup();
    await service.takeProgramSongOffAir('radio-1');
    expect(prisma.programState.update).toHaveBeenCalledWith({
      where: { programId: 'radio-1' },
      data: {
        songSequence: { ...sequence, mode: 'manual', activeItemId: null },
      },
    });
    expect(engine.handleSequenceUpdated).toHaveBeenCalledWith(
      'radio-1',
      expect.objectContaining({ mode: 'manual', activeItemId: null }),
    );
  });
});
