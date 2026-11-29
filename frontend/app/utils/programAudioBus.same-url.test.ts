import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureProgramAudioBusTrack, getProgramAudioBusSnapshot, setProgramAudioBusMasterVolume, stopProgramAudioBus } from "./programAudioBus";

// A TV song is named twice, by the playlist and by the song feedback, with different tokens. The bus must not start a
// file that is already playing. Fictional names.

class FakeAudio {
  static created: FakeAudio[] = [];
  src: string;
  volume = 1;
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 180;
  preload = "";
  onplay: (() => void) | null = null;
  onpause: (() => void) | null = null;
  constructor(src = "") {
    this.src = src;
    FakeAudio.created.push(this);
  }
  play() {
    this.paused = false;
    this.onplay?.();
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.onpause?.();
  }
}

const url = (name: string) => `https://audio.test/${name}.mp3`;
const track = (token: string, name: string) => ({ token, audioUrl: url(name), title: name });

describe("program audio bus: a file that is already playing", () => {
  let programId = "";

  beforeEach(() => {
    vi.useFakeTimers();
    FakeAudio.created = [];
    vi.stubGlobal("Audio", FakeAudio);
    programId = `bus-same-url-${Math.random()}`;
  });

  afterEach(() => {
    stopProgramAudioBus(programId);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("carries on when it is named again with another token", async () => {
    ensureProgramAudioBusTrack(programId, track("manual:one", "one"));
    await vi.advanceTimersByTimeAsync(1_000);
    FakeAudio.created[0].currentTime = 42;

    for (const token of ["feedback:one", "manual:one", "feedback:one"]) {
      ensureProgramAudioBusTrack(programId, track(token, "one"));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getProgramAudioBusSnapshot(programId).track?.token).toBe(token);
    }

    expect(FakeAudio.created).toHaveLength(1);
    expect(FakeAudio.created[0]).toMatchObject({ paused: false, currentTime: 42, volume: 1 });
  });

  it("calls off a fade to another file and returns to the level it had", async () => {
    setProgramAudioBusMasterVolume(programId, 0.8);
    ensureProgramAudioBusTrack(programId, track("manual:one", "one"));
    await vi.advanceTimersByTimeAsync(1_000);
    ensureProgramAudioBusTrack(programId, track("manual:two", "two"));
    await vi.advanceTimersByTimeAsync(100);

    ensureProgramAudioBusTrack(programId, track("feedback:one", "one"));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(FakeAudio.created).toHaveLength(1);
    expect(FakeAudio.created[0]).toMatchObject({ paused: false, volume: 0.8 });
    expect(getProgramAudioBusSnapshot(programId).track?.audioUrl).toBe(url("one"));
  });

  it("starts the same file again once it has ended", async () => {
    ensureProgramAudioBusTrack(programId, track("manual:one", "one"));
    await vi.advanceTimersByTimeAsync(1_000);
    FakeAudio.created[0].ended = true;

    ensureProgramAudioBusTrack(programId, track("feedback:one", "one"));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(FakeAudio.created).toHaveLength(2);
  });
});
