import { ConflictException } from '@nestjs/common';
import { ProgramService } from './program.service';

// gaulatti/alcantara#900: a scene's TAKE is refused until the guest or external source it puts on Program is ready.
// Radio and graphics-only scenes have no such source and take exactly as before.

const UUID = '3f2b8c1e-0a4d-4e5f-9b6a-7c8d9e0f1a2b';

function service(gate?: unknown, scene?: unknown) {
  const prisma = {
    program: { findUnique: jest.fn(() => Promise.resolve({ teamId: null })) },
    scene: { findUnique: jest.fn(() => Promise.resolve(scene ?? null)) },
  };
  const metrics = { recordRoutesTakeGate: jest.fn() };
  const instance = new ProgramService(
    prisma as never,
    {} as never,
    {} as never,
    metrics as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    gate === undefined ? undefined : ({ get: () => gate } as never),
  );
  return { instance, prisma, metrics };
}

const scene = (
  componentType: string,
  metadata: unknown = null,
  externalSourceId: string | null = null,
) => ({
  metadata: metadata === null ? null : JSON.stringify(metadata),
  externalSourceId,
  layout: { componentType },
});

describe('scene TAKE sources (#900)', () => {
  it('a graphics-only or radio scene has no sources', () => {
    const { instance } = service();
    expect(instance.sceneTakeSources(scene('chyron,clock'))).toEqual([]);
  });

  it('a guest slot is its guest:<slot> source', () => {
    const { instance } = service();
    expect(
      instance.sceneTakeSources(
        scene('webrtc-guest', { 'webrtc-guest': { slotNumber: 3 } }),
      ),
    ).toEqual(['guest:3']);
  });

  it('guests shown together are each a source, so each must be ready', () => {
    const { instance } = service();
    expect(
      instance.sceneTakeSources(
        scene('webrtc-guest', {
          'webrtc-guest': { slotNumber: 2, slotNumbers: [2, 5, 1] },
        }),
      ),
    ).toEqual(['guest:2', 'guest:5', 'guest:1']);
  });

  it('an external source is its external:<id> source', () => {
    const { instance } = service();
    expect(instance.sceneTakeSources(scene('chyron', null, UUID))).toEqual([
      `external:${UUID}`,
    ]);
  });

  it('a guest slot with no valid slot is refused rather than ignored', () => {
    const { instance } = service();
    expect(() =>
      instance.sceneTakeSources(
        scene('webrtc-guest', { 'webrtc-guest': { slotNumber: 9 } }),
      ),
    ).toThrow(ConflictException);
    expect(() => instance.sceneTakeSources(scene('webrtc-guest', {}))).toThrow(
      ConflictException,
    );
  });
});

describe('activateScene readiness (#900)', () => {
  it('refuses a guest scene with 409, naming the check, and writes nothing', async () => {
    const gate = {
      check: jest.fn(() =>
        Promise.resolve([
          {
            sourceKey: 'guest:2',
            ready: false,
            reason: 'guest is not connected',
          },
        ]),
      ),
    };
    const { instance, metrics } = service(
      gate,
      scene('webrtc-guest', { 'webrtc-guest': { slotNumber: 2 } }),
    );
    const assert = (
      instance as never as {
        assertSceneReadyForTake: (id: number, p: string) => Promise<void>;
      }
    ).assertSceneReadyForTake;
    await expect(assert.call(instance, 2, 'show-1')).rejects.toMatchObject({
      response: {
        checks: [
          {
            sourceKey: 'guest:2',
            ready: false,
            reason: 'guest is not connected',
          },
        ],
      },
    });
    expect(gate.check).toHaveBeenCalledWith('show-1', ['guest:2'], {
      requireVideo: true,
    });
    expect(metrics.recordRoutesTakeGate).toHaveBeenCalledWith('not_ready');
  });

  it('a graphics-only scene never reaches the gate', async () => {
    const gate = { check: jest.fn() };
    const { instance } = service(gate, scene('chyron,clock'));
    const assert = (
      instance as never as {
        assertSceneReadyForTake: (id: number, p: string) => Promise<void>;
      }
    ).assertSceneReadyForTake;
    await assert.call(instance, 2, 'show-1');
    expect(gate.check).not.toHaveBeenCalled();
  });

  it('a ready source passes and records ready', async () => {
    const gate = {
      check: jest.fn(() =>
        Promise.resolve([{ sourceKey: 'guest:2', ready: true }]),
      ),
    };
    const { instance, metrics } = service(
      gate,
      scene('webrtc-guest', { 'webrtc-guest': { slotNumber: 2 } }),
    );
    const assert = (
      instance as never as {
        assertSceneReadyForTake: (id: number, p: string) => Promise<void>;
      }
    ).assertSceneReadyForTake;
    await assert.call(instance, 2, 'show-1');
    expect(metrics.recordRoutesTakeGate).toHaveBeenCalledWith('ready');
  });

  it('fails closed when a scene needs the gate and none is bound', async () => {
    const { instance } = service(
      undefined,
      scene('webrtc-guest', { 'webrtc-guest': { slotNumber: 2 } }),
    );
    const assert = (
      instance as never as {
        assertSceneReadyForTake: (id: number, p: string) => Promise<void>;
      }
    ).assertSceneReadyForTake;
    await expect(assert.call(instance, 2, 'show-1')).rejects.toThrow(
      'The TAKE gate is not bound',
    );
  });
});

describe('scene TAKE with bad or missing state (#900)', () => {
  const assertOf = (instance: ProgramService) =>
    (
      instance as never as {
        assertSceneReadyForTake: (id: number, p: string) => Promise<void>;
      }
    ).assertSceneReadyForTake.bind(instance);
  const guestScene = () =>
    scene('webrtc-guest', { 'webrtc-guest': { slotNumber: 2 } });

  it.each([null, '', 'not json', '[1,2]', '"text"', 'null', '7'])(
    'a guest scene whose metadata is %j has no slot and is refused',
    (metadata) => {
      const { instance } = service();
      expect(() =>
        instance.sceneTakeSources({
          metadata,
          externalSourceId: null,
          layout: { componentType: 'webrtc-guest' },
        }),
      ).toThrow(ConflictException);
    },
  );

  it('refuses a scene that does not exist, without asking the gate', async () => {
    const gate = { check: jest.fn() };
    const { instance } = service(gate);
    await expect(assertOf(instance)(2, 'show-1')).rejects.toThrow(
      'Scene not found',
    );
    expect(gate.check).not.toHaveBeenCalled();
  });

  it('records a source let through without a full check as unchecked', async () => {
    const gate = {
      check: jest.fn(() =>
        Promise.resolve([
          { sourceKey: 'guest:2', ready: true, reason: 'not checked' },
        ]),
      ),
    };
    const { instance, metrics } = service(gate, guestScene());
    await assertOf(instance)(2, 'show-1');
    expect(metrics.recordRoutesTakeGate).toHaveBeenCalledWith('unchecked');
  });

  it('fails closed when looking the gate up throws', async () => {
    const { instance } = service(undefined, guestScene());
    (instance as unknown as { moduleRef: unknown }).moduleRef = {
      get: () => {
        throw new Error('unknown provider');
      },
    };
    await expect(assertOf(instance)(2, 'show-1')).rejects.toThrow(
      'The TAKE gate is not bound',
    );
  });
});

describe('ProgramService decorator metadata', () => {
  afterEach(() => jest.resetModules());

  it('records Object for the module reference when its class is missing', () => {
    jest.isolateModules(() => {
      jest.doMock('@nestjs/core', () => ({
        ...jest.requireActual<object>('@nestjs/core'),
        ModuleRef: undefined,
      }));
      const { ProgramService: Isolated } =
        jest.requireActual<typeof import('./program.service')>(
          './program.service',
        );
      const types = Reflect.getMetadata(
        'design:paramtypes',
        Isolated,
      ) as unknown[];
      expect(types.at(-1)).toBe(Object);
    });
  });
});
