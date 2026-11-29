/**
 * Per-guest solo for the operator's monitor (gaulatti/alcantara#901). Solo is heard only in this operator's ears.
 * It never changes Program, the mix-minus tracks, a return, or what any guest hears: nothing here publishes,
 * mutes or calls the server. With no solo the monitor is silent; soloing a guest plays that guest alone, and
 * soloing several plays those guests together.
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

/** Clears every solo: the monitor goes silent again. */
export function clearSolo(): SoloState {
  return NO_SOLO;
}

/** The guests the monitor plays, in the order given: exactly the soloed guests who are still in the room. */
export function audibleGuests(state: SoloState, guests: readonly string[]): string[] {
  return guests.filter((identity) => state.has(identity));
}

/** Keeps only solos for guests still in the room, so a leaving soloed guest does not leave a ghost solo. */
export function pruneSolo(state: SoloState, guests: readonly string[]): SoloState {
  const present = new Set(guests);
  const next = new Set([...state].filter((identity) => present.has(identity)));
  return next.size === state.size ? state : next;
}
