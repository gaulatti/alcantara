import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { RoomServiceClient } from 'livekit-server-sdk';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { PrismaService } from '../prisma.service';
import { WebrtcService } from './webrtc.service';

// #909: exercise the real unique (programId, slotNumber) constraint, not only the delegate mocks.
describe('expired invitation slot reuse against PostgreSQL', () => {
  const programId = `expired-slot-${randomUUID()}`;
  const otherProgramId = `${programId}-other`;
  const operator = {
    subject: 'fictional-operator',
    principalId: 'fictional-principal',
  };
  let prisma: PrismaService;
  let service: WebrtcService;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    jest.spyOn(RoomServiceClient.prototype, 'listRooms').mockResolvedValue([]);
    jest
      .spyOn(RoomServiceClient.prototype, 'createRoom')
      .mockResolvedValue({} as never);
    service = new WebrtcService(
      new ConfigService({
        LIVEKIT_WS_URL: 'ws://localhost:7880',
        LIVEKIT_API_KEY: 'fictional-key',
        LIVEKIT_API_SECRET: 'fictional-secret-at-least-thirty-two-characters',
        WEBRTC_SESSION_SECRET:
          'fictional-session-secret-at-least-thirty-two-characters',
      }),
      prisma,
      new ManagedMetricsService(),
    );
  });

  afterEach(async () => {
    await prisma.guestInvitation.deleteMany({
      where: { programId: { in: [programId, otherProgramId] } },
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await prisma.$disconnect();
  });

  const holder = (program: string, slotNumber: number, expired = true) =>
    prisma.guestInvitation.create({
      data: {
        tokenHash: randomUUID(),
        programId: program,
        slotNumber,
        displayName: 'Fictional Previous Guest',
        expiresAt: new Date(Date.now() + (expired ? -86_400_000 : 86_400_000)),
        createdByIdentity: operator.subject,
      },
    });

  it('rolls back the slot release when the new invitation cannot be persisted', async () => {
    const expired = await holder(programId, 1);
    // A genuine database uniqueness failure after the release, without mocking the transaction or database.
    const hash = jest
      .spyOn(service as unknown as { hash(value: string): string }, 'hash')
      .mockReturnValue(expired.tokenHash);
    try {
      await expect(
        service.createInvitation(operator, {
          programId,
          displayName: 'Fictional Failed Guest',
        }),
      ).rejects.toMatchObject({ code: 'P2002' });
      await expect(
        prisma.guestInvitation.findUniqueOrThrow({ where: { id: expired.id } }),
      ).resolves.toMatchObject({ slotNumber: 1 });
      expect(await prisma.guestInvitation.count({ where: { programId } })).toBe(
        1,
      );
    } finally {
      hash.mockRestore();
    }
  });

  it.each([undefined, 1])(
    'reuses slot %s without touching other slots or programs',
    async (slotNumber) => {
      const expired = await holder(programId, 1);
      const active = await holder(programId, 2, false);
      const untouched = await holder(programId, 3);
      const other = await holder(otherProgramId, 1);

      const created = await service.createInvitation(operator, {
        programId,
        displayName: 'Fictional New Guest',
        slotNumber,
      });

      expect(created).toMatchObject({
        programId,
        slotNumber: 1,
        status: 'available',
      });
      await expect(
        prisma.guestInvitation.findUniqueOrThrow({ where: { id: expired.id } }),
      ).resolves.toMatchObject({
        slotNumber: null,
        expiresAt: expired.expiresAt,
        revokedAt: null,
      });
      for (const row of [active, untouched, other]) {
        await expect(
          prisma.guestInvitation.findUniqueOrThrow({ where: { id: row.id } }),
        ).resolves.toMatchObject({ slotNumber: row.slotNumber });
      }
      await expect(
        service.createInvitation(operator, {
          programId,
          displayName: 'Fictional Conflicting Guest',
          slotNumber: 2,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    },
  );
});
