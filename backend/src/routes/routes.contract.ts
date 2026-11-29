/**
 * The routing contract (gaulatti/alcantara#899, calls #4): what a source is, and what its Preview and Program route
 * says, independent of scenes. Other calls features code against these names: audio buses (#3), audio-follow-video
 * (#7) and readiness-gated TAKE (#8, through `TakeGate` in take-gate.ts).
 */
import { BadRequestException } from '@nestjs/common';

/** A guest's slot, as the guest invitations number them. */
export const GUEST_SLOTS = 6;

/**
 * A source's stable key, never a LiveKit participant or track id: a guest by its slot (`guest:2`), so its route
 * survives a rejoin or a new invitation in the same slot, or an external source by its id (`external:<uuid>`).
 */
export type SourceKey = `guest:${number}` | `external:${string}`;

const GUEST_KEY = /^guest:([1-9]\d*)$/;
const EXTERNAL_KEY =
  /^external:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `value` is a source key: a guest slot 1..GUEST_SLOTS, or an external source's id. */
export function isSourceKey(value: unknown): value is SourceKey {
  if (typeof value !== 'string') return false;
  const guest = GUEST_KEY.exec(value);
  if (guest) return Number(guest[1]) <= GUEST_SLOTS;
  return EXTERNAL_KEY.test(value);
}

/** A source key from a request, or a 400. */
export function parseSourceKey(value: unknown): SourceKey {
  if (!isSourceKey(value)) {
    throw new BadRequestException(
      'A source is guest:<slot 1-6> or external:<source id>',
    );
  }
  return value;
}

/** A guest's key for its slot. */
export function guestKey(slotNumber: number): SourceKey {
  return parseSourceKey(`guest:${slotNumber}`);
}

/** A source's route: Preview is set freely; Program is turned on only by TAKE, and off directly. */
export interface SourceRoute {
  sourceKey: SourceKey;
  previewVideo: boolean;
  previewAudio: boolean;
  programVideo: boolean;
  programAudio: boolean;
  /** #7: Program audio follows Program video on every TAKE and every off. Stored by #4. */
  audioFollowsVideo: boolean;
  updatedAt: string;
}

/** A source's connection, read from the guest's session or the external source's lifecycle. */
export const SOURCE_ONLINE_STATES = [
  'connected',
  'reconnecting',
  'offline',
  'unknown',
] as const;
export type SourceOnline = (typeof SOURCE_ONLINE_STATES)[number];

/** A program's routes: every known source, with its route if it has one (`null`: never routed). */
export interface ProgramRoutes {
  programId: string;
  version: number;
  sources: Array<{
    sourceKey: SourceKey;
    online: SourceOnline;
    route: SourceRoute | null;
  }>;
}
