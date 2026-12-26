// The guests a scene's "WebRTC Guest Slot" component shows. One by default (`slotNumber`); several together when
// `slotNumbers` lists them, in the order they share the picture. The server reads the same props the same way
// (backend/src/webrtc/public-output.ts, sceneGuestSlots). Where each guest sits, and how a change is animated,
// belongs to the brand package's WebrtcGuestsTogether.

export const SCENE_GUEST_SLOTS_MAX = 6;

/** `slotNumbers` as stored: the distinct whole slots from 1 to 6, in order; anything else is dropped. */
export function guestSlotList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const slots: number[] = [];
  for (const slot of value) {
    if (typeof slot === 'number' && Number.isInteger(slot) && slot >= 1 && slot <= 6 && !slots.includes(slot)) slots.push(slot);
  }
  return slots.slice(0, SCENE_GUEST_SLOTS_MAX);
}

/** The guest given the large place, while they are one of those shown; null is everyone the same size. */
export function sceneFeaturedSlot(props: { slotNumber?: unknown; slotNumbers?: unknown; featuredSlot?: unknown } | null | undefined): number | null {
  return sceneGuestSlots(props).find((slot) => slot === props?.featuredSlot) ?? null;
}

/** The slots a guest component draws: the list when it has one, else its single slot (anything but 1 to 6 is 1). */
export function sceneGuestSlots(props: { slotNumber?: unknown; slotNumbers?: unknown } | null | undefined): number[] {
  const together = guestSlotList(props?.slotNumbers);
  if (together.length) return together;
  const slot = props?.slotNumber;
  return [typeof slot === 'number' && slot >= 1 && slot <= 6 ? slot : 1];
}
