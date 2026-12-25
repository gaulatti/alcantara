import { expect, it } from "vitest";
import { getProgramSlideshowLabelIds, interleave, labelIdsOf } from "./programSlideshow";

it("shows every label of a duet, and only the hand-picked one after a change by hand", () => {
  expect(labelIdsOf("mina", ["mina", "blanco"])).toEqual(["mina", "blanco"]);
  expect(labelIdsOf("elisa", ["mina", "blanco"])).toEqual(["elisa"]);
  expect(labelIdsOf("mina", undefined)).toEqual(["mina"]);
  expect(labelIdsOf(null, ["mina"])).toEqual([]);
});

it("takes one picture of each artist in turn", () => {
  expect(interleave([["a1", "a2", "a3"], ["b1"]])).toEqual(["a1", "b1", "a2", "a3"]);
  expect(interleave([])).toEqual([]);
});

it("loads all labels of the scenes on air and staged", () => {
  const scene = (slideshow: object) => ({ layout: { componentType: "slideshow" }, metadata: JSON.stringify({ slideshow }) });
  expect(
    getProgramSlideshowLabelIds(scene({ labelId: "mina", labelIds: ["mina", "blanco"] }), scene({ labelId: "mina" })),
  ).toEqual(["mina", "blanco"]);
});
