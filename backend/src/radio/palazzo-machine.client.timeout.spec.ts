import {
  PALAZZO_COMMAND_TIMEOUT_MS,
  PalazzoMachineClient,
  PalazzoMachineError,
} from './palazzo-machine.client';

// gaulatti/alcantara#717: every Palazzo command is bounded, so a frozen engine (connections accepted, no answers)
// turns into "unavailable" after PALAZZO_COMMAND_TIMEOUT_MS instead of holding the desk. The event stream is
// long-lived and is not bounded; a caller's own abort still wins.

jest.mock('node:timers/promises', () => ({
  setTimeout: () => Promise.resolve(),
}));

const BASE = 'http://palazzo:3100';

/** A fetch that never answers: it settles only when its signal aborts, as a frozen engine would. */
const frozenFetch = () =>
  jest.fn(
    (_url: string, init: { method?: string; signal?: AbortSignal }) =>
      new Promise<Response>((_resolve, reject) => {
        // As a real fetch, a signal that is already aborted rejects at once.
        if (init.signal?.aborted) reject(init.signal.reason as Error);
        init.signal?.addEventListener('abort', () =>
          reject(
            (init.signal?.reason as Error | undefined) ?? new Error('aborted'),
          ),
        );
      }),
  );

function build(fetchImpl: jest.Mock) {
  const config = {
    get: (key: string) =>
      ({ NODE_ENV: 'test', PALAZZO_ALLOWED_URLS: BASE })[key],
  };
  const metrics = {
    recordMachineRequest: jest.fn(),
    recordMachineRetry: jest.fn(),
  };
  const client = new PalazzoMachineClient(
    config as never,
    metrics as never,
    fetchImpl as never,
  );
  return { client, metrics };
}

/** Replaces AbortSignal.timeout with signals the test fires. */
function controlledTimeouts() {
  const controllers: AbortController[] = [];
  const spy = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    controllers.push(controller);
    return controller.signal;
  });
  return {
    spy,
    fire: () =>
      controllers.at(-1)?.abort(new DOMException('timed out', 'TimeoutError')),
  };
}

afterEach(() => jest.restoreAllMocks());

describe('PalazzoMachineClient request timeout', () => {
  it('bounds each command at ten seconds', () => {
    expect(PALAZZO_COMMAND_TIMEOUT_MS).toBe(10_000);
  });

  /** Runs a command against a frozen engine, firing each attempt's timeout, and records every attempt. */
  async function runFrozen(
    command: (client: PalazzoMachineClient) => Promise<unknown>,
  ) {
    const timeouts = controlledTimeouts();
    const fetchImpl = frozenFetch();
    const { client, metrics } = build(fetchImpl);
    let settled = false;
    const outcome = command(client).then(
      () => null,
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    for (let attempt = 0; attempt < 10 && !settled; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      if (!settled) timeouts.fire();
    }
    const error = await outcome;
    const attempts = fetchImpl.mock.calls.map(
      ([url, init]: [string, { method?: string }]) =>
        `${init.method ?? 'GET'} ${url.replace(`${BASE}/v1/programs/radio-1`, '')}`,
    );
    return { error, attempts, timeouts, metrics };
  }

  it('fails a song stop after its first timeout and never sends it twice', async () => {
    const { error, attempts, timeouts, metrics } = await runFrozen((client) =>
      client.stopSong(BASE, 'radio-1'),
    );
    expect(error).toBeInstanceOf(PalazzoMachineError);
    expect((error as PalazzoMachineError).reason).toBe('unavailable');
    // One attempt only: a late first stop plus a retry could stop the next song.
    expect(attempts).toEqual(['POST /playback/song/stop']);
    expect(timeouts.spy.mock.calls).toEqual([[PALAZZO_COMMAND_TIMEOUT_MS]]);
    expect(metrics.recordMachineRetry).not.toHaveBeenCalled();
    expect(metrics.recordMachineRequest).toHaveBeenCalledWith(
      'song-stop',
      'unavailable',
    );
  });

  it.each([
    [
      'an instant stop',
      (c: PalazzoMachineClient) => c.stopInstants(BASE, 'radio-1'),
      'POST /playback/instant/stop',
    ],
    [
      'a next withdrawal',
      (c: PalazzoMachineClient) => c.withdrawNext(BASE, 'radio-1'),
      'DELETE /playback/next',
    ],
  ])('does not resend %s after a timeout', async (_name, command, attempt) => {
    const { error, attempts, metrics } = await runFrozen(command);
    expect((error as PalazzoMachineError).reason).toBe('unavailable');
    expect(attempts).toEqual([attempt]);
    expect(metrics.recordMachineRetry).not.toHaveBeenCalled();
  });

  it('retries a read after each timeout, every attempt bounded', async () => {
    const { error, attempts, timeouts, metrics } = await runFrozen((client) =>
      client.getMixer(BASE, 'radio-1'),
    );
    expect((error as PalazzoMachineError).reason).toBe('unavailable');
    expect(attempts).toEqual(['GET /mixer', 'GET /mixer', 'GET /mixer']);
    expect(timeouts.spy).toHaveBeenCalledTimes(3);
    expect(metrics.recordMachineRetry).toHaveBeenCalledTimes(2);
  });

  it('still retries a song stop the engine refused with a server error', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    const { client, metrics } = build(fetchImpl);
    await client.stopSong(BASE, 'radio-1');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(metrics.recordMachineRetry).toHaveBeenCalledWith('song-stop');
  });

  // gaulatti/alcantara#20: Palazzo downloads, verifies and transcodes every file before it answers a preparation,
  // one after another, so its bound grows with the number of files.
  it.each([
    [1, 45_000],
    [10, 180_000],
    [100, 900_000],
  ])(
    'gives a preparation of %i file(s) %i ms, and sends it once',
    async (count, bound) => {
      const assets = Array.from({ length: count }, (_, index) => ({
        id: `song-${index}`,
        sha256: 'a'.repeat(64),
        downloadUrl: `https://media.test/${index}.mp3`,
      }));
      const { error, attempts, timeouts, metrics } = await runFrozen((client) =>
        client.prepareFiller(BASE, 'radio-1', 'filler-1', assets),
      );
      expect((error as PalazzoMachineError).reason).toBe('unavailable');
      expect(timeouts.spy.mock.calls).toEqual([[bound]]);
      // A second send would only queue behind the preparation still running.
      expect(attempts).toEqual(['PUT /fillers/filler-1']);
      expect(metrics.recordMachineRetry).not.toHaveBeenCalled();
    },
  );

  it('does not bound the long-lived event stream', async () => {
    const timeouts = controlledTimeouts();
    const fetchImpl = jest.fn(() =>
      Promise.resolve(
        new Response('', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      ),
    );
    const { client } = build(fetchImpl);
    await client.connectEvents(
      BASE,
      'radio-1',
      null,
      new AbortController().signal,
    );
    expect(timeouts.spy).not.toHaveBeenCalled();
  });

  describe('event-connect handshake (#734)', () => {
    afterEach(() => jest.useRealTimers());

    it('gives up a handshake a hung Palazzo never answers after the command timeout', async () => {
      jest.useFakeTimers();
      const fetchImpl = frozenFetch();
      const { client, metrics } = build(fetchImpl);
      const caller = new AbortController();
      const outcome = client
        .connectEvents(BASE, 'radio-1', null, caller.signal)
        .then(null, (error: unknown) => error);
      await jest.advanceTimersByTimeAsync(PALAZZO_COMMAND_TIMEOUT_MS - 1);
      expect(metrics.recordMachineRequest).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      const error = await outcome;
      expect(error).toBeInstanceOf(PalazzoMachineError);
      expect((error as PalazzoMachineError).reason).toBe('unavailable');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(metrics.recordMachineRequest).toHaveBeenCalledWith(
        'event-connect',
        'unavailable',
      );
      // The caller's own signal is untouched.
      expect(caller.signal.aborted).toBe(false);
    });

    it('leaves the stream open past the timeout once the headers arrive, and the caller still ends it', async () => {
      jest.useFakeTimers();
      let streamSignal: AbortSignal | undefined;
      const fetchImpl = jest.fn(
        (_url: string, init: { signal?: AbortSignal }) => {
          streamSignal = init.signal;
          return Promise.resolve(
            new Response(new ReadableStream(), {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            }),
          );
        },
      );
      const { client } = build(fetchImpl);
      const caller = new AbortController();
      await client.connectEvents(BASE, 'radio-1', null, caller.signal);
      await jest.advanceTimersByTimeAsync(PALAZZO_COMMAND_TIMEOUT_MS * 3);
      expect(streamSignal?.aborted).toBe(false);
      caller.abort(new Error('client stopped'));
      expect(streamSignal?.aborted).toBe(true);
    });

    it('rethrows the caller abort that comes before the headers', async () => {
      const { client } = build(frozenFetch());
      const caller = new AbortController();
      const connecting = client.connectEvents(
        BASE,
        'radio-1',
        null,
        caller.signal,
      );
      await Promise.resolve();
      caller.abort(new Error('client stopped'));
      await expect(connecting).rejects.toThrow('client stopped');
    });

    it('follows a caller signal that is already aborted', async () => {
      const { client } = build(frozenFetch());
      const caller = new AbortController();
      caller.abort(new Error('already stopped'));
      await expect(
        client.connectEvents(BASE, 'radio-1', null, caller.signal),
      ).rejects.toThrow('already stopped');
    });
  });

  it('still rethrows the caller abort when the caller cancels first', async () => {
    controlledTimeouts();
    const caller = new AbortController();
    const { client } = build(frozenFetch());
    const reading = client.getPlaybackState(BASE, 'radio-1', caller.signal);
    await Promise.resolve();
    caller.abort(new Error('caller gave up'));
    await expect(reading).rejects.toThrow('caller gave up');
  });
});
