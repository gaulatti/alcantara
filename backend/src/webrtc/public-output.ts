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

/** A scene shows up to this many guests together. */
export const SCENE_GUEST_SLOTS_MAX = 6;

/**
 * The guest slots the scene draws, in the order they are laid out; empty when it draws no guest. A scene shows
 * several guests together when its guest component carries `slotNumbers` (distinct slots, 1 to 6); otherwise it
 * shows the one in `slotNumber`, read as the pages that draw it read it: anything but 1 to 6 is slot 1.
 */
export function sceneGuestSlots(
  scene: PublicOutputProgram['activeScene'],
): number[] {
  const components = scene?.layout.componentType
    .split(',')
    .map((component) => component.trim());
  if (!components?.includes('webrtc-guest')) return [];
  let props: { slotNumber?: unknown; slotNumbers?: unknown } | undefined;
  try {
    const metadata = JSON.parse(scene!.metadata ?? '{}') as Record<
      string,
      { slotNumber?: unknown; slotNumbers?: unknown } | undefined
    > | null;
    props = metadata?.['webrtc-guest'];
  } catch {
    props = undefined;
  }
  const together = guestSlotList(props?.slotNumbers);
  if (together.length) return together;
  const slot = props?.slotNumber;
  return [typeof slot === 'number' && slot >= 1 && slot <= 6 ? slot : 1];
}

/** A guest's shared screen, as the scene on air shows it: one share, named by its track, so a later one is not on air. */
export interface SceneGuestScreen {
  slot: number;
  track: string;
  /** Whether the shared computer's sound is on air too. */
  sound: boolean;
}

/** The shared screen a scene stores, while its guest is one of those the scene shows. */
export function sceneGuestScreen(
  scene: PublicOutputProgram['activeScene'],
): SceneGuestScreen | null {
  const slots = sceneGuestSlots(scene);
  if (!slots.length) return null;
  let stored: Partial<SceneGuestScreen> | null | undefined;
  try {
    const metadata = JSON.parse(scene!.metadata ?? '{}') as Record<
      string,
      { screen?: Partial<SceneGuestScreen> | null } | undefined
    > | null;
    stored = metadata?.['webrtc-guest']?.screen;
  } catch {
    return null;
  }
  const slot = slots.find((shown) => shown === stored?.slot);
  if (slot === undefined || typeof stored?.track !== 'string' || !stored.track)
    return null;
  return { slot, track: stored.track, sound: stored.sound === true };
}

/** `slotNumbers` as stored: the distinct whole slots from 1 to 6, in order; anything else is dropped. */
export function guestSlotList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const slots: number[] = [];
  for (const slot of value) {
    if (
      typeof slot === 'number' &&
      Number.isInteger(slot) &&
      slot >= 1 &&
      slot <= 6 &&
      !slots.includes(slot)
    )
      slots.push(slot);
  }
  return slots.slice(0, SCENE_GUEST_SLOTS_MAX);
}

/** The first guest slot the scene draws, or null when it draws no guest. */
export function sceneGuestSlot(
  scene: PublicOutputProgram['activeScene'],
): number | null {
  return sceneGuestSlots(scene)[0] ?? null;
}

/**
 * What is on Program, and so all that may be forwarded to the public output.
 * Nothing while faded to black. A guest needs every one of these: the scene on
 * air (never the staged one) draws their slot (one of several when it shows guests together), they are cued live, and the
 * slot's Program route and the studio's mute allow the track. An external
 * source needs its own Program route, which only TAKE turns on; Preview never
 * counts.
 */
/**
 * Whether a guest's sound may reach Program once they are on air: the studio has not muted them, and their slot's
 * Program audio is not turned off (a slot with no route is heard). One rule for the public output and for what the
 * guest's own page is told.
 */
export function guestProgramAudio(
  route: { programAudio: boolean } | null | undefined,
  sourceMuted: boolean,
): boolean {
  return (route?.programAudio ?? true) && !sourceMuted;
}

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
  for (const slotNumber of sceneGuestSlots(program.activeScene)) {
    const guest = guests.find(
      (candidate) => candidate.onAir && candidate.slotNumber === slotNumber,
    );
    if (!guest) continue;
    const route = routes.find(
      (candidate) => candidate.sourceKey === `guest:${guest.slotNumber}`,
    );
    slots.push({
      participantIdentity: guest.participantIdentity,
      trackName: `guest-slot-${guest.slotNumber}`,
      slotNumber: guest.slotNumber,
      video: route?.programVideo ?? true,
      audio: guestProgramAudio(route, guest.sourceMuted),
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
