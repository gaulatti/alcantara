import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { ManagedMetricsService } from '../observability/managed-metrics.service';
import type { PrismaService } from '../prisma.service';
import type { ProgramService } from '../program/program.service';
import { GuestOnAirMcpTools } from '../mcp/capabilities/guest-on-air';
import { GuestOnAirController } from './guest-on-air.controller';
import { GuestOnAirService } from './guest-on-air.service';
import { RoutesService } from './routes.service';

interface Row {
  id: number;
  name: string;
  metadata: string | null;
  externalSourceId: null;
  layout: { componentType: string };
}

const row = (
  id: number,
  metadata: Record<string, unknown> | null = null,
  componentType = 'ticker',
): Row => ({
  id,
  name: `Scene ${id}`,
  metadata: metadata ? JSON.stringify(metadata) : null,
  externalSourceId: null,
  layout: { componentType },
});

const composedGuest = (id: number, slot: number) =>
  row(id, { 'webrtc-guest': { slotNumber: slot } }, 'webrtc-guest,ticker');

/** A program in memory: what is on air, what is assigned, and the layouts and scenes written. */
function harness(
  options: {
    type?: string;
    scenes?: Row[];
    active?: number | null;
    teamId?: number | null;
    missing?: boolean;
    participants?: unknown[];
  } = {},
) {
  const scenes = [...(options.scenes ?? [])];
  const layouts: Array<{ id: number; name: string; componentType: string }> =
    [];
  let active = options.active ?? null;
  let nextId = 100;
  const sceneApi = {
    update: jest.fn(({ where, data }) => {
      const updated = scenes.find((s) => s.id === where.id)!;
      Object.assign(updated, data);
      return Promise.resolve(updated);
    }),
    create: jest.fn(({ data }) => {
      const layout = layouts.find((l) => l.id === data.layoutId)!;
      const created = {
        id: ++nextId,
        name: data.name,
        metadata: data.metadata,
        externalSourceId: null,
        layout,
      };
      scenes.push(created);
      return Promise.resolve(created);
    }),
  };
  const layoutApi = {
    findFirst: jest.fn(({ where }) =>
      Promise.resolve(layouts.find((l) => l.name === where.name) ?? null),
    ),
    create: jest.fn(({ data }) => {
      const created = { id: ++nextId, ...data };
      layouts.push(created);
      return Promise.resolve(created);
    }),
  };
  const team = options.teamId ?? null;
  const prisma = {
    programState: {
      findUnique: jest.fn(() =>
        Promise.resolve(
          options.missing
            ? null
            : {
                type: options.type ?? 'tv',
                activeSceneId: active,
                activeScene: scenes.find((s) => s.id === active) ?? null,
                scenes: scenes.map((scene) => ({ scene })),
              },
        ),
      ),
    },
    program: {
      findUnique: jest.fn(() =>
        Promise.resolve(team === null ? null : { teamId: team }),
      ),
    },
    scene: sceneApi,
    layout: layoutApi,
    $extends: jest.fn(() => ({ scene: sceneApi, layout: layoutApi })),
  };
  const programs = {
    activateScene: jest.fn((id: number) => {
      const read = (sceneId: number | null) =>
        JSON.parse(
          scenes.find((scene) => scene.id === sceneId)?.metadata ?? '{}',
        ).builtInGuest;
      const next = read(id);
      if (next && id !== active) {
        const current = read(active);
        const target = scenes.find((scene) => scene.id === id)!;
        target.metadata = JSON.stringify({
          ...JSON.parse(target.metadata!),
          builtInGuest: {
            ...next,
            previousSceneId: current ? current.previousSceneId : active,
          },
        });
      }
      active = id;
      return Promise.resolve();
    }),
    takeProgramOffAir: jest.fn(() => {
      active = null;
      return Promise.resolve();
    }),
    addSceneToProgram: jest.fn(() => Promise.resolve()),
    onRouteReleased: jest.fn(),
    broadcastUpdate: jest.fn(),
  };
  const routes = {
    showPicture: jest.fn(() =>
      Promise.resolve<{
        programVideo: boolean;
        programAudio: boolean;
      } | null>(null),
    ),
    restoreProgram: jest.fn(() => Promise.resolve()),
    followVideoAudio: jest.fn(() => Promise.resolve()),
    announceRoute: jest.fn(() => Promise.resolve()),
  };
  const metrics = { recordGuestOnAir: jest.fn() };
  const gate = {
    check: jest.fn((_programId: string, keys: string[]) =>
      Promise.resolve(
        keys.map((sourceKey) => ({ sourceKey, ready: true }) as never),
      ),
    ),
  };
  const webrtc = {
    listParticipants: jest.fn(() =>
      Promise.resolve({ participants: options.participants ?? [] }),
    ),
  };
  const service = new GuestOnAirService(
    prisma as unknown as PrismaService,
    programs as unknown as ProgramService,
    routes as unknown as RoutesService,
    metrics as unknown as ManagedMetricsService,
    gate,
    webrtc as never,
  );
  return {
    service,
    webrtc,
    gate,
    programs,
    routes,
    metrics,
    scenes,
    layouts,
    sceneApi,
    layoutApi,
    active: () => active,
    setActive: (id: number | null) => (active = id),
  };
}

const on = { onAir: true };
const off = { onAir: false };

describe('a guest card: put on air and take off air', () => {
  it('builds a full-frame scene for the slot, takes it, and shows the picture', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    const state = await h.service.set('main', '2', on);

    // The guest goes into the scene on air: behind its graphics, in a layout made for that mix.
    expect(h.layouts).toEqual([
      expect.objectContaining({
        name: 'Guest full frame (built in)',
        componentType: 'webrtc-guest',
      }),
      expect.objectContaining({
        name: 'Guest with ticker (built in)',
        componentType: 'webrtc-guest,ticker',
      }),
    ]);
    expect(h.scenes[1]).toEqual(
      expect.objectContaining({ layoutId: h.layouts[1].id }),
    );
    const built = h.scenes[1];
    expect(JSON.parse(built.metadata!)).toEqual({
      'webrtc-guest': {
        slotNumber: 2,
        slotNumbers: [2],
        objectFit: 'cover',
        showStatus: false,
      },
      builtInGuest: {
        programId: 'main',
        slot: 2,
        previousSceneId: 1,
        route: null,
        addedRoutes: {},
      },
    });
    expect(h.programs.addSceneToProgram).toHaveBeenCalledWith(built.id, 'main');
    expect(h.programs.activateScene).toHaveBeenCalledWith(
      built.id,
      'main',
      null,
      { activeSceneId: 1 },
    );
    expect(h.routes.showPicture).toHaveBeenCalledWith('main', 'guest:2');
    expect(state).toEqual({
      programId: 'main',
      guests: [
        { slot: 2, builtIn: true, sceneId: built.id, sceneName: built.name },
      ],
      featured: null,
      screen: null,
    });
    expect(h.metrics.recordGuestOnAir).toHaveBeenCalledWith(
      'put_on',
      'success',
    );
  });

  it('takes them off again to the scene that was on before', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    await h.service.set('main', 1, on);
    const state = await h.service.set('main', 1, off);
    expect(h.active()).toBe(1);
    expect(state.guests).toEqual([]);
    expect(h.programs.takeProgramOffAir).not.toHaveBeenCalled();
  });

  it('goes off air when nothing was on before', async () => {
    const h = harness();
    await h.service.set('main', 1, on);
    await h.service.set('main', 1, off);
    expect(h.programs.takeProgramOffAir).toHaveBeenCalledWith('main', {
      activeSceneId: expect.any(Number),
    });
    expect(h.active()).toBeNull();
  });

  const notReady = () =>
    new ConflictException({ message: 'not ready', checks: [] });

  it('never cuts to black on a failure to go back', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    await h.service.set('main', 1, on);
    const guest = h.active();
    h.programs.activateScene.mockRejectedValueOnce(notReady());
    await expect(h.service.set('main', 1, off)).rejects.toThrow(
      '"Scene 1" is not ready',
    );
    for (const failure of [
      new ConflictException({ message: 'Program changed' }),
      new ConflictException('plain'),
      new Error('database'),
    ]) {
      h.programs.activateScene.mockRejectedValueOnce(failure);
      await expect(h.service.set('main', 1, off)).rejects.toBe(failure);
    }
    expect(h.programs.takeProgramOffAir).not.toHaveBeenCalled();
    expect(h.active()).toBe(guest);
  });

  it('leaves Program alone when the scene from before is gone', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    await h.service.set('main', 1, on);
    h.scenes.splice(0, 1);
    await expect(h.service.set('main', 1, off)).rejects.toThrow(
      'no longer on this program',
    );
    expect(h.programs.takeProgramOffAir).not.toHaveBeenCalled();
  });

  it('adds a second guest beside the first, and takes either off alone', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    await h.service.set('main', 1, on);
    const guestScene = h.active();
    const both = await h.service.set('main', 2, on);
    // The second guest joins the scene on air: no new scene, no TAKE, and the pages are told.
    expect(h.active()).toBe(guestScene);
    expect(h.programs.activateScene).toHaveBeenCalledTimes(1);
    expect(h.sceneApi.create).toHaveBeenCalledTimes(1);
    expect(both.guests.map((guest) => guest.slot)).toEqual([1, 2]);
    expect(h.gate.check).toHaveBeenCalledWith('main', ['guest:2'], {
      requireVideo: true,
    });
    expect(h.programs.broadcastUpdate).toHaveBeenLastCalledWith(
      'main',
      expect.objectContaining({ type: 'scene_update', programId: 'main' }),
    );
    // The first leaves; the second stays on, alone.
    const one = await h.service.set('main', 1, off);
    expect(h.active()).toBe(guestScene);
    expect(one.guests.map((guest) => guest.slot)).toEqual([2]);
    // The last one off returns to what was on before the first.
    await h.service.set('main', 2, off);
    expect(h.active()).toBe(1);
  });

  it('shows up to six guests together, in the order they were put on', async () => {
    const h = harness();
    for (const slot of [3, 1, 4, 2, 6, 5])
      await h.service.set('main', slot, on);
    const state = await h.service.get('main');
    expect(state.guests.map((guest) => guest.slot)).toEqual([3, 1, 4, 2, 6, 5]);
    expect(h.programs.activateScene).toHaveBeenCalledTimes(1);
  });

  it('does not add a guest who is not ready, and leaves Program as it was', async () => {
    const h = harness();
    await h.service.set('main', 1, on);
    h.gate.check.mockResolvedValueOnce([
      { sourceKey: 'guest:2', ready: false, reason: 'no video' } as never,
    ]);
    await expect(h.service.set('main', 2, on)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect((await h.service.get('main')).guests.map((g) => g.slot)).toEqual([
      1,
    ]);
    expect(h.routes.showPicture).toHaveBeenCalledTimes(1);
  });

  it('puts back the route it turned on for a guest who joined, when they leave', async () => {
    const h = harness();
    await h.service.set('main', 1, on);
    const held = { programVideo: false, programAudio: false };
    h.routes.showPicture.mockResolvedValueOnce(held);
    await h.service.set('main', 2, on);
    await h.service.set('main', 2, off);
    expect(h.routes.restoreProgram).toHaveBeenCalledWith(
      'main',
      'guest:2',
      held,
    );
    expect(h.routes.announceRoute).toHaveBeenCalledWith('main', 'guest:2');
  });

  it('features one guest at a time, and only moves the scene on air', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    for (const slot of [1, 2, 3]) await h.service.set('main', slot, on);
    const told = h.programs.broadcastUpdate.mock.calls.length;
    const first = await h.service.feature('main', '1', { featured: true });
    expect(first.featured).toBe(1);
    const moved = await h.service.feature('main', 3, { featured: true });
    expect(moved.featured).toBe(3);
    expect(moved.guests.map((guest) => guest.slot)).toEqual([1, 2, 3]);
    expect(h.programs.activateScene).toHaveBeenCalledTimes(1);
    expect(h.programs.broadcastUpdate).toHaveBeenCalledTimes(told + 2);
    // Turning off a guest who is not the featured one, or repeating a click, changes nothing.
    await h.service.feature('main', 1, { featured: false });
    await h.service.feature('main', 3, { featured: true });
    expect(h.programs.broadcastUpdate).toHaveBeenCalledTimes(told + 2);
    const equal = await h.service.feature('main', 3, { featured: false });
    expect(equal.featured).toBeNull();
  });

  it('keeps the featured guest as others come and go, and forgets them when they leave', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    await h.service.set('main', 1, on);
    await h.service.feature('main', 1, { featured: true });
    await h.service.set('main', 2, on);
    expect((await h.service.set('main', 3, on)).featured).toBe(1);
    expect((await h.service.set('main', 3, off)).featured).toBe(1);
    expect((await h.service.set('main', 1, off)).featured).toBeNull();
    expect((await h.service.set('main', 1, on)).featured).toBeNull();
    // A later call that reuses the scene starts with no one featured.
    await h.service.feature('main', 1, { featured: true });
    h.setActive(1);
    expect((await h.service.set('main', 1, on)).featured).toBeNull();
  });

  it('refuses to feature a guest who is not on, a composed scene, and malformed requests', async () => {
    const h = harness({ scenes: [row(1), composedGuest(5, 3)], active: 1 });
    await expect(
      h.service.feature('main', 1, { featured: true }),
    ).rejects.toThrow('not on Program');
    h.setActive(5);
    await expect(
      h.service.feature('main', 3, { featured: true }),
    ).rejects.toThrow('sets its own layout');
    await expect(
      h.service.feature('main', 7, { featured: true }),
    ).rejects.toThrow(BadRequestException);
    await expect(h.service.feature('main', 1, null)).rejects.toThrow(
      BadRequestException,
    );
    expect(h.programs.broadcastUpdate).not.toHaveBeenCalled();
  });

  const sharing = (slot: number, sid: string, extra: object = {}) => ({
    slotNumber: slot,
    connectionState: 'connected',
    screening: false,
    tracks: [
      { sid: `cam${slot}`, source: 'camera', muted: false },
      { sid, source: 'screen_share', muted: false },
    ],
    ...extra,
  });

  it('puts the share a guest has now on air beside the guests, silent unless asked', async () => {
    const participants = [sharing(1, 'TR_a'), sharing(2, 'TR_b')];
    const h = harness({ scenes: [row(1)], active: 1, participants });
    await h.service.set('main', 1, on);
    await h.service.set('main', 2, on);
    const told = h.programs.broadcastUpdate.mock.calls.length;
    const first = await h.service.setScreen('main', '1', { onAir: true });
    expect(first.screen).toEqual({ slot: 1, track: 'TR_a', sound: false });
    expect(first.guests.map((guest) => guest.slot)).toEqual([1, 2]);
    expect(h.programs.activateScene).toHaveBeenCalledTimes(1);
    expect(h.programs.broadcastUpdate).toHaveBeenCalledTimes(told + 1);
    // One at a time: a second replaces the first, and taking the first off then does nothing.
    const second = { slot: 2, track: 'TR_b', sound: true };
    await h.service.setScreen('main', 2, { onAir: true, sound: true });
    expect(
      (await h.service.setScreen('main', 1, { onAir: false })).screen,
    ).toEqual(second);
    // Another guest leaving keeps it; its own guest leaving ends it.
    expect((await h.service.set('main', 1, off)).screen).toEqual(second);
    await h.service.set('main', 1, on);
    expect((await h.service.set('main', 2, off)).screen).toBeNull();
    expect((await h.service.set('main', 2, on)).screen).toBeNull();
    await h.service.setScreen('main', 2, { onAir: true });
    const none = await h.service.setScreen('main', 2, { onAir: false });
    expect(none.screen).toBeNull();
    expect(none.guests).toHaveLength(2);
  });

  it('brings the guest on with their screen, and starts a later call without one', async () => {
    const h = harness({
      scenes: [row(1)],
      active: 1,
      participants: [sharing(4, 'TR_a')],
    });
    const state = await h.service.setScreen('main', 4, { onAir: true });
    expect(state.guests.map((guest) => guest.slot)).toEqual([4]);
    expect(state.screen).toEqual({ slot: 4, track: 'TR_a', sound: false });
    h.setActive(1);
    expect((await h.service.set('main', 4, on)).screen).toBeNull();
  });

  it('refuses a screen that is not there, a composed scene, and malformed requests', async () => {
    const participants = [
      sharing(1, 'TR_a', { screening: true }),
      sharing(2, 'TR_b', { connectionState: 'reconnecting' }),
      sharing(3, 'TR_c'),
      {
        ...sharing(4, 'x'),
        tracks: [{ sid: 'x', source: 'screen_share', muted: true }],
      },
    ];
    const h = harness({
      scenes: [row(1), composedGuest(5, 3)],
      active: 1,
      participants,
    });
    for (const slot of [1, 2, 4, 5])
      await expect(
        h.service.setScreen('main', slot, { onAir: true }),
      ).rejects.toThrow('not sharing');
    h.setActive(5);
    await expect(
      h.service.setScreen('main', 3, { onAir: true }),
    ).rejects.toThrow('sets its own layout');
    for (const body of [null, {}, { onAir: true, sound: 'yes' }])
      await expect(h.service.setScreen('main', 3, body)).rejects.toThrow(
        BadRequestException,
      );
    expect(h.programs.activateScene).not.toHaveBeenCalled();
    expect(h.programs.broadcastUpdate).not.toHaveBeenCalled();
  });

  it('puts a guest on alone again after they shared the picture', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    await h.service.set('main', 1, on);
    await h.service.set('main', 2, on);
    h.setActive(1);
    const state = await h.service.set('main', 1, on);
    expect(state.guests.map((guest) => guest.slot)).toEqual([1]);
    expect(h.sceneApi.create).toHaveBeenCalledTimes(1);
    expect(h.layoutApi.create).toHaveBeenCalledTimes(2);
  });

  it('shows the guest behind the graphics of a scene that has no picture of its own', async () => {
    const gc = row(
      1,
      { 'modoitaliano-giorgia-chyron': { show: true } },
      'modoitaliano-giorgia-clock,modoitaliano-giorgia-chyron',
    );
    const h = harness({ scenes: [gc], active: 1 });
    await h.service.set('main', 1, on);
    expect(h.layouts[1].componentType).toBe(
      'webrtc-guest,modoitaliano-giorgia-clock,modoitaliano-giorgia-chyron',
    );
    const metadata = JSON.parse(h.scenes[1].metadata!);
    expect(metadata['modoitaliano-giorgia-chyron']).toEqual({ show: true });
    expect(metadata['webrtc-guest'].slotNumbers).toEqual([1]);
    expect(metadata['webrtc-guest'].audioOnly).toBeUndefined();
    expect(metadata.builtInGuest.previousSceneId).toBe(1);
  });

  it('keeps the picture of a slideshow scene: its guests are heard, not seen', async () => {
    const slideshow = row(
      1,
      { slideshow: { a: 1 } },
      'modoitaliano-giorgia-clock,slideshow,modoitaliano-giorgia-chyron',
    );
    const h = harness({ scenes: [slideshow], active: 1 });
    await h.service.set('main', 1, on);
    expect(h.layouts[1].componentType).toBe(
      'webrtc-guest,modoitaliano-giorgia-clock,slideshow,modoitaliano-giorgia-chyron',
    );
    const metadata = JSON.parse(h.scenes[1].metadata!);
    expect(metadata.slideshow).toEqual({ a: 1 });
    expect(metadata['webrtc-guest']).toEqual(
      expect.objectContaining({ audioOnly: true, zIndex: -1 }),
    );
  });

  it('shows the guest again on a scene without a picture after a slideshow', async () => {
    const h = harness({
      scenes: [row(1, { slideshow: {} }, 'slideshow'), row(2)],
      active: 1,
    });
    await h.service.set('main', 1, on);
    h.setActive(2);
    await h.service.set('main', 1, on);
    const metadata = JSON.parse(h.scenes[2].metadata!);
    expect(metadata['webrtc-guest'].audioOnly).toBeUndefined();
    expect(metadata['webrtc-guest'].zIndex).toBeUndefined();
  });

  it('is the plain full-frame guest when nothing is on air', async () => {
    const h = harness();
    await h.service.set('main', 1, on);
    expect(h.layouts).toHaveLength(1);
    expect(h.scenes[0]).toEqual(
      expect.objectContaining({ layoutId: h.layouts[0].id }),
    );
  });

  it('does not take again a guest already on Program', async () => {
    const h = harness({ scenes: [composedGuest(5, 3)], active: 5 });
    const state = await h.service.set('main', 3, on);
    expect(h.programs.activateScene).not.toHaveBeenCalled();
    expect(h.routes.showPicture).toHaveBeenCalledWith('main', 'guest:3');
    expect(state.guests).toEqual([
      { slot: 3, builtIn: false, sceneId: 5, sceneName: 'Scene 5' },
    ]);
  });

  it('refuses to take down a composed scene, and says which', async () => {
    const h = harness({ scenes: [composedGuest(5, 3)], active: 5 });
    await expect(h.service.set('main', 3, off)).rejects.toThrow(
      'through the scene "Scene 5"',
    );
    expect(h.programs.takeProgramOffAir).not.toHaveBeenCalled();
    expect(h.metrics.recordGuestOnAir).toHaveBeenCalledWith(
      'take_off',
      'refused',
    );
  });

  it('says so, and changes nothing, when the guest is no longer on Program', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    await expect(h.service.set('main', 1, off)).rejects.toThrow(
      'no longer on Program',
    );
    expect(h.programs.takeProgramOffAir).not.toHaveBeenCalled();
    expect(h.programs.activateScene).not.toHaveBeenCalled();
  });

  it('passes on the TAKE gate refusal and leaves no route changed', async () => {
    const h = harness();
    h.programs.activateScene.mockRejectedValueOnce(
      new ConflictException('not ready'),
    );
    await expect(h.service.set('main', 1, on)).rejects.toThrow('not ready');
    expect(h.routes.restoreProgram).not.toHaveBeenCalled();
    expect(h.metrics.recordGuestOnAir).toHaveBeenCalledWith(
      'put_on',
      'refused',
    );
    h.programs.activateScene.mockRejectedValueOnce(new Error('database'));
    await expect(h.service.set('main', 1, on)).rejects.toThrow('database');
    expect(h.metrics.recordGuestOnAir).toHaveBeenCalledWith('put_on', 'failed');
  });

  it('reuses the layout when a concurrent first Put on air created it first', async () => {
    const h = harness({ active: null });
    h.layoutApi.create.mockImplementationOnce(({ data }) => {
      h.layouts.push({ id: 900, ...data });
      return Promise.reject(
        Object.assign(new Error('unique'), { code: 'P2002' }),
      );
    });
    await h.service.set('main', '1', { onAir: true });
    expect(h.sceneApi.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ layoutId: 900 }),
      }),
    );
    expect(h.programs.activateScene).toHaveBeenCalled();
  });

  it('passes on any other layout failure', async () => {
    const h = harness({ active: null });
    h.layoutApi.create.mockImplementationOnce(() =>
      Promise.reject(new Error('database down')),
    );
    await expect(h.service.set('main', '1', { onAir: true })).rejects.toThrow(
      'database down',
    );
    expect(h.programs.activateScene).not.toHaveBeenCalled();
  });

  it("builds in the program's team, under a layout name of its own", async () => {
    const h = harness({ teamId: 7 });
    await h.service.set('main', 1, on);
    expect(h.layouts[0].name).toBe('Guest full frame (built in, team 7)');
  });

  // The same rule as the pages that draw it: a guest scene with no usable slot shows slot 1.
  it('reads the slot as the output does', async () => {
    const broken = { ...row(9, null, 'webrtc-guest'), metadata: '{' };
    // Metadata that parses to no object is no built-in guest either.
    const notObjects = ['null', '7', '[1]'].map((metadata, index) => ({
      ...row(10 + index, null, 'webrtc-guest'),
      metadata,
    }));
    for (const scene of [broken, ...notObjects, composedGuest(7, 9)]) {
      const h = harness({ scenes: [scene], active: scene.id });
      await expect(h.service.get('main')).resolves.toMatchObject({
        guests: [{ slot: 1, builtIn: false }],
      });
    }
    const plain = harness({ scenes: [row(6)], active: 6 });
    await expect(plain.service.get('main')).resolves.toMatchObject({
      guests: [],
    });
    const odd = harness({
      scenes: [
        row(
          4,
          {
            'webrtc-guest': { slotNumber: 1 },
            builtInGuest: {
              programId: 'main',
              slot: 1,
              previousSceneId: 'x',
            },
          },
          'webrtc-guest',
        ),
      ],
      active: 4,
    });
    await odd.service.set('main', 1, off);
    expect(odd.programs.takeProgramOffAir).toHaveBeenCalled();
  });

  it('refuses radio, an unknown program, and malformed requests', async () => {
    await expect(
      harness({ type: 'radio' }).service.set('fm', 1, on),
    ).rejects.toThrow(BadRequestException);
    await expect(harness({ missing: true }).service.get('x')).rejects.toThrow(
      NotFoundException,
    );
    const h = harness();
    for (const [programId, slot, body] of [
      ['main', 0, on],
      ['main', 7, on],
      ['main', 'one', on],
      ['main', 1, {}],
      ['main', 1, null],
      [' ', 1, on],
      [undefined, 1, on],
    ] as const)
      await expect(h.service.set(programId, slot, body)).rejects.toThrow(
        BadRequestException,
      );
  });

  it('is served by the controller and the MCP tools', async () => {
    const h = harness();
    const controller = new GuestOnAirController(h.service);
    await controller.setGuestOnAir('main', '1', on);
    await expect(controller.getGuestOnAir('main')).resolves.toMatchObject({
      guests: [{ slot: 1 }],
    });
    const specs = new GuestOnAirMcpTools(h.service).specs() as any[];
    expect(specs.map((spec) => spec.name)).toEqual([
      'program_get_guest_on_air',
      'program_set_guest_on_air',
      'program_set_guest_featured',
      'program_set_guest_screen',
    ]);
    const args = { program_id: 'main', slot: 1, on_air: false };
    const ctx = {};
    const [read, write] = specs;
    await expect(read.run(args, ctx)).resolves.toBeDefined();
    await expect(write.confirmTarget(args, ctx)).resolves.toEqual({
      id: 'main/guest:1',
      name: 'guest 1 on main',
    });
    const off = await write.dryRun(args, ctx);
    expect(off.summary).toContain('Takes guest 1 off');
    // The plan names the scene it cuts as well as the route.
    expect(off.affects.map((item: { kind: string }) => item.kind)).toEqual([
      'source_route',
      'scene',
    ]);
    const onPlan = await write.dryRun({ ...args, on_air: true }, ctx);
    expect(onPlan.summary).toContain('Puts guest 1 on');
    expect(onPlan.affects[1]).toEqual({
      kind: 'scene',
      id: 'built-in:guest:1',
      name: 'full-frame guest 1',
    });
    // A slot that is not on Program has no scene to take off.
    expect(
      (await write.dryRun({ ...args, slot: 2 }, ctx)).affects,
    ).toHaveLength(1);
    expect(write.description).toContain('Program changed');
    await expect(write.run(args, ctx)).resolves.toMatchObject({
      audit: { target: 'main/guest:1' },
    });
  });
});

describe('a guest held off Program by a route', () => {
  const held = { programVideo: false, programAudio: false };

  const stored = (h: ReturnType<typeof harness>, id: number) =>
    JSON.parse(h.scenes.find((scene) => scene.id === id)!.metadata!)
      .builtInGuest.route as unknown;

  it('is remembered on the guest scene, and never overwritten with nothing', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    h.routes.showPicture.mockResolvedValueOnce(held);
    await h.service.set('main', 2, on);
    const guest = h.active()!;
    expect(stored(h, guest)).toEqual(held);
    // Already on Program, already shown: the stored route stays.
    await h.service.set('main', 2, on);
    expect(stored(h, guest)).toEqual(held);
    // A route held again while they are on is remembered anew.
    h.routes.showPicture.mockResolvedValueOnce({ ...held, programAudio: true });
    await h.service.set('main', 2, on);
    expect(stored(h, guest)).toEqual({ ...held, programAudio: true });
  });

  it('announces the routes a scene change puts back', async () => {
    const h = harness();
    h.service.onModuleInit();
    const listener = h.programs.onRouteReleased.mock.calls[0][0] as (
      programId: string,
      sourceKey: string,
    ) => Promise<void>;
    await listener('main', 'guest:1');
    expect(h.routes.announceRoute).toHaveBeenCalledWith('main', 'guest:1');
  });

  it('never reaches air hidden: a refused TAKE or a failed route changes nothing', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    h.routes.showPicture.mockRejectedValueOnce(new Error('database'));
    await expect(h.service.set('main', 1, on)).rejects.toThrow('database');
    expect(h.programs.activateScene).not.toHaveBeenCalled();

    h.routes.showPicture.mockResolvedValueOnce(held);
    h.programs.activateScene.mockRejectedValueOnce(new ConflictException());
    await expect(h.service.set('main', 1, on)).rejects.toThrow();
    expect(h.routes.restoreProgram).toHaveBeenCalledWith(
      'main',
      'guest:1',
      held,
    );
    h.programs.activateScene.mockRejectedValueOnce(new ConflictException());
    await expect(h.service.set('main', 1, on)).rejects.toThrow();
    expect(h.routes.restoreProgram).toHaveBeenCalledTimes(1);
  });
});

describe('audio that follows video', () => {
  const held = { programVideo: false, programAudio: false };

  it('reaches Program only after the TAKE succeeds', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    const order: string[] = [];
    h.routes.showPicture.mockImplementationOnce(() => {
      order.push('picture');
      return Promise.resolve(held);
    });
    h.programs.activateScene.mockImplementationOnce((id: number) => {
      order.push('take');
      h.setActive(id);
      return Promise.resolve();
    });
    h.routes.followVideoAudio.mockImplementationOnce(() => {
      order.push('audio');
      return Promise.resolve();
    });
    await h.service.set('main', 2, on);
    expect(order).toEqual(['picture', 'take', 'audio']);
  });

  it('never moves when the TAKE is refused', async () => {
    const h = harness({ scenes: [row(1)], active: 1 });
    h.routes.showPicture.mockResolvedValueOnce(held);
    h.programs.activateScene.mockRejectedValueOnce(new Error('refused'));
    await expect(h.service.set('main', 2, on)).rejects.toThrow('refused');
    expect(h.routes.followVideoAudio).not.toHaveBeenCalled();
    expect(h.routes.restoreProgram).toHaveBeenCalledWith(
      'main',
      'guest:2',
      held,
    );
  });
});

describe('showing a routed guest again', () => {
  const build = (route: Record<string, unknown> | null) => {
    const sourceRoute = {
      findUnique: jest.fn(() => Promise.resolve(route)),
      update: jest.fn(({ data }) =>
        Promise.resolve({
          ...route,
          ...data,
          sourceKey: 'guest:1',
          updatedAt: new Date(0),
        }),
      ),
      findMany: jest.fn(() => Promise.resolve([])),
      count: jest.fn(() => Promise.resolve(0)),
    };
    const prisma = {
      sourceRoute,
      programState: {
        update: jest.fn(() => Promise.resolve({})),
        findUnique: jest.fn(() => Promise.resolve({ routesVersion: 2 })),
      },
      guestInvitation: { findMany: jest.fn(() => Promise.resolve([])) },
      externalSourceProgram: { findMany: jest.fn(() => Promise.resolve([])) },
      $transaction: jest.fn((writes: Promise<unknown>[]) =>
        Promise.all(writes),
      ),
    };
    const programs = { broadcastUpdate: jest.fn() };
    const webrtc = {
      listParticipants: jest.fn(() => Promise.resolve({ participants: [] })),
      onAirChanged: jest.fn(),
    };
    const metrics = {
      recordRoutesChange: jest.fn(),
      setAudioBusSources: jest.fn(),
    };
    const service = new RoutesService(
      prisma as unknown as PrismaService,
      programs as unknown as ProgramService,
      webrtc as never,
      metrics as unknown as ManagedMetricsService,
      {} as never,
    );
    return { service, prisma, programs };
  };
  const hidden = {
    previewVideo: false,
    previewAudio: false,
    programVideo: false,
    programAudio: false,
    audioFollowsVideo: false,
  };

  it('turns only the picture on, and tells the streams', async () => {
    const h = build(hidden);
    await expect(h.service.showPicture('main', 'guest:1')).resolves.toEqual({
      programVideo: false,
      programAudio: false,
    });
    expect(h.prisma.sourceRoute.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { programVideo: true } }),
    );
    expect(h.programs.broadcastUpdate).toHaveBeenCalledWith(
      'main',
      expect.objectContaining({ type: 'routes_changed' }),
    );
  });

  it('announces a released route, when it still exists', async () => {
    const some = build({ ...hidden, updatedAt: new Date(0) });
    some.prisma.sourceRoute.findUnique.mockResolvedValue({
      ...hidden,
      sourceKey: 'guest:1',
      updatedAt: new Date(0),
    });
    await some.service.announceRoute('main', 'guest:1');
    expect(some.programs.broadcastUpdate).toHaveBeenCalledWith(
      'main',
      expect.objectContaining({ type: 'routes_changed' }),
    );
    const none = build(null);
    await none.service.announceRoute('main', 'guest:1');
    expect(none.programs.broadcastUpdate).not.toHaveBeenCalled();
  });

  it('puts back only what it turned on and nobody changed since', async () => {
    const before = { programVideo: false, programAudio: true };
    const restored = async (current: Record<string, unknown> | null) => {
      const h = build(current);
      await h.service.restoreProgram('main', 'guest:1', before);
      return h.prisma.sourceRoute.update.mock.calls[0]?.[0].data;
    };
    // Audio does not follow video: the operator's audio stays as it is.
    await expect(restored({ ...hidden, programVideo: true })).resolves.toEqual({
      programVideo: false,
    });
    // It follows, and still holds what was written: both go back.
    const following = {
      ...hidden,
      programVideo: true,
      programAudio: true,
      audioFollowsVideo: true,
    };
    await expect(restored(following)).resolves.toEqual(before);
    // The operator muted it since: left muted.
    await expect(
      restored({ ...following, programAudio: false }),
    ).resolves.toEqual({ programVideo: false });
    // The picture was already taken off, or there is no route: nothing is written.
    await expect(restored(hidden)).resolves.toBeUndefined();
    await expect(restored(null)).resolves.toBeUndefined();
  });

  it('moves audio that follows video only in followVideoAudio, after the TAKE', async () => {
    const afv = { ...hidden, audioFollowsVideo: true };
    const h = build(afv);
    await h.service.showPicture('main', 'guest:1');
    expect(h.prisma.sourceRoute.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { programVideo: true } }),
    );
    const shown = build({ ...afv, programVideo: true });
    await shown.service.followVideoAudio('main', 'guest:1');
    expect(shown.prisma.sourceRoute.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { programAudio: true } }),
    );
    for (const route of [
      null,
      { ...hidden, programVideo: true },
      { ...afv, programVideo: true, programAudio: true },
    ]) {
      const none = build(route);
      await none.service.followVideoAudio('main', 'guest:1');
      expect(none.prisma.sourceRoute.update).not.toHaveBeenCalled();
    }
  });

  it('writes nothing for a source that already shows', async () => {
    for (const route of [null, { ...hidden, programVideo: true }]) {
      const h = build(route);
      await h.service.showPicture('main', 'guest:1');
      expect(h.prisma.sourceRoute.update).not.toHaveBeenCalled();
    }
  });
});
