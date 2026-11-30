import { ConflictException } from '@nestjs/common';
import { heldRouteOf, releaseHeldRoute } from '../routes/held-route';
import { ProgramService } from './program.service';

type Scenes = Record<number, string | null>;

/** The private step of a TAKE that records, on a built-in guest scene, what was on air before it. */
function harness(scenes: Scenes) {
  const update = jest.fn(({ where, data }) => {
    scenes[where.id as number] = data.metadata as string;
    return Promise.resolve();
  });
  const library = {
    scene: {
      findUnique: jest.fn(({ where }) =>
        Promise.resolve(
          (where.id as number) in scenes
            ? { metadata: scenes[where.id as number] }
            : null,
        ),
      ),
      update,
    },
  };
  const service = Object.create(ProgramService.prototype) as {
    programLibraryClient: () => Promise<unknown>;
    rememberSceneBeforeGuest: (
      sceneId: number,
      activeSceneId: number | null,
      programId: string,
    ) => Promise<void>;
  };
  service.programLibraryClient = () => Promise.resolve(library);
  const returnOf = (id: number) =>
    JSON.parse(scenes[id]!).builtInGuest.previousSceneId as number | null;
  return { service, update, returnOf, scenes };
}

const built = (programId = 'main', previousSceneId: number | null = null) =>
  JSON.stringify({
    keep: 1,
    builtInGuest: { programId, slot: 1, previousSceneId },
  });

describe('what a built-in guest scene returns to', () => {
  it('is what was on air at the TAKE, whoever took it', async () => {
    const h = harness({ 1: '{}', 2: '{', 9: built('main', 1) });
    await h.service.rememberSceneBeforeGuest(9, 2, 'main');
    expect(h.returnOf(9)).toBe(2);
    await h.service.rememberSceneBeforeGuest(9, null, 'main');
    expect(h.returnOf(9)).toBeNull();
    expect(JSON.parse(h.scenes[9]!).keep).toBe(1);
  });

  it("is the first guest's when one guest replaces another", async () => {
    const h = harness({ 8: built('main', 1), 9: built(), 7: built('main') });
    await h.service.rememberSceneBeforeGuest(9, 8, 'main');
    expect(h.returnOf(9)).toBe(1);
    h.scenes[7] = JSON.stringify({ builtInGuest: { programId: 'main' } });
    await h.service.rememberSceneBeforeGuest(9, 7, 'main');
    expect(h.returnOf(9)).toBeNull();
  });

  it('writes nothing for any other scene', async () => {
    const h = harness({ 1: null, 2: '[1]', 3: built('other') });
    for (const id of [1, 2, 3, 4])
      await h.service.rememberSceneBeforeGuest(id, 1, 'main');
    expect(h.update).not.toHaveBeenCalled();
  });
});

describe('a TAKE that names what it saw on air', () => {
  function service(activeSceneId: number | null, written = 1) {
    const prisma = {
      programState: {
        findUnique: jest.fn(() =>
          Promise.resolve({
            id: 5,
            type: 'tv',
            activeSceneId,
            fadeToBlack: false,
            scenes: [{ sceneId: 9 }],
          }),
        ),
        updateMany: jest.fn(() => Promise.resolve({ count: written })),
        update: jest.fn(),
      },
    };
    const target = Object.create(ProgramService.prototype) as ProgramService;
    Object.assign(target, {
      prisma,
      normalizeProgramId: (id: string) => id,
      assertSceneReadyForTake: () => Promise.resolve(),
      rememberSceneBeforeGuest: () => Promise.resolve(),
      heldRouteLeaving: () => Promise.resolve(null),
    });
    return { target, prisma };
  }

  it('is refused when Program changed since, on a scene and on going off air', async () => {
    const take = service(2, 0);
    await expect(
      take.target.activateScene(9, 'main', null, { activeSceneId: 1 }),
    ).rejects.toThrow(ConflictException);
    expect(take.prisma.programState.update).not.toHaveBeenCalled();

    const off = service(2, 0);
    await expect(
      off.target.takeProgramOffAir('main', { activeSceneId: 1 }),
    ).rejects.toThrow('Program changed');
    expect(off.prisma.programState.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5, activeSceneId: 1 } }),
    );
    expect(off.prisma.programState.update).not.toHaveBeenCalled();
  });
});

describe('a held guest route when its scene leaves Program', () => {
  const held = { programVideo: false, programAudio: false };
  const guestScene = {
    builtInGuest: { programId: 'main', slot: 2, route: held },
  };

  /** A route in memory, written with the same where clauses as the database. */
  function table(route: Record<string, boolean>) {
    const tx = {
      sourceRoute: {
        updateMany: jest.fn(({ where, data }) => {
          const matches = Object.entries(
            where as Record<string, unknown>,
          ).every(
            ([key, value]) =>
              ['programId', 'sourceKey'].includes(key) || route[key] === value,
          );
          if (matches) Object.assign(route, data);
          return Promise.resolve({ count: matches ? 1 : 0 });
        }),
      },
      programState: {
        update: jest.fn(() => Promise.resolve()),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
      },
    };
    return { tx, route };
  }

  const release = async (
    route: Record<string, boolean>,
    before = held,
  ): Promise<[boolean, Record<string, boolean>]> => {
    const t = table(route);
    const done = await releaseHeldRoute(
      t.tx as never,
      'main',
      'guest:2',
      before,
    );
    return [done, t.route];
  };

  it('is read only from a guest scene of this program that turned one on', () => {
    expect(heldRouteOf(guestScene, 'main')).toEqual({
      sourceKey: 'guest:2',
      held,
    });
    expect(heldRouteOf(guestScene, 'other')).toBeNull();
    expect(heldRouteOf({}, 'main')).toBeNull();
    for (const route of [null, { programVideo: false }])
      expect(
        heldRouteOf(
          { builtInGuest: { programId: 'main', slot: 2, route } },
          'main',
        ),
      ).toBeNull();
  });

  it('puts back what Put on air moved and keeps what an operator changed', async () => {
    const on = { programVideo: true, programAudio: true };
    await expect(release({ ...on, audioFollowsVideo: true })).resolves.toEqual([
      true,
      { programVideo: false, programAudio: false, audioFollowsVideo: true },
    ]);
    // Audio does not follow video: the operator's audio is theirs.
    await expect(release({ ...on, audioFollowsVideo: false })).resolves.toEqual(
      [
        true,
        { programVideo: false, programAudio: true, audioFollowsVideo: false },
      ],
    );
    // Already taken off Program by hand: nothing is written.
    await expect(
      release({
        programVideo: false,
        programAudio: true,
        audioFollowsVideo: true,
      }),
    ).resolves.toMatchObject([false, { programAudio: true }]);
    // Audio that was on before stays on.
    await expect(
      release(
        { ...on, audioFollowsVideo: true },
        { programVideo: false, programAudio: true },
      ),
    ).resolves.toMatchObject([true, { programAudio: true }]);
    await expect(
      release(
        { ...on, audioFollowsVideo: true },
        { programVideo: true, programAudio: true },
      ),
    ).resolves.toMatchObject([false, on]);
  });

  function programService(options: { tidyError?: unknown } = {}) {
    const t = table({
      programVideo: true,
      programAudio: false,
      audioFollowsVideo: false,
    });
    const library = {
      scene: {
        findUnique: jest.fn(() =>
          Promise.resolve({ metadata: JSON.stringify(guestScene) }),
        ),
        update: jest.fn(() =>
          'tidyError' in options
            ? Promise.resolve().then(() => {
                throw options.tidyError;
              })
            : Promise.resolve(),
        ),
      },
    };
    const prisma = {
      programState: {
        findUnique: jest.fn(() =>
          Promise.resolve({
            id: 5,
            type: 'tv',
            activeSceneId: 9,
            fadeToBlack: false,
            scenes: [{ sceneId: 1 }],
          }),
        ),
      },
      $transaction: jest.fn((run: (tx: unknown) => unknown) => run(t.tx)),
    };
    const target = Object.create(ProgramService.prototype) as ProgramService;
    const stop = new Error('after the write');
    Object.assign(target, {
      prisma,
      normalizeProgramId: (id: string) => id,
      assertSceneReadyForTake: () => Promise.resolve(),
      rememberSceneBeforeGuest: () => Promise.resolve(),
      programLibraryClient: () => Promise.resolve(library),
      // What follows the write is the ordinary TAKE, covered elsewhere.
      getProgramStateWithScenes: () => Promise.reject(stop),
    });
    const released = jest.fn(() => Promise.resolve());
    target.onRouteReleased(released);
    return { target, t, library, prisma, released, stop };
  }

  it('goes back in the same transaction as a strip TAKE and as going off air', async () => {
    for (const change of [
      (p: ProgramService) => p.activateScene(1, 'main'),
      (p: ProgramService) => p.takeProgramOffAir('main'),
    ]) {
      const h = programService();
      await expect(change(h.target)).rejects.toBe(h.stop);
      expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(h.t.route.programVideo).toBe(false);
      expect(h.released).toHaveBeenCalledWith('main', 'guest:2');
      expect(h.library.scene.update).toHaveBeenCalled();
    }
  });

  it('goes back when the scene on air is removed from the program or deleted', async () => {
    const removed = programService();
    Object.assign(removed.target, {
      programSceneInstantPlaybackByProgramId: new Map(),
    });
    removed.prisma.programState.findUnique.mockResolvedValue({
      id: 5,
      activeSceneId: 9,
      stagedSceneId: 9,
    } as never);
    Object.assign(removed.prisma, {
      programScene: { deleteMany: jest.fn(() => Promise.resolve()) },
    });
    await expect(removed.target.removeSceneFromProgram(9, 'main')).rejects.toBe(
      removed.stop,
    );
    expect(removed.t.route.programVideo).toBe(false);

    const deleted = programService();
    const updateMany = jest.fn(() => Promise.resolve({ count: 0 }));
    Object.assign(deleted.prisma.programState, { updateMany });
    Object.assign(deleted.target, {
      programSceneInstantPlaybackByProgramId: new Map(),
      getProgramIdsByActiveScene: () => Promise.resolve(['main']),
    });
    await expect(deleted.target.clearActiveScene(9)).resolves.toEqual(['main']);
    expect(deleted.t.route.programVideo).toBe(false);
    expect(updateMany).toHaveBeenCalled();
  });

  it('writes no route and no transaction when the scene holds none', async () => {
    const removed = programService();
    removed.library.scene.findUnique.mockResolvedValue({ metadata: '{}' });
    Object.assign(removed.target, {
      programSceneInstantPlaybackByProgramId: new Map(),
    });
    const update = jest.fn(() => Promise.resolve());
    removed.prisma.programState.findUnique.mockResolvedValue({
      id: 5,
      activeSceneId: 9,
      stagedSceneId: 9,
    } as never);
    Object.assign(removed.prisma, {
      programScene: { deleteMany: jest.fn(() => Promise.resolve()) },
    });
    Object.assign(removed.prisma.programState, { update });
    await expect(removed.target.removeSceneFromProgram(9, 'main')).rejects.toBe(
      removed.stop,
    );
    expect(update).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { activeSceneId: null, stagedSceneId: null },
    });
    expect(removed.prisma.$transaction).not.toHaveBeenCalled();
    expect(removed.t.route.programVideo).toBe(true);
    expect(removed.released).not.toHaveBeenCalled();

    const deleted = programService();
    deleted.library.scene.findUnique.mockResolvedValue({
      metadata: null,
    } as never);
    const updateMany = jest.fn(() => Promise.resolve({ count: 1 }));
    Object.assign(deleted.prisma.programState, { updateMany });
    Object.assign(deleted.target, {
      programSceneInstantPlaybackByProgramId: new Map(),
      getProgramIdsByActiveScene: () => Promise.resolve(['main']),
    });
    await expect(deleted.target.clearActiveScene(9)).resolves.toEqual(['main']);
    expect(deleted.prisma.$transaction).not.toHaveBeenCalled();
    expect(deleted.t.route.programVideo).toBe(true);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it('leaves a held route alone when only the staged scene is removed', async () => {
    const h = programService();
    Object.assign(h.target, {
      programSceneInstantPlaybackByProgramId: new Map(),
    });
    const update = jest.fn(() => Promise.resolve());
    h.prisma.programState.findUnique.mockResolvedValue({
      id: 5,
      activeSceneId: 1,
      stagedSceneId: 9,
    } as never);
    Object.assign(h.prisma, {
      programScene: { deleteMany: jest.fn(() => Promise.resolve()) },
    });
    Object.assign(h.prisma.programState, { update });
    await expect(h.target.removeSceneFromProgram(9, 'main')).rejects.toBe(
      h.stop,
    );
    expect(update).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { stagedSceneId: null },
    });
    expect(h.library.scene.findUnique).not.toHaveBeenCalled();
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
    expect(h.t.route.programVideo).toBe(true);
    expect(h.released).not.toHaveBeenCalled();
  });

  it('does not fail a change that is already made when the tidying fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    for (const [tidyError, named] of [
      [new TypeError('database'), '(TypeError)'],
      // Whatever is thrown, the warning names no more than its kind.
      ['database', '(unknown)'],
    ] as const) {
      warn.mockClear();
      const h = programService({ tidyError });
      await expect(h.target.takeProgramOffAir('main')).rejects.toBe(h.stop);
      expect(warn).toHaveBeenCalledWith(
        `Program main: announcing a released route failed ${named}`,
      );
    }
    warn.mockRestore();
  });
});
