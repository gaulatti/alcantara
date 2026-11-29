import { describe, expect, it } from "vitest";
import { audibleGuests, clearSolo, NO_SOLO, pruneSolo, toggleSolo } from "./guestSolo";

const GUESTS = ["ana", "ben", "cy"];

describe("guest solo rules", () => {
  it("with no solo, no guest is audible: the monitor stays silent", () => {
    expect(audibleGuests(NO_SOLO, GUESTS)).toEqual([]);
  });

  it("soloing one guest leaves only that guest audible", () => {
    expect(audibleGuests(toggleSolo(NO_SOLO, "ben"), GUESTS)).toEqual(["ben"]);
  });

  it("soloing two guests leaves both audible and the third silent", () => {
    const state = toggleSolo(toggleSolo(NO_SOLO, "ana"), "cy");
    expect(audibleGuests(state, GUESTS)).toEqual(["ana", "cy"]);
  });

  it("toggling the last soloed guest off silences the monitor again", () => {
    const state = toggleSolo(toggleSolo(NO_SOLO, "ben"), "ben");
    expect(audibleGuests(state, GUESTS)).toEqual([]);
  });

  it("clear solo silences the monitor", () => {
    expect(audibleGuests(clearSolo(), GUESTS)).toEqual([]);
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

  it("when the only soloed guest leaves, solo clears and the monitor is silent", () => {
    const pruned = pruneSolo(toggleSolo(NO_SOLO, "dee"), GUESTS);
    expect(pruned.size).toBe(0);
    expect(audibleGuests(pruned, GUESTS)).toEqual([]);
  });

  it("prune returns the same state when nothing left the room", () => {
    const state = toggleSolo(NO_SOLO, "ana");
    expect(pruneSolo(state, GUESTS)).toBe(state);
  });
});
