import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// gaulatti/alcantara#901: the solo hook joins the operator's room on the first solo, leaves when the last is cleared,
// and never publishes. LiveKit, the network and the audio context are fakes.

const roomState = vi.hoisted(() => ({ instances: [] as Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; publishTrack: ReturnType<typeof vi.fn> }> }));
const authFetch = vi.hoisted(() => vi.fn());
const localAudio = vi.hoisted(() => ({ listeners: new Set<() => void>() }));
const controllers = vi.hoisted(() => [] as Array<Record<"setPan" | "setSolo" | "refresh" | "dispose", ReturnType<typeof vi.fn>>>);

vi.mock("./guestSoloController", () => ({
  createSoloController: () => {
    const controller = { setPan: vi.fn(), setSolo: vi.fn(), refresh: vi.fn(), dispose: vi.fn(async () => {}) };
    controllers.push(controller);
    return controller;
  },
}));

vi.mock("livekit-client", () => ({
  RoomEvent: { TrackSubscribed: "trackSubscribed" },
  Track: { Source: { Microphone: "microphone" } },
  Room: class {
    remoteParticipants = new Map();
    connect = vi.fn(async () => {});
    disconnect = vi.fn();
    on = vi.fn();
    off = vi.fn();
    publishTrack = vi.fn();
    constructor() {
      roomState.instances.push(this as never);
    }
  },
}));
vi.mock("../../services/api", () => ({ authFetch }));
vi.mock("../../utils/localAudio", () => ({
  subscribeLocalAudio: (listener: () => void) => {
    localAudio.listeners.add(listener);
    return () => localAudio.listeners.delete(listener);
  },
  preFadeMuted: () => false,
}));

const context = () => ({
  destination: {},
  createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
  createGain: () => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }),
  resume: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
});

describe("useGuestSolo", () => {
  beforeEach(() => {
    roomState.instances.length = 0;
    controllers.length = 0;
    authFetch.mockReset();
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ serverUrl: "wss://x", token: "t" }) });
    vi.stubGlobal("AudioContext", vi.fn(function () { return context(); }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("joins the operator room with autoSubscribe off on the first solo, and never publishes", async () => {
    const { useGuestSolo } = await import("./useGuestSolo");
    const { result } = renderHook(() => useGuestSolo("show-1", [{ identity: "ana", slot: 1 }, { identity: "ben", slot: 2 }], new Map()));
    act(() => result.current.toggle("ana"));
    await waitFor(() => expect(roomState.instances).toHaveLength(1));
    expect(authFetch).toHaveBeenCalledWith("/webrtc/operator-token", expect.objectContaining({ method: "POST" }));
    expect(roomState.instances[0].connect).toHaveBeenCalledWith("wss://x", "t", { autoSubscribe: false });
    expect(roomState.instances[0].publishTrack).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.soloed.has("ana")).toBe(true));
  });

  it("leaves the room when the last solo is cleared", async () => {
    const { useGuestSolo } = await import("./useGuestSolo");
    const { result } = renderHook(() => useGuestSolo("show-1", [{ identity: "ana", slot: 1 }], new Map()));
    act(() => result.current.toggle("ana"));
    await waitFor(() => expect(roomState.instances).toHaveLength(1));
    await waitFor(() => expect(result.current.soloed.size).toBe(1));
    act(() => result.current.clear());
    await waitFor(() => expect(roomState.instances[0].disconnect).toHaveBeenCalled());
    expect(result.current.soloed.size).toBe(0);
  });

  it("shows a named error and stays silent when the studio room is unavailable", async () => {
    authFetch.mockResolvedValueOnce({ ok: false, json: async () => ({}) });
    const { useGuestSolo } = await import("./useGuestSolo");
    const { result } = renderHook(() => useGuestSolo("show-1", [{ identity: "ana", slot: 1 }], new Map()));
    act(() => result.current.toggle("ana"));
    await waitFor(() => expect(result.current.error).toBe("The studio room is not available for solo."));
    expect(result.current.soloed.size).toBe(0);
  });

  const ana = { identity: "ana", slot: 1 };
  const ben = { identity: "ben", slot: 2 };
  const mount = async (guests = [ana, ben]) => {
    const { useGuestSolo } = await import("./useGuestSolo");
    const none = new Map<never, number>();
    return renderHook(({ guests, pans }) => useGuestSolo("show-1", guests, pans), {
      initialProps: { guests, pans: none as ReadonlyMap<never, number> },
    });
  };

  it("gives the live monitor each guest's pan, follows the local mic, and joins once for two solos", async () => {
    const view = await mount();
    act(() => {
      view.result.current.toggle("ana");
      view.result.current.toggle("ben");
    });
    await waitFor(() => expect(view.result.current.soloed.size).toBeGreaterThan(0));
    expect(roomState.instances).toHaveLength(1);
    const [controller] = controllers;

    expect(controller.setSolo).toHaveBeenCalled();

    controller.setPan.mockClear();
    view.rerender({ guests: [ana, ben], pans: new Map([["guest:2", 0.5]]) as never });
    expect(controller.setPan).toHaveBeenCalledWith("ben", 0.5);
    expect(controller.setPan).toHaveBeenCalledWith("ana", 0);

    controller.refresh.mockClear();
    act(() => localAudio.listeners.forEach((listener) => listener()));
    expect(controller.refresh).toHaveBeenCalledWith(["ana", "ben"]);
  });

  it("drops the solo of a guest who leaves, and leaves the room with the last one", async () => {
    const view = await mount();
    act(() => view.result.current.toggle("ana"));
    await waitFor(() => expect(view.result.current.soloed.has("ana")).toBe(true));
    view.rerender({ guests: [ben], pans: new Map<never, number>() });
    await waitFor(() => expect(controllers[0].dispose).toHaveBeenCalled());
    expect(view.result.current.soloed.size).toBe(0);
    await waitFor(() => expect(roomState.instances[0].disconnect).toHaveBeenCalled());
  });

  it("does not stay in the room when the desk closes while solo is starting", async () => {
    let answer!: (value: unknown) => void;
    authFetch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const view = await mount();
    act(() => view.result.current.toggle("ana"));
    view.unmount();
    await act(async () => answer({ ok: true, json: async () => ({ serverUrl: "wss://x", token: "t" }) }));
    await waitFor(() => expect(roomState.instances[0]?.disconnect).toHaveBeenCalled());
    expect(controllers).toHaveLength(0);
  });

  it("names a failure that carries no message, tolerates a context that will not close, and tries again", async () => {
    vi.stubGlobal("AudioContext", vi.fn(function () {
      return { ...context(), close: vi.fn(async () => { throw new Error("closed"); }) };
    }));
    authFetch.mockRejectedValueOnce("offline");
    const view = await mount();
    act(() => view.result.current.toggle("ana"));
    await waitFor(() => expect(view.result.current.error).toBe("Solo could not be started here."));
    act(() => view.result.current.clear());
    act(() => view.result.current.toggle("ana"));
    await waitFor(() => expect(view.result.current.soloed.has("ana")).toBe(true));
    expect(view.result.current.error).toBeNull();
  });

  it("keeps the other solo when one soloed guest leaves, and reuses the room for the next", async () => {
    const view = await mount();
    act(() => view.result.current.toggle("ana"));
    await waitFor(() => expect(view.result.current.soloed.has("ana")).toBe(true));
    act(() => view.result.current.toggle("ben"));
    await waitFor(() => expect(view.result.current.soloed.has("ben")).toBe(true));
    expect(roomState.instances).toHaveLength(1);
    const kept = view.result.current.soloed.size;
    view.rerender({ guests: [ben], pans: new Map<never, number>() });
    await waitFor(() => expect(view.result.current.soloed.has("ana")).toBe(false));
    expect(view.result.current.soloed.has("ben")).toBe(true);
    expect(view.result.current.soloed.size).toBeLessThanOrEqual(kept);
  });
});
