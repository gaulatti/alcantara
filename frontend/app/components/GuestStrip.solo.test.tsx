import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GuestStrip, type StripParticipant } from "./GuestStrip";

// gaulatti/alcantara#901: the per-guest Solo control on the strip. Names are fictional.

const guest = (patch: Partial<StripParticipant> = {}): StripParticipant => ({
  identity: "guest-lucia",
  name: "Lucía Ferrer",
  slotNumber: 1,
  connectionState: "connected",
  returnVideo: "program",
  returnAudioBus: "master",
  sourceGain: 0.8,
  sourceMuted: false,
  sourceDelayMs: 120,
  tracks: [{ sid: "m", source: "microphone", muted: false }],
  commands: [],
  ...patch,
});

function renderStrip(patch: Partial<StripParticipant> = {}, props: Partial<React.ComponentProps<typeof GuestStrip>> = {}) {
  const onSolo = vi.fn();
  render(
    <GuestStrip
      participant={guest(patch)}
      expiresAt="2026-11-23T12:00:00Z"
      canOperate
      busy={false}
      talking={false}
      draft=""
      onDraftChange={vi.fn()}
      onReturn={vi.fn()}
      onCommand={vi.fn()}
      onTalkStart={vi.fn()}
      onTalkStop={vi.fn()}
      onReplace={vi.fn()}
      onRemove={vi.fn()}
      onRevoke={vi.fn()}
      onSolo={onSolo}
      {...props}
    />,
  );
  return { onSolo };
}

describe("guest strip solo control", () => {
  afterEach(() => cleanup());

  it("labels the control with the guest name and that it is the operator's monitor", () => {
    renderStrip();
    expect(screen.getByRole("button", { name: "Solo Lucía Ferrer in your monitor" })).toBeTruthy();
  });

  it("reports unpressed when not soloed and pressed when soloed", () => {
    renderStrip({}, { soloed: false });
    expect(screen.getByRole("button", { name: "Solo Lucía Ferrer in your monitor" }).getAttribute("aria-pressed")).toBe("false");
    cleanup();
    renderStrip({}, { soloed: true });
    const soloed = screen.getByRole("button", { name: "Solo Lucía Ferrer in your monitor" });
    expect(soloed.getAttribute("aria-pressed")).toBe("true");
    expect(soloed.textContent).toContain("Soloed");
  });

  it("calls onSolo when pressed", () => {
    const { onSolo } = renderStrip();
    fireEvent.click(screen.getByRole("button", { name: "Solo Lucía Ferrer in your monitor" }));
    expect(onSolo).toHaveBeenCalledOnce();
  });

  it("is disabled for a guest who is not connected", () => {
    renderStrip({ connectionState: "offline" });
    expect((screen.getByRole("button", { name: "Solo Lucía Ferrer in your monitor" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("is disabled without operate permission", () => {
    renderStrip({}, { canOperate: false });
    expect((screen.getByRole("button", { name: "Solo Lucía Ferrer in your monitor" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("is not offered where no solo handler is supplied", () => {
    renderStrip({}, { onSolo: undefined });
    expect(screen.queryByRole("button", { name: /Solo .* in your monitor/ })).toBeNull();
  });
});
