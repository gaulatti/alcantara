import { UnauthorizedException } from '@nestjs/common';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { IS_PUBLIC_KEY } from '../auth/public.decorator';
import { REQUIRED_PERMISSION_KEY } from '../auth/require-permission.decorator';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { CallChatController } from './call-chat.controller';
import {
  CHAT_BODY_MAX,
  CHAT_GUEST_PER_MINUTE,
  CHAT_LIST_LIMIT,
  CallChatService,
} from './call-chat.service';
import type { WebrtcService } from './webrtc.service';

// The call chat (gaulatti/alcantara#895) on a stand-in client: the queries it asks, and what it does with the answers.
// What PostgreSQL returns for those queries is in call-chat.service.db.spec.ts.
describe('call chat, on a stand-in client', () => {
  const NOW = new Date('2026-12-15T12:00:00.000Z');
  const ADMITTED = new Date('2026-12-15T11:00:00.000Z');
  type Invitation = {
    id: string;
    programId: string;
    displayName: string;
    admittedAt: Date | null;
  };
  const invitations: Record<string, Invitation> = {
    ada: {
      id: 'ada',
      programId: 'main',
      displayName: 'Ada',
      admittedAt: ADMITTED,
    },
    cy: { id: 'cy', programId: 'main', displayName: 'Cy', admittedAt: null },
  };
  const row = (over: Record<string, unknown> = {}) => ({
    id: 1,
    invitationId: null,
    authorId: null,
    authorName: 'Studio',
    body: 'hi',
    createdAt: NOW,
    ...over,
  });

  const build = () => {
    const prisma = {
      guestInvitation: { findFirst: jest.fn().mockResolvedValue(null) },
      callChatMessage: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve(row({ id: 9, ...data })),
        ),
      },
    };
    const webrtc = {
      requireActiveSession: jest.fn((token: unknown) => {
        const invitation = invitations[String(token)];
        if (!invitation) return Promise.reject(new UnauthorizedException());
        return Promise.resolve({ invitation, sessionId: 'session' });
      }),
    };
    const metrics = new ManagedMetricsService();
    const chat = new CallChatService(
      prisma as never,
      webrtc as unknown as WebrtcService,
      metrics,
    );
    const counted = async (labels: string) =>
      Number(
        new RegExp(
          `alcantara_webrtc_chat_messages_total\\{${labels}\\} (\\d+)`,
        ).exec(await metrics.render(''))?.[1] ?? 0,
      );
    return { prisma, chat, counted };
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('lists the newest messages of the program for the studio, oldest first', async () => {
    const { prisma, chat } = build();
    prisma.callChatMessage.findMany.mockResolvedValue([
      row({ id: 3, invitationId: 'ada', authorId: 'ada', authorName: 'Ada' }),
      row({ id: 2, invitationId: 'ada' }),
      row({ id: 1 }),
    ]);
    const listed = await chat.listForStudio('main');
    expect(prisma.callChatMessage.findMany).toHaveBeenCalledWith({
      where: { programId: 'main' },
      orderBy: { id: 'desc' },
      take: CHAT_LIST_LIMIT,
    });
    expect(
      listed.messages.map((m) => [m.id, m.thread, m.author, m.authorName]),
    ).toEqual([
      [1, 'general', 'studio', 'Studio'],
      [2, 'direct', 'studio', 'Studio'],
      [3, 'direct', 'guest', 'Ada'],
    ]);
    expect(listed.messages[0].createdAt).toBe(NOW.toISOString());
  });

  it('shows an admitted guest their own thread and general from admission on, a waiting guest their thread only', async () => {
    const { prisma, chat } = build();
    await expect(chat.listForGuest('ada')).resolves.toEqual({
      general: true,
      you: 'ada',
      messages: [],
    });
    expect(prisma.callChatMessage.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          programId: 'main',
          OR: [
            { invitationId: 'ada' },
            { invitationId: null, createdAt: { gte: ADMITTED } },
          ],
        },
      }),
    );
    await expect(chat.listForGuest('cy')).resolves.toMatchObject({
      general: false,
      you: 'cy',
    });
    expect(prisma.callChatMessage.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { programId: 'main', OR: [{ invitationId: 'cy' }] },
      }),
    );
    await expect(chat.listForGuest('gone')).rejects.toMatchObject({
      status: 401,
    });
  });

  it('sends from the studio to general, or to a guest of this program that is not revoked', async () => {
    const { prisma, chat, counted } = build();
    await expect(
      chat.sendFromStudio({
        programId: 'main',
        body: '  two\n\tlines\u0000 <b>  ',
      }),
    ).resolves.toMatchObject({
      id: 9,
      thread: 'general',
      author: 'studio',
      body: 'two lines  <b>',
    });
    expect(prisma.guestInvitation.findFirst).not.toHaveBeenCalled();
    expect(prisma.callChatMessage.create).toHaveBeenLastCalledWith({
      data: {
        programId: 'main',
        invitationId: null,
        authorId: null,
        authorName: 'Studio',
        body: 'two lines  <b>',
      },
    });

    await expect(
      chat.sendFromStudio({ programId: 'main', invitationId: 'x', body: 'x' }),
    ).rejects.toMatchObject({ status: 404 });
    expect(prisma.guestInvitation.findFirst).toHaveBeenCalledWith({
      where: { id: 'x', programId: 'main', revokedAt: null },
      select: { id: true },
    });
    prisma.guestInvitation.findFirst.mockResolvedValueOnce({ id: 'ada' });
    await expect(
      chat.sendFromStudio({
        programId: 'main',
        invitationId: 'ada',
        body: 'for Ada',
      }),
    ).resolves.toMatchObject({ thread: 'direct', invitationId: 'ada' });
    await expect(
      chat.sendFromStudio({ programId: 'main', invitationId: 7, body: 'x' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      chat.sendFromStudio({ programId: 'a/b', body: 'x' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(
      await counted('author="studio",thread="general",result="sent"'),
    ).toBe(1);
    expect(await counted('author="studio",thread="direct",result="sent"')).toBe(
      1,
    );
  });

  it('sends a guest message to general or their own thread, and general only once admitted', async () => {
    const { prisma, chat, counted } = build();
    await expect(
      chat.sendFromGuest({
        sessionToken: 'ada',
        thread: 'general',
        body: 'all',
      }),
    ).resolves.toMatchObject({
      thread: 'general',
      author: 'guest',
      authorName: 'Ada',
    });
    await expect(
      chat.sendFromGuest({
        sessionToken: 'cy',
        thread: 'studio',
        body: 'ready',
      }),
    ).resolves.toMatchObject({ thread: 'direct', invitationId: 'cy' });
    expect(
      prisma.callChatMessage.create.mock.calls.map(([call]) => call),
    ).toEqual([
      {
        data: {
          programId: 'main',
          invitationId: null,
          authorId: 'ada',
          authorName: 'Ada',
          body: 'all',
        },
      },
      {
        data: {
          programId: 'main',
          invitationId: 'cy',
          authorId: 'cy',
          authorName: 'Cy',
          body: 'ready',
        },
      },
    ]);
    await expect(
      chat.sendFromGuest({ sessionToken: 'cy', thread: 'general', body: 'hi' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      chat.sendFromGuest({ sessionToken: 'ada', thread: 'direct', body: 'x' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      chat.sendFromGuest({ sessionToken: 'gone', thread: 'studio', body: 'x' }),
    ).rejects.toMatchObject({ status: 401 });
    expect(
      await counted('author="guest",thread="general",result="rejected"'),
    ).toBe(1);
  });

  it('takes one line of 1 to 500 characters', async () => {
    const { prisma, chat, counted } = build();
    for (const body of [
      '',
      '   ',
      'x'.repeat(CHAT_BODY_MAX + 1),
      42,
      undefined,
    ])
      await expect(
        chat.sendFromGuest({ sessionToken: 'ada', thread: 'studio', body }),
      ).rejects.toMatchObject({ status: 400 });
    await expect(
      chat.sendFromStudio({
        programId: 'main',
        body: 'x'.repeat(CHAT_BODY_MAX),
      }),
    ).resolves.toMatchObject({ body: 'x'.repeat(CHAT_BODY_MAX) });
    expect(prisma.callChatMessage.count).not.toHaveBeenCalled();
    expect(
      await counted('author="guest",thread="direct",result="rejected"'),
    ).toBe(5);
  });

  it(`limits a guest to ${CHAT_GUEST_PER_MINUTE} messages a minute`, async () => {
    const { prisma, chat, counted } = build();
    prisma.callChatMessage.count.mockResolvedValueOnce(
      CHAT_GUEST_PER_MINUTE - 1,
    );
    await chat.sendFromGuest({
      sessionToken: 'ada',
      thread: 'studio',
      body: 'ok',
    });
    expect(prisma.callChatMessage.count).toHaveBeenCalledWith({
      where: {
        authorId: 'ada',
        createdAt: { gt: new Date(NOW.getTime() - 60_000) },
      },
    });
    prisma.callChatMessage.count.mockResolvedValueOnce(CHAT_GUEST_PER_MINUTE);
    await expect(
      chat.sendFromGuest({
        sessionToken: 'ada',
        thread: 'general',
        body: 'more',
      }),
    ).rejects.toMatchObject({ status: 429 });
    expect(prisma.callChatMessage.create).toHaveBeenCalledTimes(1);
    expect(
      await counted('author="guest",thread="general",result="rejected"'),
    ).toBe(1);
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
