import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import { principalWith, specNamed } from './capabilities.testing';
import { ProgramOutputMcpTools } from './program-output';

// gaulatti/alcantara#908: a read-only join of the program state, the call room and the routes.

const ctx = { principal: principalWith(ALCANTARA_PERMISSIONS.program.read) };
const prisma = { programState: { findUnique: jest.fn() } };
const routes = { get: jest.fn() };
const webrtc = { listParticipants: jest.fn() };
const tools = new ProgramOutputMcpTools(
  prisma as never,
  routes as never,
  webrtc as never,
);
const read = specNamed(tools.specs(), 'program_get_output');

const guestScene = (slot: unknown) => ({
  id: 83,
  name: 'Guest scene',
  metadata: JSON.stringify({ 'webrtc-guest': { slotNumber: slot } }),
  layout: { componentType: 'webrtc-guest, modoitaliano-giorgia-chyron' },
});
const state = (activeScene: unknown, fadeToBlack = false) => ({
  programId: 'main',
  type: 'tv',
  fadeToBlack,
  activeScene,
});
const route = (programVideo: boolean, programAudio: boolean) => ({
  previewVideo: false,
  previewAudio: false,
  programVideo,
  programAudio,
  audioFollowsVideo: false,
});
const guest = (
  slotNumber: number,
  connectionState: string,
  tracks: object[],
) => ({
  invitationId: `inv-${slotNumber}-${connectionState}`,
  name: `Guest ${slotNumber}`,
  slotNumber,
  connectionState,
  tracks,
});
const camera = { source: 'camera', muted: false, width: 1280, height: 720 };
const mic = { source: 'microphone', muted: false };

beforeEach(() => {
  jest.resetAllMocks();
  routes.get.mockResolvedValue({ programId: 'main', version: 1, sources: [] });
  webrtc.listParticipants.mockResolvedValue({ participants: [] });
});

describe('program_get_output (#908)', () => {
  it('is a read on program.read', () => {
    expect(read.tier).toBe('R');
    expect(read.permission).toBe(ALCANTARA_PERMISSIONS.program.read);
  });

  it('shows the guest in the scene slot as rendering when connected with live video', async () => {
    prisma.programState.findUnique.mockResolvedValue(state(guestScene(1)));
    webrtc.listParticipants.mockResolvedValue({
      participants: [guest(1, 'connected', [camera, mic])],
    });
    const result = (await tools.output('main')) as any;
    expect(result.scene).toEqual({
      id: 83,
      name: 'Guest scene',
      components: ['webrtc-guest', 'modoitaliano-giorgia-chyron'],
    });
    expect(result.guestSlots).toEqual([
      {
        slot: 1,
        via: ['scene'],
        guest: {
          invitationId: 'inv-1-connected',
          name: 'Guest 1',
          connectionState: 'connected',
          video: 'live',
          videoSize: '1280x720',
          audio: 'live',
        },
        rendering: true,
      },
    ]);
    expect(result.calls).toBe('ok');
  });

  it('does not call a slot rendering when faded to black, video muted, the guest offline or the slot empty', async () => {
    prisma.programState.findUnique.mockResolvedValue(
      state(guestScene(1), true),
    );
    webrtc.listParticipants.mockResolvedValue({
      participants: [guest(1, 'connected', [camera])],
    });
    expect(((await tools.output('main')) as any).guestSlots[0].rendering).toBe(
      false,
    );

    prisma.programState.findUnique.mockResolvedValue(state(guestScene(1)));
    webrtc.listParticipants.mockResolvedValue({
      participants: [guest(1, 'connected', [{ ...camera, muted: true }])],
    });
    const muted = ((await tools.output('main')) as any).guestSlots[0];
    expect([muted.guest.video, muted.guest.videoSize, muted.rendering]).toEqual(
      ['muted', null, false],
    );

    webrtc.listParticipants.mockResolvedValue({
      participants: [guest(1, 'offline', [])],
    });
    const offline = ((await tools.output('main')) as any).guestSlots[0];
    expect([offline.guest.video, offline.rendering]).toEqual(['none', false]);

    webrtc.listParticipants.mockResolvedValue({ participants: [] });
    expect(((await tools.output('main')) as any).guestSlots[0]).toEqual({
      slot: 1,
      via: ['scene'],
      guest: null,
      rendering: false,
    });
  });

  it('prefers the connected guest of a slot over an older one', async () => {
    prisma.programState.findUnique.mockResolvedValue(state(guestScene(2)));
    webrtc.listParticipants.mockResolvedValue({
      participants: [guest(2, 'offline', []), guest(2, 'connected', [camera])],
    });
    const slot = ((await tools.output('main')) as any).guestSlots[0];
    expect(slot.guest.invitationId).toBe('inv-2-connected');
  });

  it('adds guest slots routed to Program, and lists every routed source', async () => {
    prisma.programState.findUnique.mockResolvedValue(state(guestScene(1)));
    routes.get.mockResolvedValue({
      programId: 'main',
      version: 3,
      sources: [
        { sourceKey: 'guest:1', online: 'connected', route: route(true, true) },
        {
          sourceKey: 'guest:3',
          online: 'connected',
          route: route(true, false),
        },
        {
          sourceKey: 'guest:4',
          online: 'connected',
          route: route(false, true),
        },
        { sourceKey: 'guest:5', online: 'offline', route: null },
        {
          sourceKey: 'external:cam',
          online: 'connected',
          route: route(true, false),
        },
      ],
    });
    const result = (await tools.output('main')) as any;
    expect(result.guestSlots.map((s: any) => [s.slot, s.via])).toEqual([
      [1, ['scene', 'route']],
      [3, ['route']],
    ]);
    expect(result.routedToProgram.map((s: any) => s.sourceKey)).toEqual([
      'guest:1',
      'guest:3',
      'guest:4',
      'external:cam',
    ]);
  });

  it('reports no scene, and a scene without a valid guest slot, with no guest slots', async () => {
    prisma.programState.findUnique.mockResolvedValue(state(null));
    expect(await tools.output('main')).toMatchObject({
      scene: null,
      guestSlots: [],
    });
    prisma.programState.findUnique.mockResolvedValue(state(guestScene(9)));
    expect(((await tools.output('main')) as any).guestSlots).toEqual([]);
  });

  it('says calls are unavailable when the calls server does not answer, and still reads the rest', async () => {
    prisma.programState.findUnique.mockResolvedValue(state(guestScene(1)));
    webrtc.listParticipants.mockRejectedValue(new Error('down'));
    const result = (await tools.output('main')) as any;
    expect(result.calls).toBe('unavailable');
    expect(result.guestSlots[0]).toMatchObject({
      slot: 1,
      guest: null,
      rendering: false,
    });
  });

  it('refuses a radio program, an unknown program and a blank id', async () => {
    prisma.programState.findUnique.mockResolvedValue({
      ...state(null),
      type: 'radio',
    });
    await expect(tools.output('fm')).rejects.toThrow('no picture');
    prisma.programState.findUnique.mockResolvedValue(null);
    await expect(tools.output('nope')).rejects.toThrow('Program not found');
    await expect(tools.output('  ')).rejects.toThrow('programId is required');
  });

  it('keeps people-entered names under untrusted in the tool answer', async () => {
    prisma.programState.findUnique.mockResolvedValue(state(guestScene(1)));
    webrtc.listParticipants.mockResolvedValue({
      participants: [guest(1, 'connected', [camera])],
    });
    const outcome = await read.run({ program_id: 'main' }, ctx);
    const result = outcome.result as any;
    expect(result.scene.name).toBeUndefined();
    expect(result.scene.untrusted.name).toBe('Guest scene');
    expect(result.guestSlots[0].guest.untrusted.name).toBe('Guest 1');
    expect(result.guestSlots[0].rendering).toBe(true);
  });
});
