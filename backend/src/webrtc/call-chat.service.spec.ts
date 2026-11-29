import { testDatabaseUrl } from '../../test/test-database';
import { isolateEnv } from '../../test/env-isolation';
const restoreEnv = isolateEnv();
afterAll(restoreEnv);
import { randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { IS_PUBLIC_KEY } from '../auth/public.decorator';
import { REQUIRED_PERMISSION_KEY } from '../auth/require-permission.decorator';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { PrismaService } from '../prisma.service';
import { CallChatController } from './call-chat.controller';
import {
  CHAT_BODY_MAX,
  CHAT_GUEST_PER_MINUTE,
  CHAT_LIST_LIMIT,
  CallChatService,
} from './call-chat.service';
import type { WebrtcService } from './webrtc.service';

// The call chat (gaulatti/alcantara#895) against PostgreSQL: who sees which message is decided by its queries.
describe('call chat, against Postgres', () => {
  const programId = `chat-${randomUUID().slice(0, 8)}`;
  const elsewhere = `${programId}-other`;
  let prisma: PrismaService;
  let metrics: ManagedMetricsService;
  let chat: CallChatService;
  // The session check itself is WebrtcService's (its own specs); here a session token names its invitation.
  const webrtc = {
    requireActiveSession: async (token: unknown) => {
      const invitation = await prisma.guestInvitation.findFirst({
        where: { id: String(token), revokedAt: null },
      });
      if (!invitation) throw new UnauthorizedException();
      return { invitation, sessionId: 'session' };
    },
  } as unknown as WebrtcService;

  const guest = async (
    name: string,
    over: {
      admittedAt?: Date | null;
      programId?: string;
      revokedAt?: Date;
    } = {},
  ) => {
    const id = randomUUID();
    await prisma.guestInvitation.create({
      data: {
        id,
        tokenHash: randomUUID(),
        programId,
        displayName: name,
        expiresAt: new Date(Date.now() + 3_600_000),
        admittedAt: new Date(Date.now() - 1_000),
        createdByIdentity: 'operator-fixture',
        ...over,
      },
    });
    return id;
  };
  const bodies = (list: { messages: { body: string }[] }) =>
    list.messages.map((message) => message.body);

  const savedDatabaseUrl = process.env.DATABASE_URL;
  beforeAll(async () => {
    process.env.DATABASE_URL = testDatabaseUrl();
    prisma = new PrismaService();
    await prisma.$connect();
  });
  beforeEach(async () => {
    await prisma.callChatMessage.deleteMany({
      where: { programId: { in: [programId, elsewhere] } },
    });
    await prisma.guestInvitation.deleteMany({
      where: { programId: { in: [programId, elsewhere] } },
    });
    metrics = new ManagedMetricsService();
    chat = new CallChatService(prisma, webrtc, metrics);
  });
  afterAll(async () => {
    await prisma.callChatMessage.deleteMany({
      where: { programId: { in: [programId, elsewhere] } },
    });
    await prisma.guestInvitation.deleteMany({
      where: { programId: { in: [programId, elsewhere] } },
    });
    await prisma.$disconnect();
    if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedDatabaseUrl;
  });

  it('shows general to every admitted guest and a direct thread only to its guest', async () => {
    const ada = await guest('Ada');
    const bo = await guest('Bo');
    await chat.sendFromStudio({ programId, body: 'to everyone' });
    await chat.sendFromStudio({
      programId,
      invitationId: ada,
      body: 'for Ada',
    });
    await chat.sendFromGuest({
      sessionToken: bo,
      thread: 'general',
      body: 'Bo to all',
    });
    await chat.sendFromGuest({
      sessionToken: bo,
      thread: 'studio',
      body: 'Bo to studio',
    });

    expect(bodies(await chat.listForGuest(ada))).toEqual([
      'to everyone',
      'for Ada',
      'Bo to all',
    ]);
    expect(bodies(await chat.listForGuest(bo))).toEqual([
      'to everyone',
      'Bo to all',
      'Bo to studio',
    ]);
    const studio = await chat.listForStudio(programId);
    expect(bodies(studio)).toEqual([
      'to everyone',
      'for Ada',
      'Bo to all',
      'Bo to studio',
    ]);
    expect(
      studio.messages.map((m) => [m.thread, m.author, m.authorName]),
    ).toEqual([
      ['general', 'studio', 'Studio'],
      ['direct', 'studio', 'Studio'],
      ['general', 'guest', 'Bo'],
      ['direct', 'guest', 'Bo'],
    ]);
    // A guest's own message to the studio is in their thread, nobody else's.
    expect(studio.messages[3].invitationId).toBe(bo);
  });

  it('gives a waiting guest their direct thread only, and general from admission on', async () => {
    const waiting = await guest('Cy', { admittedAt: null });
    await chat.sendFromStudio({ programId, body: 'said before Cy was in' });
    await chat.sendFromStudio({
      programId,
      invitationId: waiting,
      body: 'one moment',
    });
    await chat.sendFromGuest({
      sessionToken: waiting,
      thread: 'studio',
      body: 'ready',
    });
    await expect(
      chat.sendFromGuest({
        sessionToken: waiting,
        thread: 'general',
        body: 'hello all',
      }),
    ).rejects.toMatchObject({ status: 403 });
    const before = await chat.listForGuest(waiting);
    expect(before.general).toBe(false);
    expect(bodies(before)).toEqual(['one moment', 'ready']);

    await prisma.guestInvitation.update({
      where: { id: waiting },
      data: { admittedAt: new Date(Date.now() + 5) },
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    await chat.sendFromStudio({ programId, body: 'welcome' });
    const after = await chat.listForGuest(waiting);
    expect(after.general).toBe(true);
    expect(bodies(after)).toEqual(['one moment', 'ready', 'welcome']);
  });

  it('keeps programs apart and refuses a thread for another program or a revoked guest', async () => {
    const ada = await guest('Ada');
    const foreign = await guest('Dee', { programId: elsewhere });
    const gone = await guest('Eve', { revokedAt: new Date() });
    await chat.sendFromStudio({ programId: elsewhere, body: 'other program' });
    expect(bodies(await chat.listForGuest(ada))).toEqual([]);
    expect(bodies(await chat.listForStudio(programId))).toEqual([]);
    for (const invitationId of [foreign, gone, randomUUID()])
      await expect(
        chat.sendFromStudio({ programId, invitationId, body: 'x' }),
      ).rejects.toMatchObject({ status: 404 });
    await expect(chat.listForGuest(gone)).rejects.toMatchObject({
      status: 401,
    });
    await expect(
      chat.sendFromGuest({ sessionToken: gone, thread: 'studio', body: 'x' }),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      chat.sendFromStudio({ programId, invitationId: 7, body: 'x' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(chat.listForStudio('a/b')).rejects.toMatchObject({
      status: 400,
    });
  });

  it('takes one line of 1 to 500 characters and limits how often a guest sends', async () => {
    const ada = await guest('Ada');
    for (const body of [
      '',
      '   ',
      'x'.repeat(CHAT_BODY_MAX + 1),
      42,
      undefined,
    ])
      await expect(
        chat.sendFromGuest({ sessionToken: ada, thread: 'studio', body }),
      ).rejects.toMatchObject({ status: 400 });
    await expect(
      chat.sendFromGuest({ sessionToken: ada, thread: 'direct', body: 'x' }),
    ).rejects.toMatchObject({ status: 400 });
    const sent = await chat.sendFromStudio({
      programId,
      body: '  two\n\tlines\u0000 <b>  ',
    });
    expect(sent.body).toBe('two lines  <b>');
    await chat.sendFromStudio({ programId, body: 'x'.repeat(CHAT_BODY_MAX) });

    for (let i = 0; i < CHAT_GUEST_PER_MINUTE; i += 1)
      await chat.sendFromGuest({
        sessionToken: ada,
        thread: 'general',
        body: `m${i}`,
      });
    await expect(
      chat.sendFromGuest({
        sessionToken: ada,
        thread: 'studio',
        body: 'one more',
      }),
    ).rejects.toMatchObject({ status: 429 });

    const text = await metrics.render('');
    const count = (labels: string) =>
      Number(
        new RegExp(
          `alcantara_webrtc_chat_messages_total\\{${labels}\\} (\\d+)`,
        ).exec(text)?.[1],
      );
    expect(count('author="guest",thread="general",result="sent"')).toBe(
      CHAT_GUEST_PER_MINUTE,
    );
    expect(count('author="studio",thread="general",result="sent"')).toBe(2);
    expect(count('author="guest",thread="direct",result="rejected"')).toBe(6);
  });

  it(`lists the newest ${CHAT_LIST_LIMIT}, oldest first`, async () => {
    await prisma.callChatMessage.createMany({
      data: Array.from({ length: CHAT_LIST_LIMIT + 5 }, (_, i) => ({
        programId,
        authorName: 'Studio',
        body: `n${i}`,
      })),
    });
    const listed = bodies(await chat.listForStudio(programId));
    expect(listed).toHaveLength(CHAT_LIST_LIMIT);
    expect([listed[0], listed.at(-1)]).toEqual([
      'n5',
      `n${CHAT_LIST_LIMIT + 4}`,
    ]);
  });
});

describe('call chat input guards', () => {
  it.each([undefined, null, 42, ['main'], { programId: 'main' }])(
    'refuses a program id that is not a string (%j), reading nothing',
    async (programId) => {
      const findMany = jest.fn();
      const guarded = new CallChatService(
        { callChatMessage: { findMany } } as never,
        {} as never,
        {} as never,
      );
      await expect(guarded.listForStudio(programId)).rejects.toMatchObject({
        status: 400,
        message: 'Invalid programId.',
      });
      expect(findMany).not.toHaveBeenCalled();
    },
  );
});

describe('call chat routes', () => {
  const handler = (name: keyof CallChatController) =>
    Object.getOwnPropertyDescriptor(CallChatController.prototype, name)!
      .value as object;
  const permission = (name: keyof CallChatController) =>
    (Reflect.getMetadata(REQUIRED_PERMISSION_KEY, handler(name)) ??
      Reflect.getMetadata(
        REQUIRED_PERMISSION_KEY,
        CallChatController,
      )) as string;

  it('keeps the studio routes behind the calls permissions and the guest routes on the session alone', () => {
    expect(permission('list')).toBe(ALCANTARA_PERMISSIONS.webrtc.read);
    expect(permission('send')).toBe(ALCANTARA_PERMISSIONS.webrtc.operate);
    for (const name of ['list', 'send'] as const)
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler(name))).toBeUndefined();
    for (const name of ['listForGuest', 'sendFromGuest'] as const)
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler(name))).toBe(true);
  });

  it('passes each request to the service', () => {
    const service = {
      listForStudio: jest.fn(),
      sendFromStudio: jest.fn(),
      listForGuest: jest.fn(),
      sendFromGuest: jest.fn(),
    };
    const controller = new CallChatController(
      service as unknown as CallChatService,
    );
    void controller.list('main');
    void controller.send({ body: 'x' });
    void controller.send(undefined as never);
    void controller.listForGuest({ sessionToken: 't' });
    void controller.listForGuest(undefined as never);
    void controller.sendFromGuest({ sessionToken: 't' });
    void controller.sendFromGuest(undefined as never);
    expect(service.listForStudio).toHaveBeenCalledWith('main');
    expect(service.sendFromStudio.mock.calls).toEqual([[{ body: 'x' }], [{}]]);
    expect(service.listForGuest.mock.calls).toEqual([['t'], [undefined]]);
    expect(service.sendFromGuest.mock.calls).toEqual([
      [{ sessionToken: 't' }],
      [{}],
    ]);
  });
});
