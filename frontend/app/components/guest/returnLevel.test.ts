import { afterEach, describe, expect, it, vi } from "vitest";
import { createReturnLevel } from "./returnLevel";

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

  it("keeps one source per track and replaces it with the next", () => {
    const sources = audioContext();
    const level = createReturnLevel()!;
    const first = track("one");
    expect(level.read(first)).toBeCloseTo(2 / 3);
    level.read(first);
    expect(sources).toHaveLength(1);
    level.read(track("two"));
    expect(sources).toHaveLength(2);
    expect(sources[0].disconnect).toHaveBeenCalled();
    level.close();
    expect(sources[1].disconnect).toHaveBeenCalled();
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
