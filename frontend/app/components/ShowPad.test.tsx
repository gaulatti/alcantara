import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { FlightCue } from "../models/broadcast";
import { onAirMomentId, ShowPad, showPadMoments } from "./ShowPad";

const items = [
  { id: "mix", kind: "mixer" },
  { id: "go-open", kind: "waitForGo", label: "Go: Opening (Roma → cameras)" },
  { id: "roma", kind: "scene", sceneId: 65 },
  { id: "go-petit", kind: "waitForGo", label: "Go: Petit – Sei tu" },
  { id: "petit.bumper", kind: "scene", sceneId: 87 },
  { id: "go-cams", kind: "waitForGo", label: "go: back to cameras" },
  { id: "cams", kind: "scene", sceneId: 79 },
  { id: "bare", kind: "waitForGo" },
] as FlightCue[];

describe("showPadMoments", () => {
  it("names each Hold until Go by its label, without the Go prefix", () => {
    expect(showPadMoments(items)).toEqual([
      { cueId: "go-open", index: 1, name: "Opening (Roma → cameras)" },
      { cueId: "go-petit", index: 3, name: "Petit – Sei tu" },
      { cueId: "go-cams", index: 5, name: "Back to cameras" },
      { cueId: "bare", index: 7, name: "Cue 8" },
    ]);
  });
});

describe("onAirMomentId", () => {
  const moments = showPadMoments(items);
  it("is null while the rundown is stopped", () => {
    expect(onAirMomentId(moments, -1)).toBeNull();
  });
  it("is the last moment at or before the running cue", () => {
    expect(onAirMomentId(moments, 4)).toBe("go-petit");
    expect(onAirMomentId(moments, 7)).toBe("bare");
  });
});

describe("ShowPad", () => {
  it("renders nothing for a rundown without holds", () => {
    const { container } = render(
      <ShowPad items={[{ id: "a", kind: "scene" } as FlightCue]} activeIndex={-1} onPlay={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("plays a moment on one press and marks the one on air", () => {
    const onPlay = vi.fn();
    render(<ShowPad items={items} activeIndex={4} onPlay={onPlay} />);
    const live = screen.getByRole("button", { name: "On air now: Petit – Sei tu" });
    expect(live).toHaveAttribute("aria-current", "true");
    expect(live).toHaveTextContent("On air");
    const cams = screen.getByRole("button", { name: "On air now: Back to cameras" });
    expect(cams).not.toHaveAttribute("aria-current");
    fireEvent.click(cams);
    expect(onPlay).toHaveBeenCalledWith("go-cams", "Back to cameras");
  });
});
