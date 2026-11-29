/**
 * Per-guest solo for the operator's monitor (gaulatti/alcantara#901). Solo is heard only in this operator's ears.
 * It never changes Program, the mix-minus tracks, a return, or what any guest hears: nothing here publishes,
 * mutes or calls the server. Soloing guests mutes the others in the monitor; with no solo, every guest is audible.
 */
export type SoloState = ReadonlySet<string>;

export const NO_SOLO: SoloState = new Set();

/** Turns one guest's solo on or off; other soloed guests keep theirs. */
export function toggleSolo(state: SoloState, identity: string): SoloState {
  const next = new Set(state);
  if (next.has(identity)) next.delete(identity);
  else next.add(identity);
  return next;
}

/** Clears every solo, so all guests are audible in the monitor again. */
export function clearSolo(): SoloState {
  return NO_SOLO;
}

/**
 * The guests the monitor plays, in the order given. With no solo, all guests play. With solo, only soloed guests play.
 * A soloed guest who has left the room is simply absent from `guests` and so drops out without error.
 */
export function audibleGuests(state: SoloState, guests: readonly string[]): string[] {
  if (state.size === 0) return [...guests];
  return guests.filter((identity) => state.has(identity));
}

/** Keeps only solos for guests still in the room, so a leaving soloed guest does not leave a ghost solo. */
export function pruneSolo(state: SoloState, guests: readonly string[]): SoloState {
  const present = new Set(guests);
  const next = new Set([...state].filter((identity) => present.has(identity)));
  return next.size === state.size ? state : next;
}
