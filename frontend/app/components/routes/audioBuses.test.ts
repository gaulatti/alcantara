import { describe, expect, it } from 'vitest';
import { BUS_TRACK_NAMES, busLevel, busRoutesOf, type BusGuest } from './audioBuses';

const guest = (id: string, slot: number | null, extra: Partial<BusGuest> = {}): BusGuest => ({
  participantIdentity: `guest-${id}`,
  slotNumber: slot,
  sourceGain: 1,
  sourceMuted: false,
  ...extra,
});
const mic = (identity: string, trackName = 'microphone') => ({ participantIdentity: identity, trackName });

describe('the audio buses (gaulatti/alcantara#903)', () => {
  it('names one track per bus', () => {
    expect(BUS_TRACK_NAMES).toEqual({ program: 'bus:program', preview: 'bus:preview' });
  });

  it('reads the routes by source key and ignores what is not a route', () => {
    expect(busRoutesOf(undefined).size).toBe(0);
    const routes = busRoutesOf([{ sourceKey: 'guest:1', programAudio: true }, null, 'x', { sourceKey: 2 }]);
    expect([...routes.keys()]).toEqual(['guest:1']);
  });

  it('puts a routed guest on each bus by its own audio field, at its gain', () => {
    const guests = [guest('a', 1, { sourceGain: 0.5 })];
    const both = busRoutesOf([{ sourceKey: 'guest:1', programAudio: true, previewAudio: true }]);
    expect(busLevel('program', mic('guest-a'), guests, both)).toBe(0.5);
    expect(busLevel('preview', mic('guest-a'), guests, both)).toBe(0.5);
    const previewOnly = busRoutesOf([{ sourceKey: 'guest:1', previewAudio: true }]);
    expect(busLevel('program', mic('guest-a'), guests, previewOnly)).toBeNull();
    expect(busLevel('preview', mic('guest-a'), guests, previewOnly)).toBe(0.5);
  });

  it('keeps an unrouted guest as before: on Program while cued live, never on Preview', () => {
    const none = busRoutesOf([]);
    const live = [guest('a', 1, { onAir: true }), guest('b', null, { onAir: true })];
    expect(busLevel('program', mic('guest-a'), live, none)).toBe(1);
    expect(busLevel('program', mic('guest-b'), live, none)).toBe(1);
    expect(busLevel('preview', mic('guest-a'), live, none)).toBeNull();
    expect(busLevel('program', mic('guest-c'), [guest('c', 2)], none)).toBeNull();
  });

  it('a route wins over the cue: a guest cued live with Program audio off is off Program', () => {
    const routes = busRoutesOf([{ sourceKey: 'guest:1', programAudio: false }]);
    expect(busLevel('program', mic('guest-a'), [guest('a', 1, { onAir: true })], routes)).toBeNull();
  });

  it('leaves out a muted guest, an unknown guest, talkback, and anything that is not a source', () => {
    const routes = busRoutesOf([{ sourceKey: 'guest:1', programAudio: true }]);
    expect(busLevel('program', mic('guest-a'), [guest('a', 1, { sourceMuted: true })], routes)).toBeNull();
    expect(busLevel('program', mic('guest-z'), [guest('a', 1)], routes)).toBeNull();
    expect(busLevel('program', mic('guest-a', 'talkback:a'), [guest('a', 1)], routes)).toBeNull();
    expect(busLevel('program', mic('operator-host-mic-main', 'onair:host'), [], routes)).toBeNull();
    expect(busLevel('program', mic('program-feed-main'), [], routes)).toBeNull();
  });

  it('puts an external source on a bus only through its route, at full level', () => {
    const id = '0b5e0a4e-0000-4000-8000-000000000001';
    const routes = busRoutesOf([{ sourceKey: `external:${id}`, programAudio: true }]);
    expect(busLevel('program', mic(`source-${id}`), [], routes)).toBe(1);
    expect(busLevel('preview', mic(`source-${id}`), [], routes)).toBeNull();
    expect(busLevel('program', mic('source-other'), [], routes)).toBeNull();
  });
});
