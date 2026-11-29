import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as localAudio from "../../utils/localAudio";
import { createGuestSoloMonitor, type SoloAudioContext } from "./guestSoloMonitor";
import { toggleSolo, NO_SOLO } from "./guestSolo";

class FakeNode {
  gain = { value: 1 };
  connected: unknown[] = [];
  connect(node: unknown) {
    this.connected.push(node);
    return node;
  }
  disconnect() {
    this.connected = [];
  }
}

function fakeContext() {
  const sources: { node: FakeNode; stream: MediaStream }[] = [];
  const gains: FakeNode[] = [];
  const context = {
    destination: { name: "destination" },
    createMediaStreamSource(stream: MediaStream) {
      const node = new FakeNode();
      sources.push({ node, stream });
      return node;
    },
    createGain() {
      const node = new FakeNode();
      gains.push(node);
      return node;
    },
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  return { context: context as unknown as SoloAudioContext, sources, gains, raw: context };
}

const track = () => ({ id: "t" }) as unknown as MediaStreamTrack;

describe("guest solo monitor", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "MediaStream",
      class {
        constructor(public tracks: unknown[]) {}
      },
    );
    vi.spyOn(localAudio, "preFadeMuted").mockReturnValue(false);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("routes each guest to the monitor destination only", () => {
    const { context, gains } = fakeContext();
    const monitor = createGuestSoloMonitor(context);
    monitor.addGuest("ana", track(), NO_SOLO, ["ana"]);
    expect(gains[0].connected).toEqual([{ name: "destination" }]);
  });

  it("with no solo, every lane is at unity gain", () => {
    const { context, gains } = fakeContext();
    const monitor = createGuestSoloMonitor(context);
    monitor.addGuest("ana", track(), NO_SOLO, ["ana", "ben"]);
    monitor.addGuest("ben", track(), NO_SOLO, ["ana", "ben"]);
    expect(gains.map((g) => g.gain.value)).toEqual([1, 1]);
  });

  it("soloing one guest silences the others in the monitor", () => {
    const { context, gains } = fakeContext();
    const monitor = createGuestSoloMonitor(context);
    const guests = ["ana", "ben", "cy"];
    for (const id of guests) monitor.addGuest(id, track(), NO_SOLO, guests);
    monitor.update(toggleSolo(NO_SOLO, "ben"), guests);
    expect(gains.map((g) => g.gain.value)).toEqual([0, 1, 0]);
  });

  it("while the host mic is open without headphones, every lane is muted even when soloed", () => {
    const { context, gains } = fakeContext();
    const monitor = createGuestSoloMonitor(context);
    monitor.addGuest("ana", track(), toggleSolo(NO_SOLO, "ana"), ["ana"]);
    vi.mocked(localAudio.preFadeMuted).mockReturnValue(true);
    monitor.update(toggleSolo(NO_SOLO, "ana"), ["ana"]);
    expect(gains[0].gain.value).toBe(0);
  });

  it("removing a guest disconnects its nodes and drops the lane", () => {
    const { context, gains } = fakeContext();
    const monitor = createGuestSoloMonitor(context);
    monitor.addGuest("ana", track(), NO_SOLO, ["ana"]);
    monitor.removeGuest("ana");
    expect(gains[0].connected).toEqual([]);
    expect(monitor.guests).toEqual([]);
  });

  it("resumes the audio context on start and closes it on dispose", async () => {
    const { context, raw } = fakeContext();
    const monitor = createGuestSoloMonitor(context);
    await monitor.start();
    expect(raw.resume).toHaveBeenCalledOnce();
    await monitor.dispose();
    expect(raw.close).toHaveBeenCalledOnce();
  });
});
