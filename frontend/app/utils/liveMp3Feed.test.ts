import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canFeedLiveMp3, endOfTail, FEED_RESERVE_S, startLiveMp3Feed } from './liveMp3Feed';

const BYTES_PER_S = 1000;
let live: Uint8Array<ArrayBuffer>;

class FakeSourceBuffer extends EventTarget {
  updating = false;
  bytes: number[] = [];
  get buffered() {
    return { length: this.bytes.length ? 1 : 0, start: () => 0, end: () => this.bytes.length / BYTES_PER_S };
  }
  appendBuffer(bytes: Uint8Array) {
    this.bytes.push(...bytes);
    this.dispatchEvent(new Event('updateend'));
  }
  remove = vi.fn();
}
class FakeMediaSource extends EventTarget {
  static made: FakeMediaSource[] = [];
  static isTypeSupported = (type: string) => type === 'audio/mpeg';
  buffer = new FakeSourceBuffer();
  addSourceBuffer = () => this.buffer;
  constructor() {
    super();
    FakeMediaSource.made.push(this);
  }
}

const connections: ReadableStreamDefaultController<Uint8Array>[] = [];
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const send = async (from: number, to: number) => {
  connections.at(-1)!.enqueue(live.slice(from * BYTES_PER_S, to * BYTES_PER_S));
  await advance(0);
};

describe('the live MP3 feed', () => {
  let audio: HTMLAudioElement;
  let open: ReturnType<typeof vi.fn<() => Promise<string>>>;
  let failed: ReturnType<typeof vi.fn<() => void>>;
  let stop: () => void;
  const heard = () => FakeMediaSource.made[0].buffer.bytes;

  beforeEach(async () => {
    vi.useFakeTimers();
    let seed = 1;
    live = Uint8Array.from({ length: 60 * BYTES_PER_S }, () => (seed = (seed * 48271) % 2147483647) & 255);
    FakeMediaSource.made = [];
    connections.length = 0;
    vi.stubGlobal('MediaSource', FakeMediaSource);
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:feed', revokeObjectURL: vi.fn() }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, { signal }: { signal: AbortSignal }) => {
        const start = (controller: ReadableStreamDefaultController<Uint8Array>) => {
          connections.push(controller);
          signal.addEventListener('abort', () => controller.error(new Error('aborted')));
        };
        return new Response(new ReadableStream<Uint8Array>({ start }));
      })
    );
    audio = { src: '', currentTime: 0 } as HTMLAudioElement;
    open = vi.fn(async () => 'https://api/feed');
    failed = vi.fn();
    stop = startLiveMp3Feed(audio, open, failed);
    FakeMediaSource.made[0].dispatchEvent(new Event('sourceopen'));
    await advance(0);
    await send(0, 16);
    await advance(800);
    await send(16, 17);
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts the reserve behind the radio', () => {
    expect(canFeedLiveMp3()).toBe(true);
    expect(audio.src).toBe('blob:feed');
    expect(audio.currentTime).toBe(17 - FEED_RESERVE_S);
  });

  it('goes on from the very byte a dropped connection ended at, without moving the playhead', async () => {
    connections[0].error(new Error('deploy'));
    await advance(300);
    expect(open).toHaveBeenCalledTimes(2);
    await send(4, 12);
    await send(12, 20);
    expect(heard()).toEqual([...live.slice(0, 20 * BYTES_PER_S)]);
    audio.currentTime += 3;
    await advance(800);
    await send(20, 21);
    expect(audio.currentTime).toBe(15);
  });

  it('opens a connection again that sends nothing, and one that never answers', async () => {
    open.mockImplementationOnce(() => new Promise<string>(() => undefined));
    await advance(3300);
    expect(open).toHaveBeenCalledTimes(2);
    await advance(3300);
    expect(open).toHaveBeenCalledTimes(3);
  });

  it('goes on from now, the reserve behind, when more was missed than the burst holds', async () => {
    connections[0].close();
    await advance(300);
    await send(30, 46);
    await advance(1600);
    await send(46, 47);
    expect(heard().length).toBe(18 * BYTES_PER_S);
    expect(heard().slice(-BYTES_PER_S)).toEqual([...live.slice(46 * BYTES_PER_S, 47 * BYTES_PER_S)]);
  });

  it('gives up once when the browser refuses the feed', () => {
    FakeMediaSource.made[0].buffer.dispatchEvent(new Event('error'));
    FakeMediaSource.made[0].buffer.dispatchEvent(new Event('error'));
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it('finds where a tail ends', () => {
    expect(endOfTail(Uint8Array.of(1, 1, 2, 3), Uint8Array.of(1, 2))).toBe(3);
    expect(endOfTail(Uint8Array.of(1, 2), Uint8Array.of(3))).toBe(-1);
    expect(endOfTail(Uint8Array.of(1, 2), new Uint8Array(0))).toBe(-1);
  });
});
