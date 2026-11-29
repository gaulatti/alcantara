import { expect, it } from "vitest";
import { guestSlotShownButUnsaved } from "./sceneGuestSlot";

it("flags a guest slot the editor shows but the scene never saved", () => {
  expect(guestSlotShownButUnsaved({}, { "webrtc-guest": { slotNumber: 1 } })).toBe(true);
  expect(guestSlotShownButUnsaved(undefined, { "webrtc-guest": { slotNumber: 2 } })).toBe(true);
  expect(guestSlotShownButUnsaved({ "webrtc-guest": { objectFit: "cover" } }, { "webrtc-guest": { slotNumber: 1 } })).toBe(true);
});

it("leaves a saved slot, or a scene without a guest slot, alone", () => {
  expect(guestSlotShownButUnsaved({ "webrtc-guest": { slotNumber: 1 } }, { "webrtc-guest": { slotNumber: 1 } })).toBe(false);
  expect(guestSlotShownButUnsaved({}, { player: { show: true } })).toBe(false);
  expect(guestSlotShownButUnsaved({}, { "webrtc-guest": "cover" })).toBe(false);
  expect(guestSlotShownButUnsaved({}, null)).toBe(false);
});
