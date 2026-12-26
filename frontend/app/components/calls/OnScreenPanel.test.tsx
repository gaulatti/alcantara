import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OnScreenPanel } from './OnScreenPanel';
import type { GuestOnAirApi } from './useGuestOnAir';

vi.mock('./ScreenPreview', () => ({ ScreenPreview: ({ track }: { track: string }) => <div>preview of {track}</div> }));

afterEach(cleanup);

const guests = ['Ada', 'Bruno', 'Carla', 'Dino'].map((name, index) => ({ slot: index + 1, name, connected: true }));
const on = (...slots: number[]) => slots.map((slot) => ({ slot, builtIn: true, sceneId: 9, sceneName: 'Guest 1 full frame' }));
const api = (overrides: Partial<GuestOnAirApi> = {}): GuestOnAirApi => ({
  guests: [],
  featured: null,
  screen: null,
  setScreen: vi.fn(async () => undefined),
  pending: null,
  errors: new Map(),
  refresh: vi.fn(),
  set: vi.fn(async () => undefined),
  feature: vi.fn(async () => undefined),
  ...overrides,
});
const panel = (air: GuestOnAirApi, props: Partial<Parameters<typeof OnScreenPanel>[0]> = {}) =>
  render(<OnScreenPanel programId='modoitaliano.tv' guests={guests} air={air} canOperate {...props} />);
const button = (guest: string, name: string) => within(screen.getByRole('listitem', { name: guest })).getByRole('button', { name });

it('puts any guest on and off from one place', () => {
  const air = api({ guests: on(1) });
  panel(air);
  expect(screen.getByRole('img', { name: 'On screen: Ada' })).toBeVisible();
  fireEvent.click(button('Bruno', 'Put on air'));
  fireEvent.click(button('Ada', 'Take off air'));
  expect(vi.mocked(air.set).mock.calls).toEqual([[2, true], [1, false]]);
});

it('features a guest on air, and makes everyone equal again', () => {
  const air = api({ guests: on(1, 2, 3), featured: 1 });
  const { container } = panel(air);
  expect(container.querySelectorAll('[data-featured="true"]')).toHaveLength(1);
  expect(button('Ada', 'Featured')).toHaveAttribute('aria-pressed', 'true');
  expect(button('Dino', 'Feature')).toBeDisabled();
  fireEvent.click(button('Bruno', 'Feature'));
  fireEvent.click(button('Ada', 'Featured'));
  expect(vi.mocked(air.feature).mock.calls).toEqual([[2, true], [1, false]]);
});

it('says when the featured guest is not larger yet', () => {
  panel(api({ guests: on(1, 2), featured: 1 }));
  expect(screen.getByText(/Ada gets the large place when three or five are on/)).toBeVisible();
});

it('offers no Feature where it would do nothing: FifthBell, or a backend without it', () => {
  panel(api({ guests: on(1, 2, 3) }), { programId: 'fifthbell' });
  expect(screen.queryByRole('button', { name: /Feature/ })).toBeNull();
  cleanup();
  panel(api({ guests: on(1, 2, 3), featured: undefined }));
  expect(screen.queryByRole('button', { name: /Feature/ })).toBeNull();
});

it('names a composed scene, says why a click did nothing, and disables what cannot be done', () => {
  panel(api({ guests: [{ slot: 1, builtIn: false, sceneId: 4, sceneName: 'Intervista' }], errors: new Map([[2, 'Not put on air: no video.']]) }), {
    guests: [guests[0], { ...guests[1], connected: false }],
  });
  expect(screen.getByText(/on through “Intervista”/)).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent('Not put on air: no video.');
  for (const [guest, name] of [['Ada', 'Take off air'], ['Ada', 'Feature'], ['Bruno', 'Put on air']]) expect(button(guest, name)).toBeDisabled();
});

it('names a slot whose guest is gone, and is absent with nobody in the call', () => {
  const { container, rerender } = panel(api({ guests: on(6) }), { guests: [] });
  expect(screen.getByRole('img', { name: 'On screen: Slot 6' })).toBeVisible();
  rerender(<OnScreenPanel programId='modoitaliano.tv' guests={[]} air={api()} canOperate />);
  expect(container).toBeEmptyDOMElement();
});

const share = (track: string, hasSound = false) => [{ ...guests[0], screen: { track, hasSound } }, guests[1], guests[2]];

it('lists a shared screen off air, with a preview, until it is put on', () => {
  const air = api({ guests: on(1, 2, 3), featured: 1 });
  const { container, rerender } = panel(air, { guests: share('TR_a', true) });
  expect(container.querySelector('[data-screen]')).toBeNull();
  expect(screen.queryByRole('button', { name: /Sound/ })).toBeNull();
  fireEvent.click(button('Ada’s screen', 'Preview'));
  expect(screen.getByText('preview of TR_a')).toBeVisible();
  fireEvent.click(button('Ada’s screen', 'Put on air'));
  const live = api({ guests: on(1, 2, 3), featured: 1, screen: { slot: 1, track: 'TR_a', sound: false }, setScreen: air.setScreen });
  rerender(<OnScreenPanel programId='modoitaliano.tv' guests={share('TR_a', true)} air={live} canOperate />);
  expect(screen.getByRole('img', { name: 'On screen: Ada’s screen, Ada, Bruno, Carla' })).toBeVisible();
  expect(container.querySelectorAll('[data-featured="true"]')).toHaveLength(0);
  expect(screen.getByText(/large place back when the shared screen comes off/)).toBeVisible();
  fireEvent.click(button('Ada’s screen', 'Sound off'));
  fireEvent.click(button('Ada’s screen', 'Take off air'));
  expect(vi.mocked(air.setScreen).mock.calls).toEqual([[1, true], [1, true, true], [1, false]]);
});

it('treats a new share as off air, though the one before it was on', () => {
  const { container } = panel(api({ guests: on(1, 2), screen: { slot: 1, track: 'TR_old', sound: true } }), { guests: share('TR_new') });
  expect(container.querySelector('[data-screen]')).toBeNull();
  expect(button('Ada’s screen', 'Put on air')).toBeEnabled();
});

it('offers no shared screen on FifthBell or an older backend', () => {
  panel(api(), { guests: share('TR_a'), programId: 'fifthbell' });
  expect(screen.queryByText('Ada’s screen')).toBeNull();
  cleanup();
  panel(api({ screen: undefined }), { guests: share('TR_a') });
  expect(screen.queryByText('Ada’s screen')).toBeNull();
});
