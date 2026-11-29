/**
 * Plays soloed guests into this operator's monitor output (gaulatti/alcantara#901). Output goes only to this browser's
 * destination. Each guest's lane runs through a stereo panner set to that guest's pan (gaulatti/alcantara#902). Every
 * gain is zero while the host microphone is open without headphones (`preFadeMuted`), so a guest's own voice cannot loop
 * back to air. Nothing here publishes or changes a track.
 */
import { preFadeMuted } from '../../utils/localAudio';
import { audibleGuests, type SoloState } from './guestSolo';
import { PAN_CENTRE } from '../../models/pan';

/** The slice of the Web Audio API this monitor uses, so tests run without a browser audio stack. */
export interface SoloAudioContext {
  readonly destination: unknown;
  createMediaStreamSource(stream: MediaStream): { connect(node: unknown): unknown; disconnect(): unknown };
  createGain(): { gain: { value: number }; connect(node: unknown): unknown; disconnect(): unknown };
  createStereoPanner(): { pan: { value: number }; connect(node: unknown): unknown; disconnect(): unknown };
  resume(): Promise<void>;
  close(): Promise<void>;
}

interface Node {
  connect(node: unknown): unknown;
  disconnect(): unknown;
}

interface Lane {
  source: Node;
  panner: Node & { pan: { value: number } };
  gain: Node & { gain: { value: number } };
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
    /** Adds or replaces the lane for a guest's remote audio track, panned to `pan`. */
    addGuest(identity: string, track: MediaStreamTrack, state: SoloState, guests: readonly string[], pan: number = PAN_CENTRE) {
      this.removeGuest(identity);
      const source = context.createMediaStreamSource(new MediaStream([track]));
      const panner = context.createStereoPanner();
      panner.pan.value = pan;
      const gain = context.createGain();
      source.connect(panner);
      panner.connect(gain);
      gain.connect(context.destination);
      lanes.set(identity, { source, panner, gain });
      apply(state, guests);
    },
    removeGuest(identity: string) {
      const lane = lanes.get(identity);
      if (!lane) return;
      lane.source.disconnect();
      lane.panner.disconnect();
      lane.gain.disconnect();
      lanes.delete(identity);
    },
    /** Sets a lane's pan position in [-1, 1]. Nothing changes for an identity with no lane. */
    setPan(identity: string, pan: number) {
      const lane = lanes.get(identity);
      if (lane) lane.panner.pan.value = pan;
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
