/** How far behind the radio the page plays, so a feed that drops or stumbles is not heard. The backend holds the picture as long. */
export const FEED_RESERVE_S = 5;
const RETRY_MS = 300;
/** A connection that has not answered, or a live feed that has sent nothing, for this long is given up. */
const SILENCE_MS = 3000;
/** The feed opens with a burst of what was just on; it is over once this long passed since its first byte. */
const BURST_MS = 750;
/** What is matched in the next connection's burst to go on from the very byte the last one ended at. */
const TAIL_BYTES = 2048;
/** How long a new connection is searched for that place before the feed goes on from where it is. */
const MATCH_MS = 1500;
/** The reserve may grow this much (an outage it did not cover) before the page jumps back to it. */
const DRIFT_S = 2;
const KEEP_S = 20;

/** Where the bytes after `tail` start in `data`, or -1. */
export function endOfTail(data: Uint8Array, tail: Uint8Array): number {
  if (!tail.length) return -1;
  const last = data.length - tail.length;
  for (let from = data.indexOf(tail[0]); from !== -1 && from <= last; from = data.indexOf(tail[0], from + 1)) {
    let at = 1;
    while (at < tail.length && data[from + at] === tail[at]) at += 1;
    if (at === tail.length) return from + tail.length;
  }
  return -1;
}

export function joinBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(a.length + b.length);
  joined.set(a);
  joined.set(b, a.length);
  return joined;
}

export function canFeedLiveMp3(): boolean {
  return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/mpeg');
}

/**
 * Plays a live MP3 feed into `audio` with a reserve, across as many connections as it takes. `open` gives the address of
 * the next one. The feed's opening burst holds the last seconds that were on, so a new connection goes on from the very
 * byte the last one ended at, and a drop shorter than the reserve is not heard.
 */
export function startLiveMp3Feed(audio: HTMLAudioElement, open: () => Promise<string>, onFailed: () => void): () => void {
  const source = new MediaSource();
  const objectUrl = URL.createObjectURL(source);
  const stopped = new AbortController();
  const queue: Uint8Array<ArrayBuffer>[] = [];
  let buffer: SourceBuffer | null = null;
  let tail: Uint8Array = new Uint8Array(0);
  let placed = false;

  const fail = () => {
    if (stopped.signal.aborted) return;
    stop();
    onFailed();
  };
  const pump = () => {
    if (!buffer || buffer.updating || stopped.signal.aborted) return;
    try {
      const ranges = buffer.buffered;
      if (ranges.length && audio.currentTime - ranges.start(0) > KEEP_S * 2) buffer.remove(0, audio.currentTime - KEEP_S);
      else if (queue.length) buffer.appendBuffer(queue.shift()!);
    } catch {
      fail();
    }
  };
  const append = (bytes: Uint8Array) => {
    if (!bytes.length) return;
    const joined = joinBytes(tail, bytes);
    tail = joined.slice(-TAIL_BYTES);
    queue.push(new Uint8Array(bytes));
    pump();
  };
  /** Stands the playhead the reserve behind the end: at the start, and after an outage the reserve did not cover. */
  const place = () => {
    const ranges = buffer?.buffered;
    if (!ranges?.length) return;
    const target = Math.max(ranges.start(ranges.length - 1), ranges.end(ranges.length - 1) - FEED_RESERVE_S);
    if (!placed || target - audio.currentTime > DRIFT_S) {
      placed = true;
      audio.currentTime = target;
    }
  };

  const connect = async () => {
    const connection = new AbortController();
    const abort = () => connection.abort();
    stopped.signal.addEventListener('abort', abort);
    let silence = window.setTimeout(abort, SILENCE_MS);
    try {
      const url = await Promise.race([
        open(),
        new Promise<never>((_, reject) => connection.signal.addEventListener('abort', () => reject(new Error('No answer')), { once: true })),
      ]);
      const response = await fetch(url, { signal: connection.signal, cache: 'no-store' });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      const reader = response.body.getReader();
      let searched: Uint8Array | null = tail.length ? new Uint8Array(0) : null;
      let firstAt = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done || stopped.signal.aborted) return;
        window.clearTimeout(silence);
        silence = window.setTimeout(abort, SILENCE_MS);
        firstAt ||= Date.now();
        if (!searched) append(value);
        else {
          searched = joinBytes(searched, value);
          const next = endOfTail(searched, tail);
          if (next === -1 && Date.now() - firstAt < MATCH_MS) continue;
          // Not found: too much was missed, and the feed goes on from what is on now.
          append(searched.subarray(next === -1 ? Math.max(0, searched.length - value.length) : next));
          searched = null;
        }
        if (Date.now() - firstAt >= BURST_MS) place();
      }
    } finally {
      window.clearTimeout(silence);
      stopped.signal.removeEventListener('abort', abort);
      connection.abort();
    }
  };
  const run = async () => {
    while (!stopped.signal.aborted) {
      await connect().catch(() => undefined);
      if (!stopped.signal.aborted) await new Promise((resolve) => window.setTimeout(resolve, RETRY_MS));
    }
  };
  function stop() {
    stopped.abort();
    queue.length = 0;
    URL.revokeObjectURL(objectUrl);
  }

  source.addEventListener(
    'sourceopen',
    () => {
      try {
        buffer = source.addSourceBuffer('audio/mpeg');
        buffer.addEventListener('updateend', pump);
        buffer.addEventListener('error', fail);
        void run();
      } catch {
        fail();
      }
    },
    { once: true }
  );
  audio.src = objectUrl;
  return stop;
}
