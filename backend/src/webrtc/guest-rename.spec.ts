import { ConfigService } from '@nestjs/config';
import { RoomServiceClient } from 'livekit-server-sdk';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { WebrtcService } from './webrtc.service';

// Renaming a participant while they are in the call: the name is stored (the next join token is made from it) and
// given to their participant in the room, so every page in the call shows it without a rejoin.

const INVITATION = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SESSION = 'session-one';
const OPERATOR = { subject: 'fictional-operator', principalId: 'principal-1' };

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

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: INVITATION,
    programId: 'main',
    displayName: 'Invitado 1',
    slotNumber: 1,
    admittedAt: new Date('2026-12-29T10:00:00Z'),
    activeSessionId: SESSION,
    activeSessionUntil: new Date(Date.now() + 60_000),
    cue: 'standby',
    cueSessionId: null,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 3_600_000),
    createdAt: new Date('2026-12-29T09:00:00Z'),
    returnVideo: 'program',
    returnAudioBus: 'master',
    sourceGain: 1,
    sourceMuted: false,
    sourceDelayMs: 0,
    liveSince: null,
    ...overrides,
  };
}

function serviceWith(rows: Array<ReturnType<typeof row>>) {
  const find = (id: string) => rows.find((candidate) => candidate.id === id);
  const prisma = {
    sourceRoute: { findMany: jest.fn().mockResolvedValue([]) },
    guestInvitation: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(find(where.id) ?? null),
      ),
      // The active-session read: the row must be the token's invitation, in the token's session.
      findFirst: jest.fn(
        ({ where }: { where: { id: string; activeSessionId: string } }) =>
          Promise.resolve(
            rows.find(
              (candidate) =>
                candidate.id === where.id &&
                candidate.activeSessionId === where.activeSessionId,
            ) ?? null,
          ),
      ),
      update: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: { displayName: string };
        }) => {
          const stored = find(where.id)!;
          stored.displayName = data.displayName;
          return Promise.resolve(stored);
        },
      ),
    },
  };
  const service = new WebrtcService(
    config(),
    prisma as never,
    new ManagedMetricsService(),
  );
  return { service, prisma };
}

describe('renaming a participant in the call', () => {
  let updateParticipant: jest.SpyInstance;

  beforeEach(() => {
    updateParticipant = jest
      .spyOn(RoomServiceClient.prototype, 'updateParticipant')
      .mockResolvedValue({} as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('stores the operator new name with who changed it, and renames the participant in the program room', async () => {
    const { service, prisma } = serviceWith([row()]);
    const answer = await service.renameGuest(OPERATOR, INVITATION, {
      displayName: '  Ada Fictional  ',
    });
    expect(answer.displayName).toBe('Ada Fictional');
    expect(prisma.guestInvitation.update).toHaveBeenCalledWith({
      where: { id: INVITATION },
      data: {
        displayName: 'Ada Fictional',
        events: {
          create: {
            type: 'renamed',
            details: {
              operatorIdentity: 'fictional-operator',
              operatorPrincipalId: 'principal-1',
              displayName: 'Ada Fictional',
            },
          },
        },
      },
    });
    expect(updateParticipant).toHaveBeenCalledTimes(1);
    expect(updateParticipant).toHaveBeenCalledWith(
      'alcantara-main',
      `guest-${INVITATION}`,
      { name: 'Ada Fictional' },
    );
  });

  it('renames a guest who is still waiting in their own screening room', async () => {
    const { service } = serviceWith([row({ admittedAt: null })]);
    await service.renameGuest(OPERATOR, INVITATION, { displayName: 'Ada' });
    expect(updateParticipant).toHaveBeenCalledWith(
      `alcantara-screening-${INVITATION}`,
      `guest-${INVITATION}`,
      { name: 'Ada' },
    );
  });

  it('validates the name as at creation: required, trimmed, at most 80 characters', async () => {
    const { service, prisma } = serviceWith([row()]);
    for (const displayName of ['', '   ', undefined, 7])
      await expect(
        service.renameGuest(OPERATOR, INVITATION, { displayName }),
      ).rejects.toThrow('displayName is required.');
    expect(prisma.guestInvitation.update).not.toHaveBeenCalled();
    expect(updateParticipant).not.toHaveBeenCalled();
    const answer = await service.renameGuest(OPERATOR, INVITATION, {
      displayName: 'x'.repeat(200),
    });
    expect(answer.displayName).toBe('x'.repeat(80));
  });

  it('keeps the stored name when the guest is not connected, so the next join carries it', async () => {
    updateParticipant.mockRejectedValue(new Error('participant not found'));
    const rows = [row()];
    const { service } = serviceWith(rows);
    const answer = await service.renameGuest(OPERATOR, INVITATION, {
      displayName: 'Ada',
    });
    expect(answer.displayName).toBe('Ada');
    expect(rows[0].displayName).toBe('Ada');
  });

  it('refuses an invitation that does not exist', async () => {
    const { service } = serviceWith([]);
    await expect(
      service.renameGuest(OPERATOR, INVITATION, { displayName: 'Ada' }),
    ).rejects.toThrow('Invitation not found.');
    expect(updateParticipant).not.toHaveBeenCalled();
  });

  it('lets a guest rename themself with their session token, with the same validation', async () => {
    const rows = [row()];
    const { service, prisma } = serviceWith(rows);
    const token = service['signSessionToken'](INVITATION, SESSION);
    await expect(service.renameSelf(token, ' Ada ')).resolves.toEqual({
      displayName: 'Ada',
    });
    expect(rows[0].displayName).toBe('Ada');
    expect(prisma.guestInvitation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: INVITATION },
        data: expect.objectContaining({
          events: {
            create: {
              type: 'renamed',
              details: { byGuest: true, displayName: 'Ada' },
            },
          },
        }) as unknown,
      }),
    );
    expect(updateParticipant).toHaveBeenCalledWith(
      'alcantara-main',
      `guest-${INVITATION}`,
      { name: 'Ada' },
    );
    await expect(service.renameSelf(token, '  ')).rejects.toThrow(
      'displayName is required.',
    );
  });

  it('a guest token cannot rename someone else: it reaches only its own invitation', async () => {
    const mine = row();
    const theirs = row({
      id: OTHER,
      slotNumber: 2,
      displayName: 'Invitado 2',
      activeSessionId: 'session-two',
    });
    const { service, prisma } = serviceWith([mine, theirs]);
    await service.renameSelf(
      service['signSessionToken'](INVITATION, SESSION),
      'Ada',
    );
    expect(mine.displayName).toBe('Ada');
    expect(theirs.displayName).toBe('Invitado 2');
    // A token forged for the other invitation with this guest's session is refused, and so is a tampered one.
    await expect(
      service.renameSelf(
        service['signSessionToken'](OTHER, SESSION),
        'Mallory',
      ),
    ).rejects.toThrow('Guest session is inactive.');
    const own = service['signSessionToken'](INVITATION, SESSION);
    await expect(
      service.renameSelf(own.replace(INVITATION, OTHER), 'Mallory'),
    ).rejects.toThrow();
    expect(theirs.displayName).toBe('Invitado 2');
    expect(prisma.guestInvitation.update).toHaveBeenCalledTimes(1);
  });
});
