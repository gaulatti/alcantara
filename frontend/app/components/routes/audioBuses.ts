// gaulatti/alcantara#903: who is heard on the Program and Preview buses the return router publishes. A source's route
// decides; a guest with no route keeps its behaviour from before routing (on Program while cued live, never on Preview),
// and an external source with no route is on neither, as it was in no mix before.

export type AudioBus = 'program' | 'preview';

export const AUDIO_BUSES: readonly AudioBus[] = ['program', 'preview'];

/** The track the return router publishes for each bus. */
export const BUS_TRACK_NAMES: Readonly<Record<AudioBus, string>> = {
  program: 'bus:program',
  preview: 'bus:preview',
};

/** A routed source's audio fields, as `/webrtc/renderer-state` serves them in `programRoutes`. */
export interface BusRoute {
  sourceKey: string;
  previewAudio?: boolean;
  programAudio?: boolean;
}

/** A guest's return fields, as `/webrtc/renderer-state` serves them in `routes`. */
export interface BusGuest {
  participantIdentity: string;
  slotNumber: number | null;
  sourceGain: number;
  sourceMuted: boolean;
  onAir?: boolean;
}

/** The routes by source key, from the renderer state's `programRoutes` (absent or malformed: none). */
export function busRoutesOf(value: unknown): Map<string, BusRoute> {
  const routes = new Map<string, BusRoute>();
  if (!Array.isArray(value)) return routes;
  for (const entry of value) {
    if (entry && typeof entry === 'object' && typeof (entry as BusRoute).sourceKey === 'string') {
      const route = entry as BusRoute;
      routes.set(route.sourceKey, route);
    }
  }
  return routes;
}

/**
 * The level a participant's audio has on a bus, or null when it is not on it. Talkback and every identity that is not
 * a guest (`guest-<id>`) or an external source (`source-<id>`) is never on a bus.
 */
export function busLevel(
  bus: AudioBus,
  input: { participantIdentity: string; trackName: string },
  guests: readonly BusGuest[],
  routes: ReadonlyMap<string, BusRoute>,
): number | null {
  if (input.trackName.startsWith('talkback:')) return null;
  const on = (route: BusRoute | undefined, unrouted: boolean) =>
    route ? (bus === 'program' ? route.programAudio === true : route.previewAudio === true) : unrouted;
  if (input.participantIdentity.startsWith('guest-')) {
    const guest = guests.find((candidate) => candidate.participantIdentity === input.participantIdentity);
    if (!guest || guest.sourceMuted) return null;
    const route = guest.slotNumber === null ? undefined : routes.get(`guest:${guest.slotNumber}`);
    return on(route, bus === 'program' && guest.onAir === true) ? guest.sourceGain : null;
  }
  if (input.participantIdentity.startsWith('source-')) {
    const route = routes.get(`external:${input.participantIdentity.slice('source-'.length)}`);
    return on(route, false) ? 1 : null;
  }
  return null;
}
