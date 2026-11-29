/**
 * Readiness for TAKE (gaulatti/alcantara#900, calls #8). Replaces `NoReadinessTakeGate` as the `TAKE_GATE` provider.
 * A source is ready when it can go to Program now:
 *   - guest:<slot>: a guest in that slot is connected, admitted (not screening) and publishes an unmuted track;
 *   - external:<id>: the source is linked to this program, not revoked, its lifecycle is connected or degraded, and its
 *     health is not unavailable.
 * A state that cannot be read is not ready. Reasons name the condition, never an identifier or a secret.
 */
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { readProgramTeam } from '../tenancy/program-team';
import { forTeam } from '../tenancy/scoped-prisma';
import { WebrtcService } from '../webrtc/webrtc.service';
import type { SourceKey } from './routes.contract';
import type { SourceTakeCheck, TakeGate, TakeGateOptions } from './take-gate';

type Participant = {
  slotNumber: number | null;
  connectionState: string;
  screening?: boolean;
  tracks: Array<{ muted: boolean; source: string }>;
};

export function guestReadiness(
  participant: Participant | undefined,
  requireVideo = false,
): {
  ready: boolean;
  reason?: string;
} {
  if (!participant) return { ready: false, reason: 'guest is not in the room' };
  if (participant.connectionState !== 'connected')
    return { ready: false, reason: 'guest is not connected' };
  if (participant.screening)
    return { ready: false, reason: 'guest is not admitted yet' };
  if (!participant.tracks.some((track) => !track.muted))
    return { ready: false, reason: 'guest publishes no unmuted track' };
  if (
    requireVideo &&
    !participant.tracks.some(
      (track) => !track.muted && track.source === 'camera',
    )
  )
    return { ready: false, reason: 'guest publishes no unmuted video' };
  return { ready: true };
}

export function externalReadiness(
  source: {
    revokedAt: Date | null;
    lifecycle: string;
    health: string;
    programs: unknown[];
  } | null,
): { ready: boolean; reason?: string } {
  if (!source || source.programs.length === 0)
    return { ready: false, reason: 'source is not linked to this program' };
  if (source.revokedAt) return { ready: false, reason: 'source is revoked' };
  if (source.lifecycle !== 'connected' && source.lifecycle !== 'degraded')
    return { ready: false, reason: 'source is not connected' };
  if (source.health === 'unavailable')
    return { ready: false, reason: 'source is unavailable' };
  return { ready: true };
}

/** How long a refused guest state waits before it is read again (see check). */
export const GUEST_RECHECK_MS = 750;

type GuestRead = { guests: Participant[]; unreadable: boolean };

@Injectable()
export class ReadinessTakeGate implements TakeGate {
  private readonly logger = new Logger(ReadinessTakeGate.name);

  constructor(
    private readonly webrtc: WebrtcService,
    private readonly prisma: PrismaService,
  ) {}

  /** The room's guests as the room lists them now. A read that fails is unreadable, not empty. */
  private async readGuests(
    programId: string,
    wanted: boolean,
  ): Promise<GuestRead> {
    if (!wanted) return { guests: [], unreadable: false };
    try {
      const body = (await this.webrtc.listParticipants(programId)) as {
        participants: Participant[];
      };
      return { guests: body.participants, unreadable: false };
    } catch {
      return { guests: [], unreadable: true };
    }
  }

  async check(
    programId: string,
    sourceKeys: SourceKey[],
    options: TakeGateOptions = {},
  ): Promise<SourceTakeCheck[]> {
    const guestKeys = sourceKeys.filter((key) => key.startsWith('guest:'));
    const requireVideo = options.requireVideo === true;
    let read = await this.readGuests(programId, guestKeys.length > 0);
    // A guest who has just joined can be missing from the room's listing, or not yet publishing, for a moment: the
    // same read a second later sees them. One short re-read before refusing a transient guest state keeps that from
    // refusing a TAKE that would pass. A guest waiting to be admitted is real state, and is not re-read.
    const transient = (reason: string | undefined) =>
      reason === 'guest is not in the room' ||
      reason === 'guest is not connected' ||
      reason === 'guest publishes no unmuted track' ||
      reason === 'guest publishes no unmuted video';
    const guestRefusals = (current: GuestRead) =>
      guestKeys.some((key) => {
        const slot = Number(key.slice('guest:'.length));
        return transient(
          guestReadiness(
            current.guests.find((guest) => guest.slotNumber === slot),
            requireVideo,
          ).reason,
        );
      });
    if (!read.unreadable && guestKeys.length && guestRefusals(read)) {
      await new Promise((resolve) => setTimeout(resolve, GUEST_RECHECK_MS));
      read = await this.readGuests(programId, true);
    }
    const guests = read.guests;
    const guestsUnreadable = read.unreadable;
    const checks: SourceTakeCheck[] = [];
    for (const sourceKey of sourceKeys) {
      if (sourceKey.startsWith('guest:')) {
        if (guestsUnreadable) {
          checks.push({
            sourceKey,
            ready: false,
            reason: 'guest state could not be read',
          });
          continue;
        }
        const slot = Number(sourceKey.slice('guest:'.length));
        const result = guestReadiness(
          guests.find((guest) => guest.slotNumber === slot),
          options.requireVideo === true,
        );
        checks.push({ sourceKey, ...result });
        continue;
      }
      const id = sourceKey.slice('external:'.length);
      try {
        const teamId = await readProgramTeam(this.prisma, programId);
        const client =
          teamId && teamId > 0
            ? (forTeam(this.prisma, teamId) as unknown as PrismaService)
            : this.prisma;
        const source = await client.externalSource.findUnique({
          where: { id },
          include: { programs: { where: { programId } } },
        });
        checks.push({ sourceKey, ...externalReadiness(source) });
      } catch {
        checks.push({
          sourceKey,
          ready: false,
          reason: 'source state could not be read',
        });
      }
    }
    this.logger.log(
      `TAKE check on ${programId}: ${checks.filter((check) => check.ready).length}/${checks.length} ready`,
    );
    return checks;
  }
}
