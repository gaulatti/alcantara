type PropsMap = Record<string, unknown> | null | undefined;

function slotOf(props: PropsMap): unknown {
  const guest = props?.["webrtc-guest"];
  return guest && typeof guest === "object" ? (guest as Record<string, unknown>).slotNumber : undefined;
}

/**
 * True when the scene editor shows a guest slot that the scene has never saved. The editor fills
 * the WebRTC Guest Slot with its default (Guest 1), so an operator who keeps that choice changes
 * nothing, and a TAKE would then be refused with "the scene's guest slot is not set".
 */
export function guestSlotShownButUnsaved(saved: PropsMap, shown: PropsMap): boolean {
  return Number.isInteger(slotOf(shown)) && !Number.isInteger(slotOf(saved));
}
