import { describe, expect, it, vi } from "vitest";
import { RoomEvent, Track } from "livekit-client";
import { createSoloController, type SoloMonitor } from "./guestSoloController";
import { NO_SOLO, toggleSolo } from "./guestSolo";

function publication(source = Track.Source.Microphone) {
  return { kind: "audio", source, track: null, setSubscribed: vi.fn() };
}

function fakeRoom(guests: Record<string, ReturnType<typeof publication>[]>) {
  const listeners = new Map<string, Function>();
  const remoteParticipants = new Map(
    Object.entries(guests).map(([identity, pubs]) => [
      identity,
      { identity, trackPublications: new Map(pubs.map((p, i) => [`p${i}`, p])) },
    ]),
  );
  return {
    remoteParticipants,
    on: vi.fn((event: string, listener: Function) => listeners.set(event, listener)),
    off: vi.fn((event: string) => listeners.delete(event)),
    emit(event: string, ...args: unknown[]) {
      listeners.get(event)?.(...args);
    },
    listeners,
  };
}

function fakeMonitor() {
  return {
    addGuest: vi.fn(),
    removeGuest: vi.fn(),
    setPan: vi.fn(),
    update: vi.fn(),
    dispose: vi.fn(async () => {}),
  } satisfies Record<keyof SoloMonitor, unknown>;
}

describe("solo controller", () => {
  it("subscribes only the soloed guest's microphone", () => {
    const ana = publication();
    const ben = publication();
    const room = fakeRoom({ ana: [ana], ben: [ben] });
    const monitor = fakeMonitor();
    const controller = createSoloController(room as never, monitor as never);
    controller.setSolo(toggleSolo(NO_SOLO, "ana"), ["ana", "ben"]);
    expect(ana.setSubscribed).toHaveBeenCalledWith(true);
    expect(ben.setSubscribed).not.toHaveBeenCalled();
  });

  it("unsubscribes and silences a guest when their solo is cleared", () => {
    const ana = publication();
    const room = fakeRoom({ ana: [ana] });
    const monitor = fakeMonitor();
    const controller = createSoloController(room as never, monitor as never);
    controller.setSolo(toggleSolo(NO_SOLO, "ana"), ["ana"]);
    controller.setSolo(NO_SOLO, ["ana"]);
    expect(ana.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(monitor.removeGuest).toHaveBeenCalledWith("ana");
  });

  it("plays a soloed guest's microphone when the track is subscribed", () => {
    const ana = publication();
    const room = fakeRoom({ ana: [ana] });
    const monitor = fakeMonitor();
    createSoloController(room as never, monitor as never).setSolo(toggleSolo(NO_SOLO, "ana"), ["ana"]);
    const mediaStreamTrack = { id: "m" } as unknown as MediaStreamTrack;
    room.emit(RoomEvent.TrackSubscribed, { mediaStreamTrack }, ana, { identity: "ana" });
    expect(monitor.addGuest).toHaveBeenCalledWith("ana", mediaStreamTrack, expect.any(Set), ["ana"], 0);
  });

  it("ignores a subscribed track that is not a microphone, and a guest who is not soloed", () => {
    const ana = publication(Track.Source.Camera);
    const ben = publication();
    const room = fakeRoom({ ana: [ana], ben: [ben] });
    const monitor = fakeMonitor();
    createSoloController(room as never, monitor as never).setSolo(toggleSolo(NO_SOLO, "ana"), ["ana", "ben"]);
    room.emit(RoomEvent.TrackSubscribed, { mediaStreamTrack: {} }, ana, { identity: "ana" });
    room.emit(RoomEvent.TrackSubscribed, { mediaStreamTrack: {} }, ben, { identity: "ben" });
    expect(monitor.addGuest).not.toHaveBeenCalled();
  });

  it("drops a soloed guest who leaves the room without an error", () => {
    const ana = publication();
    const room = fakeRoom({ ana: [ana] });
    const monitor = fakeMonitor();
    const controller = createSoloController(room as never, monitor as never);
    controller.setSolo(toggleSolo(NO_SOLO, "ana"), ["ana"]);
    controller.refresh([]);
    expect(monitor.update).toHaveBeenLastCalledWith(NO_SOLO, []);
  });

  it("disposes: unsubscribes every soloed guest, stops listening and closes the monitor", async () => {
    const ana = publication();
    const room = fakeRoom({ ana: [ana] });
    const monitor = fakeMonitor();
    const controller = createSoloController(room as never, monitor as never);
    controller.setSolo(toggleSolo(NO_SOLO, "ana"), ["ana"]);
    await controller.dispose();
    expect(ana.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(room.off).toHaveBeenCalledWith(RoomEvent.TrackSubscribed, expect.any(Function));
    expect(monitor.dispose).toHaveBeenCalledOnce();
  });

  it("never publishes: the only room call is subscription", () => {
    const ana = publication();
    const room = fakeRoom({ ana: [ana] });
    const monitor = fakeMonitor();
    createSoloController(room as never, monitor as never).setSolo(toggleSolo(NO_SOLO, "ana"), ["ana"]);
    expect(Object.keys(ana)).not.toContain("publishTrack");
    expect(ana.setSubscribed.mock.calls).toEqual([[true]]);
  });

  it("opens a soloed lane at the guest's stored pan, and applies a later pan to it", () => {
    const ana = publication();
    const room = fakeRoom({ ana: [ana] });
    const monitor = fakeMonitor();
    const controller = createSoloController(room as never, monitor as never);
    controller.setPan("ana", -0.5);
    controller.setSolo(toggleSolo(NO_SOLO, "ana"), ["ana"]);
    const mediaStreamTrack = { id: "m" } as unknown as MediaStreamTrack;
    room.emit(RoomEvent.TrackSubscribed, { mediaStreamTrack }, ana, { identity: "ana" });
    expect(monitor.addGuest).toHaveBeenCalledWith("ana", mediaStreamTrack, expect.any(Set), ["ana"], -0.5);
    controller.setPan("ana", 0.25);
    expect(monitor.setPan).toHaveBeenLastCalledWith("ana", 0.25);
  });
});

describe("solo controller, late tracks", () => {
  it("plays a track that arrives later only for a soloed guest's microphone", () => {
    const room = fakeRoom({ ana: [publication()] });
    const monitor = fakeMonitor();
    const controller = createSoloController(room as never, monitor as never);
    controller.setSolo(toggleSolo(NO_SOLO, "ana"), ["ana", "ben"]);
    const track = { mediaStreamTrack: {} as MediaStreamTrack };
    room.emit(RoomEvent.TrackSubscribed, track, publication(Track.Source.Camera), { identity: "ana" });
    room.emit(RoomEvent.TrackSubscribed, track, publication(), { identity: "ben" });
    room.emit(RoomEvent.TrackSubscribed, {}, publication(), { identity: "ana" });
    expect(monitor.addGuest).not.toHaveBeenCalled();
    room.emit(RoomEvent.TrackSubscribed, track, publication(), { identity: "ana" });
    expect(monitor.addGuest).toHaveBeenCalledWith("ana", track.mediaStreamTrack, expect.anything(), ["ana", "ben"], 0);
  });
});

describe("solo controller, subscriptions", () => {
  it("subscribes a soloed microphone once, and waits for a guest who has none yet", () => {
    const ana = publication();
    const room = fakeRoom({ ana: [ana], ben: [] });
    const controller = createSoloController(room as never, fakeMonitor() as never);
    controller.setSolo(toggleSolo(NO_SOLO, "ana"), ["ana", "ben"]);
    controller.refresh(["ana", "ben"]);
    expect(ana.setSubscribed).toHaveBeenCalledTimes(1);
    const late = publication();
    controller.setSolo(toggleSolo(NO_SOLO, "ben"), ["ana", "ben"]);
    expect(late.setSubscribed).not.toHaveBeenCalled();
    room.remoteParticipants.get("ben")!.trackPublications.set("p0", late);
    controller.refresh(["ana", "ben"]);
    expect(late.setSubscribed).toHaveBeenCalledWith(true);
  });
});
