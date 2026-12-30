import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Tooltip } from '@gaulatti/bleecker/components/tooltip';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CallersPanel } from './CallersPanel';
import type { GuestOnAirApi } from './useGuestOnAir';

const api = vi.hoisted(() => ({ authFetch: vi.fn(), air: null as unknown }));
vi.mock('../../services/api', () => ({ authFetch: (...args: unknown[]) => api.authFetch(...args) }));
// Bleecker shows a button's title as its tooltip: the test reads what the tooltip was given.
vi.mock('@gaulatti/bleecker/components/tooltip', () => ({ Tooltip: vi.fn(({ children }: { children: ReactNode }) => children) }));
vi.mock('./useGuestOnAir', () => ({ useGuestOnAir: () => api.air }));
vi.mock('./ScreenPreview', () => ({ ScreenPreview: ({ track }: { track: string }) => <div>preview of {track}</div> }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const invitation = (slot: number, name: string, sourceMuted = false, programId = 'main') => ({
  id: `inv-${slot}`,
  programId,
  displayName: name,
  slotNumber: slot,
  returnVideo: 'program',
  returnAudioBus: 'program',
  sourceGain: 1,
  sourceMuted,
  sourceDelayMs: 0,
  expiresAt: '2030-01-01T00:00:00Z',
  status: 'active',
});
const participant = (slot: number, name: string, extra: Record<string, unknown> = {}) => ({
  invitationId: `inv-${slot}`,
  identity: `guest-${slot}`,
  name,
  slotNumber: slot,
  connectionState: 'connected',
  tracks: [],
  commands: [],
  ...extra,
});
const on = (slot: number, builtIn = true) => ({ slot, builtIn, sceneId: 9, sceneName: 'Panel' });
const air = (overrides: Partial<GuestOnAirApi> = {}) => {
  api.air = {
    guests: [],
    featured: null,
    screen: null,
    pending: null,
    errors: new Map(),
    refresh: vi.fn(),
    set: vi.fn(async () => undefined),
    feature: vi.fn(),
    setScreen: vi.fn(),
    ...overrides,
  };
  return api.air as GuestOnAirApi;
};

let invitations: ReturnType<typeof invitation>[];
let participants: ReturnType<typeof participant>[];
let patches: Array<{ url: string; body: { sourceMuted: boolean } }>;
let puts: Array<{ url: string; body: unknown }>;
let cues: string[];
let refusePut: string | null;
let renames: Array<{ url: string; body: unknown }>;
let refuseRename: string | null;
// Each routed slot's Program audio; a slot that is not here has no route.
let programAudio: Map<number, boolean>;
const routes = () => ({
  programId: 'main',
  version: 1,
  sources: [1, 2, 3, 4, 5].map((slot) => ({
    sourceKey: `guest:${slot}`,
    online: 'connected',
    route: programAudio.has(slot) ? { sourceKey: `guest:${slot}`, programVideo: true, programAudio: programAudio.get(slot) } : null,
  })),
});

beforeEach(() => {
  invitations = [invitation(1, 'Ada'), invitation(2, 'Bruno'), invitation(3, 'Carla'), invitation(4, 'Dino')];
  participants = [participant(2, 'Bruno'), participant(1, 'Ada'), participant(3, 'Carla', { screening: true }), participant(4, 'Dino', { connectionState: 'offline' })];
  patches = [];
  puts = [];
  cues = [];
  programAudio = new Map();
  vi.mocked(Tooltip).mockClear();
  refusePut = null;
  renames = [];
  refuseRename = null;
  vi.stubGlobal('fetch', vi.fn(async () => json({ enabled: true })));
  api.authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT' && url.endsWith('/program-audio')) {
      if (refusePut) return json({ message: refusePut }, 403);
      const body = JSON.parse(String(init.body)) as { on: boolean };
      puts.push({ url, body });
      programAudio.set(Number(/guests\/(\d+)\//.exec(url)![1]), body.on);
      return json(routes());
    }
    if (url === '/program/main/routes') return json(routes());
    if (url.endsWith('/control')) cues.push(url);
    if (init?.method === 'PATCH' && url.endsWith('/name')) {
      if (refuseRename) return json({ message: refuseRename }, 400);
      const body = JSON.parse(String(init.body)) as { displayName: string };
      renames.push({ url, body });
      const slot = Number(/inv-(\d+)/.exec(url)![1]);
      invitations.find((item) => item.slotNumber === slot)!.displayName = body.displayName;
      participants.find((item) => item.slotNumber === slot)!.name = body.displayName;
      return json({});
    }
    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body)) as { sourceMuted: boolean };
      patches.push({ url, body });
      const target = invitations.find((item) => url.includes(item.id))!;
      target.sourceMuted = body.sourceMuted;
      return json({});
    }
    return url === '/webrtc/invitations' ? json(invitations) : json({ participants });
  });
  air();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = (canOperate = true) => render(<CallersPanel programId='main' canOperate={canOperate} />);
const row = (name: string) => within(screen.getByRole('listitem', { name }));

it('lists callers who are admitted and connected by slot, and the one waiting apart', async () => {
  show();
  await screen.findByRole('region', { name: 'Callers' });
  expect(screen.getAllByRole('listitem').map((item) => item.getAttribute('aria-label'))).toEqual(['Carla', 'Ada', 'Bruno']);
  expect(within(screen.getByRole('list', { name: 'Waiting to join' })).getAllByRole('listitem')).toHaveLength(1);
  expect(screen.getByRole('heading', { name: 'Callers · 2' })).toBeVisible();
});

it('says nobody is connected when no caller is admitted and connected, or calls are not deployed', async () => {
  participants = [];
  const { container } = show();
  await waitFor(() => expect(api.authFetch.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining(['/webrtc/invitations', '/program/main/routes'])));
  expect(container).toHaveTextContent('Nobody is connected');
  expect(container.querySelector('button')).toBeNull();
  cleanup();
  vi.stubGlobal('fetch', vi.fn(async () => json({ enabled: false })));
  const off = show();
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(off.container).toHaveTextContent('Nobody is connected');
});

it('puts a caller on air and takes one off', async () => {
  const program = air({ guests: [on(2)] });
  show();
  await screen.findByRole('region', { name: 'Callers' });
  fireEvent.click(row('Ada').getByRole('button', { name: 'Put on air' }));
  fireEvent.click(row('Bruno').getByRole('button', { name: 'Take off air' }));
  expect(vi.mocked(program.set).mock.calls).toEqual([[1, true], [2, false]]);
});

it('puts every caller who is off on air with one click, one after another', async () => {
  const order: string[] = [];
  const program = air({
    guests: [on(2)],
    set: vi.fn(async (slot: number) => {
      order.push(`start ${slot}`);
      await Promise.resolve();
      order.push(`end ${slot}`);
    }),
  });
  participants = [participant(1, 'Ada'), participant(2, 'Bruno'), participant(3, 'Carla')];
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'All on air' }));
  await waitFor(() => expect(program.set).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(order).toEqual(['start 1', 'end 1', 'start 3', 'end 3']));
  expect(vi.mocked(program.set).mock.calls).toEqual([[1, true], [3, true]]);
});

it('takes everyone off with one click when all are on, leaving a composed scene alone', async () => {
  const program = air({ guests: [on(1), on(2, false)] });
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'All off air' }));
  await waitFor(() => expect(vi.mocked(program.set).mock.calls).toEqual([[1, false]]));
  expect(row('Bruno').getByRole('button', { name: 'Take off air' })).toBeDisabled();
});

// The buttons drawn with the hint, by their label: Mute all and each caller's Mute.
const hinted = () =>
  new Set(
    vi
      .mocked(Tooltip)
      .mock.calls.filter(([props]) => props.content === 'Off the broadcast only. Callers still hear each other.')
      .map(([props]) => {
        const drawn = render(<>{props.children}</>);
        const label = drawn.container.textContent;
        drawn.unmount();
        return label;
      }),
  );
const put = (slot: number, on: boolean) => ({ url: `/program/main/guests/${slot}/program-audio`, body: { on } });

it('mutes one caller by turning their Program audio off, leaving the call alone, and unmutes them', async () => {
  show();
  await screen.findByRole('region', { name: 'Callers' });
  const mute = row('Bruno').getByRole('button', { name: 'Mute' });
  expect(hinted()).toEqual(new Set(['Mute all', 'Mute']));
  fireEvent.click(mute);
  expect(await row('Bruno').findByRole('button', { name: 'Unmute' })).toHaveAttribute('aria-pressed', 'true');
  expect(puts).toEqual([put(2, false)]);
  expect(row('Ada').getByRole('button', { name: 'Mute' })).toBeVisible();
  await waitFor(() => expect(row('Bruno').getByRole('button', { name: 'Unmute' })).toBeEnabled());
  fireEvent.click(row('Bruno').getByRole('button', { name: 'Unmute' }));
  await row('Bruno').findByRole('button', { name: 'Mute' });
  expect(puts[1]).toEqual(put(2, true));
  // Neither the older mute, which cut the callers' returns, nor a cue is sent.
  expect(patches).toEqual([]);
  expect(cues).toEqual([]);
});

it('reads the mute from the route, and from a mute left by the older behaviour, which an unmute clears', async () => {
  invitations = [invitation(1, 'Ada', true), invitation(2, 'Bruno'), invitation(5, 'Elio')];
  // Elio has a route with the sound on, and no cue: the cue says nothing about the mute.
  participants = [participant(1, 'Ada'), participant(2, 'Bruno', { cueState: 'live' }), participant(5, 'Elio', { cueState: 'standby' })];
  programAudio = new Map([[2, false], [5, true]]);
  show();
  await screen.findByRole('region', { name: 'Callers' });
  expect(row('Ada').getByRole('button', { name: 'Unmute' })).toBeVisible();
  expect(row('Bruno').getByRole('button', { name: 'Unmute' })).toBeVisible();
  expect(row('Elio').getByRole('button', { name: 'Mute' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Mute all' })).toBeVisible();
  fireEvent.click(row('Ada').getByRole('button', { name: 'Unmute' }));
  await row('Ada').findByRole('button', { name: 'Mute' });
  expect(patches).toEqual([{ url: '/webrtc/invitations/inv-1/return', body: expect.objectContaining({ sourceMuted: false, returnAudioBus: 'program', sourceGain: 1 }) }]);
  expect(puts).toEqual([put(1, true)]);
});

it('mutes all listed callers, then unmutes all', async () => {
  show();
  const muteAll = await screen.findByRole('button', { name: 'Mute all' });
  expect(hinted()).toEqual(new Set(['Mute all', 'Mute']));
  fireEvent.click(muteAll);
  const unmuteAll = await screen.findByRole('button', { name: 'Unmute all' });
  expect(puts).toEqual([put(1, false), put(2, false)]);
  await waitFor(() => expect(unmuteAll).toBeEnabled());
  fireEvent.click(unmuteAll);
  await screen.findByRole('button', { name: 'Mute all' });
  expect(puts.slice(2)).toEqual([put(1, true), put(2, true)]);
  expect(patches).toEqual([]);
  expect(cues).toEqual([]);
});

it('shows why a click was refused: on air by the caller, a mute by the header', async () => {
  air({ errors: new Map([[1, 'Not put on air: source not ready.']]) });
  show();
  await screen.findByRole('region', { name: 'Callers' });
  expect(await row('Ada').findByRole('alert')).toHaveTextContent('Not put on air: source not ready.');
  refusePut = 'Guest calls are read-only for you.';
  fireEvent.click(row('Bruno').getByRole('button', { name: 'Mute' }));
  await waitFor(() => expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toContain('Guest calls are read-only for you.'));
  expect(row('Bruno').getByRole('button', { name: 'Mute' })).toBeVisible();
  expect(patches).toEqual([]);
});

it('still lists the callers, unmuted, when the routes cannot be read', async () => {
  const answer = api.authFetch.getMockImplementation()!;
  api.authFetch.mockImplementation(async (url: string, init?: RequestInit) => (url === '/program/main/routes' ? json({ message: 'no' }, 403) : answer(url, init)));
  show();
  await screen.findByRole('region', { name: 'Callers' });
  expect(row('Ada').getByRole('button', { name: 'Mute' })).toBeVisible();
});

it('lets a viewer see the callers without changing them', async () => {
  show(false);
  await screen.findByRole('region', { name: 'Callers' });
  for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
});

it('admits a caller who is waiting, from the panel itself', async () => {
  participants = [participant(3, 'Carla', { screening: true })];
  show();
  const waitingList = await screen.findByRole('list', { name: 'Waiting to join' });
  fireEvent.click(within(waitingList).getByRole('button', { name: 'Admit' }));
  await waitFor(() => expect(vi.mocked(api.authFetch).mock.calls.some(([url, init]) => /\/webrtc\/invitations\/.+\/admit$/.test(String(url)) && (init as RequestInit | undefined)?.method === 'POST')).toBe(true));
});

// Renaming a caller while they are in the call.
const startRename = async (name: string) => {
  fireEvent.click(await screen.findByRole('button', { name: `Rename ${name}` }));
  return screen.getByRole('textbox', { name: `New name for ${name}` }) as HTMLInputElement;
};

it('renames a caller with Enter, and shows the new name at once', async () => {
  show();
  const field = await startRename('Ada');
  expect(field).toHaveValue('Ada');
  expect(field).toHaveAttribute('maxlength', '80');
  fireEvent.change(field, { target: { value: '  Ada Fictional ' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(renames).toEqual([{ url: '/webrtc/invitations/inv-1/name', body: { displayName: 'Ada Fictional' } }]));
  expect(await screen.findByRole('listitem', { name: 'Ada Fictional' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Rename Ada Fictional' })).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('saves the rename when the field is left', async () => {
  show();
  const field = await startRename('Bruno');
  fireEvent.change(field, { target: { value: 'Bruno B.' } });
  fireEvent.blur(field);
  await waitFor(() => expect(renames).toEqual([{ url: '/webrtc/invitations/inv-2/name', body: { displayName: 'Bruno B.' } }]));
});

it('cancels the rename with Escape, and sends nothing for an empty or unchanged name', async () => {
  show();
  let field = await startRename('Ada');
  fireEvent.change(field, { target: { value: 'Someone else' } });
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(row('Ada').getByText('Ada')).toBeVisible();

  field = await startRename('Ada');
  fireEvent.change(field, { target: { value: '   ' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  field = await startRename('Ada');
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  expect(renames).toEqual([]);
});

it('says why a rename was refused, in the panel, and keeps the old name', async () => {
  refuseRename = 'displayName is required.';
  show();
  const field = await startRename('Ada');
  fireEvent.change(field, { target: { value: 'Ada Fictional' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(await screen.findByRole('alert')).toHaveTextContent('displayName is required.');
  expect(screen.getByRole('listitem', { name: 'Ada' })).toBeVisible();
});

it('offers no rename to someone who cannot operate', async () => {
  show(false);
  expect(await screen.findByRole('button', { name: 'Rename Ada' })).toBeDisabled();
});

// A caller's shared screen: everyone in the call sees it as soon as it is shared, and it goes on air from here too.
const sharingScreen = (sound = false) => {
  participants = [
    participant(1, 'Ada', {
      tracks: [
        { sid: 'TR_cam', source: 'camera', muted: false },
        { sid: 'TR_screen', source: 'screen_share', muted: false },
        ...(sound ? [{ sid: 'TR_sound', source: 'screen_share_audio', muted: false }] : []),
      ],
    }),
    participant(2, 'Bruno'),
  ];
};

it('lists a caller’s shared screen as not on air, with a preview, and puts it on air', async () => {
  sharingScreen();
  const live = air();
  show();
  const screenRow = within(await screen.findByRole('listitem', { name: 'Ada’s screen' }));
  expect(screenRow.getByText('Not on air')).toBeVisible();
  expect(screen.queryByRole('listitem', { name: 'Bruno’s screen' })).toBeNull();
  expect(screenRow.queryByRole('button', { name: /Sound/ })).toBeNull();
  fireEvent.click(screenRow.getByRole('button', { name: 'Preview' }));
  expect(screenRow.getByText('preview of TR_screen')).toBeVisible();
  fireEvent.click(screenRow.getByRole('button', { name: 'Close preview' }));
  expect(screenRow.queryByText('preview of TR_screen')).toBeNull();
  fireEvent.click(screenRow.getByRole('button', { name: 'Put on air' }));
  expect(live.setScreen).toHaveBeenCalledWith(1, true);
});

it('marks the share on air, takes it off, and turns its sound on', async () => {
  sharingScreen(true);
  const live = air({ guests: [on(1)], screen: { slot: 1, track: 'TR_screen', sound: false } });
  show();
  const screenRow = within(await screen.findByRole('listitem', { name: 'Ada’s screen' }));
  expect(screenRow.getByText('On air')).toBeVisible();
  fireEvent.click(screenRow.getByRole('button', { name: 'Sound off' }));
  expect(live.setScreen).toHaveBeenCalledWith(1, true, true);
  fireEvent.click(screenRow.getByRole('button', { name: 'Take off air' }));
  expect(live.setScreen).toHaveBeenLastCalledWith(1, false);
});

it('treats a new share as not on air though the one before it was, and holds the buttons when it cannot change it', async () => {
  sharingScreen();
  air({ guests: [on(1, false)], screen: { slot: 1, track: 'TR_earlier', sound: true } });
  show();
  const screenRow = within(await screen.findByRole('listitem', { name: 'Ada’s screen' }));
  expect(screenRow.getByText('Not on air')).toBeVisible();
  // A composed scene carries the guests: the screen is not changed from here.
  expect(screenRow.getByRole('button', { name: 'Put on air' })).toBeDisabled();
  cleanup();
  air();
  show(false);
  expect(within(await screen.findByRole('listitem', { name: 'Ada’s screen' })).getByRole('button', { name: 'Put on air' })).toBeDisabled();
});

it('offers no screen row where a screen cannot go on air: another brand, or a backend without it', async () => {
  sharingScreen();
  air({ screen: undefined });
  show();
  await screen.findByRole('listitem', { name: 'Ada' });
  expect(screen.queryByRole('listitem', { name: 'Ada’s screen' })).toBeNull();
  cleanup();
  invitations = [invitation(1, 'Ada', false, 'fifthbell')];
  air();
  render(<CallersPanel programId='fifthbell' canOperate />);
  await screen.findByRole('listitem', { name: 'Ada' });
  expect(screen.queryByRole('listitem', { name: 'Ada’s screen' })).toBeNull();
});
