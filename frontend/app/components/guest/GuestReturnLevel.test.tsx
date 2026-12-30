import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuestLevelMeter, METER_FRAME_MS, meterLoop, meterZone, smoothedLevel } from "./GuestLevelMeter";
import { GuestPeers } from "./GuestPeers";
import { GuestReturnLevel } from "./GuestReturnLevel";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
});

const frames = (count = 1) => act(async () => void (await vi.advanceTimersByTimeAsync(count * (METER_FRAME_MS + 20))));
const bar = (meter: HTMLElement) => meter.firstElementChild as HTMLElement;

describe("the meter's movement and colours", () => {
  it("rises at once and falls by steps", () => {
    expect(smoothedLevel(0.2, 0.9)).toBe(0.9);
    expect(smoothedLevel(0.9, 0)).toBeCloseTo(0.82);
    expect(smoothedLevel(0.05, 0)).toBe(0);
    expect(smoothedLevel(0.5, Number.NaN)).toBeCloseTo(0.42);
    expect(smoothedLevel(0, 7)).toBe(1);
    expect(smoothedLevel(0, -1)).toBe(0);
  });

  it("is green, amber near the top and red at clipping", () => {
    expect(meterZone(0.5)).toBe("ok");
    expect(meterZone(0.9)).toBe("hot");
    expect(meterZone(1)).toBe("clip");
  });
});

describe("a level meter on the guest page", () => {
  it("shows the level it reads, written to the page without a redraw, and falls slowly to silence", async () => {
    let level = 0.67;
    let renders = 0;
    const Counted = () => {
      renders += 1;
      return <GuestLevelMeter read={() => level} label="Your microphone level" />;
    };
    render(<Counted />);
    const meter = screen.getByRole("meter", { name: "Your microphone level" });
    expect(meter).toHaveAttribute("aria-valuenow", "0");
    await frames();
    expect(meter).toHaveAttribute("aria-valuenow", "67");
    expect(bar(meter).style.width).toBe("67%");
    expect(bar(meter)).toHaveAttribute("data-zone", "ok");
    expect(bar(meter)).toHaveAttribute("aria-hidden", "true");

    level = 1;
    await frames();
    expect(bar(meter)).toHaveAttribute("data-zone", "clip");

    level = 0;
    await frames();
    expect(Number(meter.getAttribute("aria-valuenow"))).toBeGreaterThan(50);
    await frames(20);
    expect(meter).toHaveAttribute("aria-valuenow", "0");
    expect(renders).toBe(1);
  });

  it("reads zero and says Muted, with an icon, while muted, whatever the track carries", async () => {
    const read = vi.fn(() => 0.8);
    const { rerender } = render(<GuestLevelMeter read={read} label="Ada: microphone level" />);
    const meter = screen.getByRole("meter", { name: "Ada: microphone level" });
    await frames();
    expect(meter).toHaveAttribute("aria-valuenow", "80");

    rerender(<GuestLevelMeter read={read} label="Ada: microphone level" muted />);
    await frames();
    expect(meter).toHaveAttribute("aria-valuenow", "0");
    expect(meter).toHaveAttribute("aria-valuetext", "Muted");
    expect(bar(meter).style.width).toBe("0%");
    expect(screen.getByText("Muted")).toBeVisible();
    expect(screen.getByText("Muted").querySelector("svg")).not.toBeNull();

    // Beside a control that already says the microphone is off, the meter does not repeat the word.
    rerender(<GuestLevelMeter read={read} label="Ada: microphone level" muted showMuted={false} />);
    expect(screen.queryByText("Muted")).toBeNull();
    expect(meter).toHaveAttribute("aria-valuetext", "Muted");
  });

  it("moves every meter from one loop, and stops it when the last meter goes", async () => {
    expect(meterLoop()).toEqual({ meters: 0, running: false });
    const raf = vi.spyOn(window, "requestAnimationFrame");
    const first = render(<GuestLevelMeter read={() => 0.5} label="One" />);
    const second = render(<GuestLevelMeter read={() => 0.25} label="Two" />);
    expect(meterLoop()).toEqual({ meters: 2, running: true });
    raf.mockClear();
    await frames();
    expect(screen.getByRole("meter", { name: "One" })).toHaveAttribute("aria-valuenow", "50");
    expect(screen.getByRole("meter", { name: "Two" })).toHaveAttribute("aria-valuenow", "25");
    // One request per picture for both meters, not one each.
    const perFrame = raf.mock.calls.length;
    first.unmount();
    expect(meterLoop()).toEqual({ meters: 1, running: true });
    raf.mockClear();
    await frames();
    expect(raf.mock.calls.length).toBe(perFrame);
    second.unmount();
    expect(meterLoop()).toEqual({ meters: 0, running: false });
    raf.mockClear();
    await frames(3);
    expect(raf).not.toHaveBeenCalled();
    raf.mockRestore();
  });

  it("the studio sound uses the same meter, silent for a level that is not a number", async () => {
    let level = Number.NaN;
    render(<GuestReturnLevel read={() => level} />);
    const meter = screen.getByRole("meter", { name: "Studio sound level" });
    await frames();
    expect(meter).toHaveAttribute("aria-valuenow", "0");
    level = 7;
    await frames();
    expect(meter).toHaveAttribute("aria-valuenow", "100");
  });

  it("each other caller's tile has their level, and says Muted when their microphone is off", async () => {
    const track = { attach: vi.fn(), detach: vi.fn() } as never;
    const levels = new Map([["guest-b", 0.6]]);
    render(
      <GuestPeers
        level={(identity) => levels.get(identity) ?? 0}
        peers={[
          { identity: "guest-b", name: "Bruno", track },
          { identity: "guest-c", name: "Carla", track, muted: true },
        ]}
      />,
    );
    await frames();
    expect(screen.getByRole("meter", { name: "Bruno: microphone level" })).toHaveAttribute("aria-valuenow", "60");
    const carla = screen.getByRole("meter", { name: "Carla: microphone level" });
    expect(carla).toHaveAttribute("aria-valuenow", "0");
    expect(carla).toHaveAttribute("aria-valuetext", "Muted");
    expect(screen.getAllByText("Muted")).toHaveLength(1);
  });

  it("says Muted in the guest's language", () => {
    window.history.replaceState(null, "", "/guest/x?lang=es");
    render(<GuestLevelMeter read={() => 0} label="x" muted />);
    expect(screen.getByText("En silencio")).toBeVisible();
  });
});
