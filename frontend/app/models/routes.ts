/**
 * The routing contract's client side (gaulatti/alcantara#899, calls #4), mirroring backend/src/routes/routes.contract.ts:
 * a source's stable key, its Preview and Program route, and its connection.
 */

/** A guest's slot, as the guest invitations number them. */
export const GUEST_SLOTS = 6;

/** A guest by its slot (`guest:2`), or an external source by its id (`external:<uuid>`); never a LiveKit identity. */
export type SourceKey = `guest:${number}` | `external:${string}`;

const GUEST_KEY = /^guest:([1-9]\d*)$/;
const EXTERNAL_KEY = /^external:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isSourceKey(value: unknown): value is SourceKey {
  if (typeof value !== 'string') return false;
  const guest = GUEST_KEY.exec(value);
  if (guest) return Number(guest[1]) <= GUEST_SLOTS;
  return EXTERNAL_KEY.test(value);
}

export interface SourceRoute {
  sourceKey: SourceKey;
  previewVideo: boolean;
  previewAudio: boolean;
  programVideo: boolean;
  programAudio: boolean;
  /** #7: Program audio follows Program video. */
  audioFollowsVideo: boolean;
  updatedAt: string;
}

export const SOURCE_ONLINE_STATES = ['connected', 'reconnecting', 'offline', 'unknown'] as const;
export type SourceOnline = (typeof SOURCE_ONLINE_STATES)[number];

export interface ProgramRoutes {
  programId: string;
  version: number;
  sources: Array<{ sourceKey: SourceKey; online: SourceOnline; route: SourceRoute | null }>;
}

/** The `routes_changed` event on the program's streams; the public stream carries the Program fields only. */
export interface RoutesChangedEvent {
  type: 'routes_changed';
  programId: string;
  version: number;
  routes: Array<Pick<SourceRoute, 'sourceKey' | 'programVideo' | 'programAudio'> & Partial<SourceRoute>>;
}
