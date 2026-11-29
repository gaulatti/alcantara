import { describe, expect, it } from "vitest";
import { audibleGuests, clearSolo, NO_SOLO, pruneSolo, toggleSolo } from "./guestSolo";

const GUESTS = ["ana", "ben", "cy"];

describe("guest solo rules", () => {
  it("with no solo, every guest is audible", () => {
    expect(audibleGuests(NO_SOLO, GUESTS)).toEqual(GUESTS);
  });

  it("soloing one guest leaves only that guest audible", () => {
    expect(audibleGuests(toggleSolo(NO_SOLO, "ben"), GUESTS)).toEqual(["ben"]);
  });

  it("soloing two guests leaves both audible and the third silent", () => {
    const state = toggleSolo(toggleSolo(NO_SOLO, "ana"), "cy");
    expect(audibleGuests(state, GUESTS)).toEqual(["ana", "cy"]);
  });

  it("toggling a soloed guest off restores the others when no solo remains", () => {
    const state = toggleSolo(toggleSolo(NO_SOLO, "ben"), "ben");
    expect(audibleGuests(state, GUESTS)).toEqual(GUESTS);
  });

  it("clear solo restores every guest", () => {
    const state = toggleSolo(NO_SOLO, "ana");
    expect(audibleGuests(clearSolo(), GUESTS)).toEqual(GUESTS);
    expect(state.size).toBe(1);
  });

  it("does not mutate the previous state", () => {
    const before = toggleSolo(NO_SOLO, "ana");
    toggleSolo(before, "ben");
    expect([...before]).toEqual(["ana"]);
  });

  it("a soloed guest who has left drops out without a ghost solo", () => {
    const state = toggleSolo(toggleSolo(NO_SOLO, "ana"), "dee");
    const pruned = pruneSolo(state, GUESTS);
    expect([...pruned]).toEqual(["ana"]);
    expect(audibleGuests(pruned, GUESTS)).toEqual(["ana"]);
  });

  it("when the only soloed guest leaves, solo clears and every remaining guest is audible", () => {
    const pruned = pruneSolo(toggleSolo(NO_SOLO, "dee"), GUESTS);
    expect(pruned.size).toBe(0);
    expect(audibleGuests(pruned, GUESTS)).toEqual(GUESTS);
  });

  it("prune returns the same state when nothing left the room", () => {
    const state = toggleSolo(NO_SOLO, "ana");
    expect(pruneSolo(state, GUESTS)).toBe(state);
  });
});
