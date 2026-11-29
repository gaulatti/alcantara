/**
 * The per-source pan contract (gaulatti/alcantara#902), mirroring backend/src/source-pan/source-pan.contract.ts. Pan is
 * keyed by the routing contract's SourceKey (#899) and lives beside it, not inside SourceRoute. It applies where output
 * is stereo (the operator's monitor, the TV Program bus, recordings). It does not touch the mono radio feed.
 */
import type { SourceKey } from './routes';

export const PAN_MIN = -1;
export const PAN_MAX = 1;
export const PAN_CENTRE = 0;

export interface SourcePan {
  sourceKey: SourceKey;
  pan: number;
  updatedAt: string;
}

export interface ProgramPans {
  programId: string;
  pans: SourcePan[];
}

/** A guest slot's key, as the routing contract names it (`guest:2`). */
export function guestSourceKey(slot: number): SourceKey {
  return `guest:${slot}` as SourceKey;
}

/** The stored pan for a source, or centre when no row exists: the contract's default, not an error. */
export function panOf(pans: ReadonlyMap<SourceKey, number>, sourceKey: SourceKey): number {
  return pans.get(sourceKey) ?? PAN_CENTRE;
}

/** A position in [-1, 1]; anything else is refused, never clamped. */
export function isPan(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= PAN_MIN && value <= PAN_MAX;
}
