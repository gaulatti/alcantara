import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ON_AIR_RETRY_MS, OnAirMonitor } from "./OnAirMonitor";

// The real program on air: Croccante feeds LiveKit room program-<stream id>; the panel plays it, or says Off air.

const lk = vi.hoisted(() => {
  const state = { rooms: [] as InstanceType<typeof Room>[], failConnect: false };
  class Room {
    handlers = new Map<string, (track?: unknown) => void>();
    connected: [string, string] | null = null;
    disconnected = false;
    constructor() {
      state.rooms.push(this);
    }
    on(event: string, handler: (track?: unknown) => void) {
      this.handlers.set(event, handler);
      return this;
    }
    async connect(url: string, token: string) {
      if (state.failConnect) throw new Error("unreachable");
      this.connected = [url, token];
    }
    disconnect() {
      this.disconnected = true;
    }
    emit(event: string, track?: unknown) {
      this.handlers.get(event)?.(track);
    }
  }
  return { state, Room };
});
vi.mock("livekit-client", () => ({
  Room: lk.Room,
  RoomEvent: {
    TrackSubscribed: "trackSubscribed",
    TrackUnsubscribed: "trackUnsubscribed",
    Disconnected: "disconnected",
  },
  Track: { Kind: { Video: "video", Audio: "audio" } },
}));
const api = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../services/api", () => ({ authFetch: api.fetch }));

const credentials = { serverUrl: "wss://livekit.example.test", token: "t", roomName: "program-main" };
const ok = () => ({ ok: true, json: async () => credentials });
const videoTrack = () => ({ kind: "video", attach: vi.fn(), detach: vi.fn() });
const state = () => document.querySelector("[data-on-air-state]")?.getAttribute("data-on-air-state");

beforeEach(() => {
  lk.state.rooms = [];
  lk.state.failConnect = false;
  api.fetch.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("asks for a subscribe token for the program and plays the feed's picture", async () => {
  api.fetch.mockResolvedValue(ok());
  render(<OnAirMonitor programId="main" />);
  expect(screen.getByText("Connecting…")).toBeInTheDocument();
  await waitFor(() => expect(lk.state.rooms[0]?.connected).toEqual(["wss://livekit.example.test", "t"]));
  expect(api.fetch).toHaveBeenCalledWith("/webrtc/program-monitor-token", expect.objectContaining({ method: "POST", body: JSON.stringify({ programId: "main" }) }));
  await waitFor(() => expect(state()).toBe("off-air"));
  expect(screen.getByText("Off air")).toBeInTheDocument();
  const track = videoTrack();
  act(() => lk.state.rooms[0].emit("trackSubscribed", track));
  expect(state()).toBe("live");
  expect(track.attach).toHaveBeenCalledWith(screen.getByLabelText("Program on air"));
  expect(screen.queryByText("Off air")).toBeNull();
  // Audio is not played: the monitor is visual.
  act(() => lk.state.rooms[0].emit("trackSubscribed", { kind: "audio", attach: vi.fn(), detach: vi.fn() }));
  expect(state()).toBe("live");
  act(() => lk.state.rooms[0].emit("trackUnsubscribed", track));
  expect(state()).toBe("off-air");
  expect(track.detach).toHaveBeenCalled();
});

it("says Off air and joins again when the token is refused or the room is lost", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const changes: string[] = [];
  api.fetch.mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValue(ok());
  const { unmount } = render(<OnAirMonitor programId="main" onStateChange={(next) => changes.push(next)} />);
  await waitFor(() => expect(state()).toBe("off-air"));
  await act(async () => vi.advanceTimersByTime(ON_AIR_RETRY_MS));
  await waitFor(() => expect(lk.state.rooms[1]?.connected).not.toBeNull());
  act(() => lk.state.rooms[1].emit("disconnected"));
  expect(state()).toBe("off-air");
  await act(async () => vi.advanceTimersByTime(ON_AIR_RETRY_MS));
  await waitFor(() => expect(lk.state.rooms[2]?.connected).not.toBeNull());
  expect(lk.state.rooms[1].disconnected).toBe(true);
  // A stale room's loss does nothing.
  act(() => lk.state.rooms[0].emit("disconnected"));
  expect(changes[0]).toBe("connecting");
  expect(changes).toContain("off-air");
  unmount();
  expect(lk.state.rooms[2].disconnected).toBe(true);
});

it("retries when LiveKit cannot be reached", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  lk.state.failConnect = true;
  api.fetch.mockResolvedValue(ok());
  render(<OnAirMonitor programId="main" />);
  await waitFor(() => expect(state()).toBe("off-air"));
  lk.state.failConnect = false;
  await act(async () => vi.advanceTimersByTime(ON_AIR_RETRY_MS));
  await waitFor(() => expect(lk.state.rooms[1]?.connected).not.toBeNull());
});
