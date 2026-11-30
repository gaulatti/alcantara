import { ConflictException } from '@nestjs/common';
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
