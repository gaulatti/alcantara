import { isPan, panOf } from '../../models/pan';
import type { SourceKey } from '../../models/routes';

// gaulatti/alcantara#902: where each source sits in the stereo field of the Program output page, from `pans` of
// POST /webrtc/renderer-state and of the `pans_changed` event. Both carry every stored pan, so each replaces the last.

export type ProgramPanMap = ReadonlyMap<SourceKey, number>;

/** The stored pans; anything malformed or out of range is left out, so its source stays centred. */
export function parseProgramPans(value: unknown): ProgramPanMap {
  const pans = new Map<SourceKey, number>();
  if (!Array.isArray(value)) return pans;
  for (const entry of value) {
    const { sourceKey, pan } = (entry ?? {}) as { sourceKey?: unknown; pan?: unknown };
    if (typeof sourceKey === 'string' && isPan(pan)) pans.set(sourceKey as SourceKey, pan);
  }
  return pans;
}

/** One source's position on the output; centre when it has none. */
export function programPan(pans: ProgramPanMap, kind: 'guest' | 'external', id: unknown): number {
  return panOf(pans, `${kind}:${String(id)}` as SourceKey);
}
