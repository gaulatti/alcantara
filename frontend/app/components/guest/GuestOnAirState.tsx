// The guest's own on-air state. A guest is heard on the broadcast only when all of these hold: the studio cued them
// live (`cue` on the join, heartbeat and on-air answers), the studio is not keeping their sound off Program
// (`studioMuted` on the same answers), and their own microphone is on. Standby and wrap are off air. A missing cue
// shows nothing rather than a guess.

import { tr } from "./guestI18n";

export type GuestCue = "live" | "standby" | "wrap";

/** heard: on the broadcast and audible. muted: on air, but the broadcast does not hear them. off: not on air. */
export type GuestAirState = "heard" | "muted" | "off";

export interface GuestAir {
  cue: GuestCue;
  /** The studio muted the guest, or turned their sound off on the broadcast. */
  studioMuted: boolean;
  /** The guest's own microphone, as they set it on this page. */
  microphoneEnabled: boolean;
}

export function guestOnAirCopy({ cue, studioMuted, microphoneEnabled }: GuestAir): {
  state: GuestAirState;
  title: string;
  body: string;
  /** Why the broadcast does not hear a guest who is on air. */
  reason: string | null;
} {
  if (cue !== "live") return { state: "off", title: "Off air", body: "Only the people in the call hear you", reason: null };
  if (!studioMuted && microphoneEnabled) {
    return { state: "heard", title: "On air", body: "You are being heard on the broadcast", reason: null };
  }
  return {
    state: "muted",
    title: "On air, muted",
    body: "The broadcast can't hear you",
    // The studio's mute comes first: turning the microphone on would not be enough.
    reason: studioMuted
      ? microphoneEnabled
        ? "The studio muted you"
        : "The studio muted you, and your microphone is off"
      : "Your microphone is off",
  };
}

/**
 * Whether the banner may show at all: only while the guest is connected to the studio. While reconnecting, the server
 * may already have taken them off air, so nothing is claimed until a fresh cue arrives.
 */
export function guestOnAirBannerVisible(status: string, cue: GuestCue | null): cue is GuestCue {
  return cue !== null && status === "live";
}

// Colour and words together, never colour alone. Short screens (a phone on its side) get one line.
const TONE: Record<GuestAirState, string> = {
  heard: "border-red-300 bg-red-600",
  muted: "border-amber-300 bg-amber-900",
  off: "border-white/30 bg-zinc-900",
};

/** A large, unmissable banner. Polite live region, so a change is read out once. */
export function GuestOnAirState(air: GuestAir) {
  const copy = guestOnAirCopy(air);
  return (
    <div
      role="status"
      aria-live="polite"
      data-air-state={copy.state}
      className={`mb-2 rounded-xl border-2 px-4 py-2 text-center text-white [@media(max-height:500px)]:flex [@media(max-height:500px)]:flex-wrap [@media(max-height:500px)]:items-baseline [@media(max-height:500px)]:justify-center [@media(max-height:500px)]:gap-x-3 [@media(max-height:500px)]:py-1 ${TONE[copy.state]}`}
    >
      <p className="text-2xl font-bold uppercase tracking-wider [@media(max-height:500px)]:text-base">{tr(copy.title)}</p>
      <p className="text-sm text-white/90">
        {tr(copy.body)}
        {copy.reason ? (
          <>
            {" · "}
            <strong className="font-semibold text-white">{tr(copy.reason)}</strong>
          </>
        ) : null}
      </p>
    </div>
  );
}
