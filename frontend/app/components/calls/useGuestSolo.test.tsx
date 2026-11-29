import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// gaulatti/alcantara#901: the solo hook joins the operator's room on the first solo, leaves when the last is cleared,
// and never publishes. LiveKit, the network and the audio context are fakes.

const roomState = vi.hoisted(() => ({ instances: [] as Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; publishTrack: ReturnType<typeof vi.fn> }> }));
const authFetch = vi.hoisted(() => vi.fn());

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
vi.mock("../../utils/localAudio", () => ({ subscribeLocalAudio: () => () => {}, preFadeMuted: () => false }));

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
});
