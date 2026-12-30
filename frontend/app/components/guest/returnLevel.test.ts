import { afterEach, describe, expect, it, vi } from "vitest";
import { createReturnLevel, levelOfAmplitude } from "./returnLevel";

const track = (id: string) => ({ id }) as unknown as MediaStreamTrack;

function audioContext({ state = "running", amplitude = 0.1, resume = async () => {}, close = async () => {} } = {}) {
  const sources: Array<{ disconnect: ReturnType<typeof vi.fn> }> = [];
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal(
    "AudioContext",
    class {
      state = state;
      resume = resume;
      close = close;
      createMediaStreamSource() {
        const source = { connect: () => {}, disconnect: vi.fn() };
        sources.push(source);
        return source;
      }
      createAnalyser() {
        return { fftSize: 0, getFloatTimeDomainData: (buffer: Float32Array) => buffer.fill(amplitude) };
      }
    },
  );
  return sources;
}

afterEach(() => vi.unstubAllGlobals());

describe("the level of the studio sound received", () => {
  it("is nothing where the browser refuses an AudioContext", () => {
    vi.stubGlobal("AudioContext", undefined);
    expect(createReturnLevel()).toBeNull();
  });

  it("reads nothing without a track", () => {
    const sources = audioContext();
    expect(createReturnLevel()!.read(undefined)).toBe(0);
    expect(sources).toHaveLength(0);
  });

  it("keeps one source per track on one context, and lets each go on its own", () => {
    const sources = audioContext();
    const level = createReturnLevel()!;
    const first = track("one");
    const second = track("two");
    expect(level.read(first)).toBeCloseTo(2 / 3);
    level.read(first);
    expect(sources).toHaveLength(1);
    // A second track (the guest's microphone beside the studio sound) is read without dropping the first.
    level.read(second);
    expect(sources).toHaveLength(2);
    expect(sources[0].disconnect).not.toHaveBeenCalled();
    level.release(first);
    expect(sources[0].disconnect).toHaveBeenCalled();
    expect(sources[1].disconnect).not.toHaveBeenCalled();
    level.release(undefined);
    level.close();
    expect(sources[1].disconnect).toHaveBeenCalled();
  });

  it("lets go of a track that ended when another one is first read", () => {
    const sources = audioContext();
    const level = createReturnLevel()!;
    const ended = { id: "old", readyState: "live" } as unknown as MediaStreamTrack;
    level.read(ended);
    (ended as unknown as { readyState: string }).readyState = "ended";
    level.read(track("new"));
    expect(sources[0].disconnect).toHaveBeenCalled();
  });

  it("puts the room's level of a speaker on the same scale", () => {
    expect(levelOfAmplitude(1)).toBe(1);
    expect(levelOfAmplitude(0.1)).toBeCloseTo(2 / 3);
    expect(levelOfAmplitude(0)).toBe(0);
    expect(levelOfAmplitude(Number.NaN)).toBe(0);
  });

  it.each([
    [0, 0],
    [4, 1],
  ])("stays on the meter for an amplitude of %s", (amplitude, expected) => {
    audioContext({ amplitude });
    expect(createReturnLevel()!.read(track("one"))).toBe(expected);
  });

  it("asks a held context to run, and ignores a refusal and a failed close", async () => {
    const resume = vi.fn(async () => {
      throw new Error("NotAllowedError");
    });
    audioContext({ state: "suspended", resume, close: async () => Promise.reject(new Error("closed")) });
    const level = createReturnLevel()!;
    level.read(track("one"));
    level.close();
    await Promise.resolve();
    expect(resume).toHaveBeenCalled();
  });

  it("shows silence when the track cannot be read", () => {
    audioContext();
    vi.stubGlobal("MediaStream", undefined);
    expect(createReturnLevel()!.read(track("one"))).toBe(0);
  });
});
