import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const authFetch = vi.hoisted(() => vi.fn());
vi.mock('../../services/api', () => ({ authFetch }));

import { useGuestOnAir } from './useGuestOnAir';
import { GuestStrip, type StripParticipant } from '../GuestStrip';

const answer = (guests: unknown[]) => Response.json({ guests });
const onAir = { slot: 1, builtIn: true, sceneId: 9, sceneName: 'Guest 1 full frame (tv)' };

beforeEach(() => authFetch.mockReset());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('reads who is on Program, and keeps reading', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  authFetch.mockImplementation(async () => answer([onAir]));
  const { result, unmount } = renderHook(() => useGuestOnAir('main show', true));
  await waitFor(() => expect(result.current.guests).toEqual([onAir]));
  expect(authFetch).toHaveBeenCalledWith('/program/main%20show/guest-on-air');
  authFetch.mockImplementation(async () => new Response('no', { status: 500 }));
  await act(async () => void (await vi.advanceTimersByTimeAsync(3100)));
  expect(result.current.guests).toEqual([onAir]);
  authFetch.mockRejectedValue(new Error('offline'));
  await act(() => result.current.refresh());
  authFetch.mockResolvedValue(Response.json({}));
  await act(() => result.current.refresh());
  expect(result.current.guests).toEqual([]);
  unmount();
});

it('asks nothing for a show without a picture', () => {
  renderHook(() => useGuestOnAir('fm', false));
  expect(authFetch).not.toHaveBeenCalled();
});

it('sends one click, keeps the answer, and says why a click did nothing', async () => {
  authFetch.mockImplementation(async () => answer([]));
  const { result } = renderHook(() => useGuestOnAir('tv', true));
  authFetch.mockImplementation(async () => answer([onAir]));
  await act(() => result.current.set(1, true));
  expect(authFetch).toHaveBeenCalledWith('/program/tv/guest-on-air/1', expect.objectContaining({ method: 'PUT', body: '{"onAir":true}' }));
  expect(result.current.guests).toEqual([onAir]);
  expect(result.current.pending).toBeNull();

  const refusals: Array<[Response | Error, string]> = [
    [Response.json({ message: 'x', checks: [{ ready: false, reason: 'guest publishes no unmuted video' }] }, { status: 409 }), 'Not put on air: guest publishes no unmuted video.'],
    [Response.json({ message: 'This guest is on air through the scene "A".' }, { status: 409 }), 'This guest is on air through the scene "A".'],
    [new Response('boom', { status: 500 }), 'That did not work. Try again.'],
    [new Error('offline'), 'That did not work. Try again.'],
  ];
  for (const [reply, message] of refusals) {
    authFetch.mockImplementationOnce(async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    });
    await act(() => result.current.set(2, true));
    expect(result.current.errors.get(2)).toBe(message);
  }
  authFetch.mockResolvedValueOnce(Response.json({}));
  await act(() => result.current.set(2, false));
  expect(result.current.errors.has(2)).toBe(false);
  expect(result.current.guests).toEqual([]);
});

it('features a guest and keeps the answer; an older backend leaves it unknown', async () => {
  authFetch.mockImplementation(async () => answer([onAir]));
  const { result } = renderHook(() => useGuestOnAir('tv', true));
  await waitFor(() => expect(result.current.guests).toEqual([onAir]));
  expect(result.current.featured).toBeUndefined();
  authFetch.mockImplementation(async () => Response.json({ guests: [onAir], featured: 1 }));
  await act(() => result.current.feature(1, true));
  expect(authFetch).toHaveBeenCalledWith('/program/tv/guest-on-air/1/featured', expect.objectContaining({ method: 'PUT', body: '{"featured":true}' }));
  expect(result.current.featured).toBe(1);
});

it('puts a shared screen on air, silent unless asked', async () => {
  const screen = { slot: 1, track: 'TR_a', sound: false };
  authFetch.mockImplementation(async () => Response.json({ guests: [onAir], featured: null, screen }));
  const { result } = renderHook(() => useGuestOnAir('tv', true));
  await act(() => result.current.setScreen(1, true));
  expect(authFetch).toHaveBeenCalledWith('/program/tv/guest-on-air/1/screen', expect.objectContaining({ body: '{"onAir":true,"sound":false}' }));
  expect(result.current.screen).toEqual(screen);
});

const participant: StripParticipant = {
  identity: 'guest:1',
  name: 'Ada',
  slotNumber: 1,
  connectionState: 'connected',
  returnVideo: 'program',
  returnAudioBus: 'master',
  sourceGain: 1,
  sourceMuted: false,
  sourceDelayMs: 0,
  tracks: [],
  commands: [],
  returnReaching: 'stalled',
};

function strip(props: Partial<Parameters<typeof GuestStrip>[0]> = {}) {
  const handlers = Object.fromEntries(
    ['onDraftChange', 'onReturn', 'onCommand', 'onTalkStart', 'onTalkStop', 'onReplace', 'onRemove', 'onRevoke'].map((name) => [name, vi.fn()]),
  ) as unknown as Parameters<typeof GuestStrip>[0];
  return render(
    <GuestStrip {...handlers} participant={participant} expiresAt="2026-12-01T12:00:00Z" canOperate busy={false} talking={false} draft="" {...props} />,
  );
}

it('has one control: Put on air, then Take off air, with the state on the card', () => {
  const onToggle = vi.fn();
  strip({ air: { on: null, pending: false, error: null, onToggle } });
  fireEvent.click(screen.getByRole('button', { name: 'Put on air' }));
  expect(onToggle).toHaveBeenCalledWith(true);
  cleanup();

  strip({ air: { on: { scene: null }, pending: false, error: null, onToggle } });
  expect(screen.getByText('On Program now')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Take off air' }));
  expect(onToggle).toHaveBeenLastCalledWith(false);
  cleanup();

  strip({ air: { on: { scene: 'Interview' }, pending: false, error: 'Nope.', onToggle } });
  expect(screen.getByRole('button', { name: 'Take off air' })).toBeDisabled();
  expect(screen.getByText(/On Program in “Interview”/)).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('Nope.');
  cleanup();

  strip({ air: { on: null, pending: true, error: null, onToggle } });
  expect(screen.getByRole('button', { name: 'Put on air' })).toBeDisabled();
  cleanup();

  strip({ participant: { ...participant, connectionState: 'offline' }, air: { on: null, pending: false, error: null, onToggle } });
  expect(screen.getByRole('button', { name: 'Put on air' })).toBeDisabled();
  cleanup();

  strip();
  expect(screen.queryByRole('button', { name: 'Put on air' })).toBeNull();
});

it('says when nothing is sending the studio return', () => {
  strip({ returnRunning: false });
  expect(screen.getByText('The studio return is not running for this show')).toBeInTheDocument();
  cleanup();
  strip({ returnRunning: true });
  expect(screen.queryByText(/return is not running/)).toBeNull();
});
