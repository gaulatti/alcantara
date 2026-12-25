import { describe, expect, it } from 'vitest';
import { guestSlotList, sceneGuestSlots } from './guestSlots';

describe('the guests a scene shows', () => {
  it('is one slot unless the component lists several', () => {
    expect(sceneGuestSlots({ slotNumber: 3 })).toEqual([3]);
    expect(sceneGuestSlots({ slotNumber: 9 })).toEqual([1]);
    expect(sceneGuestSlots(undefined)).toEqual([1]);
    expect(sceneGuestSlots({ slotNumber: 3, slotNumbers: [] })).toEqual([3]);
    expect(sceneGuestSlots({ slotNumber: 3, slotNumbers: [2, 4] })).toEqual([2, 4]);
  });

  it('keeps the listed order and drops what is not a slot', () => {
    expect(guestSlotList([3, 1, 3, 0, 7, 2.5, '4', 6])).toEqual([3, 1, 6]);
    expect(guestSlotList('1,2')).toEqual([]);
    expect(guestSlotList([1, 2, 3, 4, 5, 6])).toHaveLength(6);
  });
});
