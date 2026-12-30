import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { GuestOnAirState, guestOnAirBannerVisible, guestOnAirCopy } from "./GuestOnAirState";

const heard = { cue: "live", studioMuted: false, microphoneEnabled: true } as const;

describe("guest on-air state", () => {
  it("is heard only when cued live, not muted by the studio, and with the microphone on", () => {
    expect(guestOnAirCopy(heard)).toEqual({ state: "heard", title: "On air", body: "You are being heard on the broadcast", reason: null });
  });

  it("is on air but muted, with the reason, when the studio or the guest's own microphone keeps them off", () => {
    expect(guestOnAirCopy({ ...heard, studioMuted: true })).toMatchObject({ state: "muted", title: "On air, muted", body: "The broadcast can't hear you", reason: "The studio muted you" });
    expect(guestOnAirCopy({ ...heard, microphoneEnabled: false })).toMatchObject({ state: "muted", reason: "Your microphone is off" });
    // Both: the studio's mute is named first, since the microphone alone would not bring them back.
    expect(guestOnAirCopy({ ...heard, studioMuted: true, microphoneEnabled: false })).toMatchObject({ state: "muted", reason: "The studio muted you, and your microphone is off" });
  });

  it.each(["standby", "wrap"] as const)("is off air for a %s cue, whatever the mutes", (cue) => {
    for (const studioMuted of [true, false]) {
      for (const microphoneEnabled of [true, false]) {
        expect(guestOnAirCopy({ cue, studioMuted, microphoneEnabled })).toEqual({ state: "off", title: "Off air", body: "Only the people in the call hear you", reason: null });
      }
    }
  });

  it("shows each state as one polite status, in words", () => {
    const { rerender } = render(<GuestOnAirState {...heard} />);
    const banner = screen.getByRole("status");
    expect(banner).toHaveAttribute("aria-live", "polite");
    expect(banner).toHaveAttribute("data-air-state", "heard");
    expect(banner).toHaveTextContent("On air");
    expect(banner).toHaveTextContent("You are being heard on the broadcast");

    rerender(<GuestOnAirState {...heard} studioMuted />);
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveAttribute("data-air-state", "muted");
    expect(screen.getByText("On air, muted")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("The broadcast can't hear you · The studio muted you");

    rerender(<GuestOnAirState {...heard} microphoneEnabled={false} />);
    expect(screen.getByRole("status")).toHaveTextContent("The broadcast can't hear you · Your microphone is off");

    rerender(<GuestOnAirState {...heard} cue="standby" />);
    expect(screen.getByRole("status")).toHaveAttribute("data-air-state", "off");
    expect(screen.getByText("Off air")).toBeVisible();
    expect(screen.getByText("Only the people in the call hear you")).toBeVisible();
  });

  it("shows only while connected, and never while reconnecting or without a cue", () => {
    expect(guestOnAirBannerVisible("live", "live")).toBe(true);
    expect(guestOnAirBannerVisible("reconnecting", "live")).toBe(false);
    expect(guestOnAirBannerVisible("live", null)).toBe(false);
  });
});
