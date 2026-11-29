import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { PrismaService } from '../prisma.service';
import { validProgramId } from '../program/program-id';
import { WebrtcService } from './webrtc.service';

export const CHAT_BODY_MAX = 500;
export const CHAT_LIST_LIMIT = 100;
export const CHAT_GUEST_PER_MINUTE = 20;
/** What guests see as the studio's name: no operator identity reaches a guest page. */
export const CHAT_STUDIO_NAME = 'Studio';

export type ChatThread = 'general' | 'direct';

export type ChatMessage = {
  id: number;
  thread: ChatThread;
  /** For a direct message, the guest whose thread it is. */
  invitationId: string | null;
  author: 'studio' | 'guest';
  authorId: string | null;
  authorName: string;
  body: string;
  createdAt: string;
};

type Row = {
  id: number;
  invitationId: string | null;
  authorId: string | null;
  authorName: string;
  body: string;
  createdAt: Date;
};

/**
 * The call chat (gaulatti/alcantara#895). A program has a general chat, between the studio and every admitted guest,
 * and one direct thread per guest with the studio. What a guest may see is decided here, from their session's own
 * invitation, never from anything the request says. A list is the newest messages the caller may see, so a client
 * replaces its copy and never misses one committed out of order.
 */
@Injectable()
export class CallChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly webrtc: WebrtcService,
    private readonly metrics: ManagedMetricsService,
  ) {}

  async listForStudio(programIdValue: unknown) {
    const programId = this.programId(programIdValue);
    return { messages: await this.newest({ programId }) };
  }

  async sendFromStudio(body: Record<string, unknown>) {
    const programId = this.programId(body.programId);
    let invitationId: string | null = null;
    if (body.invitationId !== null && body.invitationId !== undefined) {
      if (typeof body.invitationId !== 'string')
        throw new BadRequestException('Invalid invitationId.');
      const invitation = await this.prisma.guestInvitation.findFirst({
        where: { id: body.invitationId, programId, revokedAt: null },
        select: { id: true },
      });
      if (!invitation) throw new NotFoundException('Invitation not found.');
      invitationId = invitation.id;
    }
    const thread: ChatThread = invitationId ? 'direct' : 'general';
    const text = this.text(body.body, 'studio', thread);
    return this.store('studio', {
      programId,
      invitationId,
      authorId: null,
      authorName: CHAT_STUDIO_NAME,
      body: text,
    });
  }

  async listForGuest(sessionToken: unknown) {
    const { invitation } = await this.webrtc.requireActiveSession(sessionToken);
    const visible: Prisma.CallChatMessageWhereInput[] = [
      { invitationId: invitation.id },
    ];
    // General from the moment they were admitted: never what was said before they joined.
    if (invitation.admittedAt)
      visible.push({
        invitationId: null,
        createdAt: { gte: invitation.admittedAt },
      });
    return {
      general: invitation.admittedAt !== null,
      you: invitation.id,
      messages: await this.newest({
        programId: invitation.programId,
        OR: visible,
      }),
    };
  }

  async sendFromGuest(body: Record<string, unknown>) {
    const { invitation } = await this.webrtc.requireActiveSession(
      body.sessionToken,
    );
    if (body.thread !== 'general' && body.thread !== 'studio')
      throw new BadRequestException('thread must be "general" or "studio".');
    const thread: ChatThread = body.thread === 'general' ? 'general' : 'direct';
    if (thread === 'general' && !invitation.admittedAt) {
      this.metrics.recordCallChatMessage('guest', thread, 'rejected');
      throw new ForbiddenException(
        'The general chat opens when the studio admits you.',
      );
    }
    const text = this.text(body.body, 'guest', thread);
    const recent = await this.prisma.callChatMessage.count({
      where: {
        authorId: invitation.id,
        createdAt: { gt: new Date(Date.now() - 60_000) },
      },
    });
    if (recent >= CHAT_GUEST_PER_MINUTE) {
      this.metrics.recordCallChatMessage('guest', thread, 'rejected');
      throw new HttpException(
        'Too many messages. Wait a moment.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return this.store('guest', {
      programId: invitation.programId,
      invitationId: thread === 'direct' ? invitation.id : null,
      authorId: invitation.id,
      authorName: invitation.displayName,
      body: text,
    });
  }

  private async store(
    author: 'studio' | 'guest',
    data: Prisma.CallChatMessageCreateInput,
  ) {
    const row = await this.prisma.callChatMessage.create({ data });
    this.metrics.recordCallChatMessage(
      author,
      row.invitationId ? 'direct' : 'general',
      'sent',
    );
    return this.present(row);
  }

  private async newest(where: Prisma.CallChatMessageWhereInput) {
    const rows = await this.prisma.callChatMessage.findMany({
      where,
      orderBy: { id: 'desc' },
      take: CHAT_LIST_LIMIT,
    });
    return rows.reverse().map((row) => this.present(row));
  }

  private present(row: Row): ChatMessage {
    return {
      id: row.id,
      thread: row.invitationId ? 'direct' : 'general',
      invitationId: row.invitationId,
      author: row.authorId ? 'guest' : 'studio',
      authorId: row.authorId,
      authorName: row.authorName,
      body: row.body,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private programId(value: unknown) {
    const programId = typeof value === 'string' ? validProgramId(value) : null;
    if (programId === null) throw new BadRequestException('Invalid programId.');
    return programId;
  }

  /** One line of 1 to 500 characters: control characters become spaces. */
  private text(value: unknown, author: 'studio' | 'guest', thread: ChatThread) {
    const text =
      typeof value === 'string' ? value.replace(/\p{Cc}+/gu, ' ').trim() : '';
    if (!text || text.length > CHAT_BODY_MAX) {
      this.metrics.recordCallChatMessage(author, thread, 'rejected');
      throw new BadRequestException(
        `A message is 1 to ${CHAT_BODY_MAX} characters.`,
      );
    }
    return text;
  }
}
