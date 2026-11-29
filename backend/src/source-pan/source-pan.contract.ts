// Per-source stereo pan (gaulatti/alcantara#902). Stored beside the routing contract (#899), not inside it: pan does not
// wait on SourceRoute. A source is keyed as the routing contract keys it: `guest:<slot>` or `external:<uuid>`.
// Pan applies where output is stereo (the operator's monitor, the TV Program bus, recordings). It does not touch the
// mono radio feed.

export const PAN_MIN = -1;
export const PAN_MAX = 1;
export const PAN_CENTRE = 0;

const GUEST_SLOTS = 6;
const GUEST_KEY = /^guest:([1-9]\d*)$/;
const EXTERNAL_KEY =
  /^external:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type SourceKey = `guest:${number}` | `external:${string}`;

export interface SourcePan {
  sourceKey: SourceKey;
  pan: number;
  updatedAt: string;
}

export interface ProgramPans {
  programId: string;
  pans: SourcePan[];
}

/** The source key, or `null` when the value is not one the routing contract names. */
export function parseSourceKey(value: unknown): SourceKey | null {
  if (typeof value !== 'string') return null;
  const guest = GUEST_KEY.exec(value);
  if (guest)
    return Number(guest[1]) <= GUEST_SLOTS ? (value as SourceKey) : null;
  return EXTERNAL_KEY.test(value) ? (value as SourceKey) : null;
}

/** The pan position, or `null` when it is not a finite number in [-1, 1]. Out of range is refused, never clamped. */
export function parsePan(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value < PAN_MIN || value > PAN_MAX ? null : value;
}
