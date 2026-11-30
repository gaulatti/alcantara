/**
 * The public output of a program (gaulatti/alcantara#905): a room that holds only
 * what is on air, which anyone may watch. The program room also carries off-air
 * guests and talkback, and LiveKit's subscribe grant is all or nothing, so a
 * public token never names it.
 */

/** Never the shape of a program, screening or recording room: those all start `alcantara-`. */
export const publicOutputRoomName = (programId: string) =>
  `public-output-${programId}`;

/** Anonymous viewers of one program's output at once, so they cannot exhaust LiveKit. */
export const PUBLIC_OUTPUT_MAX_PARTICIPANTS = 24;
export const PUBLIC_OUTPUT_TOKEN_SECONDS = 300;
/** Tokens issued per program per window, whoever asks. */
export const PUBLIC_OUTPUT_TOKEN_LIMIT = 30;
export const PUBLIC_OUTPUT_TOKEN_WINDOW_MS = 60_000;

export const PUBLIC_OUTPUT_TOKEN_RESULTS = [
  'issued',
  'not_found',
  'rate_limited',
  'failure',
] as const;
export type PublicOutputTokenResult =
  (typeof PUBLIC_OUTPUT_TOKEN_RESULTS)[number];

/** What one source may send into the public output. */
export interface PublicOutputSlot {
  participantIdentity: string;
  /** The name its tracks carry in the public room. */
  trackName: string;
  /** A guest's slot; null for an external source. */
  slotNumber: number | null;
  video: boolean;
  audio: boolean;
}

export interface PublicOutputProgram {
  fadeToBlack: boolean;
  activeScene: {
    metadata: string | null;
    layout: { componentType: string };
  } | null;
}

export interface PublicOutputGuest {
  participantIdentity: string;
  slotNumber: number;
  onAir: boolean;
  sourceMuted: boolean;
}

/** The guest slot the scene draws, or null when it draws no guest. */
export function sceneGuestSlot(
  scene: PublicOutputProgram['activeScene'],
): number | null {
  const components = scene?.layout.componentType
    .split(',')
    .map((component) => component.trim());
  if (!components?.includes('webrtc-guest')) return null;
  let slot: unknown;
  try {
    const metadata = JSON.parse(scene!.metadata ?? '{}') as Record<
      string,
      { slotNumber?: unknown } | undefined
    > | null;
    slot = metadata?.['webrtc-guest']?.slotNumber;
  } catch {
    slot = undefined;
  }
  // As the pages that draw it read it: anything but 1 to 6 is slot 1.
  return typeof slot === 'number' && slot >= 1 && slot <= 6 ? slot : 1;
}

/**
 * What is on Program, and so all that may be forwarded to the public output.
 * Nothing while faded to black. A guest needs every one of these: the scene on
 * air (never the staged one) draws their slot, they are cued live, and the
 * slot's Program route and the studio's mute allow the track. An external
 * source needs its own Program route, which only TAKE turns on; Preview never
 * counts.
 */
export function publicOutputSlots(
  program: PublicOutputProgram,
  guests: PublicOutputGuest[],
  routes: Array<{
    sourceKey: string;
    programVideo: boolean;
    programAudio: boolean;
  }>,
): PublicOutputSlot[] {
  if (program.fadeToBlack) return [];
  const slots: PublicOutputSlot[] = [];
  const slotNumber = sceneGuestSlot(program.activeScene);
  const guest = guests.find(
    (candidate) => candidate.onAir && candidate.slotNumber === slotNumber,
  );
  if (guest) {
    const route = routes.find(
      (candidate) => candidate.sourceKey === `guest:${guest.slotNumber}`,
    );
    slots.push({
      participantIdentity: guest.participantIdentity,
      trackName: `guest-slot-${guest.slotNumber}`,
      slotNumber: guest.slotNumber,
      video: route?.programVideo ?? true,
      audio: (route?.programAudio ?? true) && !guest.sourceMuted,
    });
  }
  for (const route of routes) {
    if (!route.sourceKey.startsWith('external:')) continue;
    // The participant LiveKit Ingress publishes a source as.
    const identity = `source-${route.sourceKey.slice('external:'.length)}`;
    slots.push({
      participantIdentity: identity,
      trackName: identity,
      slotNumber: null,
      video: route.programVideo,
      audio: route.programAudio,
    });
  }
  return slots.filter((slot) => slot.video || slot.audio);
}
