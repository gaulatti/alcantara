import { afterEach, describe, expect, it, vi } from 'vitest';
import { audioElementPlayer, busesOf, createBusMonitor, routerOf, type MonitorPlayer } from './busMonitor';

vi.mock('livekit-client', () => ({
  RoomEvent: {
    TrackSubscribed: 'trackSubscribed',
    TrackPublished: 'trackPublished',
    ParticipantConnected: 'participantConnected',
    ParticipantDisconnected: 'participantDisconnected'
  }
}));

function publication(trackName: string) {
  return { trackName, subscribed: false, setSubscribed(on: boolean) { this.subscribed = on; } };
}
function participant(identity: string, names: string[]) {
  return { identity, trackPublications: new Map(names.map((name) => [name, publication(name)])) };
}
function fakeRoom(people: ReturnType<typeof participant>[]) {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  return {
    remoteParticipants: new Map(people.map((person) => [person.identity, person])),
    on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
    off: (event: string) => handlers.delete(event),
    fire: (event: string, ...args: unknown[]) => handlers.get(event)?.(...args),
    handlers
  };
}
function fakePlayer() {
  return { play: vi.fn(), stop: vi.fn(), dispose: vi.fn() } satisfies MonitorPlayer;
}
const subscribed = (person: ReturnType<typeof participant>) =>
  [...person.trackPublications.values()].filter((p) => p.subscribed).map((p) => p.trackName);
const track = { id: 'bus' } as unknown as MediaStreamTrack;

describe('the bus monitor (gaulatti/alcantara#903)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('maps each choice to its buses', () => {
    expect(busesOf('off')).toEqual([]);
    expect(busesOf('program')).toEqual(['program']);
    expect(busesOf('preview')).toEqual(['preview']);
    expect(busesOf('both')).toEqual(['program', 'preview']);
  });

  it("takes the runner's router first, else a router opened by hand, never another program's", () => {
    const hand = participant('renderer-main-1', []);
    const runner = participant('return-router-main', []);
    expect(routerOf(fakeRoom([hand, runner]) as never, 'main')).toBe(runner);
    expect(routerOf(fakeRoom([hand]) as never, 'main')).toBe(hand);
    const stale = { ...participant('renderer-main-0', []), joinedAt: new Date('2026-11-29T06:00:00Z') };
    const fresh = { ...participant('renderer-main-2', []), joinedAt: new Date('2026-11-29T06:05:00Z') };
    expect(routerOf(fakeRoom([stale, fresh, hand]) as never, 'main')).toBe(fresh);
    expect(routerOf(fakeRoom([participant('return-router-other', []), participant('renderer-other-1', [])]) as never, 'main')).toBeNull();
  });

  it('subscribes only the chosen buses of the router, plays them, and stops what is no longer chosen', () => {
    const router = participant('return-router-main', ['bus:program', 'bus:preview', 'mixminus:guest-a:program']);
    const other = participant('renderer-main-9', ['bus:program']);
    const guest = participant('guest-a', ['microphone']);
    const room = fakeRoom([router, other, guest]);
    const player = fakePlayer();
    const monitor = createBusMonitor(room as never, 'main', player);

    monitor.set('program');
    expect(subscribed(router)).toEqual(['bus:program']);
    expect(subscribed(other)).toEqual([]);
    expect(subscribed(guest)).toEqual([]);
    room.fire('trackSubscribed', { mediaStreamTrack: track }, { trackName: 'bus:program' }, { identity: 'return-router-main' });
    // Another router's bus, a bus not chosen, or a track with no media is not played.
    room.fire('trackSubscribed', { mediaStreamTrack: track }, { trackName: 'bus:program' }, { identity: 'renderer-main-9' });
    room.fire('trackSubscribed', { mediaStreamTrack: track }, { trackName: 'bus:preview' }, { identity: 'return-router-main' });
    room.fire('trackSubscribed', {}, { trackName: 'bus:program' }, { identity: 'return-router-main' });
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(player.play).toHaveBeenCalledWith('bus:program', track);

    monitor.set('both');
    expect(subscribed(router)).toEqual(['bus:program', 'bus:preview']);
    room.fire('trackSubscribed', { mediaStreamTrack: track }, { trackName: 'bus:preview' }, { identity: 'return-router-main' });

    monitor.set('preview');
    expect(subscribed(router)).toEqual(['bus:preview']);
    expect(player.stop).toHaveBeenCalledWith('bus:program');

    monitor.dispose();
    expect(subscribed(router)).toEqual([]);
    expect(player.stop).toHaveBeenCalledWith('bus:preview');
    expect(player.dispose).toHaveBeenCalled();
    expect(room.handlers.size).toBe(0);
  });

  it('subscribes a bus the router publishes later', () => {
    const router = participant('return-router-main', []);
    const room = fakeRoom([router]);
    const monitor = createBusMonitor(room as never, 'main', fakePlayer());
    monitor.set('program');
    (router.trackPublications as Map<string, ReturnType<typeof publication>>).set('bus:program', publication('bus:program'));
    room.fire('trackPublished');
    expect(subscribed(router)).toEqual(['bus:program']);
    monitor.dispose();
  });

  it('plays each bus in its own audio element, and lets it go', () => {
    const made: Array<{ srcObject: unknown; paused: boolean; autoplay: boolean }> = [];
    class FakeAudio {
      srcObject: unknown = null;
      paused = true;
      autoplay = false;
      constructor() {
        made.push(this);
      }
      play() {
        this.paused = false;
        return Promise.reject(new Error('autoplay refused'));
      }
      pause() {
        this.paused = true;
      }
    }
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('MediaStream', class { constructor(readonly tracks: unknown[]) {} });
    const player = audioElementPlayer();
    player.play('bus:program', track);
    player.play('bus:program', track);
    player.play('bus:preview', track);
    expect(made).toHaveLength(3);
    expect(made[0].paused).toBe(true);
    expect(made[0].srcObject).toBeNull();
    player.stop('bus:none');
    player.dispose();
    expect(made.every((element) => element.paused && element.srcObject === null)).toBe(true);
  });
});

