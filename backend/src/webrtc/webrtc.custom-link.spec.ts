import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { RoomServiceClient } from 'livekit-server-sdk';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { WebrtcController } from './webrtc.controller';
import { SLUG_TAKEN, WebrtcService } from './webrtc.service';

// A custom call link, /join/<slug>: set by the operator, and opening what the invitation's private link opens.

const id = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';
const token = `${id}.fictional-invitation-secret`;
const screening = `alcantara-screening-${id}`;
const operator = { subject: 'operator-1', principalId: 'principal-1' };
const claims = (jwt: string) =>
  JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()) as {
    video: Record<string, unknown>;
  };

type Where = Record<string, unknown>;
type Write = { where: Where; data: Record<string, unknown> };

function setup(overrides: Record<string, unknown> = {}) {
  const invitation = {
    id,
    tokenHash: createHash('sha256').update(token).digest('hex'),
    slug: 'fictional-show' as string | null,
    programId: 'main',
    displayName: 'Fictional Guest',
    slotNumber: 1,
    returnVideo: 'none',
    returnAudioBus: 'master',
    sourceGain: 1,
    sourceMuted: false,
    sourceDelayMs: 0,
    expiresAt: new Date(Date.now() + 3_600_000),
    revokedAt: null as Date | null,
    admittedAt: null as Date | null,
    activeSessionId: null,
    activeSessionUntil: null as Date | null,
    createdAt: new Date(),
    commands: [],
    ...overrides,
  };
  const guestInvitation = {
    // By id, the row; by slug, the row only while it holds that slug.
    findUnique: jest.fn(({ where }: { where: Where }) =>
      Promise.resolve(
        'slug' in where && where.slug !== invitation.slug ? null : invitation,
      ),
    ),
    findFirst: jest.fn<Promise<unknown>, [{ where: Where }]>(() =>
      Promise.resolve(null),
    ),
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn(({ data }: Write) =>
      Promise.resolve({ ...invitation, ...data }),
    ),
    update: jest.fn(({ data }: Write) => {
      Object.assign(invitation, { ...data, events: undefined });
      return Promise.resolve(invitation);
    }),
    updateMany: jest
      .fn<Promise<{ count: number }>, [Write]>()
      .mockResolvedValue({ count: 1 }),
  };
  const prisma = {
    guestInvitation,
    sourceRoute: { findMany: jest.fn().mockResolvedValue([]) },
    programState: { findUnique: jest.fn().mockResolvedValue(null) },
    guestEvent: { create: jest.fn() },
    $transaction: jest.fn((run: (tx: unknown) => Promise<unknown>) =>
      run({ guestInvitation }),
    ),
  };
  jest.spyOn(RoomServiceClient.prototype, 'listRooms').mockResolvedValue([]);
  jest
    .spyOn(RoomServiceClient.prototype, 'createRoom')
    .mockResolvedValue({} as never);
  jest
    .spyOn(RoomServiceClient.prototype, 'removeParticipant')
    .mockResolvedValue();
  const metrics = new ManagedMetricsService();
  const joins = jest.spyOn(metrics, 'recordWebrtcJoin');
  const service = new WebrtcService(
    new ConfigService({
      LIVEKIT_WS_URL: 'wss://livekit.example',
      LIVEKIT_API_KEY: 'fictional-key',
      LIVEKIT_API_SECRET: 'fictional-api-secret-at-least-thirty-two-characters',
      WEBRTC_SESSION_SECRET: 'fictional-session-secret-at-least-thirty-two',
    }),
    prisma as never,
    metrics,
  );
  return { service, prisma, invitation, joins };
}

describe('custom call links', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('what a link may be', () => {
    it.each([
      ['Fictional-Show', 'fictional-show'],
      ['  abc  ', 'abc'],
      ['9-lives', '9-lives'],
      ['a'.repeat(40), 'a'.repeat(40)],
    ])('stores %j as %j', async (given, stored) => {
      const { service, prisma } = setup({ slug: null });
      await expect(
        service.setInvitationLink(operator, id, { slug: given }),
      ).resolves.toMatchObject({ slug: stored, customPath: `/join/${stored}` });
      expect(
        prisma.guestInvitation.update.mock.lastCall![0].data,
      ).toMatchObject({
        slug: stored,
        events: { create: { type: 'link_changed' } },
      });
    });

    it.each([
      'ab',
      'a'.repeat(41),
      '-show',
      'my show',
      'show_1',
      'show/1',
      'show.1',
      'café',
      42,
      {},
    ])('refuses %j', async (given) => {
      const { service, prisma } = setup();
      await expect(
        service.setInvitationLink(operator, id, { slug: given }),
      ).rejects.toThrow('A custom link is 3 to 40');
      expect(prisma.guestInvitation.update).not.toHaveBeenCalled();
    });

    it.each(['new', 'api', 'admin', 'guest', 'JOIN'])(
      'refuses the reserved word %j',
      async (given) => {
        const { service } = setup();
        await expect(
          service.setInvitationLink(operator, id, { slug: given }),
        ).rejects.toThrow('cannot be used as a link');
      },
    );

    it.each([null, '', undefined])(
      'clears the link when given %j, and asks nobody for it',
      async (given) => {
        const { service, prisma } = setup();
        await expect(
          service.setInvitationLink(operator, id, { slug: given }),
        ).resolves.toMatchObject({ slug: null, customPath: null });
        expect(prisma.guestInvitation.updateMany).not.toHaveBeenCalled();
        expect(prisma.guestInvitation.findFirst).not.toHaveBeenCalled();
      },
    );
  });

  describe('one open invitation per link', () => {
    it('refuses a link an open invitation holds, and writes nothing', async () => {
      const { service, prisma } = setup({ slug: null });
      prisma.guestInvitation.findFirst.mockResolvedValue({ id: otherId });
      await expect(
        service.setInvitationLink(operator, id, { slug: 'taken' }),
      ).rejects.toThrow(SLUG_TAKEN);
      expect(prisma.guestInvitation.update).not.toHaveBeenCalled();
      expect(prisma.guestInvitation.findFirst.mock.lastCall![0].where).toEqual({
        slug: 'taken',
        id: { not: id },
      });
    });

    it('takes a link from a closed invitation in the same write, never from an open one', async () => {
      const { service, prisma } = setup({ slug: null });
      await service.setInvitationLink(operator, id, { slug: 'reused' });
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.guestInvitation.updateMany.mock.lastCall![0]).toEqual({
        where: {
          slug: 'reused',
          id: { not: id },
          OR: [
            { revokedAt: { not: null } },
            { expiresAt: { lte: expect.any(Date) as Date } },
          ],
        },
        data: { slug: null },
      });
    });

    it('says taken when two operators ask at once and the unique column refuses one', async () => {
      const { service, prisma } = setup({ slug: null });
      prisma.guestInvitation.update.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('unique', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );
      await expect(
        service.setInvitationLink(operator, id, { slug: 'raced' }),
      ).rejects.toThrow(SLUG_TAKEN);
      prisma.guestInvitation.update.mockRejectedValueOnce(new Error('down'));
      await expect(
        service.setInvitationLink(operator, id, { slug: 'raced' }),
      ).rejects.toThrow('down');
    });

    it('does not change the link of a closed or unknown invitation', async () => {
      for (const closed of [
        { revokedAt: new Date() },
        { expiresAt: new Date(0) },
      ]) {
        const { service, prisma } = setup(closed);
        await expect(
          service.setInvitationLink(operator, id, { slug: 'late' }),
        ).rejects.toThrow('This invitation is closed.');
        expect(prisma.guestInvitation.update).not.toHaveBeenCalled();
        jest.restoreAllMocks();
      }
      const { service, prisma } = setup();
      prisma.guestInvitation.findUnique.mockResolvedValueOnce(null as never);
      await expect(
        service.setInvitationLink(operator, id, { slug: 'nobody' }),
      ).rejects.toThrow('Invitation not found.');
    });

    it('sets the link when the invitation is created, and refuses a taken one before creating', async () => {
      const { service, prisma } = setup();
      const created = await service.createInvitation(operator, {
        programId: 'main',
        displayName: 'Fictional Guest',
        slug: 'Morning-Show',
      });
      expect(created).toMatchObject({
        slug: 'morning-show',
        customPath: '/join/morning-show',
      });
      expect(created.invitationPath).toMatch(/^\/guest\//);
      expect(
        prisma.guestInvitation.create.mock.lastCall![0].data,
      ).toMatchObject({ slug: 'morning-show' });
      prisma.guestInvitation.create.mockClear();
      prisma.guestInvitation.findFirst.mockResolvedValue({ id: otherId });
      await expect(
        service.createInvitation(operator, {
          programId: 'main',
          displayName: 'Fictional Guest',
          slug: 'morning-show',
        }),
      ).rejects.toThrow(SLUG_TAKEN);
      expect(prisma.guestInvitation.create).not.toHaveBeenCalled();
      await expect(
        service.createInvitation(operator, {
          programId: 'main',
          displayName: 'Fictional Guest',
          slug: 'admin',
        }),
      ).rejects.toThrow('cannot be used as a link');
    });

    it('frees the link when the invitation is revoked or declined, and a replacement starts without one', async () => {
      const revoked = setup();
      await revoked.service.revokeInvitation(operator, id);
      expect(
        revoked.prisma.guestInvitation.update.mock.lastCall![0].data,
      ).toMatchObject({ slug: null, revokedAt: expect.any(Date) as Date });
      await expect(
        revoked.service.redeemInvitation(
          undefined,
          undefined,
          'fictional-show',
        ),
      ).rejects.toThrow('Invalid guest invitation.');

      const declined = setup();
      await declined.service.declineGuest(operator, id);
      expect(
        declined.prisma.guestInvitation.update.mock.lastCall![0].data,
      ).toMatchObject({ slug: null, admittedAt: null });

      const replaced = setup();
      replaced.prisma.guestInvitation.update.mockResolvedValue(
        replaced.invitation,
      );
      await replaced.service.replaceInvitation(operator, id);
      expect(
        replaced.prisma.guestInvitation.create.mock.lastCall![0].data,
      ).toMatchObject({ slug: null });
    });
  });

  describe('joining by the link', () => {
    it('opens only the waiting room, as the private link does', async () => {
      const { service, prisma } = setup();
      const joined = await service.redeemInvitation(
        undefined,
        undefined,
        'Fictional-Show',
      );
      expect(prisma.guestInvitation.findUnique).toHaveBeenCalledWith({
        where: { slug: 'fictional-show' },
      });
      expect(joined).toMatchObject({
        admission: 'waiting',
        roomName: screening,
      });
      expect(claims(joined.token).video).toMatchObject({
        room: screening,
        canPublishData: false,
      });
      const byToken = await setup().service.redeemInvitation(token, undefined);
      expect(byToken).toMatchObject({
        admission: 'waiting',
        roomName: screening,
      });
    });

    it('keeps one session at a time, and reconnects the session it gave out', async () => {
      const { service, prisma } = setup();
      const first = await service.redeemInvitation(
        null,
        null,
        'fictional-show',
      );
      await expect(
        service.redeemInvitation(null, first.sessionToken, 'fictional-show'),
      ).resolves.toMatchObject({ sessionToken: first.sessionToken });
      prisma.guestInvitation.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        service.redeemInvitation(null, undefined, 'fictional-show'),
      ).rejects.toThrow(
        'This invitation is already active in another session.',
      );
    });

    it('treats a session kept from the invitation that held the link before as no session', async () => {
      const { service } = setup();
      const stale = `${otherId}.some-session.some-signature`;
      const joined = await service.redeemInvitation(
        null,
        stale,
        'fictional-show',
      );
      expect(joined.sessionToken.startsWith(`${id}.`)).toBe(true);
      // The private link still refuses a session that is not its own.
      await expect(service.redeemInvitation(token, stale)).rejects.toThrow(
        'Invalid guest session.',
      );
      // And a forged session of this invitation is refused on the link too.
      await expect(
        service.redeemInvitation(
          null,
          `${id}.forged.signature`,
          'fictional-show',
        ),
      ).rejects.toThrow('Invalid guest session.');
    });

    it('goes straight in on an invitation the studio already admitted', async () => {
      const { service } = setup({ admittedAt: new Date() });
      await expect(
        service.redeemInvitation(null, null, 'fictional-show'),
      ).resolves.toMatchObject({
        admission: 'admitted',
        roomName: 'alcantara-main',
      });
    });

    it('refuses an unknown or malformed link without a lookup for the malformed one, and counts it', async () => {
      const { service, prisma, joins } = setup();
      await expect(
        service.redeemInvitation(null, null, 'nobody-here'),
      ).rejects.toThrow('Invalid guest invitation.');
      prisma.guestInvitation.findUnique.mockClear();
      await expect(
        service.redeemInvitation(null, null, 'not a slug'),
      ).rejects.toThrow('Invalid guest invitation.');
      expect(prisma.guestInvitation.findUnique).not.toHaveBeenCalled();
      expect(joins).toHaveBeenCalledWith('guest', 'token_rejected');
      await expect(service.redeemInvitation(null, null, null)).rejects.toThrow(
        'Invitation is required.',
      );
      await expect(service.redeemInvitation(null, null, 42)).rejects.toThrow(
        'Invitation is required.',
      );
    });

    it('refuses an expired invitation that still holds its link', async () => {
      const { service, joins } = setup({ expiresAt: new Date(0) });
      await expect(
        service.redeemInvitation(null, null, 'fictional-show'),
      ).rejects.toThrow('This invitation expired.');
      expect(joins).toHaveBeenCalledWith('guest', 'invite_expired');
    });

    it('prefers the private token when both are sent', async () => {
      const { service, prisma } = setup();
      await service.redeemInvitation(token, undefined, 'another-link');
      expect(prisma.guestInvitation.findUnique).toHaveBeenCalledWith({
        where: { id },
      });
    });

    it('takes a failed join reported from the link', async () => {
      const { service, prisma, joins } = setup();
      await expect(
        service.reportJoinFailure(undefined, 'no_device', 'fictional-show'),
      ).resolves.toEqual({ recorded: true });
      expect(prisma.guestEvent.create).toHaveBeenCalledWith({
        data: {
          invitationId: id,
          type: 'join_failed',
          details: { reason: 'no_device' },
        },
      });
      expect(joins).toHaveBeenCalledWith('guest', 'no_device');
      await expect(
        service.reportJoinFailure(undefined, 'no_device', 'nobody-here'),
      ).rejects.toThrow('Invalid guest invitation.');
    });
  });

  it('lists each invitation with its link, and routes the link requests', async () => {
    const { service, prisma, invitation } = setup();
    prisma.guestInvitation.findMany.mockResolvedValue([
      invitation,
      { ...invitation, id: otherId, slug: null },
    ]);
    await expect(service.listInvitations()).resolves.toMatchObject([
      { slug: 'fictional-show', customPath: '/join/fictional-show' },
      { slug: null, customPath: null },
    ]);

    const webrtc = {
      setInvitationLink: jest.fn(),
      redeemInvitation: jest.fn(),
      reportJoinFailure: jest.fn(),
    };
    const controller = new WebrtcController(webrtc as never);
    const request = { user: { sub: 'operator-1', principalId: null } };
    void controller.setInvitationLink(request, id, { slug: 'a-link' });
    void controller.join({ slug: 'a-link', sessionToken: 'session' });
    void controller.joinFailure({ slug: 'a-link', reason: 'other' });
    expect(webrtc.setInvitationLink).toHaveBeenCalledWith(
      { subject: 'operator-1', principalId: null },
      id,
      { slug: 'a-link' },
    );
    expect(webrtc.redeemInvitation).toHaveBeenCalledWith(
      undefined,
      'session',
      'a-link',
    );
    expect(webrtc.reportJoinFailure).toHaveBeenCalledWith(
      undefined,
      'other',
      'a-link',
    );
  });
});
