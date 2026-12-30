import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { RoomServiceClient } from 'livekit-server-sdk';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { WebrtcController } from './webrtc.controller';
import { REJOIN_WINDOW_MS, WebrtcService } from './webrtc.service';

// Screening before air: a guest waits in a room of their own until the operator admits or declines them.

const id = '11111111-1111-4111-8111-111111111111';
const token = `${id}.fictional-invitation-secret`;
const screening = `alcantara-screening-${id}`;
const operator = { subject: 'operator-1', principalId: 'principal-1' };
const claims = (jwt: string) =>
  JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()) as {
    video: Record<string, unknown>;
    sub: string;
  };

/** The invitation updates these specs read: the conditions of a claim and what it writes. */
type Condition = {
  activeSessionId?: unknown;
  activeSessionUntil?: { gte?: Date; lt?: Date };
};
type Update = {
  where: Condition & { OR?: Condition[] };
  data: Record<string, unknown>;
};

function setup(overrides: Record<string, unknown> = {}) {
  const invitation = {
    id,
    tokenHash: createHash('sha256').update(token).digest('hex'),
    programId: 'main',
    displayName: 'Fictional Guest',
    slotNumber: 1,
    returnVideo: 'none',
    returnAudioBus: 'master',
    sourceGain: 1,
    sourceMuted: false,
    sourceDelayMs: 0,
    expiresAt: new Date(Date.now() + 3_600_000),
    revokedAt: null,
    admittedAt: null as Date | null,
    activeSessionId: null,
    activeSessionUntil: null as Date | null,
    commands: [],
    events: [],
    _count: { events: 0 },
    ...overrides,
  };
  const prisma = {
    guestInvitation: {
      findUnique: jest.fn().mockResolvedValue(invitation),
      findFirst: jest.fn().mockResolvedValue(invitation),
      findMany: jest.fn().mockResolvedValue([invitation]),
      update: jest
        .fn<Promise<unknown>, [Update]>()
        .mockResolvedValue(invitation),
      updateMany: jest
        .fn<Promise<unknown>, [Update]>()
        .mockResolvedValue({ count: 1 }),
    },
    // No guest slot has a route: the join and heartbeat answers read none.
    sourceRoute: { findMany: jest.fn().mockResolvedValue([]) },
    programState: { findUnique: jest.fn().mockResolvedValue(null) },
    guestEvent: { create: jest.fn() },
  };
  const listRooms = jest
    .spyOn(RoomServiceClient.prototype, 'listRooms')
    .mockResolvedValue([]);
  const createRoom = jest
    .spyOn(RoomServiceClient.prototype, 'createRoom')
    .mockResolvedValue({} as never);
  const remove = jest
    .spyOn(RoomServiceClient.prototype, 'removeParticipant')
    .mockResolvedValue();
  jest
    .spyOn(RoomServiceClient.prototype, 'listParticipants')
    .mockResolvedValue([]);
  const service = new WebrtcService(
    new ConfigService({
      LIVEKIT_WS_URL: 'wss://livekit.example',
      LIVEKIT_API_KEY: 'fictional-key',
      LIVEKIT_API_SECRET: 'fictional-api-secret-at-least-thirty-two-characters',
      WEBRTC_SESSION_SECRET: 'fictional-session-secret-at-least-thirty-two',
    }),
    prisma as never,
    new ManagedMetricsService(),
  );
  return { service, prisma, invitation, listRooms, createRoom, remove };
}

describe('screening before air', () => {
  afterEach(() => jest.restoreAllMocks());

  it('gives a joining guest only a room of their own, where they can hear the producer', async () => {
    const { service, createRoom } = setup();
    const joined = await service.redeemInvitation(token, undefined);
    expect(joined).toMatchObject({
      admission: 'waiting',
      roomName: screening,
    });
    expect(claims(joined.token).video).toMatchObject({
      room: screening,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
    });
    expect(createRoom).toHaveBeenCalledWith(
      expect.objectContaining({ name: screening }),
    );
    await expect(
      service.heartbeat(joined.sessionToken, undefined),
    ).resolves.toMatchObject({ admission: 'waiting' });
  });

  it('gives an admitted guest the program room when their own session reconnects', async () => {
    // The first claim, for the session already holding the invitation, matches.
    const { service, createRoom } = setup({ admittedAt: new Date() });
    const joined = await service.redeemInvitation(token, undefined);
    expect(joined).toMatchObject({
      admission: 'admitted',
      roomName: 'alcantara-main',
    });
    expect(createRoom).not.toHaveBeenCalled();
    await expect(
      service.heartbeat(joined.sessionToken, undefined),
    ).resolves.toMatchObject({ admission: 'admitted' });
  });

  it('lets an admitted invitation straight back in on a new session, off air, and leaves the admission as it is', async () => {
    const { service, prisma, createRoom } = setup({
      admittedAt: new Date(),
      cue: 'live',
      cueSessionId: 'the-session-before',
    });
    // Not the session that holds the invitation; the lease is free or lapsed, so a new session claims it.
    prisma.guestInvitation.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    const joined = await service.redeemInvitation(token, undefined);
    expect(joined).toMatchObject({
      admission: 'admitted',
      roomName: 'alcantara-main',
      cue: 'standby',
    });
    expect(claims(joined.token).video.room).toBe('alcantara-main');
    expect(createRoom).not.toHaveBeenCalled();
    const [sameSession, returned, newSession] =
      prisma.guestInvitation.updateMany.mock.calls.map(([call]) => call);
    expect(sameSession.data).not.toHaveProperty('admittedAt');
    expect(returned.data).not.toHaveProperty('admittedAt');
    expect(newSession.where.OR).toEqual([
      { activeSessionId: null },
      { activeSessionUntil: { lt: expect.any(Date) } },
    ]);
    expect(newSession.data).not.toHaveProperty('admittedAt');
    expect(newSession.data).toMatchObject({
      cue: 'rejoined',
      cueSessionId: null,
    });
  });

  it('refuses a second session while the first one holds a live lease, admitted or not', async () => {
    const { service, prisma } = setup({ admittedAt: new Date() });
    prisma.guestInvitation.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.redeemInvitation(token, undefined)).rejects.toThrow(
      'This invitation is already active in another session.',
    );
  });

  // alcantara#875: the server, not the page, decides who skips the waiting room. These drive the join against an
  // invitation row that applies each update's conditions, at chosen times after the guest was last heard.
  describe('coming back without being admitted again', () => {
    const away = async (
      afterLeaseMs: number,
      presentSession = true,
      cue = 'live',
    ) => {
      const fixture = setup();
      const { service, prisma, invitation } = fixture;
      const row = invitation as unknown as Record<string, unknown>;
      prisma.guestInvitation.updateMany.mockImplementation(
        ({ where, data }: Update) => {
          const until = row.activeSessionUntil as Date | null;
          const matches = (condition: Condition) =>
            (!('activeSessionId' in condition) ||
              condition.activeSessionId === row.activeSessionId) &&
            (!condition.activeSessionUntil?.gte ||
              (until !== null && until >= condition.activeSessionUntil.gte)) &&
            (!condition.activeSessionUntil?.lt ||
              (until !== null && until < condition.activeSessionUntil.lt));
          if (!matches(where) || (where.OR && !where.OR.some(matches)))
            return Promise.resolve({ count: 0 });
          Object.assign(row, data);
          return Promise.resolve({ count: 1 });
        },
      );
      const first = await service.redeemInvitation(token, undefined);
      // The producer admits and cues them live; then the phone goes to sleep.
      row.admittedAt = new Date();
      row.cue = cue;
      row.cueSessionId = row.activeSessionId;
      row.activeSessionUntil = new Date(Date.now() - afterLeaseMs);
      const back = await service.redeemInvitation(
        token,
        presentSession ? first.sessionToken : undefined,
      );
      return { back, row, ...fixture, sessionToken: first.sessionToken };
    };
    // What the desk's cue line is given for the row as the join left it.
    const deskCue = async (service: WebrtcService) => {
      jest
        .spyOn(RoomServiceClient.prototype, 'listParticipants')
        .mockResolvedValue([]);
      return (await service.listParticipants('main')).participants[0].cueState;
    };

    it('tells the desk a cued guest rejoined, and keeps saying so until the next cue', async () => {
      for (const lapsed of [
        REJOIN_WINDOW_MS - 10_000,
        REJOIN_WINDOW_MS + 10_000,
      ]) {
        const { service, row, sessionToken } = await away(lapsed);
        await expect(deskCue(service)).resolves.toBe('rejoined');
        row.activeSessionUntil = new Date(Date.now() - 10_000);
        await service.redeemInvitation(token, sessionToken);
        await expect(deskCue(service)).resolves.toBe('rejoined');
      }
    });

    it.each(['standby', 'wrap'])(
      'keeps showing %s after a rejoin, on both ways back',
      async (cue) => {
        for (const lapsed of [
          REJOIN_WINDOW_MS - 10_000,
          REJOIN_WINDOW_MS + 10_000,
        ]) {
          const { service, row } = await away(lapsed, true, cue);
          expect(row.cue).toBe(cue);
          await expect(deskCue(service)).resolves.toBe(cue);
        }
      },
    );

    it('says nothing of a rejoin to the desk while the cue still holds', async () => {
      const { service } = await away(-30_000);
      await expect(deskCue(service)).resolves.not.toBe('rejoined');
    });

    it('keeps admission and the cue for a session whose lease is still live', async () => {
      const { back, row } = await away(-30_000);
      expect(back.admission).toBe('admitted');
      expect(row.cue).toBe('live');
    });

    it('keeps admission within five minutes of the lease running out, off air until cued again', async () => {
      const { back, row } = await away(REJOIN_WINDOW_MS - 10_000);
      expect(back).toMatchObject({
        admission: 'admitted',
        roomName: 'alcantara-main',
      });
      expect(row).toMatchObject({ cue: 'rejoined', cueSessionId: null });
    });

    it('keeps admission for the same session once the window has passed, off air until cued again', async () => {
      const { back, row } = await away(REJOIN_WINDOW_MS + 10_000);
      expect(back).toMatchObject({
        admission: 'admitted',
        roomName: 'alcantara-main',
        cue: 'standby',
      });
      expect(row.admittedAt).toBeInstanceOf(Date);
      expect(row).toMatchObject({ cue: 'rejoined', cueSessionId: null });
    });

    it('keeps admission for a browser that presents no session (a new tab, a lost token), off air until cued again', async () => {
      const { back, row } = await away(1_000, false);
      expect(back).toMatchObject({
        admission: 'admitted',
        roomName: 'alcantara-main',
        cue: 'standby',
      });
      expect(row).toMatchObject({ cue: 'rejoined', cueSessionId: null });
      expect(row.activeSessionId).not.toBe(row.cueSessionId);
    });

    it('sends a removed guest back to waiting on the same link, with or without their session', async () => {
      for (const presentSession of [true, false]) {
        const { service, prisma, row, sessionToken } = await away(-30_000);
        prisma.guestInvitation.update.mockImplementation(({ data }: Update) => {
          Object.assign(row, { ...data, events: [] });
          return Promise.resolve(row);
        });
        await service.removeParticipant(operator, 'main', `guest-${id}`);
        expect(row).toMatchObject({
          admittedAt: null,
          activeSessionId: null,
          activeSessionUntil: null,
        });
        const back = await service.redeemInvitation(
          token,
          presentSession ? sessionToken : undefined,
        );
        expect(back).toMatchObject({
          admission: 'waiting',
          roomName: screening,
        });
        expect(claims(back.token).video.room).toBe(screening);
        jest.restoreAllMocks();
      }
    });

    it('closes the link for a declined guest, admitted before or not', async () => {
      const { service, prisma, row, sessionToken } = await away(-30_000);
      prisma.guestInvitation.update.mockImplementation(({ data }: Update) => {
        Object.assign(row, { ...data, events: [] });
        return Promise.resolve(row);
      });
      await service.declineGuest(operator, id);
      expect(row).toMatchObject({ admittedAt: null });
      expect(row.revokedAt).toBeInstanceOf(Date);
      for (const session of [sessionToken, undefined])
        await expect(service.redeemInvitation(token, session)).rejects.toThrow(
          'This invitation was revoked.',
        );
    });
  });

  it('keeps an existing screening room and says when LiveKit cannot make one', async () => {
    const { service, listRooms, createRoom } = setup();
    listRooms.mockResolvedValueOnce([{} as never]);
    await service.redeemInvitation(token, undefined);
    expect(createRoom).not.toHaveBeenCalled();
    listRooms.mockRejectedValueOnce(new Error('down'));
    await expect(service.redeemInvitation(token, undefined)).rejects.toThrow(
      'WebRTC control plane unavailable',
    );
  });

  it('admits: records it and ends the screening connection so the page moves at once', async () => {
    const { service, prisma, remove } = setup();
    await expect(service.admitGuest(operator, id)).resolves.toEqual({
      id,
      status: 'admitted',
    });
    expect(prisma.guestInvitation.update.mock.lastCall![0].data).toMatchObject({
      admittedAt: expect.any(Date) as Date,
      events: { create: { type: 'admitted' } },
    });
    expect(remove).toHaveBeenCalledWith(screening, `guest-${id}`);
  });

  it('does not admit a closed invitation', async () => {
    for (const closed of [
      { revokedAt: new Date() },
      { expiresAt: new Date(0) },
    ]) {
      const { service, prisma } = setup(closed);
      await expect(service.admitGuest(operator, id)).rejects.toThrow(
        'This invitation is closed.',
      );
      expect(prisma.guestInvitation.update).not.toHaveBeenCalled();
      jest.restoreAllMocks();
    }
  });

  it('declines: closes the invitation, frees its slot and removes the guest', async () => {
    const { service, prisma, remove, invitation } = setup();
    await expect(service.declineGuest(operator, id)).resolves.toEqual({
      id,
      status: 'declined',
    });
    expect(prisma.guestInvitation.update.mock.lastCall![0].data).toMatchObject({
      revokedAt: expect.any(Date) as Date,
      slotNumber: null,
      admittedAt: null,
      activeSessionId: null,
      activeSessionUntil: null,
      events: { create: { type: 'declined' } },
    });
    expect(remove).toHaveBeenCalledWith(screening, `guest-${id}`);
    expect(remove).toHaveBeenCalledWith('alcantara-main', `guest-${id}`);
    Object.assign(invitation, { revokedAt: new Date() });
    await expect(service.redeemInvitation(token, undefined)).rejects.toThrow(
      'This invitation was revoked.',
    );
  });

  it('gives the operator an off-air token for one waiting guest, visible so the guest can hear it', async () => {
    const { service } = setup();
    const credentials = await service.createScreeningToken(operator, id);
    expect(credentials).toMatchObject({
      roomName: screening,
      participantIdentity: `guest-${id}`,
    });
    expect(claims(credentials.token).video).toMatchObject({
      room: screening,
      hidden: false,
      canSubscribe: true,
      canPublishData: false,
    });
    await expect(
      service.createScreeningToken({ subject: 's', principalId: null }, id),
    ).resolves.toMatchObject({ roomName: screening });
  });

  // A shared screen is seen by every caller as soon as it is shared: each page marks whether that share is on air.
  describe('the shared screen on air, told to the pages in the call', () => {
    const sceneWith = (screen: unknown) => ({
      activeScene: {
        metadata: JSON.stringify({
          'webrtc-guest': { slotNumbers: [1, 2], screen },
        }),
        layout: { componentType: 'webrtc-guest' },
      },
    });

    it('answers the heartbeat and the on-air read with the share on air, by slot and track only', async () => {
      const { service, prisma } = setup({ admittedAt: new Date() });
      const { sessionToken } = await service.redeemInvitation(token, undefined);
      prisma.programState.findUnique.mockResolvedValue(
        sceneWith({ slot: 2, track: 'TR_screen', sound: true }),
      );
      const screen = { slot: 2, track: 'TR_screen' };
      await expect(service.heartbeat(sessionToken, undefined)).resolves.toEqual(
        expect.objectContaining({ screen }),
      );
      await expect(service.guestOnAir(sessionToken)).resolves.toEqual({
        cue: 'standby',
        studioMuted: false,
        screen,
      });
      expect(prisma.programState.findUnique).toHaveBeenCalledWith({
        where: { programId: 'main' },
        select: { activeScene: { include: { layout: true } } },
      });
    });

    it('answers null while no share is on air: none stored, no scene, or a guest the scene does not show', async () => {
      const { service, prisma } = setup({ admittedAt: new Date() });
      const { sessionToken } = await service.redeemInvitation(token, undefined);
      for (const state of [
        null,
        { activeScene: null },
        sceneWith(null),
        sceneWith({ slot: 5, track: 'TR_screen', sound: false }),
      ]) {
        prisma.programState.findUnique.mockResolvedValue(state);
        await expect(service.guestOnAir(sessionToken)).resolves.toMatchObject({
          screen: null,
        });
        await expect(
          service.heartbeat(sessionToken, undefined),
        ).resolves.toMatchObject({ screen: null });
      }
    });

    it('tells a guest still waiting nothing of it, and does not read the scene for them', async () => {
      const { service, prisma } = setup();
      const { sessionToken } = await service.redeemInvitation(token, undefined);
      prisma.programState.findUnique.mockResolvedValue(
        sceneWith({ slot: 2, track: 'TR_screen', sound: false }),
      );
      await expect(
        service.heartbeat(sessionToken, undefined),
      ).resolves.toMatchObject({ admission: 'waiting', screen: null });
      await expect(service.guestOnAir(sessionToken)).resolves.toMatchObject({
        screen: null,
      });
      expect(prisma.programState.findUnique).not.toHaveBeenCalled();
    });

    it('lets every admitted guest subscribe, whatever their return, so they can see the other callers and a share', async () => {
      for (const returnVideo of ['none', 'program', 'preview']) {
        const { service } = setup({ admittedAt: new Date(), returnVideo });
        const joined = await service.redeemInvitation(token, undefined);
        expect(claims(joined.token).video).toMatchObject({
          room: 'alcantara-main',
          canSubscribe: true,
        });
        jest.restoreAllMocks();
      }
    });
  });

  it('marks who is waiting on the participants list', async () => {
    const { service, invitation } = setup();
    const row = async () =>
      (await service.listParticipants('main')).participants[0];
    expect(await row()).toMatchObject({ screening: false });
    invitation.activeSessionUntil = new Date(Date.now() + 60_000);
    expect(await row()).toMatchObject({ screening: true });
    invitation.admittedAt = new Date();
    expect(await row()).toMatchObject({ screening: false });
  });

  it('routes admit, decline and the screening token', () => {
    const webrtc = {
      admitGuest: jest.fn(),
      declineGuest: jest.fn(),
      createScreeningToken: jest.fn(),
    };
    const controller = new WebrtcController(webrtc as never);
    const request = { user: { sub: 'operator-1', principalId: null } };
    void controller.admitGuest(request, id);
    void controller.declineGuest(request, id);
    void controller.screeningToken(request, id);
    const identity = { subject: 'operator-1', principalId: null };
    expect(webrtc.admitGuest).toHaveBeenCalledWith(identity, id);
    expect(webrtc.declineGuest).toHaveBeenCalledWith(identity, id);
    expect(webrtc.createScreeningToken).toHaveBeenCalledWith(identity, id);
  });
});
