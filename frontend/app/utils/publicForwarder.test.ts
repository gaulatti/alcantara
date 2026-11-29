import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Room } from 'livekit-client';
import { PUBLIC_OUTPUT_ABSENT_MS, PUBLIC_OUTPUT_POLL_MS, startPublicForwarder } from './publicForwarder';

// What the public output carries (gaulatti/alcantara#905): only what the backend says is on Program.

const lk = vi.hoisted(() => {
  class FakeTrack {
    stopped = false;
    constructor(readonly media: { id: string }) {}
    stop() {
      this.stopped = true;
    }
  }
  class FakeRoom {
    static made: FakeRoom[] = [];
    static failPublish = false;
    handlers = new Map<string, () => void>();
    published: Array<{ name: string; source: string; track: FakeTrack }> = [];
    live = new Set<FakeTrack>();
    disconnected = false;
    connected: unknown[] = [];
    localParticipant = {
      publishTrack: async (track: FakeTrack, options: { name: string; source: string }) => {
        if (FakeRoom.failPublish) throw new Error('refused');
        this.published.push({ ...options, track });
        this.live.add(track);
      },
      unpublishTrack: async (track: FakeTrack) => {
        this.live.delete(track);
      }
    };
    constructor() {
      FakeRoom.made.push(this);
    }
    on(event: string, handler: () => void) {
      this.handlers.set(event, handler);
      return this;
    }
    async connect(...args: unknown[]) {
      this.connected = args;
    }
    async disconnect() {
      this.disconnected = true;
    }
  }
  return { FakeRoom, FakeTrack };
});

vi.mock('livekit-client', () => ({
  Room: lk.FakeRoom,
  LocalVideoTrack: lk.FakeTrack,
  LocalAudioTrack: lk.FakeTrack,
  RoomEvent: { TrackSubscribed: 'sub', TrackUnsubscribed: 'unsub', ParticipantDisconnected: 'left', Disconnected: 'gone' },
  Track: { Source: { Camera: 'camera', Microphone: 'microphone' } }
}));

const media = (id: string) => ({ id, clone: () => ({ id: `${id}-copy` }) });
const participant = (identity: string, cameraTrack = media(`${identity}-cam`), micTrack = media(`${identity}-mic`)) => ({
  identity,
  trackPublications: new Map([
    ['v', { source: 'camera', track: { mediaStreamTrack: cameraTrack } }],
    ['a', { source: 'microphone', track: { mediaStreamTrack: micTrack } }]
  ])
});

let handlers: Map<string, () => void>;
let participants: Map<string, ReturnType<typeof participant>>;
let programRoom: Room;
let slots: unknown;
let stateStatus: number;
let tokenStatus: number;
let report: ReturnType<typeof vi.fn<(message: string) => void>>;
let stop: () => void;
const requests: Array<{ path: string; body: unknown; key: string }> = [];

const onProgram = (identity: string, slotNumber: number, video = true, audio = true) => ({
  participantIdentity: identity,
  slotNumber,
  video,
  audio
});
const tick = async (ms = PUBLIC_OUTPUT_POLL_MS) => {
  await vi.advanceTimersByTimeAsync(ms);
};
const output = () => lk.FakeRoom.made[lk.FakeRoom.made.length - 1];
const liveNames = () =>
  output()
    ? output()
        .published.filter((entry) => output().live.has(entry.track))
        .map((entry) => `${entry.name}:${entry.source}:${entry.track.media.id}`)
    : [];

beforeEach(() => {
  vi.useFakeTimers();
  lk.FakeRoom.made = [];
  lk.FakeRoom.failPublish = false;
  handlers = new Map();
  participants = new Map([
    ['guest-a', participant('guest-a')],
    ['guest-b', participant('guest-b')]
  ]);
  programRoom = {
    remoteParticipants: participants,
    on: (event: string, handler: () => void) => handlers.set(event, handler),
    off: (event: string) => handlers.delete(event)
  } as unknown as Room;
  slots = [onProgram('guest-a', 2)];
  stateStatus = 200;
  tokenStatus = 200;
  report = vi.fn<(message: string) => void>();
  requests.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const path = new URL(input, 'http://x').pathname;
      requests.push({ path, body: JSON.parse(String(init.body)), key: (init.headers as Record<string, string>)['X-Renderer-Key'] });
      if (path.endsWith('/renderer-token')) return Response.json({ serverUrl: 'wss://x', token: 't' }, { status: tokenStatus });
      return Response.json({ slots }, { status: stateStatus });
    })
  );
});

afterEach(async () => {
  stop();
  await tick(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const start = async () => {
  stop = startPublicForwarder({ programId: 'main', rendererKey: 'key', programRoom, report });
  await tick(0);
};

describe('the public output forwarder', () => {
  it('publishes copies of the on-Program guest only, never another guest in the room', async () => {
    await start();
    expect(liveNames()).toEqual(['guest-slot-2:camera:guest-a-cam-copy', 'guest-slot-2:microphone:guest-a-mic-copy']);
    expect(output().published.some((entry) => entry.track.media.id.startsWith('guest-b'))).toBe(false);
    expect(output().connected).toEqual(['wss://x', 't', { autoSubscribe: false }]);
    expect(requests[0]).toEqual({ path: '/webrtc/public-output-state', body: { programId: 'main' }, key: 'key' });
    expect(requests[1]).toEqual({ path: '/webrtc/renderer-token', body: { programId: 'main', role: 'public-output' }, key: 'key' });
  });

  it('publishes nothing, and joins nothing, while nothing is on Program', async () => {
    slots = [];
    await start();
    await tick();
    expect(lk.FakeRoom.made).toHaveLength(0);
  });

  it('withdraws a guest within one poll of leaving Program, track by track', async () => {
    await start();
    slots = [onProgram('guest-a', 2, false, true)];
    await tick();
    expect(liveNames()).toEqual(['guest-slot-2:microphone:guest-a-mic-copy']);
    slots = [];
    await tick();
    expect(liveNames()).toEqual([]);
    expect(output().published.every((entry) => entry.track.stopped)).toBe(true);
  });

  it('fails closed when the state cannot be read or is malformed', async () => {
    await start();
    stateStatus = 500;
    await tick();
    expect(liveNames()).toEqual([]);
    expect(report).toHaveBeenCalledWith('public-output state unavailable');
    stateStatus = 200;
    await tick();
    expect(liveNames()).toHaveLength(2);
    slots = 'nonsense';
    await tick();
    expect(liveNames()).toEqual([]);
  });

  it('ignores a malformed slot entry', async () => {
    slots = [{ participantIdentity: 'guest-b' }, null, onProgram('guest-a', 2, true, false)];
    await start();
    expect(liveNames()).toEqual(['guest-slot-2:camera:guest-a-cam-copy']);
  });

  it('publishes an external source under the name the backend gives it', async () => {
    participants.set('source-x', participant('source-x'));
    slots = [
      { participantIdentity: 'source-x', trackName: 'source-x', slotNumber: null, video: true, audio: false },
      { participantIdentity: 'guest-b', slotNumber: null, video: true, audio: true }
    ];
    await start();
    expect(liveNames()).toEqual(['source-x:camera:source-x-cam-copy']);
  });

  it('waits where there is no public output', async () => {
    stateStatus = 404;
    await start();
    await tick(PUBLIC_OUTPUT_ABSENT_MS - 1);
    expect(requests).toHaveLength(1);
    await tick(1);
    expect(requests).toHaveLength(2);
    expect(lk.FakeRoom.made).toHaveLength(0);
  });

  it('acts at once when the guest leaves or changes a track', async () => {
    await start();
    participants.delete('guest-a');
    handlers.get('left')!();
    await tick(0);
    expect(liveNames()).toEqual([]);
    participants.set('guest-a', participant('guest-a', media('new-cam')));
    handlers.get('sub')!();
    await tick(0);
    expect(liveNames()).toContain('guest-slot-2:camera:new-cam-copy');
  });

  it('joins again after being disconnected, and retries a refused token or publish', async () => {
    await start();
    const first = output();
    first.handlers.get('gone')!();
    await tick();
    expect(lk.FakeRoom.made).toHaveLength(2);
    expect(liveNames()).toHaveLength(2);
    // The old room's late disconnect changes nothing.
    first.handlers.get('gone')!();
    expect(liveNames()).toHaveLength(2);

    output().handlers.get('gone')!();
    tokenStatus = 404;
    await tick();
    expect(report).toHaveBeenCalledWith('public-output publish failed');
    tokenStatus = 200;
    lk.FakeRoom.failPublish = true;
    await tick();
    expect(output().published).toHaveLength(0);
    lk.FakeRoom.failPublish = false;
    await tick();
    expect(liveNames()).toHaveLength(2);
  });

  it('withdraws everything and leaves when stopped', async () => {
    await start();
    const room = output();
    stop();
    await tick(0);
    expect(room.live.size).toBe(0);
    expect(room.disconnected).toBe(true);
    expect(handlers.size).toBe(0);
    await tick(PUBLIC_OUTPUT_POLL_MS * 3);
    expect(requests).toHaveLength(2);
  });

  it('does not publish when stopped while the state is being read', async () => {
    stop = startPublicForwarder({ programId: 'main', rendererKey: 'key', programRoom, report });
    stop();
    await tick(PUBLIC_OUTPUT_POLL_MS * 2);
    expect(lk.FakeRoom.made).toHaveLength(0);
  });
});
