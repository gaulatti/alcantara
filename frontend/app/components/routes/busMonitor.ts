// The operator's bus monitor on /calls (gaulatti/alcantara#903): it subscribes to the return router's `bus:program`
// and `bus:preview` tracks, as chosen, and plays them in this browser. Receive-only: nothing is published or sent.
import { RoomEvent } from 'livekit-client';
import { BUS_TRACK_NAMES, type AudioBus } from './audioBuses';

export type MonitorChoice = 'off' | 'program' | 'preview' | 'both';

export const MONITOR_CHOICES: readonly MonitorChoice[] = ['off', 'program', 'preview', 'both'];

/** The buses a choice listens to. */
export function busesOf(choice: MonitorChoice): AudioBus[] {
  if (choice === 'both') return ['program', 'preview'];
  return choice === 'off' ? [] : [choice];
}

export interface MonitorPublication {
  trackName: string;
  setSubscribed(subscribed: boolean): void;
}
export interface MonitorParticipant {
  identity: string;
  /** When it joined; a page closed without leaving stays in the room a while, so the newest is the live one. */
  joinedAt?: Date;
  trackPublications: ReadonlyMap<string, MonitorPublication>;
}
export interface MonitorRoom {
  remoteParticipants: ReadonlyMap<string, MonitorParticipant>;
  on(event: string, handler: (...args: never[]) => void): unknown;
  off(event: string, handler: (...args: never[]) => void): unknown;
}
/** Plays a bus track by name; tests supply a fake. */
export interface MonitorPlayer {
  play(name: string, track: MediaStreamTrack): void;
  stop(name: string): void;
  dispose(): void;
}

export interface BusMonitor {
  set(choice: MonitorChoice): void;
  dispose(): void;
}

/**
 * The program's one router: the runner's `return-router-<programId>`, else the newest page opened by hand
 * (`renderer-<programId>-<id>`), the same publishers the server accepts for the returns. One only, so two routers are
 * never heard at once.
 */
export function routerOf(room: MonitorRoom, programId: string): MonitorParticipant | null {
  const participants = [...room.remoteParticipants.values()];
  const runner = participants.find((participant) => participant.identity === `return-router-${programId}`);
  if (runner) return runner;
  const joined = (participant: MonitorParticipant) => participant.joinedAt?.getTime() ?? 0;
  return (
    participants
      .filter((participant) => participant.identity.startsWith(`renderer-${programId}-`))
      .sort((first, second) => joined(second) - joined(first))[0] ?? null
  );
}

const BUS_NAMES = new Set(Object.values(BUS_TRACK_NAMES));

export function createBusMonitor(room: MonitorRoom, programId: string, player: MonitorPlayer): BusMonitor {
  let wanted = new Set<string>();
  const playing = new Set<string>();

  const sync = () => {
    const router = routerOf(room, programId);
    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        if (!BUS_NAMES.has(publication.trackName)) continue;
        const listen = participant === router && wanted.has(publication.trackName);
        publication.setSubscribed(listen);
      }
    }
    for (const name of [...playing]) {
      if (wanted.has(name)) continue;
      player.stop(name);
      playing.delete(name);
    }
  };
  const onSubscribed = (
    track: { mediaStreamTrack?: MediaStreamTrack },
    publication: { trackName: string },
    participant: { identity: string },
  ) => {
    if (!wanted.has(publication.trackName) || !track.mediaStreamTrack) return;
    if (routerOf(room, programId)?.identity !== participant.identity) return;
    player.play(publication.trackName, track.mediaStreamTrack);
    playing.add(publication.trackName);
  };
  room.on(RoomEvent.TrackSubscribed, onSubscribed);
  room.on(RoomEvent.TrackPublished, sync);
  room.on(RoomEvent.ParticipantConnected, sync);
  room.on(RoomEvent.ParticipantDisconnected, sync);

  return {
    set(choice) {
      wanted = new Set(busesOf(choice).map((bus) => BUS_TRACK_NAMES[bus]));
      sync();
    },
    dispose() {
      wanted = new Set();
      sync();
      room.off(RoomEvent.TrackSubscribed, onSubscribed);
      room.off(RoomEvent.TrackPublished, sync);
      room.off(RoomEvent.ParticipantConnected, sync);
      room.off(RoomEvent.ParticipantDisconnected, sync);
      player.dispose();
    },
  };
}

/** Plays each bus in its own audio element. */
export function audioElementPlayer(): MonitorPlayer {
  const elements = new Map<string, HTMLAudioElement>();
  const stop = (name: string) => {
    const element = elements.get(name);
    if (!element) return;
    element.pause();
    element.srcObject = null;
    elements.delete(name);
  };
  return {
    play(name, track) {
      stop(name);
      const element = new Audio();
      element.autoplay = true;
      element.srcObject = new MediaStream([track]);
      elements.set(name, element);
      void Promise.resolve(element.play()).catch(() => undefined);
    },
    stop,
    dispose() {
      for (const name of [...elements.keys()]) stop(name);
    },
  };
}
