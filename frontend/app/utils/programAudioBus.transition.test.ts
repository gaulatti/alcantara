import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureProgramAudioBusTrack,
  getProgramAudioBusSignalSnapshot,
  getProgramAudioBusSnapshot,
  setProgramAudioBusMasterVolume,
  stopProgramAudioBus,
} from "./programAudioBus";
import { registerProgramAudioOutput } from "./programAudioOutput";

// gaulatti/alcantara#624: the transition's branches that a fade-out does not reach: a first track with nothing to fade
// out of, and an outgoing clip that has already ended. Tests only; no source change. Fictional names.

class FakeAudio {
  static created: FakeAudio[] = [];
  src: string;
  volume = 1;
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 180;
  crossOrigin: string | null = null;
  preload = "";
  onplaying: (() => void) | null = null;
  onpause: (() => void) | null = null;
  onended: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(src = "") {
    this.src = src;
    FakeAudio.created.push(this);
  }
  play() {
    this.paused = false;
    this.onplaying?.();
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.onpause?.();
  }
  addEventListener() {}
  removeEventListener() {}
}

const track = (name: string) => ({
  token: `manual:${name}`,
  audioUrl: `https://audio.test/${name}.mp3`,
  artist: name,
  title: name,
});

describe("program audio bus: transitions with nothing to fade out", () => {
  let programId = "";

  beforeEach(() => {
    vi.useFakeTimers();
    FakeAudio.created = [];
    vi.stubGlobal("Audio", FakeAudio);
    programId = `bus-transition-${Math.random()}`;
  });

  afterEach(() => {
    stopProgramAudioBus(programId);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("starts the first track on an empty bus, with nothing to fade out", async () => {
    ensureProgramAudioBusTrack(programId, track("one"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getProgramAudioBusSnapshot(programId).track?.token).toBe("manual:one");
    expect(FakeAudio.created.filter((audio) => !audio.paused)).toHaveLength(1);
  });

  it("swaps to the next track without a fade when the outgoing clip has already ended", async () => {
    ensureProgramAudioBusTrack(programId, track("one"));
    await vi.advanceTimersByTimeAsync(1_000);
    FakeAudio.created[0].ended = true;
    ensureProgramAudioBusTrack(programId, track("two"));
    await vi.advanceTimersByTimeAsync(0);
    expect(getProgramAudioBusSnapshot(programId).track?.token).toBe("manual:two");
    expect(FakeAudio.created[0].paused).toBe(true);
    expect(FakeAudio.created.at(-1)!.paused).toBe(false);
  });
});

// gaulatti/alcantara#942: the song hydrates into the program's output bus when it takes the element.
describe("program audio bus: song attached to the output bus", () => {
  let programId = "";
  let unregister: () => void = () => {};
  const attachments: Array<{ setGain: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> }> = [];
  const levels = vi.fn();

  const register = (accept: boolean) => {
    unregister = registerProgramAudioOutput(programId, {
      getLevels: levels,
      attachTrack: () => null,
      attachElement: vi.fn((_channel: string, element: unknown) => {
        if (!accept) return null;
        // A real bus forces the element to full volume.
        (element as FakeAudio).volume = 1;
        const attachment = { setGain: vi.fn(), setPan: vi.fn(), detach: vi.fn() };
        attachments.push(attachment);
        return attachment;
      }),
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    FakeAudio.created = [];
    attachments.length = 0;
    levels.mockReset();
    vi.stubGlobal("Audio", FakeAudio);
    programId = `bus-attached-${Math.random()}`;
  });

  afterEach(() => {
    stopProgramAudioBus(programId);
    unregister();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("holds the source gain at one while the mixer volume goes to the channel fader", async () => {
    register(true);
    setProgramAudioBusMasterVolume(programId, 0.3);
    ensureProgramAudioBusTrack(programId, track("one"));
    await vi.advanceTimersByTimeAsync(0);
    expect(attachments).toHaveLength(1);
    expect(attachments[0].setGain).toHaveBeenLastCalledWith(1);
    expect(FakeAudio.created[0].volume).toBe(1);
    setProgramAudioBusMasterVolume(programId, 0.6);
    expect(attachments[0].setGain).toHaveBeenLastCalledWith(1);
    expect(FakeAudio.created[0].volume).toBe(1);
  });

  it("crossfades on the attachment gain: out to zero, then in to one, without touching the element's volume", async () => {
    register(true);
    ensureProgramAudioBusTrack(programId, track("one"));
    await vi.advanceTimersByTimeAsync(0);
    ensureProgramAudioBusTrack(programId, track("two"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(attachments).toHaveLength(2);
    const out = attachments[0].setGain.mock.calls.map((call) => call[0] as number);
    expect(out[out.length - 1]).toBe(0);
    expect(attachments[0].detach).toHaveBeenCalled();
    const into = attachments[1].setGain.mock.calls.map((call) => call[0] as number);
    expect(into[0]).toBe(0);
    expect(into[into.length - 1]).toBe(1);
    expect(into.every((value, index) => index === 0 || value >= into[index - 1])).toBe(true);
    expect(FakeAudio.created.every((audio) => audio.volume === 1 || audio.volume === 0)).toBe(true);
    expect(getProgramAudioBusSnapshot(programId).track?.token).toBe("manual:two");
  });

  it("reads the song's level from the song tap of the output bus", async () => {
    register(true);
    levels.mockReturnValue({
      channels: { song: { rms: 0.25, peak: 0.5 }, instants: { rms: 0, peak: 0 }, sceneInstant: { rms: 0, peak: 0 }, stream: { rms: 0, peak: 0 } },
      master: { rms: 0.9, peak: 0.9 },
    });
    ensureProgramAudioBusTrack(programId, track("one"));
    await vi.advanceTimersByTimeAsync(0);
    expect(getProgramAudioBusSignalSnapshot(programId)).toEqual({ rms: 0.25, peak: 0.5 });
    FakeAudio.created[0].paused = true;
    expect(getProgramAudioBusSignalSnapshot(programId)).toEqual({ rms: 0, peak: 0 });
  });

  it("detaches the song when it is stopped", async () => {
    register(true);
    ensureProgramAudioBusTrack(programId, track("one"));
    await vi.advanceTimersByTimeAsync(0);
    stopProgramAudioBus(programId);
    expect(attachments[0].detach).toHaveBeenCalled();
  });

  it("plays the element itself at the master volume when the output bus does not take it", async () => {
    register(false);
    setProgramAudioBusMasterVolume(programId, 0.3);
    ensureProgramAudioBusTrack(programId, track("one"));
    await vi.advanceTimersByTimeAsync(0);
    expect(attachments).toHaveLength(0);
    expect(FakeAudio.created[0].volume).toBeCloseTo(0.3, 5);
    setProgramAudioBusMasterVolume(programId, 0.6);
    expect(FakeAudio.created[0].volume).toBeCloseTo(0.6, 5);
    expect(levels).not.toHaveBeenCalled();
  });
});
