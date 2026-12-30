import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import GuestRoute from './guest';

// Screening before air: the guest waits in a room of their own and goes in only when admitted.

const lk = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  const state = { rooms: [] as InstanceType<typeof Room>[] };
  class Room {
    state = 'disconnected';
    token = '';
    handlers = new Map<string, Handler>();
    remoteParticipants = new Map();
    media: string[] = [];
    localParticipant = {
      setCameraEnabled: async (on: boolean) => void this.media.push(`camera:${on}`),
      setMicrophoneEnabled: async (on: boolean) => void this.media.push(`microphone:${on}`),
      getTrackPublication: () => ({ videoTrack: { attach() {} } })
    };
    constructor() {
      state.rooms.push(this);
    }
    on(event: string, handler: Handler) {
      this.handlers.set(event, handler);
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      this.handlers.get(event)?.(...args);
    }
    async connect(_url: string, token: string) {
      this.token = token;
      this.state = 'connected';
    }
    disconnect() {
      this.state = 'disconnected';
      this.emit('disconnected', 1);
    }
    removeAllListeners() {
      this.handlers.clear();
      return this;
    }
  }
  return { state, Room };
});

vi.mock('livekit-client', () => ({
  Room: lk.Room,
  ConnectionState: { Connected: 'connected', Reconnecting: 'reconnecting', Disconnected: 'disconnected' },
  RoomEvent: {
    TrackPublished: 'trackPublished',
    TrackSubscribed: 'trackSubscribed',
    TrackUnsubscribed: 'trackUnsubscribed',
    ConnectionStateChanged: 'connectionStateChanged',
    ConnectionQualityChanged: 'connectionQualityChanged',
    DataReceived: 'dataReceived',
    Disconnected: 'disconnected',
    RecordingStatusChanged: 'recordingStatusChanged',
    ParticipantNameChanged: 'participantNameChanged',
    ActiveSpeakersChanged: 'activeSpeakersChanged',
    TrackMuted: 'trackMuted',
    TrackUnmuted: 'trackUnmuted'
  },
  DisconnectReason: { CLIENT_INITIATED: 1, DUPLICATE_IDENTITY: 2, PARTICIPANT_REMOVED: 4, ROOM_DELETED: 5 },
  Track: { Kind: { Video: 'video', Audio: 'audio' }, Source: { Camera: 'camera', ScreenShare: 'screen_share', ScreenShareAudio: 'screen_share_audio' } }
}));

let admission: 'waiting' | 'admitted';
let refused: boolean;
let beats: Array<Record<string, unknown>>;
let poll: (() => void) | null;
let scheduledBeat: (() => void) | null;
// When set, a heartbeat answer waits here: the test decides when the server's answer arrives.
let heartbeatGate: Promise<void> | null;
// The studio's cue for the guest's session, as the join and heartbeat responses carry it.
let cueState: 'live' | 'standby' | 'wrap' | undefined;
// Whether the studio keeps the guest's sound off the broadcast, on the same answers and on the on-air read.
let studioMuted: boolean;
// The page's own on-air read, every few seconds while in the call.
let onAirPoll: (() => void) | null;
let onAirReads: number;
let nameChanges: Array<{ sessionToken: string; displayName: string }>;
let refuseName: boolean;
// The share the studio has on air, as the heartbeat and the on-air read answer it; undefined is an older backend.
let screenOnAir: { slot: number; track: string } | null | undefined;

const track = () => ({ enabled: true, stop() {}, getSettings: () => ({}) });

beforeEach(() => {
  lk.state.rooms = [];
  admission = 'waiting';
  refused = false;
  beats = [];
  poll = null;
  scheduledBeat = null;
  heartbeatGate = null;
  cueState = 'standby';
  studioMuted = false;
  onAirPoll = null;
  onAirReads = 0;
  nameChanges = [];
  refuseName = false;
  screenOnAir = undefined;
  window.sessionStorage.clear();
  const video = [track()];
  const audio = [track()];
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => ({ getVideoTracks: () => video, getAudioTracks: () => audio, getTracks: () => [...video, ...audio] })),
      enumerateDevices: vi.fn(async () => [])
    }
  });
  Object.defineProperty(navigator, 'connection', { configurable: true, value: undefined });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const realSetInterval = window.setInterval.bind(window);
  vi.spyOn(window, 'setInterval').mockImplementation(((handler: () => void, delay?: number) => {
    if (delay === 3_000) {
      poll = handler;
      return 0;
    }
    if (delay === 20_000) {
      scheduledBeat = handler;
      return 0;
    }
    if (delay === 2_500) {
      onAirPoll = handler;
      return 0;
    }
    return realSetInterval(handler, delay);
  }) as typeof window.setInterval);
  vi.stubGlobal(
    'AudioContext',
    class {
      currentTime = 0;
      destination = {};
      createOscillator() {
        return { frequency: { value: 0 }, connect: (next: unknown) => next, start() {}, stop() {}, addEventListener() {} };
      }
      createGain() {
        return { gain: { value: 0 }, connect: (next: unknown) => next };
      }
      close() {}
    }
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/webrtc/join'))
        return Response.json({
          serverUrl: 'wss://livekit.example',
          token: `${admission}-token`,
          sessionToken: 'session-1',
          displayName: 'Ada',
          programId: 'main',
          participantIdentity: 'guest-ada',
          returnVideo: 'program',
          returnAudioBus: 'master',
          admission,
          cue: cueState,
          studioMuted
        });
      if (url.endsWith('/webrtc/session/heartbeat')) {
        beats.push((JSON.parse(String(init!.body)) as { telemetry: Record<string, unknown> }).telemetry);
        // The server answers from the state it holds when the request arrives, whatever arrives while it is on the way.
        const answered = cueState;
        if (heartbeatGate) await heartbeatGate;
        return refused ? new Response(null, { status: 401 }) : Response.json({ admission, cue: answered, studioMuted, screen: screenOnAir });
      }
      if (url.endsWith('/webrtc/session/name')) {
        const body = JSON.parse(String(init!.body)) as { sessionToken: string; displayName: string };
        nameChanges.push(body);
        return refuseName ? new Response(null, { status: 400 }) : Response.json({ displayName: body.displayName.trim() });
      }
      if (url.endsWith('/webrtc/session/on-air')) {
        onAirReads += 1;
        expect(JSON.parse(String(init!.body))).toEqual({ sessionToken: 'session-1' });
        return Response.json({ cue: cueState, studioMuted, screen: screenOnAir });
      }
      return new Response(null, { status: 204 });
    })
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function join() {
  render(
    <MemoryRouter initialEntries={['/guest/inv-1.secret']}>
      <Routes>
        <Route path='/guest/:invitation' element={<GuestRoute />} />
      </Routes>
    </MemoryRouter>
  );
  expect(await screen.findByText('Browser network check ready')).toBeVisible();
  fireEvent.click(screen.getByText('Speaker test').closest('button')!);
  fireEvent.click(screen.getByLabelText(/I am wearing headphones/));
  fireEvent.click(screen.getByRole('button', { name: /Join studio/ }));
  expect(await screen.findByText('Waiting for the producer to let you in')).toBeVisible();
}
const live = () => screen.findByText('Ada · main · program video · master mix-minus');

it('waits off air, hearing the producer, and goes in when admitted with the choices made meanwhile', async () => {
  await join();
  const waiting = lk.state.rooms[0];
  expect(waiting.token).toBe('waiting-token');
  const attach = vi.fn();
  act(() => waiting.emit('trackSubscribed', { kind: 'audio', attach }));
  act(() => waiting.emit('trackSubscribed', { kind: 'video', attach }));
  expect(attach).toHaveBeenCalledTimes(1);
  // A waiting heartbeat is not a join.
  expect(beats[0]).not.toHaveProperty('joined');
  fireEvent.click(screen.getByRole('button', { name: /Camera on/ }));
  await screen.findByRole('button', { name: /Camera off/ });

  admission = 'admitted';
  await act(async () => waiting.emit('disconnected', 4));
  await live();
  expect(lk.state.rooms).toHaveLength(2);
  expect(lk.state.rooms[1].token).toBe('admitted-token');
  expect(lk.state.rooms[1].media).toContain('camera:false');
  await waitFor(() => expect(beats.at(-1)).toMatchObject({ joined: true }));
});

it('notices admission by its poll too, and joins once', async () => {
  await join();
  admission = 'admitted';
  await act(async () => {
    poll!();
    poll!();
  });
  await live();
  expect(lk.state.rooms).toHaveLength(2);
});

it('says the studio did not let the guest in when declined', async () => {
  await join();
  refused = true;
  await act(async () => lk.state.rooms[0].emit('disconnected', 4));
  expect(await screen.findByText(/The studio did not let you in/)).toBeVisible();
});

it('offers to rejoin when the screening connection is lost while still waiting', async () => {
  await join();
  await act(async () => lk.state.rooms[0].emit('disconnected', 3));
  expect(await screen.findByText(/Your connection to the studio dropped/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Rejoin the studio' })).toBeVisible();
  expect(lk.state.rooms).toHaveLength(1);
});

it('leaving while a waiting-room heartbeat is in flight does not touch timers or raise the dropped error', async () => {
  await join();
  // The waiting room's heartbeat is held on the way back, and the guest leaves the page meanwhile.
  let release!: () => void;
  heartbeatGate = new Promise<void>((resolve) => (release = resolve));
  await act(async () => poll!());
  // A dropped connection that lands during teardown: its heartbeat settles after the page is gone.
  act(() => lk.state.rooms[0].emit('disconnected', 3));
  cleanup();
  const clearInterval = vi.spyOn(window, 'clearInterval');
  await act(async () => release());
  heartbeatGate = null;
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(clearInterval).not.toHaveBeenCalled();
  expect(screen.queryByText(/Your connection to the studio dropped/)).toBeNull();
});

it('lets a waiting guest leave', async () => {
  await join();
  fireEvent.click(screen.getByRole('button', { name: /Leave/ }));
  expect(await screen.findByText('You left the studio.')).toBeVisible();
  expect(lk.state.rooms).toHaveLength(1);
  await waitFor(() => expect(beats.at(-1)).toEqual({ left: true }));
});

// The guest's own on-air state, from the studio's cue for their session: the banner follows the server's value.
async function joinAdmitted() {
  render(
    <MemoryRouter initialEntries={['/guest/inv-1.secret']}>
      <Routes>
        <Route path='/guest/:invitation' element={<GuestRoute />} />
      </Routes>
    </MemoryRouter>
  );
  expect(await screen.findByText('Browser network check ready')).toBeVisible();
  fireEvent.click(screen.getByText('Speaker test').closest('button')!);
  fireEvent.click(screen.getByLabelText(/I am wearing headphones/));
  fireEvent.click(screen.getByRole('button', { name: /Join studio/ }));
}

it('shows On air when the studio has cued the guest live, and Off air when it stands them by', async () => {
  admission = 'admitted';
  cueState = 'live';
  await joinAdmitted();
  await live();
  expect(screen.getByText("On air")).toBeVisible();
  expect(screen.getByText("On air").closest('[role="status"]')).toHaveAttribute('data-air-state', 'heard');

  cueState = 'standby';
  await act(async () => scheduledBeat!());
  expect(await screen.findByText('Off air')).toBeVisible();
  expect(screen.queryByText("On air")).toBeNull();
});

it('shows no on-air state until the studio has said, rather than guessing Off air', async () => {
  admission = 'admitted';
  cueState = undefined;
  await joinAdmitted();
  await live();
  expect(screen.queryByText("On air")).toBeNull();
  expect(screen.queryByText('Off air')).toBeNull();
});

// The studio's cue message sets the banner at once; the heartbeat's cue corrects it; a reconnect clears it.
const cueMessage = (cue: 'live' | 'standby' | 'wrap') => new TextEncoder().encode(JSON.stringify({ id: 'cue-1', type: 'cue', cue, sentAt: new Date().toISOString() }));

it('a director cue message flips the banner at once, without waiting for a heartbeat', async () => {
  admission = 'admitted';
  cueState = 'standby';
  await joinAdmitted();
  await live();
  await waitFor(() => expect(beats.length).toBeGreaterThan(0));
  expect(screen.getByText('Off air')).toBeVisible();
  act(() => lk.state.rooms[0].emit('dataReceived', cueMessage('live'), undefined, undefined, 'alcantara-director'));
  expect(screen.getByText("On air")).toBeVisible();
  act(() => lk.state.rooms[0].emit('dataReceived', cueMessage('standby'), undefined, undefined, 'alcantara-director'));
  expect(screen.getByText('Off air')).toBeVisible();
});

it('the next heartbeat corrects a banner the studio message got wrong', async () => {
  admission = 'admitted';
  cueState = 'standby';
  await joinAdmitted();
  await live();
  await waitFor(() => expect(beats.length).toBeGreaterThan(0));
  act(() => lk.state.rooms[0].emit('dataReceived', cueMessage('live'), undefined, undefined, 'alcantara-director'));
  expect(screen.getByText("On air")).toBeVisible();
  // The server says standby (for example after a rejoin the page did not see): the heartbeat wins.
  cueState = 'standby';
  await act(async () => scheduledBeat!());
  expect(await screen.findByText('Off air')).toBeVisible();
  expect(screen.queryByText("On air")).toBeNull();
});

it('a reconnect clears the banner until the studio answers again', async () => {
  admission = 'admitted';
  cueState = 'live';
  await joinAdmitted();
  await live();
  await waitFor(() => expect(beats.length).toBeGreaterThan(0));
  expect(screen.getByText("On air")).toBeVisible();
  act(() => lk.state.rooms[0].emit('connectionStateChanged', 'reconnecting'));
  expect(screen.queryByText("On air")).toBeNull();
  expect(screen.queryByText('Off air')).toBeNull();
});

it('a cue message from another participant does not set the banner', async () => {
  admission = 'admitted';
  cueState = 'standby';
  await joinAdmitted();
  await live();
  await waitFor(() => expect(beats.length).toBeGreaterThan(0));
  act(() =>
    lk.state.rooms[0].emit('dataReceived', cueMessage('live'), { identity: 'guest-other' }, undefined, 'alcantara-director'),
  );
  expect(screen.queryByText("On air")).toBeNull();
  expect(screen.getByText('Off air')).toBeVisible();
});

it('a heartbeat that started before the studio cue cannot override it, in either direction', async () => {
  admission = 'admitted';
  cueState = 'live';
  await joinAdmitted();
  await live();
  await waitFor(() => expect(beats.length).toBeGreaterThan(0));
  expect(screen.getByText("On air")).toBeVisible();
  // A beat that the server answers as live, held on the way back, while the studio sends wrap.
  let release!: () => void;
  heartbeatGate = new Promise<void>((resolve) => (release = resolve));
  await act(async () => scheduledBeat!());
  act(() => lk.state.rooms[0].emit('dataReceived', cueMessage('wrap'), undefined, undefined, 'alcantara-director'));
  expect(screen.getByText('Off air')).toBeVisible();
  await act(async () => release());
  heartbeatGate = null;
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(screen.getByText('Off air')).toBeVisible();
  expect(screen.queryByText("On air")).toBeNull();
});

it('a studio live cue, then the confirming beat, shows on air', async () => {
  admission = 'admitted';
  cueState = 'standby';
  await joinAdmitted();
  await live();
  await waitFor(() => expect(beats.length).toBeGreaterThan(0));
  cueState = 'live';
  act(() => lk.state.rooms[0].emit('dataReceived', cueMessage('live'), undefined, undefined, 'alcantara-director'));
  expect(screen.getByText("On air")).toBeVisible();
  // The confirming beat about two seconds later reads the stored state; it agrees.
  const before = beats.length;
  await waitFor(() => expect(beats.length).toBeGreaterThan(before), { timeout: 3_000 });
  expect(screen.getByText("On air")).toBeVisible();
});

it('a reconnect reads the studio cue at once, not on the next 20-second beat', async () => {
  admission = 'admitted';
  cueState = 'live';
  await joinAdmitted();
  await live();
  await waitFor(() => expect(beats.length).toBeGreaterThan(0));
  act(() => lk.state.rooms[0].emit('connectionStateChanged', 'reconnecting'));
  const before = beats.length;
  act(() => lk.state.rooms[0].emit('connectionStateChanged', 'connected'));
  await waitFor(() => expect(beats.length).toBeGreaterThan(before));
  expect(await screen.findByText("On air")).toBeVisible();
});

it('an answer in flight from before a reconnect cannot refill the cleared banner', async () => {
  admission = 'admitted';
  cueState = 'live';
  await joinAdmitted();
  await live();
  await waitFor(() => expect(beats.length).toBeGreaterThan(0));
  expect(screen.getByText("On air")).toBeVisible();
  let release!: () => void;
  heartbeatGate = new Promise<void>((resolve) => (release = resolve));
  await act(async () => scheduledBeat!());
  act(() => lk.state.rooms[0].emit('connectionStateChanged', 'reconnecting'));
  expect(screen.queryByText("On air")).toBeNull();
  await act(async () => release());
  heartbeatGate = null;
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(screen.queryByText("On air")).toBeNull();
});

// Heard on the broadcast needs three things: a live cue, no studio mute, and the guest's own microphone on.
const banner = () => screen.getByText(/^(On air|On air, muted|Off air)$/).closest('[role="status"]')!;

it('says On air, heard, only when cued live, not muted by the studio and with the microphone on', async () => {
  admission = 'admitted';
  cueState = 'live';
  await joinAdmitted();
  await live();
  expect(banner()).toHaveAttribute('data-air-state', 'heard');
  expect(banner()).toHaveTextContent('You are being heard on the broadcast');
});

it('says On air, muted, The studio muted you, within one on-air read of the studio muting, and back when it unmutes', async () => {
  admission = 'admitted';
  cueState = 'live';
  await joinAdmitted();
  await live();
  await waitFor(() => expect(onAirPoll).not.toBeNull());
  studioMuted = true;
  await act(async () => onAirPoll!());
  await waitFor(() => expect(banner()).toHaveAttribute('data-air-state', 'muted'));
  expect(screen.getByText('On air, muted')).toBeVisible();
  expect(banner()).toHaveTextContent("The broadcast can't hear you · The studio muted you");
  expect(screen.queryByText('On air')).toBeNull();

  studioMuted = false;
  await act(async () => onAirPoll!());
  await waitFor(() => expect(banner()).toHaveAttribute('data-air-state', 'heard'));
});

it('says the studio muted the guest from the join answer on, before any read', async () => {
  admission = 'admitted';
  cueState = 'live';
  studioMuted = true;
  await joinAdmitted();
  await live();
  expect(banner()).toHaveTextContent('The studio muted you');
});

it('says On air, muted, Your microphone is off, at once when the guest turns their own microphone off', async () => {
  admission = 'admitted';
  cueState = 'live';
  await joinAdmitted();
  await live();
  fireEvent.click(screen.getByRole('button', { name: /Mic on/ }));
  await waitFor(() => expect(banner()).toHaveAttribute('data-air-state', 'muted'));
  expect(banner()).toHaveTextContent("The broadcast can't hear you · Your microphone is off");
  fireEvent.click(screen.getByRole('button', { name: /Mic off/ }));
  await waitFor(() => expect(banner()).toHaveAttribute('data-air-state', 'heard'));
});

it('says Off air, only the call hears you, when not cued live, whatever the mutes', async () => {
  admission = 'admitted';
  cueState = 'standby';
  studioMuted = true;
  await joinAdmitted();
  await live();
  expect(banner()).toHaveAttribute('data-air-state', 'off');
  expect(banner()).toHaveTextContent('Only the people in the call hear you');
  expect(banner()).not.toHaveTextContent('muted');
});

it('the on-air read picks up a cue the page missed, and shows one banner only', async () => {
  admission = 'admitted';
  cueState = 'standby';
  await joinAdmitted();
  await live();
  await waitFor(() => expect(onAirPoll).not.toBeNull());
  cueState = 'live';
  await act(async () => onAirPoll!());
  await waitFor(() => expect(banner()).toHaveAttribute('data-air-state', 'heard'));
  expect(screen.getAllByText(/^(On air|On air, muted|Off air)$/)).toHaveLength(1);
});

it('does not ask right after a cue message, when the server may not have stored the cue yet', async () => {
  admission = 'admitted';
  cueState = 'standby';
  await joinAdmitted();
  await live();
  await waitFor(() => expect(onAirPoll).not.toBeNull());
  act(() => lk.state.rooms[0].emit('dataReceived', cueMessage('live'), undefined, undefined, 'alcantara-director'));
  const before = onAirReads;
  // The server still holds standby: a read now would take the guest off air on the page for a moment.
  await act(async () => onAirPoll!());
  expect(onAirReads).toBe(before);
  expect(banner()).toHaveAttribute('data-air-state', 'heard');
});

it('does not ask for the on-air state while waiting to be let in', async () => {
  await join();
  expect(onAirPoll).toBeNull();
  expect(onAirReads).toBe(0);
});

// A rename while in the call shows without a rejoin: on the guest's own page and on the other callers' tiles.
it('shows a new name the studio gave the guest at once, and a renamed caller on their tile', async () => {
  admission = 'admitted';
  await joinAdmitted();
  await live();
  const room = lk.state.rooms[0];
  const camera = { kind: 'video', attach: vi.fn(), detach: vi.fn() };
  const peer = { identity: 'guest-22222222-2222-4222-8222-222222222222', name: 'Invitado 2', isLocal: false };
  act(() => room.emit('trackSubscribed', camera, { kind: 'video', source: 'camera' }, peer));
  expect(await screen.findByText('Invitado 2')).toBeVisible();

  act(() => room.emit('participantNameChanged', 'Bruno Fictional', peer));
  expect(screen.getByText('Bruno Fictional')).toBeVisible();
  expect(screen.queryByText('Invitado 2')).toBeNull();

  act(() => room.emit('participantNameChanged', 'Ada Fictional', { identity: 'guest-ada', isLocal: true }));
  expect(screen.getByText('Ada Fictional · main · program video · master mix-minus')).toBeVisible();
});

it('lets the guest change their own name from the devices section, with their session token', async () => {
  admission = 'admitted';
  await joinAdmitted();
  await live();
  const field = screen.getByLabelText('Your name in the call');
  expect(field).toHaveValue('Ada');
  expect(field).toHaveAttribute('maxlength', '80');
  const change = screen.getByRole('button', { name: 'Change name' });
  expect(change).toBeDisabled();
  fireEvent.change(field, { target: { value: ' Ada Fictional ' } });
  fireEvent.click(change);
  await waitFor(() => expect(nameChanges).toEqual([{ sessionToken: 'session-1', displayName: 'Ada Fictional' }]));
  expect(await screen.findByText('Ada Fictional · main · program video · master mix-minus')).toBeVisible();
});

it('says when the guest name could not be changed, and keeps the old one', async () => {
  admission = 'admitted';
  refuseName = true;
  await joinAdmitted();
  await live();
  fireEvent.change(screen.getByLabelText('Your name in the call'), { target: { value: 'Mallory' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change name' }));
  // In the devices section, which the guest has open to type the name (the test leaves it closed).
  expect(await screen.findByRole('alert')).toHaveTextContent('Your name could not be changed. Try again.');
  expect(screen.getByText('Ada · main · program video · master mix-minus')).toBeVisible();
});

// Levels on the call page: the guest's own microphone, and each other caller on their tile.
it('shows the guest their own microphone level, muted to zero when they turn the microphone off', async () => {
  admission = 'admitted';
  await joinAdmitted();
  await live();
  const own = screen.getByRole('meter', { name: 'Your microphone level' });
  expect(own).not.toHaveAttribute('aria-valuetext');
  fireEvent.click(screen.getByRole('button', { name: /Mic on/ }));
  await screen.findByRole('button', { name: /Mic off/ });
  expect(own).toHaveAttribute('aria-valuetext', 'Muted');
  expect(own).toHaveAttribute('aria-valuenow', '0');
});

it('shows each other caller level from the room speakers, and Muted on the tile of one whose microphone is off', async () => {
  admission = 'admitted';
  await joinAdmitted();
  await live();
  const room = lk.state.rooms[0];
  const camera = { kind: 'video', attach: vi.fn(), detach: vi.fn() };
  const peer = { identity: 'guest-22222222-2222-4222-8222-222222222222', name: 'Bruno', isLocal: false };
  act(() => room.emit('trackSubscribed', camera, { kind: 'video', source: 'camera' }, peer));
  const meter = await screen.findByRole('meter', { name: 'Bruno: microphone level' });

  // The room's level is an amplitude: 0.1 is -20 dB, two thirds of a meter that starts at -60.
  act(() => room.emit('activeSpeakersChanged', [{ identity: peer.identity, audioLevel: 0.1 }]));
  await waitFor(() => expect(meter).toHaveAttribute('aria-valuenow', '67'));
  // Nobody is speaking any more: the meter falls back to silence.
  act(() => room.emit('activeSpeakersChanged', []));
  await waitFor(() => expect(meter).toHaveAttribute('aria-valuenow', '0'), { timeout: 3000 });

  act(() => room.emit('trackMuted', { kind: 'audio' }, peer));
  expect(await screen.findByText('Muted')).toBeVisible();
  expect(meter).toHaveAttribute('aria-valuetext', 'Muted');
  // Their camera going off is not their microphone.
  act(() => room.emit('trackUnmuted', { kind: 'video' }, peer));
  expect(screen.getByText('Muted')).toBeVisible();
  act(() => room.emit('trackUnmuted', { kind: 'audio' }, peer));
  expect(screen.queryByText('Muted')).toBeNull();
});

// A studio that cannot be reached while the guest waits: nothing is thrown at the page, and the wait goes on.
const dropHeartbeats = () => {
  const original = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/webrtc/session/heartbeat')) throw new TypeError('offline');
    return original(input, init);
  }));
};

it('keeps waiting when the studio cannot be reached by the poll, and offers a rejoin when the room then drops', async () => {
  await join();
  dropHeartbeats();
  await act(async () => poll!());
  expect(screen.getByText('Waiting for the producer to let you in')).toBeVisible();
  await act(async () => lk.state.rooms[0].emit('disconnected', 3));
  expect(await screen.findByText(/Your connection to the studio dropped/)).toBeVisible();
});

it('waits with the chosen devices and no self-view track when the room publishes none', async () => {
  vi.mocked(navigator.mediaDevices.enumerateDevices).mockResolvedValue([
    { kind: 'videoinput', deviceId: 'cam-1', label: 'Camera' },
    { kind: 'audioinput', deviceId: 'mic-1', label: 'Microphone' }
  ] as MediaDeviceInfo[]);
  const original = lk.Room.prototype.connect;
  lk.Room.prototype.connect = async function (this: InstanceType<typeof lk.Room>, url: string, token: string) {
    this.localParticipant.getTrackPublication = () => undefined as never;
    await original.call(this, url, token);
  };
  dropHeartbeats();
  try {
    await join();
  } finally {
    lk.Room.prototype.connect = original;
  }
  expect(lk.state.rooms[0].media).toEqual(['camera:true', 'microphone:true']);
});

it('tells an admitted guest while the room is being recorded, and only then', async () => {
  await join();
  admission = 'admitted';
  await act(async () => lk.state.rooms[0].emit('disconnected', 4));
  await live();
  expect(screen.queryByTestId('guest-recording')).toBeNull();
  act(() => lk.state.rooms[1].emit('recordingStatusChanged', true));
  expect(screen.getByTestId('guest-recording').textContent).toContain('This call is being recorded');
  // A reconnect does not take the notice away: the guest may still be being recorded.
  act(() => lk.state.rooms[1].emit('connectionStateChanged', 'reconnecting'));
  expect(screen.getByTestId('guest-recording')).toBeVisible();
  act(() => lk.state.rooms[1].emit('connectionStateChanged', 'connected'));
  act(() => lk.state.rooms[1].emit('recordingStatusChanged', false));
  expect(screen.queryByTestId('guest-recording')).toBeNull();
});

// A custom call link (/join/<slug>): the same page, joining by the slug in place of the private token.
it('joins by a custom link with its slug, waits to be admitted like any guest, and keeps its session for a refresh', async () => {
  const { default: JoinRoute } = await import('./join');
  expect(JoinRoute).toBe(GuestRoute);
  const open = () =>
    render(
      <MemoryRouter initialEntries={['/join/morning-show']}>
        <Routes>
          <Route path='/join/:slug' element={<JoinRoute />} />
        </Routes>
      </MemoryRouter>
    );
  const pressJoin = async () => {
    expect(await screen.findByText('Browser network check ready')).toBeVisible();
    fireEvent.click(screen.getByText('Speaker test').closest('button')!);
    fireEvent.click(screen.getByLabelText(/I am wearing headphones/));
    fireEvent.click(screen.getByRole('button', { name: /Join studio/ }));
    expect(await screen.findByText('Waiting for the producer to let you in')).toBeVisible();
  };
  const joinBodies = () =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).endsWith('/webrtc/join'))
      .map(([, init]) => JSON.parse(String(init!.body)) as Record<string, unknown>);
  open();
  await pressJoin();
  expect(joinBodies()).toEqual([{ slug: 'morning-show', sessionToken: null }]);
  expect(window.sessionStorage.getItem('alcantara-guest-session:join:morning-show')).toBe('session-1');
  expect(lk.state.rooms[0].token).toBe('waiting-token');
  // A refresh in the same tab presents the session it was given.
  cleanup();
  open();
  await pressJoin();
  expect(joinBodies()[1]).toEqual({ slug: 'morning-show', sessionToken: 'session-1' });
});

it('reports a join that failed on a custom link with the slug', async () => {
  (navigator.mediaDevices.getUserMedia as ReturnType<typeof vi.fn>).mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
  render(
    <MemoryRouter initialEntries={['/join/morning-show']}>
      <Routes>
        <Route path='/join/:slug' element={<GuestRoute />} />
      </Routes>
    </MemoryRouter>
  );
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith('/webrtc/join/failure'))).toBe(true));
  const [, init] = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/webrtc/join/failure'))!;
  expect(JSON.parse(String(init!.body))).toEqual({ slug: 'morning-show', reason: 'permission_denied' });
});

// A shared screen is seen by everyone in the call as soon as it is shared; the mark says whether viewers see it too.
it('marks another caller’s shared screen On air only while the studio has that share on air', async () => {
  admission = 'admitted';
  await joinAdmitted();
  await live();
  const room = lk.state.rooms.at(-1)!;
  const shared = { kind: 'video', attach: vi.fn(), detach: vi.fn() };
  act(() => room.emit('trackSubscribed', shared, { kind: 'video', source: 'screen_share', trackSid: 'TR_screen' }, { identity: 'guest-bo', name: 'Bo' }));
  const tile = await screen.findByTestId('guest-shared-screen');
  expect(within(tile).getByText('Bo is sharing their screen')).toBeVisible();
  expect(shared.attach).toHaveBeenCalledWith(tile.querySelector('video'));
  const badge = () => within(screen.getByTestId('guest-shared-screen')).getByTestId('screen-air-badge');
  // An older backend says nothing of it.
  expect(badge()).toHaveTextContent('Not on air');
  await waitFor(() => expect(onAirPoll).not.toBeNull());
  screenOnAir = { slot: 2, track: 'TR_screen' };
  await act(async () => onAirPoll!());
  await waitFor(() => expect(badge()).toHaveTextContent('On air'));
  expect(badge()).toHaveAttribute('data-on-air', 'true');
  // Another share is on air (this caller's earlier one, or someone else's): this one is not.
  screenOnAir = { slot: 2, track: 'TR_earlier' };
  await act(async () => onAirPoll!());
  await waitFor(() => expect(badge()).toHaveTextContent('Not on air'));
  // The heartbeat carries the same answer.
  screenOnAir = { slot: 2, track: 'TR_screen' };
  await act(async () => scheduledBeat!());
  await waitFor(() => expect(badge()).toHaveTextContent('On air'));
  screenOnAir = null;
  await act(async () => onAirPoll!());
  await waitFor(() => expect(badge()).toHaveTextContent('Not on air'));
  // A rename reaches the caption; the share ending takes the tile away.
  act(() => room.emit('participantNameChanged', 'Bo Fictional', { identity: 'guest-bo', isLocal: false }));
  expect(screen.getByText('Bo Fictional is sharing their screen')).toBeVisible();
  act(() => room.emit('trackUnsubscribed', shared, {}, { identity: 'guest-bo' }));
  expect(screen.queryByTestId('guest-shared-screen')).toBeNull();
  expect(shared.detach).toHaveBeenCalled();
});
