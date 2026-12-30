import { ConfigService } from '@nestjs/config';
import { RoomServiceClient } from 'livekit-server-sdk';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { WebrtcService } from './webrtc.service';

// gaulatti/alcantara#875: the guest's own cue state, on the join and heartbeat responses. It is read from the invitation
// the server resolved from the guest's verified token, for that session only, and nothing else about the guest is sent.

const INVITATION = '11111111-1111-4111-8111-111111111111';
const SESSION = 'session-one';
const ADMITTED = new Date('2026-11-27T10:00:00Z');

function config() {
  return new ConfigService({
    LIVEKIT_WS_URL: 'wss://livekit.example',
    LIVEKIT_API_KEY: 'fictional-key',
    LIVEKIT_API_SECRET: 'fictional-api-secret-at-least-thirty-two-characters',
    WEBRTC_SESSION_SECRET: 'fictional-session-secret-at-least-thirty-two',
    RENDERER_KEY: 'fictional-renderer-key',
    ALCANTARA_RENDERER_KEY: 'fictional-renderer-key',
  });
}

function row(overrides: Record<string, unknown>) {
  return {
    id: INVITATION,
    programId: 'main',
    displayName: 'Fictional Guest',
    slotNumber: 1,
    admittedAt: ADMITTED,
    activeSessionId: SESSION,
    activeSessionUntil: new Date(Date.now() + 60_000),
    cue: 'live',
    cueSessionId: SESSION,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 3_600_000),
    returnVideo: 'program',
    returnAudioBus: 'master',
    sourceGain: 1,
    sourceMuted: false,
    sourceDelayMs: 0,
    liveSince: null,
    ...overrides,
  };
}

function serviceWith(invitation: ReturnType<typeof row>) {
  const prisma = {
    // No guest slot has a route here (gaulatti/alcantara#903): the cue alone decides.
    sourceRoute: { findMany: jest.fn().mockResolvedValue([]) },
    programState: { findUnique: jest.fn().mockResolvedValue(null) },
    sourcePan: { findMany: jest.fn().mockResolvedValue([]) },
    guestInvitation: {
      findFirst: jest.fn(() => Promise.resolve(invitation)),
      update: jest.fn(() => Promise.resolve(invitation)),
      updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
    },
    guestEvent: { create: jest.fn(() => Promise.resolve({})) },
  };
  const service = new WebrtcService(
    config(),
    prisma as never,
    new ManagedMetricsService(),
  );
  return { service, prisma };
}

describe('the guest heartbeat carries the guest own cue state', () => {
  it('says live for the session the cue was given to, and adds only the cue, the studio mute and the shared screen on air', async () => {
    const { service } = serviceWith(row({}));
    const token = service['signSessionToken'](INVITATION, SESSION);
    const answer = await service.heartbeat(token, null);
    expect(answer.cue).toBe('live');
    expect(Object.keys(answer).sort()).toEqual([
      'activeSessionUntil',
      'admission',
      'cue',
      'screen',
      'studioMuted',
    ]);
    expect(answer.studioMuted).toBe(false);
  });

  // What the guest's page needs to say "heard on the broadcast" truthfully: the same rule the public output uses.
  it.each([
    ['no route for the slot and no mute', {}, [], false],
    ['Program audio on', {}, [{ programAudio: true }], false],
    [
      'Program audio turned off for the slot',
      {},
      [{ programAudio: false }],
      true,
    ],
    ['the studio mute', { sourceMuted: true }, [], true],
    [
      'the studio mute with Program audio on',
      { sourceMuted: true },
      [{ programAudio: true }],
      true,
    ],
  ])('studioMuted with %s', async (_name, overrides, routes, expected) => {
    const { service, prisma } = serviceWith(row(overrides));
    prisma.sourceRoute.findMany.mockResolvedValue(routes);
    const answer = await service.heartbeat(
      service['signSessionToken'](INVITATION, SESSION),
      null,
    );
    expect(answer.studioMuted).toBe(expected);
    // The cue is the studio's own fact and is not changed by a mute: the page combines the two.
    expect(answer.cue).toBe('live');
  });

  it('reads only the route of the guest own slot in their own program', async () => {
    const { service, prisma } = serviceWith(row({ slotNumber: 3 }));
    await service.heartbeat(
      service['signSessionToken'](INVITATION, SESSION),
      null,
    );
    expect(prisma.sourceRoute.findMany).toHaveBeenCalledWith({
      where: { programId: 'main', sourceKey: 'guest:3' },
      select: { programAudio: true },
      take: 1,
    });
  });

  it('the on-air read answers the same facts as the heartbeat, and writes nothing', async () => {
    const { service, prisma } = serviceWith(row({}));
    prisma.sourceRoute.findMany.mockResolvedValue([{ programAudio: false }]);
    const token = service['signSessionToken'](INVITATION, SESSION);
    const read = await service.guestOnAir(token);
    expect(read).toEqual({
      cue: 'live',
      studioMuted: true,
      screen: null,
    });
    expect(prisma.guestInvitation.update).not.toHaveBeenCalled();
    expect(prisma.guestInvitation.updateMany).not.toHaveBeenCalled();
    expect(prisma.guestEvent.create).not.toHaveBeenCalled();
    const beat = await service.heartbeat(token, null);
    expect({
      cue: beat.cue,
      studioMuted: beat.studioMuted,
      screen: beat.screen,
    }).toEqual(read);
  });

  it('the on-air read is refused for a session that is not the active one', async () => {
    const { service, prisma } = serviceWith(row({}));
    prisma.guestInvitation.findFirst.mockResolvedValue(null as never);
    await expect(
      service.guestOnAir(service['signSessionToken'](INVITATION, 'other')),
    ).rejects.toThrow('Guest session is inactive.');
  });

  it('a guest without a slot is muted only by the studio mute, and no route is read', async () => {
    const { service, prisma } = serviceWith(
      row({ slotNumber: null, sourceMuted: true }),
    );
    const answer = await service.heartbeat(
      service['signSessionToken'](INVITATION, SESSION),
      null,
    );
    expect(answer.studioMuted).toBe(true);
    expect(prisma.sourceRoute.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ['a cue given to an earlier session', { cueSessionId: 'session-zero' }],
    ['a cue that is standby', { cue: 'standby' }],
    ['a rejoined guest', { cue: 'rejoined', cueSessionId: null }],
    ['a wrap', { cue: 'wrap' }],
    ['a guest not yet admitted', { admittedAt: null }],
  ])('is not live for %s', async (_name, overrides) => {
    const { service } = serviceWith(row(overrides));
    const answer = await service.heartbeat(
      service['signSessionToken'](INVITATION, SESSION),
      null,
    );
    expect(answer.cue).not.toBe('live');
  });

  it('agrees with the on-air list for the same stored row', async () => {
    const stored = row({});
    const prisma = {
      // No guest slot has a route here (gaulatti/alcantara#903): the cue alone decides.
      sourceRoute: { findMany: jest.fn().mockResolvedValue([]) },
      programState: { findUnique: jest.fn().mockResolvedValue(null) },
      sourcePan: { findMany: jest.fn().mockResolvedValue([]) },
      guestInvitation: {
        findFirst: jest.fn(() => Promise.resolve(stored)),
        // The on-air list's query: the row qualifies only when its cue is live for the session it is in.
        findMany: jest.fn(() => Promise.resolve([stored])),
        update: jest.fn(() => Promise.resolve(stored)),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
      },
      guestEvent: { create: jest.fn(() => Promise.resolve({})) },
    };
    const service = new WebrtcService(
      config(),
      prisma as never,
      new ManagedMetricsService(),
    );
    jest
      .spyOn(service, 'authorizeFor')
      .mockImplementation((_endpoint, _key, programId) =>
        Promise.resolve(String(programId)),
      );
    const list = await service.onAirGuests(undefined, 'main');
    const answer = await service.heartbeat(
      service['signSessionToken'](INVITATION, SESSION),
      null,
    );
    expect(list.guests).toHaveLength(1);
    expect(answer.cue).toBe('live');
  });
});

describe('a rejoin after a lapse answers standby', () => {
  afterEach(() => jest.restoreAllMocks());

  it('gives standby in the join response when the claim returned the guest to standby', async () => {
    jest
      .spyOn(RoomServiceClient.prototype, 'createRoom')
      .mockResolvedValue({} as never);
    jest
      .spyOn(RoomServiceClient.prototype, 'listParticipants')
      .mockResolvedValue([]);
    const invitation = row({
      cue: 'live',
      cueSessionId: null,
      activeSessionId: null,
      activeSessionUntil: null,
    });
    const { service, prisma } = serviceWith(invitation);
    jest
      .spyOn(service as never, 'verifyInvitationToken' as never)
      .mockResolvedValue(invitation as never);
    jest
      .spyOn(service as never, 'ensureScreeningRoom' as never)
      .mockResolvedValue(undefined as never);
    // The claim finds no reconnect, then a lapsed return that clears the cue.
    prisma.guestInvitation.updateMany = jest
      .fn<Promise<{ count: number }>, []>()
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValue({ count: 0 });
    const join = await service.redeemInvitation(
      'fictional-invitation-token',
      service['signSessionToken'](INVITATION, SESSION),
    );
    expect(join).toMatchObject({ cue: 'standby' });
  });

  it('stays live in the join response when a reconnect keeps the cue for this session', async () => {
    jest
      .spyOn(RoomServiceClient.prototype, 'createRoom')
      .mockResolvedValue({} as never);
    jest
      .spyOn(RoomServiceClient.prototype, 'listParticipants')
      .mockResolvedValue([]);
    const invitation = row({});
    const { service, prisma } = serviceWith(invitation);
    jest
      .spyOn(service as never, 'verifyInvitationToken' as never)
      .mockResolvedValue(invitation as never);
    jest
      .spyOn(service as never, 'ensureScreeningRoom' as never)
      .mockResolvedValue(undefined as never);
    prisma.guestInvitation.updateMany = jest
      .fn<Promise<{ count: number }>, []>()
      .mockResolvedValueOnce({ count: 1 });
    const join = await service.redeemInvitation(
      'fictional-invitation-token',
      service['signSessionToken'](INVITATION, SESSION),
    );
    expect(join).toMatchObject({ cue: 'live', studioMuted: false });
  });

  it('the join response says when the studio keeps the guest off Program', async () => {
    jest
      .spyOn(RoomServiceClient.prototype, 'createRoom')
      .mockResolvedValue({} as never);
    jest
      .spyOn(RoomServiceClient.prototype, 'listParticipants')
      .mockResolvedValue([]);
    const invitation = row({});
    const { service, prisma } = serviceWith(invitation);
    prisma.sourceRoute.findMany.mockResolvedValue([{ programAudio: false }]);
    jest
      .spyOn(service as never, 'verifyInvitationToken' as never)
      .mockResolvedValue(invitation as never);
    jest
      .spyOn(service as never, 'ensureScreeningRoom' as never)
      .mockResolvedValue(undefined as never);
    prisma.guestInvitation.updateMany = jest
      .fn<Promise<{ count: number }>, []>()
      .mockResolvedValueOnce({ count: 1 });
    const join = await service.redeemInvitation(
      'fictional-invitation-token',
      service['signSessionToken'](INVITATION, SESSION),
    );
    expect(join).toMatchObject({ cue: 'live', studioMuted: true });
  });

  it('the next heartbeat after a lapse return is standby too', async () => {
    jest
      .spyOn(RoomServiceClient.prototype, 'createRoom')
      .mockResolvedValue({} as never);
    jest
      .spyOn(RoomServiceClient.prototype, 'listParticipants')
      .mockResolvedValue([]);
    // A stored row the claim can change: the lapsed guest was live for this session before the lapse.
    const store = row({
      cue: 'live',
      cueSessionId: SESSION,
      activeSessionId: null,
      activeSessionUntil: null,
    });
    const prisma = {
      // No guest slot has a route here (gaulatti/alcantara#903): the cue alone decides.
      sourceRoute: { findMany: jest.fn().mockResolvedValue([]) },
      programState: { findUnique: jest.fn().mockResolvedValue(null) },
      sourcePan: { findMany: jest.fn().mockResolvedValue([]) },
      guestInvitation: {
        findFirst: jest.fn(() => Promise.resolve(store)),
        findUnique: jest.fn(() => Promise.resolve(store)),
        update: jest.fn(() => Promise.resolve(store)),
        // The returned path: the claim clears the cue to standby with no session on it.
        updateMany: jest
          .fn()
          .mockResolvedValueOnce({ count: 0 })
          .mockImplementation(() => {
            Object.assign(store, { cue: 'standby', cueSessionId: null });
            return Promise.resolve({ count: 1 });
          }),
      },
      guestEvent: { create: jest.fn(() => Promise.resolve({})) },
    };
    const service = new WebrtcService(
      config(),
      prisma as never,
      new ManagedMetricsService(),
    );
    jest
      .spyOn(service as never, 'verifyInvitationToken' as never)
      .mockResolvedValue(store as never);
    jest
      .spyOn(service as never, 'ensureScreeningRoom' as never)
      .mockResolvedValue(undefined as never);
    const join = await service.redeemInvitation(
      'fictional-invitation-token',
      service['signSessionToken'](INVITATION, SESSION),
    );
    expect(join).toMatchObject({ cue: 'standby' });
    // The next heartbeat reads the stored row the claim left: still standby.
    store.activeSessionId = SESSION;
    const beat = await service.heartbeat(
      service['signSessionToken'](INVITATION, SESSION),
      null,
    );
    expect(beat.cue).toBe('standby');
  });

  it('a guest never sees another guest cue: each token reads only its own invitation', async () => {
    const OTHER = '22222222-2222-4222-8222-222222222222';
    const rowA = row({
      cue: 'live',
      cueSessionId: 'session-a',
      activeSessionId: 'session-a',
    });
    const rowB = row({
      id: OTHER,
      slotNumber: 2,
      cue: 'standby',
      cueSessionId: null,
      activeSessionId: 'session-b',
    });
    const prisma = {
      // No guest slot has a route here (gaulatti/alcantara#903): the cue alone decides.
      sourceRoute: { findMany: jest.fn().mockResolvedValue([]) },
      programState: { findUnique: jest.fn().mockResolvedValue(null) },
      sourcePan: { findMany: jest.fn().mockResolvedValue([]) },
      guestInvitation: {
        findFirst: jest.fn(
          ({ where }: { where: { id: string; activeSessionId: string } }) =>
            Promise.resolve(
              [rowA, rowB].find(
                (candidate) =>
                  candidate.id === where.id &&
                  candidate.activeSessionId === where.activeSessionId,
              ) ?? null,
            ),
        ),
        update: jest.fn(() => Promise.resolve(rowA)),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
      },
      guestEvent: { create: jest.fn(() => Promise.resolve({})) },
    };
    const service = new WebrtcService(
      config(),
      prisma as never,
      new ManagedMetricsService(),
    );
    const a = await service.heartbeat(
      service['signSessionToken'](INVITATION, 'session-a'),
      null,
    );
    const b = await service.heartbeat(
      service['signSessionToken'](OTHER, 'session-b'),
      null,
    );
    expect(a.cue).toBe('live');
    expect(b.cue).toBe('standby');
    // A token for B's invitation with A's session is refused: B's row is not A's.
    await expect(
      service.heartbeat(service['signSessionToken'](OTHER, 'session-a'), null),
    ).rejects.toThrow();
  });
});
