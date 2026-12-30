import { ConflictException } from '@nestjs/common';
import {
  PICTURE_DELAY_MS,
  SETTLE_MS,
  SONG_GAP_MS,
  SimulcastService,
} from './simulcast.service';

const TV = 'station.tv';
const FM = 'station.fm';
const HOLD = 13_000;

const song = (playbackId: string, over = {}) => ({
  playbackId,
  songId: 7,
  audioUrl: `https://a/${playbackId}.mp3`,
  title: `T ${playbackId}`,
  artist: 'Mina',
  coverUrl: 'https://a/c.jpg',
  startedAt: -PICTURE_DELAY_MS,
  heard: true,
  ...over,
});

const cue = (step: string, body: object) => ({
  id: `use.${step}`,
  recipeUse: { step },
  ...body,
});
const ITEMS = [
  cue('bumperPoint', { kind: 'sceneUpdate', sceneId: 92 }),
  cue('bumper', { kind: 'scene', sceneId: 92 }),
  cue('hold', { kind: 'wait', durationMs: HOLD }),
  cue('song', { kind: 'playSong', songId: 7 }),
  cue('slideshowPoint', { kind: 'sceneUpdate', sceneId: 91 }),
  cue('slideshow', { kind: 'scene', sceneId: 91 }),
  cue('songEnd', { kind: 'waitForSongEnd' }),
];

function setup(rows: object[] = []) {
  let onAir: ReturnType<typeof song> | null = null;
  let scene: number | null = 65;
  let startCheck: (programId: string) => void | Promise<void> = () => undefined;
  const ran: string[] = [];
  const prisma = {
    programSimulcast: {
      findMany: jest.fn().mockResolvedValue(rows),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn(),
      updateMany: jest.fn(),
    },
    programState: {
      findMany: jest.fn().mockResolvedValue([
        { id: 1, programId: TV, type: 'tv' },
        { id: 2, programId: FM, type: 'radio' },
      ]),
      findUnique: jest.fn(() => Promise.resolve({ activeSceneId: scene })),
    },
    rundownRecipe: {
      findFirst: jest.fn().mockResolvedValue({ id: 9 }),
      findUnique: jest.fn().mockResolvedValue({
        bumperSceneId: 92,
        slideshowSceneId: 91,
        returnSceneId: 65,
        transitionId: 'cut',
      }),
    },
    flightSequence: { findFirst: jest.fn().mockResolvedValue(null) },
    programScene: {
      findFirst: jest.fn(({ where }) => Promise.resolve({ sceneId: where.sceneId })),
    },
  };
  let nextSongId: number | null = null;
  let version = 0;
  const engine = {
    getOnAirView: jest.fn(() => ({ nextSongId })),
    getSongOnAir: jest.fn((id: string) => (id === FM ? onAir : null)),
  };
  const programs = {
    broadcastUpdate: jest.fn(),
    takeProgramSongOffAir: jest.fn(),
    prepareTake: jest.fn((_: string, sceneId: number) =>
      Promise.resolve({ sceneId, version }),
    ),
    isTakeCurrent: jest.fn(
      (take: { version: number }) => take.version === version,
    ),
    takePrepared: jest.fn((take: { sceneId: number }) => {
      ran.push(`ready.${take.sceneId}`);
      scene = take.sceneId;
      return Promise.resolve();
    }),
  };
  const findSong = jest.fn().mockResolvedValue(null);
  const flights = {
    refuseStartWhen: jest.fn((check) => (startCheck = check)),
    stop: jest.fn().mockResolvedValue({ ok: true }),
    runSceneCue: jest.fn((_: string, c: { id: string; sceneId: number }) => {
      ran.push(c.id);
      if ((c as { kind?: string }).kind === 'scene') scene = c.sceneId;
      return Promise.resolve();
    }),
    programSongDb: jest
      .fn()
      .mockResolvedValue({ song: { findFirst: findSong } }),
  };
  const recipes = { expand: jest.fn().mockResolvedValue({ items: ITEMS }) };
  const monitor = { issue: jest.fn().mockResolvedValue({ streamPath: '/x' }) };
  const service = new SimulcastService(
    prisma as never,
    engine as never,
    programs as never,
    flights as never,
    recipes as never,
    monitor as never,
  );
  return {
    service,
    prisma,
    programs,
    flights,
    recipes,
    monitor,
    findSong,
    ran,
    play: (value: ReturnType<typeof song> | null) => (onAir = value),
    announce: (id: number | null) => (nextSongId = id),
    change: () => (version += 1),
    /** A tick, and the picture it started making ready. */
    settle: async (now: number) => {
      await service.tick(now);
      await new Promise((resolve) => setImmediate(resolve));
    },
    take: (id: number) => (scene = id),
    scene: () => scene,
    startCheck: (id: string) => startCheck(id),
    on: () =>
      service.put(TV, { enabled: true, radioProgramId: FM, recipeId: 9 }),
  };
}

describe('SimulcastService', () => {
  it('cues the bumper when the radio starts a song, then the slideshow after the hold, and never the song', async () => {
    const t = setup();
    await t.on();
    t.play(song('a'));
    await t.service.tick(0);
    expect(t.ran).toEqual(['use.bumperPoint', 'use.bumper']);
    expect(t.recipes.expand).toHaveBeenCalledWith(TV, 9, {
      params: { songId: 7 },
    });
    await t.settle(HOLD - 1);
    expect(t.scene()).toBe(92);
    await t.service.tick(HOLD);
    await t.service.tick(HOLD + 1000);
    expect(t.ran.slice(2)).toEqual(['use.slideshowPoint', 'ready.91']);
    expect(await t.service.live(TV)).toEqual({
      radioProgramId: FM,
      track: { title: 'T a', artist: 'Mina', coverUrl: 'https://a/c.jpg' },
    });
  });

  it('goes to the next song at once, dropping a slideshow still to come', async () => {
    const t = setup();
    await t.on();
    t.play(song('a'));
    await t.service.tick(0);
    t.play(song('b'));
    await t.service.tick(2000);
    await t.settle(HOLD);
    expect(t.scene()).toBe(92);
    expect(t.ran.slice(2, 4)).toEqual(['use.bumperPoint', 'use.bumper']);
    await t.service.tick(HOLD + 2000);
    expect(t.scene()).toBe(91);
  });

  it('waits for a song Palazzo has not confirmed', async () => {
    const t = setup();
    await t.on();
    t.play(song('a', { heard: false }));
    await t.service.tick(0);
    expect(t.ran).toEqual([]);
  });

  it('changes the title and the picture when the song is heard on the page, not when the radio starts it', async () => {
    const t = setup();
    await t.on();
    t.play(song('a', { startedAt: 1000 }));
    await t.service.tick(1000 + PICTURE_DELAY_MS - 1);
    expect(t.ran).toEqual([]);
    expect((await t.service.live(TV)).track).toBeNull();
    await t.service.tick(1000 + PICTURE_DELAY_MS);
    expect(t.scene()).toBe(92);
    expect((await t.service.live(TV)).track?.title).toBe('T a');
  });

  it('keeps the picture over a short gap and takes the return scene after a long one', async () => {
    const t = setup();
    await t.on();
    t.play(song('a'));
    await t.service.tick(0);
    await t.service.tick(HOLD);
    t.play(null);
    await t.service.tick(HOLD + 1000);
    expect(t.scene()).toBe(91);
    await t.service.tick(HOLD + 1000 + SONG_GAP_MS);
    expect(t.scene()).toBe(65);
    expect((await t.service.live(TV)).track).toBeNull();
  });

  it('leaves a scene an operator took', async () => {
    const t = setup();
    await t.on();
    t.play(song('a'));
    await t.service.tick(0);
    await t.service.tick(HOLD);
    t.take(35);
    t.play(null);
    await t.service.tick(20_000);
    await t.service.tick(20_000 + SONG_GAP_MS);
    expect(t.scene()).toBe(35);
  });

  it('names a song it does not know by its file, else by its artist', async () => {
    const t = setup();
    await t.on();
    t.play(song('a', { songId: null }));
    await t.service.tick(0);
    expect(t.recipes.expand).toHaveBeenLastCalledWith(TV, 9, {
      params: { artist: 'Mina' },
    });
    t.findSong.mockResolvedValue({ id: 44 });
    t.play(song('b', { songId: null }));
    await t.service.tick(1000);
    expect(t.recipes.expand).toHaveBeenLastCalledWith(TV, 9, {
      params: { songId: 44 },
    });
  });

  it('survives a cue that fails and still reaches the slideshow', async () => {
    const t = setup();
    await t.on();
    t.flights.runSceneCue.mockRejectedValueOnce(new Error('not ready'));
    t.play(song('a'));
    await t.service.tick(0);
    await t.service.tick(HOLD);
    expect(t.scene()).toBe(91);
  });

  describe('making the next picture ready', () => {
    const LATER = HOLD + SETTLE_MS;
    /** Song a with its slideshow on, and song 8 announced. */
    const onSlideshow = async () => {
      const t = setup();
      await t.on();
      t.play(song('a'));
      await t.settle(0);
      await t.settle(HOLD);
      t.announce(8);
      t.ran.length = 0;
      return t;
    };

    it('takes the bumper of the announced song from memory, before anything is stored', async () => {
      const t = await onSlideshow();
      await t.settle(LATER);
      expect(t.recipes.expand).toHaveBeenLastCalledWith(TV, 9, {
        params: { songId: 8 },
      });
      expect(t.ran).toEqual(['use.bumperPoint']);
      expect(t.scene()).toBe(91);
      // The database answers nothing any more: the title and the picture change all the same.
      const never = new Promise<never>(() => undefined);
      t.recipes.expand.mockReturnValue(never);
      t.flights.runSceneCue.mockReturnValue(never);
      t.prisma.programSimulcast.updateMany.mockReturnValue(never);
      t.play(song('b', { songId: 8 }));
      void t.service.tick(60_000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(t.scene()).toBe(92);
      expect((await t.service.live(TV)).track?.title).toBe('T b');
    });

    it('leaves the bumper scene alone until the slideshow has settled', async () => {
      const t = await onSlideshow();
      await t.settle(LATER - 1);
      expect(t.ran).toEqual([]);
    });

    it('makes the slideshow ready during the bumper and takes it when the hold is over', async () => {
      const t = setup();
      await t.on();
      t.play(song('a'));
      await t.settle(0);
      await t.settle(SETTLE_MS);
      expect(t.ran.slice(2)).toEqual(['use.slideshowPoint']);
      expect(t.scene()).toBe(92);
      await t.settle(HOLD);
      expect(t.ran.slice(3)).toEqual(['ready.91']);
    });

    it('cues another song than the announced one in the usual way', async () => {
      const t = await onSlideshow();
      await t.settle(LATER);
      t.ran.length = 0;
      t.play(song('c', { songId: 9 }));
      await t.settle(60_000);
      expect(t.ran).toEqual(['use.bumperPoint', 'use.bumper']);
    });

    it('does not take a picture made ready before the program changed', async () => {
      const t = await onSlideshow();
      await t.settle(LATER);
      t.change();
      t.ran.length = 0;
      t.play(song('b', { songId: 8 }));
      await t.settle(LATER + 1000);
      expect(t.ran).toEqual(['use.bumperPoint', 'use.bumper']);
    });

    it('does not re-point a bumper scene that is on air', async () => {
      const t = await onSlideshow();
      t.take(92);
      await t.settle(LATER);
      expect(t.ran).toEqual([]);
    });

    it('tries again later when the picture could not be made ready', async () => {
      const t = await onSlideshow();
      t.programs.prepareTake.mockRejectedValueOnce(new Error('slow'));
      await t.settle(LATER);
      await t.settle(LATER + 5000);
      expect(t.ran).toHaveLength(1);
      await t.settle(LATER + 10_000);
      expect(t.ran).toHaveLength(2);
    });
  });

  describe('after a restart', () => {
    const row = {
      programId: TV,
      radioProgramId: FM,
      recipeId: 9,
      cuedPlaybackId: 'a',
    };
    let t: ReturnType<typeof setup>;
    beforeEach(async () => {
      jest.useFakeTimers({ now: 0 });
      t = setup([row]);
      await t.service.onApplicationBootstrap();
    });
    afterEach(() => {
      t.service.onModuleDestroy();
      jest.useRealTimers();
    });

    it('does not replay the bumper of the song still on', async () => {
      t.take(91);
      t.play(song('a'));
      await t.service.tick(0);
      await t.service.tick(HOLD);
      expect(t.ran).toEqual([]);
      expect((await t.service.live(TV)).track?.title).toBe('T a');
    });

    it('finishes a bumper it was on with the slideshow', async () => {
      t.take(92);
      t.play(song('a'));
      await t.service.tick(0);
      await t.service.tick(HOLD);
      expect(t.ran).toEqual(['use.slideshowPoint', 'use.slideshow']);
    });

    it('gives the radio time to read what plays before calling it silence', async () => {
      t.take(91);
      await t.service.tick(10_000);
      await t.service.tick(20_000);
      expect(t.scene()).toBe(91);
      await t.service.tick(25_000);
      expect(t.scene()).toBe(65);
    });

    it('turns the simulcast off when the rundown of that program starts, keeping its radio and recipe', async () => {
      await t.startCheck('other');
      expect((await t.service.live(TV)).radioProgramId).toBe(FM);
      await t.startCheck(TV);
      expect((await t.service.live(TV)).radioProgramId).toBeNull();
      expect(t.prisma.programSimulcast.upsert).toHaveBeenLastCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ enabled: false, radioProgramId: FM }),
        }),
      );
    });
  });

  it('turning it off gives the program back and takes the return scene', async () => {
    const t = setup();
    await t.on();
    t.play(song('a'));
    await t.service.tick(0);
    await t.service.put(TV, {
      enabled: false,
      radioProgramId: FM,
      recipeId: 9,
    });
    expect(t.scene()).toBe(65);
    expect(await t.service.live(TV)).toEqual({
      radioProgramId: null,
      track: null,
    });
    await expect(t.service.audio(TV)).rejects.toThrow(ConflictException);
  });

  it('turning it off goes back to the scene that was on Program before it was turned on', async () => {
    const t = setup();
    t.take(35);
    await t.on();
    t.play(song('a'));
    await t.service.tick(0);
    expect(t.scene()).not.toBe(35);
    await t.service.put(TV, {
      enabled: false,
      radioProgramId: FM,
      recipeId: 9,
    });
    expect(t.scene()).toBe(35);
  });

  it('turning it off leaves a scene the operator took meanwhile', async () => {
    const t = setup();
    t.take(35);
    await t.on();
    t.take(40);
    await t.service.put(TV, {
      enabled: false,
      radioProgramId: FM,
      recipeId: 9,
    });
    expect(t.scene()).toBe(40);
  });

  it('grants the audio of the attached radio, close to live', async () => {
    const t = setup();
    await t.on();
    await t.service.audio(TV);
    expect(t.monitor.issue).toHaveBeenCalledWith(FM, { skipBurst: true });
    await t.service.audio(TV, true);
    expect(t.monitor.issue).toHaveBeenLastCalledWith(FM, { skipBurst: false });
  });

  it('refuses what cannot be simulcast', async () => {
    const t = setup();
    const put = (over: object) =>
      t.service.put(TV, {
        enabled: true,
        radioProgramId: FM,
        recipeId: 9,
        ...over,
      });
    await expect(put({ enabled: 'yes' })).rejects.toThrow('enabled');
    await expect(put({ radioProgramId: '' })).rejects.toThrow('radio');
    await expect(put({ radioProgramId: TV })).rejects.toThrow('radio');
    await expect(put({ recipeId: 'x' })).rejects.toThrow('recipe');
    await expect(put({ recipeId: null })).rejects.toThrow('recipe');
    t.prisma.rundownRecipe.findFirst.mockResolvedValue(null);
    await expect(put({})).rejects.toThrow('recipe');
    await expect(
      t.service.put(FM, { enabled: true, radioProgramId: FM, recipeId: 9 }),
    ).rejects.toThrow('picture');
    await expect(
      t.service.put('gone', { enabled: true, radioProgramId: FM }),
    ).rejects.toThrow('not found');
    expect(t.prisma.programSimulcast.upsert).not.toHaveBeenCalled();
  });

  it('stops a rundown that is still running when the simulcast is turned on, instead of refusing', async () => {
    const t = setup();
    t.prisma.flightSequence.findFirst.mockResolvedValue({ name: 'Estrenos' });
    await t.service.put(TV, { enabled: true, radioProgramId: FM, recipeId: 9 });
    expect(t.flights.stop).toHaveBeenCalledWith(TV);
    expect(t.prisma.programSimulcast.upsert).toHaveBeenCalled();
    t.flights.stop.mockClear();
    t.prisma.flightSequence.findFirst.mockResolvedValue(null);
    await t.service.put(TV, { enabled: true, radioProgramId: FM, recipeId: 9 });
    expect(t.flights.stop).not.toHaveBeenCalled();
  });

  it('names the radio from the table on an instance that does not run the simulcasts', async () => {
    const t = setup();
    t.prisma.programSimulcast.findUnique.mockResolvedValue({
      enabled: true,
      radioProgramId: FM,
    });
    expect(await t.service.live(TV)).toEqual({
      radioProgramId: FM,
      track: null,
    });
    await t.service.audio(TV);
    expect(t.monitor.issue).toHaveBeenCalledWith(FM, { skipBurst: true });
  });

  it('reads as off when nothing is stored', async () => {
    expect(await setup().service.get(TV)).toEqual({
      enabled: false,
      radioProgramId: null,
      recipeId: null,
    });
  });
});
