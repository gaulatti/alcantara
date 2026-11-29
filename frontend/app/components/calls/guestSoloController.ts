/**
 * Connects solo state to the operator's LiveKit subscriptions and the monitor (gaulatti/alcantara#901). A soloed
 * guest's microphone is subscribed and played; every other guest is unsubscribed and silenced. Subscribing is
 * receive-only: nothing is published, muted or sent to the server.
 */
import { RoomEvent, Track } from "livekit-client";
import { guestMicrophone, type PreListenParticipant, type PreListenPublication, type PreListenRoom } from "../radio-desk/guestPreListenCore";
import { NO_SOLO, pruneSolo, type SoloState } from "./guestSolo";

/** What the controller needs from the monitor, so tests can supply a fake. */
export interface SoloMonitor {
  addGuest(identity: string, track: MediaStreamTrack, state: SoloState, guests: readonly string[], pan?: number): void;
  setPan(identity: string, pan: number): void;
  removeGuest(identity: string): void;
  update(state: SoloState, guests: readonly string[]): void;
  dispose(): Promise<void>;
}

export interface SoloController {
  /** Sets the solo state for the guests now in the room; solos for guests who left are dropped. */
  setSolo(next: SoloState, present: readonly string[]): SoloState;
  /** Re-reads mute and solo after the room or the local mic changes. */
  refresh(present: readonly string[]): void;
  /** Sets one guest's pan in the monitor; it moves at once and is kept for the guest's next subscription. */
  setPan(identity: string, pan: number): void;
  dispose(): Promise<void>;
}

export function createSoloController(room: PreListenRoom, monitor: SoloMonitor): SoloController {
  let solo: SoloState = NO_SOLO;
  let present: string[] = [];
  const subscribed = new Map<string, PreListenPublication>();
  // The stored pan per guest, so a lane opened later starts at its guest's position.
  const panOf = new Map<string, number>();

  const onSubscribed = (track: { mediaStreamTrack?: MediaStreamTrack }, publication: PreListenPublication, participant: PreListenParticipant) => {
    if (publication.source !== Track.Source.Microphone) return;
    if (!solo.has(participant.identity) || !track.mediaStreamTrack) return;
    monitor.addGuest(participant.identity, track.mediaStreamTrack, solo, present, panOf.get(participant.identity) ?? 0);
  };
  room.on(RoomEvent.TrackSubscribed, onSubscribed);

  const sync = () => {
    // Subscribe the microphone of every soloed guest who is in the room; unsubscribe and silence the rest.
    for (const identity of solo) {
      if (subscribed.has(identity)) continue;
      const microphone = guestMicrophone(room.remoteParticipants.get(identity) ?? { identity, trackPublications: new Map() });
      if (!microphone) continue;
      microphone.setSubscribed(true);
      subscribed.set(identity, microphone);
    }
    for (const [identity, microphone] of [...subscribed]) {
      if (solo.has(identity)) continue;
      microphone.setSubscribed(false);
      monitor.removeGuest(identity);
      subscribed.delete(identity);
    }
    monitor.update(solo, present);
  };

  return {
    setSolo(next, guests) {
      present = [...guests];
      solo = pruneSolo(next, present);
      sync();
      return solo;
    },
    refresh(guests) {
      present = [...guests];
      solo = pruneSolo(solo, present);
      sync();
    },
    setPan(identity, pan) {
      panOf.set(identity, pan);
      monitor.setPan(identity, pan);
    },
    async dispose() {
      room.off(RoomEvent.TrackSubscribed, onSubscribed);
      for (const [identity, microphone] of subscribed) {
        microphone.setSubscribed(false);
        monitor.removeGuest(identity);
      }
      subscribed.clear();
      solo = NO_SOLO;
      await monitor.dispose();
    },
  };
}
