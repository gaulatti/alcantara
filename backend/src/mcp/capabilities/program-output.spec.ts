import { ALCANTARA_PERMISSIONS } from '../../auth/permissions';
import { principalWith, specNamed } from './capabilities.testing';
import { ProgramOutputMcpTools } from './program-output';

// gaulatti/alcantara#908: on Program is decided by publicOutputSlots, the public output's own rule (cued live, the
// scene on air draws the slot, the slot's route and the studio mute; a missing or invalid slot number is slot 1).

const ctx = { principal: principalWith(ALCANTARA_PERMISSIONS.program.read) };
const prisma = {
  programState: { findUnique: jest.fn() },
  guestInvitation: { findMany: jest.fn() },
  sourceRoute: { findMany: jest.fn() },
};
const webrtc = { listParticipants: jest.fn() };
const tools = new ProgramOutputMcpTools(prisma as never, webrtc as never);
const read = specNamed(tools.specs(), 'program_get_output');

const guestScene = (webrtcGuest: object | undefined) => ({
  id: 83,
  name: 'Guest scene',
  metadata: JSON.stringify(
    webrtcGuest === undefined ? {} : { 'webrtc-guest': webrtcGuest },
  ),
  layout: { componentType: 'webrtc-guest, modoitaliano-giorgia-chyron' },
});
const state = (activeScene: unknown, fadeToBlack = false) => ({
  programId: 'main',
  type: 'tv',
  fadeToBlack,
  activeScene,
});
/** An invitation in a slot; live means cued live and admitted on the session they are on. */
const invitation = (
  id: string,
  slotNumber: number | null,
  cue: 'live' | 'standby' | 'wrap',
  sourceMuted = false,
) => ({
  id,
  displayName: `Guest ${id}`,
  slotNumber,
  sourceMuted,
  cue,
  admittedAt: new Date('2026-11-30T01:00:00Z'),
  activeSessionId: 's1',
  cueSessionId: 's1',
});
const inRoom = (invitationId: string, tracks: object[]) => ({
  invitationId,
  identity: `guest-${invitationId}`,
  connectionState: 'connected',
  tracks,
});
const camera = { source: 'camera', muted: false, width: 1280, height: 720 };
const mic = { source: 'microphone', muted: false };

function given(opts: {
  scene?: unknown;
  fade?: boolean;
  invitations?: object[];
  routes?: object[];
  room?: object[];
}) {
  prisma.programState.findUnique.mockResolvedValue(
    state(
      opts.scene === undefined ? guestScene({ slotNumber: 1 }) : opts.scene,
      opts.fade,
    ),
  );
  prisma.guestInvitation.findMany.mockResolvedValue(opts.invitations ?? []);
  prisma.sourceRoute.findMany.mockResolvedValue(opts.routes ?? []);
  webrtc.listParticipants.mockResolvedValue({ participants: opts.room ?? [] });
}

beforeEach(() => jest.resetAllMocks());

describe('program_get_output (#908)', () => {
  it('is a read on program.read', () => {
    expect(read.tier).toBe('R');
    expect(read.permission).toBe(ALCANTARA_PERMISSIONS.program.read);
  });

  it('renders a guest cued live in the scene slot, connected with live video', async () => {
    given({
      invitations: [invitation('a', 1, 'live')],
      room: [inRoom('a', [camera, mic])],
    });
    const result = await tools.output('main');
    expect(result.scene).toEqual({
      id: 83,
      name: 'Guest scene',
      components: ['webrtc-guest', 'modoitaliano-giorgia-chyron'],
      guestSlot: 1,
      guestSlots: [1],
    });
    expect(result.guests).toEqual([result.guest]);
    expect(result.onProgram).toEqual([
      { sourceKey: 'guest:1', video: true, audio: true },
    ]);
    expect(result.guest).toEqual({
      slot: 1,
      invitationId: 'a',
      name: 'Guest a',
      connectionState: 'connected',
      cueState: 'live',
      video: 'live',
      videoSize: '1280x720',
      audio: 'live',
      rendering: true,
      reason: null,
    });
  });

  it('does not render a guest who is not cued live (Sweep-4 #1)', async () => {
    for (const cue of ['standby', 'wrap'] as const) {
      given({
        invitations: [invitation('a', 1, cue)],
        room: [inRoom('a', [camera])],
      });
      const result = await tools.output('main');
      expect(result.onProgram).toEqual([]);
      expect(result.guest).toMatchObject({
        cueState: cue,
        rendering: false,
        reason: 'not_cued_live',
      });
    }
  });

  it('does not render a guest whose Program video route is held off (Sweep-4 #2)', async () => {
    given({
      invitations: [invitation('a', 1, 'live')],
      routes: [
        { sourceKey: 'guest:1', programVideo: false, programAudio: true },
      ],
      room: [inRoom('a', [camera, mic])],
    });
    const result = await tools.output('main');
    expect(result.onProgram).toEqual([
      { sourceKey: 'guest:1', video: false, audio: true },
    ]);
    expect(result.guest).toMatchObject({
      rendering: false,
      reason: 'route_held_off',
    });
  });

  it('never puts a guest on Program by a route alone (Sweep-4 #3)', async () => {
    given({
      scene: {
        ...guestScene(undefined),
        layout: { componentType: 'slideshow' },
      },
      invitations: [invitation('b', 3, 'live')],
      routes: [
        { sourceKey: 'guest:3', programVideo: true, programAudio: true },
      ],
      room: [inRoom('b', [camera])],
    });
    const result = await tools.output('main');
    expect(result.scene?.guestSlot).toBeNull();
    expect(result.onProgram).toEqual([]);
    expect(result.guest).toBeNull();
  });

  it('reads a missing or invalid slot number as slot 1, as the renderer does (Sweep-4 #4)', async () => {
    for (const props of [
      undefined,
      {},
      { slotNumber: '2' },
      { slotNumber: 9 },
    ]) {
      given({
        scene: guestScene(props),
        invitations: [invitation('a', 1, 'live'), invitation('c', 2, 'live')],
        room: [inRoom('a', [camera]), inRoom('c', [camera])],
      });
      const result = await tools.output('main');
      expect(result.scene?.guestSlot).toBe(1);
      expect(result.guest).toMatchObject({
        slot: 1,
        invitationId: 'a',
        rendering: true,
      });
    }
  });

  it('shows the studio mute in the audio allowed on Program', async () => {
    given({
      invitations: [invitation('a', 1, 'live', true)],
      room: [inRoom('a', [camera, mic])],
    });
    const result = await tools.output('main');
    expect(result.onProgram).toEqual([
      { sourceKey: 'guest:1', video: true, audio: false },
    ]);
    expect(result.guest?.rendering).toBe(true);
  });

  it('gives the first reason for no picture: fade, empty slot, offline, no live video', async () => {
    given({
      fade: true,
      invitations: [invitation('a', 1, 'live')],
      room: [inRoom('a', [camera])],
    });
    const faded = await tools.output('main');
    expect(faded.guest?.reason).toBe('fade_to_black');
    expect(faded.onProgram).toEqual([]);

    given({ invitations: [] });
    expect((await tools.output('main')).guest).toMatchObject({
      invitationId: null,
      connectionState: 'none',
      reason: 'no_guest_in_slot',
    });

    given({ invitations: [invitation('a', 1, 'live')], room: [] });
    expect((await tools.output('main')).guest).toMatchObject({
      connectionState: 'offline',
      reason: 'not_connected',
    });

    given({
      invitations: [invitation('a', 1, 'live')],
      room: [inRoom('a', [{ ...camera, muted: true }])],
    });
    expect((await tools.output('main')).guest).toMatchObject({
      video: 'muted',
      videoSize: null,
      reason: 'no_live_video',
    });
  });

  it('picks the guest cued live in a shared slot over one who is not', async () => {
    given({
      invitations: [
        invitation('old', 1, 'standby'),
        invitation('new', 1, 'live'),
      ],
      room: [inRoom('old', [camera]), inRoom('new', [camera])],
    });
    expect((await tools.output('main')).guest?.invitationId).toBe('new');
  });

  it('lists external sources by their own Program route', async () => {
    given({
      routes: [
        { sourceKey: 'external:cam', programVideo: true, programAudio: false },
        { sourceKey: 'external:off', programVideo: false, programAudio: false },
      ],
    });
    expect((await tools.output('main')).onProgram).toEqual([
      { sourceKey: 'external:cam', video: true, audio: false },
    ]);
  });

  it('says calls are unavailable when the calls server does not answer', async () => {
    given({ invitations: [invitation('a', 1, 'live')] });
    webrtc.listParticipants.mockRejectedValue(new Error('down'));
    const result = await tools.output('main');
    expect(result.calls).toBe('unavailable');
    expect(result.onProgram).toEqual([
      { sourceKey: 'guest:1', video: true, audio: true },
    ]);
    expect(result.guest).toMatchObject({
      connectionState: 'unknown',
      rendering: false,
      reason: 'not_connected',
    });
  });

  it('reports no scene with no guest', async () => {
    given({ scene: null });
    expect(await tools.output('main')).toMatchObject({
      scene: null,
      guest: null,
      onProgram: [],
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
    await expect(tools.output(42)).rejects.toThrow('programId is required');
  });

  it('leaves an invitation with no slot off Program', async () => {
    given({
      invitations: [invitation('n', null, 'live')],
      room: [inRoom('n', [camera])],
    });
    const result = await tools.output('main');
    expect(result.onProgram).toEqual([]);
    expect(result.guest).toMatchObject({
      invitationId: null,
      reason: 'no_guest_in_slot',
    });
  });

  it('keeps people-entered names under untrusted in the tool answer', async () => {
    given({
      invitations: [invitation('a', 1, 'live')],
      room: [inRoom('a', [camera])],
    });
    const outcome = await read.run({ program_id: 'main' }, ctx);
    const result = outcome.result as {
      scene: { name?: string; untrusted: { name: string } };
      guest: { name?: string; untrusted: { name: string }; rendering: boolean };
    };
    expect(result.scene.name).toBeUndefined();
    expect(result.scene.untrusted.name).toBe('Guest scene');
    expect(result.guest.untrusted.name).toBe('Guest a');
    expect(result.guest.rendering).toBe(true);
  });
});
