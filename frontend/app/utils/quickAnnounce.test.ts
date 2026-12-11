import { describe, expect, it } from "vitest";
import type { FlightCue } from "../models/broadcast";
import { announceRecipeId, findArtistUse, withAnnouncement } from "./quickAnnounce";

const use = (useId: string, params: { artist?: string; songId?: number }): FlightCue[] =>
  ["bumper", "hold"].map((step) => ({
    id: `${useId}.${step}`,
    kind: "wait",
    recipeUse: { useId, recipeId: 8, recipeRevision: 1, step, params },
  }));
const cue = (id: string, kind: FlightCue["kind"] = "wait"): FlightCue => ({ id, kind });
const ids = (items: FlightCue[]) => items.map((item) => item.id);

describe("Announce now", () => {
  it("finds an artist's announcement by name, in any case, and never a song use", () => {
    const items = [...use("use_s", { songId: 3, artist: "Ghali" }), ...use("use_a", { artist: "Ghali " })];
    expect(findArtistUse(items, "  ghali")).toBe("use_a.bumper");
    expect(findArtistUse(items, "Salmo")).toBeNull();
    expect(findArtistUse([cue("x")], "Ghali")).toBeNull();
  });

  it("picks the recipe with a bumper and no song", () => {
    expect(
      announceRecipeId([
        { id: 2, steps: ["bumper", "song"] },
        { id: 8, steps: ["bumperPoint", "bumper", "hold", "backToPrevious"] },
      ]),
    ).toBe(8);
    expect(announceRecipeId([{ id: 2, steps: ["bumper", "song"] }])).toBeNull();
  });

  it("puts the use behind its own hold, before the final hold", () => {
    const items = [cue("a"), cue("end", "waitForGo")];
    const next = withAnnouncement(items, use("use_n", { artist: "Nuovo" }), " Nuovo ", 0);
    expect(ids(next)).toEqual(["a", "go_use_n", "use_n.bumper", "use_n.hold", "end"]);
    expect(next[1]).toEqual({ id: "go_use_n", kind: "waitForGo", label: "Go: Nuovo" });
  });

  it("adds a final hold when the rundown has none, so it never runs off its end", () => {
    const next = withAnnouncement([cue("a")], use("use_n", { artist: "N" }), "N", 0);
    expect(ids(next)).toEqual(["a", "go_use_n", "use_n.bumper", "use_n.hold", "end_hold"]);
    expect(next[4]).toMatchObject({ kind: "waitForGo", label: "Go: end of rundown" });
    expect(ids(withAnnouncement([], use("use_e", { artist: "E" }), "E", -1))).toEqual([
      "go_use_e",
      "use_e.bumper",
      "use_e.hold",
      "end_hold",
    ]);
  });

  it("never moves the cue on air: on the final hold, the use goes after it with a new final hold", () => {
    const items = [cue("a"), cue("end_hold", "waitForGo")];
    const next = withAnnouncement(items, use("use_n", { artist: "N" }), "N", 1);
    expect(ids(next)).toEqual(["a", "end_hold", "go_use_n", "use_n.bumper", "use_n.hold", "end_hold_use_n"]);
  });

  it("names the hold by the first cue when the use carries no tag", () => {
    const next = withAnnouncement([], [cue("solo")], "X", -1);
    expect(next[0].id).toBe("go_solo");
  });
});
