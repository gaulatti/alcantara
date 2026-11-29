import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GuestReturnLevel } from "./GuestReturnLevel";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("shows silence for a level that is not a number, and stays within the meter", async () => {
  vi.useFakeTimers();
  let level = Number.NaN;
  render(<GuestReturnLevel read={() => level} />);
  const meter = screen.getByRole("meter", { name: "Studio sound level" });
  for (const [next, shown] of [
    [Number.NaN, "0"],
    [7, "100"],
    [-1, "0"],
  ] as const) {
    level = next;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(meter).toHaveAttribute("aria-valuenow", shown);
  }
});
