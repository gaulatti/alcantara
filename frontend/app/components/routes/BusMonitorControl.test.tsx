import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BusMonitorControl } from './BusMonitorControl';

// gaulatti/alcantara#903: the monitor control against a stand-in token route and room.
const lk = vi.hoisted(() => {
  class FakeRoom {
    static all: FakeRoom[] = [];
    static hold: Promise<void> | null = null;
    remoteParticipants = new Map();
    connected: { url: string; token: string; options: unknown } | null = null;
    disconnected = false;
    handlers = new Map<string, unknown>();
    constructor() {
      FakeRoom.all.push(this);
    }
    async connect(url: string, token: string, options: unknown) {
      if (FakeRoom.hold) await FakeRoom.hold;
      this.connected = { url, token, options };
    }
    disconnect() {
      this.disconnected = true;
    }
    on(event: string, handler: unknown) {
      this.handlers.set(event, handler);
    }
    off(event: string) {
      this.handlers.delete(event);
    }
  }
  return { FakeRoom };
});
vi.mock('livekit-client', () => ({
  Room: lk.FakeRoom,
  RoomEvent: { TrackSubscribed: 's', TrackPublished: 'p', ParticipantConnected: 'c', ParticipantDisconnected: 'd' }
}));
const api = vi.hoisted(() => ({ calls: [] as Array<{ path: string; init?: RequestInit }>, status: 200 }));
vi.mock('../../services/api', () => ({
  authFetch: (path: string, init?: RequestInit) => {
    api.calls.push({ path, init });
    return Promise.resolve(
      api.status === 200 ? Response.json({ serverUrl: 'wss://livekit.example', token: 'fictional-token' }) : new Response(null, { status: api.status })
    );
  }
}));

const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};
const pressed = () => screen.getAllByRole('button').filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.textContent);

beforeEach(() => {
  lk.FakeRoom.all = [];
  lk.FakeRoom.hold = null;
  api.calls = [];
  api.status = 200;
});
afterEach(() => cleanup());

describe('BusMonitorControl', () => {
  it('starts off, joins receive-only on the first choice, keeps one room across choices, and leaves on Off', async () => {
    render(<BusMonitorControl programId='news.fm' />);
    expect(pressed()).toEqual(['Off']);
    expect(api.calls).toHaveLength(0);

    await press('Program');
    expect(pressed()).toEqual(['Program']);
    expect(api.calls[0].path).toBe('/webrtc/operator-token');
    expect(JSON.parse(String(api.calls[0].init?.body))).toEqual({ programId: 'news.fm' });
    const room = lk.FakeRoom.all[0];
    expect(room.connected).toEqual({ url: 'wss://livekit.example', token: 'fictional-token', options: { autoSubscribe: false } });

    await press('Both');
    expect(lk.FakeRoom.all).toHaveLength(1);
    expect(pressed()).toEqual(['Both']);

    await press('Off');
    expect(room.disconnected).toBe(true);
    expect(room.handlers.size).toBe(0);
  });

  it('says so and goes back to Off when the room is not available', async () => {
    api.status = 403;
    render(<BusMonitorControl programId='news.fm' />);
    await press('Preview');
    expect(screen.getByRole('alert').textContent).toBe('The studio room is not available for the monitor.');
    expect(pressed()).toEqual(['Off']);
    // A room that refuses with no error of its own.
    api.status = 200;
    lk.FakeRoom.hold = Promise.reject('busy');
    lk.FakeRoom.hold.catch(() => undefined);
    await press('Preview');
    expect(screen.getByRole('alert').textContent).toBe('The monitor could not start here.');
    lk.FakeRoom.hold = null;
    await press('Preview');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(pressed()).toEqual(['Preview']);
  });

  it('leaves the room when the desk closes, also while it is still joining', async () => {
    const first = render(<BusMonitorControl programId='news.fm' />);
    await press('Program');
    first.unmount();
    expect(lk.FakeRoom.all[0].disconnected).toBe(true);

    let release = () => undefined as void;
    lk.FakeRoom.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const second = render(<BusMonitorControl programId='news.fm' />);
    await press('Program');
    second.unmount();
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(lk.FakeRoom.all[1].disconnected).toBe(true);
  });
});
