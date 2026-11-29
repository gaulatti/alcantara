/**
 * Plays soloed guests into this operator's monitor output (gaulatti/alcantara#901). Output goes only to this
 * browser's destination. Every gain is zero while the host microphone is open without headphones
 * (`preFadeMuted`), so a guest's own voice cannot loop back to air. Nothing here publishes or changes a track.
 */
import { preFadeMuted } from "../../utils/localAudio";
import { audibleGuests, type SoloState } from "./guestSolo";

/** The slice of the Web Audio API this monitor uses, so tests run without a browser audio stack. */
export interface SoloAudioContext {
  readonly destination: unknown;
  createMediaStreamSource(stream: MediaStream): { connect(node: unknown): unknown; disconnect(): unknown };
  createGain(): { gain: { value: number }; connect(node: unknown): unknown; disconnect(): unknown };
  resume(): Promise<void>;
  close(): Promise<void>;
}

interface Lane {
  source: { connect(node: unknown): unknown; disconnect(): unknown };
  gain: { gain: { value: number }; connect(node: unknown): unknown; disconnect(): unknown };
}

export function createGuestSoloMonitor(context: SoloAudioContext) {
  const lanes = new Map<string, Lane>();

  const apply = (state: SoloState, guests: readonly string[]) => {
    const audible = new Set(audibleGuests(state, guests));
    const muted = preFadeMuted();
    for (const [identity, lane] of lanes) {
      lane.gain.gain.value = audible.has(identity) && !muted ? 1 : 0;
    }
  };

  return {
    /** Adds or replaces the lane for a guest's remote audio track. */
    addGuest(identity: string, track: MediaStreamTrack, state: SoloState, guests: readonly string[]) {
      this.removeGuest(identity);
      const source = context.createMediaStreamSource(new MediaStream([track]));
      const gain = context.createGain();
      source.connect(gain);
      gain.connect(context.destination);
      lanes.set(identity, { source, gain });
      apply(state, guests);
    },
    removeGuest(identity: string) {
      const lane = lanes.get(identity);
      if (!lane) return;
      lane.source.disconnect();
      lane.gain.disconnect();
      lanes.delete(identity);
    },
    /** Re-applies solo and mute to every lane. Call after a solo toggle, a join or leave, or a mic change. */
    update(state: SoloState, guests: readonly string[]) {
      apply(state, guests);
    },
    /** Resumes the context from a user gesture, since browsers start audio suspended. */
    async start() {
      await context.resume();
    },
    async dispose() {
      for (const identity of [...lanes.keys()]) this.removeGuest(identity);
      await context.close();
    },
    get guests() {
      return [...lanes.keys()];
    },
  };
}
