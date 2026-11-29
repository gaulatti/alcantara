import {
  PalazzoMachineClient,
  PalazzoMachineError,
} from './palazzo-machine.client';

// gaulatti/palazzo#69: a song stop names its playback. A timed-out stop is sent again only once this Palazzo has shown
// that it scopes stops (its answer carries `stopped`). Both Palazzo versions are covered: an older one ignores the body
// and never answers `stopped`, so its timed-out stops are not retried, as before.

jest.mock('node:timers/promises', () => ({
  setTimeout: () => Promise.resolve(),
}));

const BASE = 'http://palazzo:3100';

const answer = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

/** Each entry answers one attempt; 'frozen' is an attempt that never answers and settles only when its signal aborts. */
function scripted(steps: Array<Response | 'frozen'>) {
  const bodies: Array<string | undefined> = [];
  const fetchImpl = jest.fn(
    (_url: string, init: { body?: string; signal?: AbortSignal }) => {
      bodies.push(init.body);
      const next = steps.shift();
      if (next === undefined || next === 'frozen') {
        return new Promise<Response>((_resolve, reject) => {
          const abortError = (reason: unknown) =>
            reason instanceof Error ? reason : new Error('aborted');
          if (init.signal?.aborted) reject(abortError(init.signal.reason));
          init.signal?.addEventListener('abort', () =>
            reject(abortError(init.signal?.reason)),
          );
        });
      }
      return Promise.resolve(next);
    },
  );
  return { fetchImpl, bodies };
}

/** Replaces AbortSignal.timeout with signals the test fires, so a frozen attempt times out on demand. */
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

const flush = () => new Promise((resolve) => setImmediate(resolve));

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

afterEach(() => jest.restoreAllMocks());

describe('PalazzoMachineClient song stop (gaulatti/palazzo#69)', () => {
  it('sends the playback id with the stop', async () => {
    const { fetchImpl, bodies } = scripted([answer({ ok: true })]);
    const { client } = build(fetchImpl);
    await client.stopSong(BASE, 'radio-1', 'p1');
    expect(bodies).toEqual([JSON.stringify({ playbackId: 'p1' })]);
  });

  it('keeps the unscoped stop: no body, and not sent again after a timeout', async () => {
    const timeouts = controlledTimeouts();
    const { fetchImpl, bodies } = scripted(['frozen', answer({ ok: true })]);
    const { client } = build(fetchImpl);
    const outcome = client.stopSong(BASE, 'radio-1').then(
      () => null,
      (error: unknown) => error,
    );
    await flush();
    timeouts.fire();
    const error = await outcome;
    expect(error).toBeInstanceOf(PalazzoMachineError);
    expect(bodies).toEqual([undefined]);
  });

  it('an older Palazzo (no stopped field) is never retried after a timed-out scoped stop', async () => {
    const timeouts = controlledTimeouts();
    const { fetchImpl } = scripted([
      answer({ ok: true }),
      'frozen',
      answer({ ok: true }),
    ]);
    const { client } = build(fetchImpl);
    await client.stopSong(BASE, 'radio-1', 'p1');
    const outcome = client.stopSong(BASE, 'radio-1', 'p2').then(
      () => null,
      (error: unknown) => error,
    );
    await flush();
    timeouts.fire();
    await expect(outcome).resolves.toBeInstanceOf(PalazzoMachineError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('a Palazzo that answers stopped is retried after a timed-out scoped stop, with the same playback id', async () => {
    const timeouts = controlledTimeouts();
    const { fetchImpl, bodies } = scripted([
      answer({ ok: true, stopped: false }),
      'frozen',
      answer({ ok: true, stopped: true }),
    ]);
    const { client } = build(fetchImpl);
    await client.stopSong(BASE, 'radio-1', 'p1');
    const outcome = client.stopSong(BASE, 'radio-1', 'p1');
    await flush();
    timeouts.fire();
    await outcome;
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(bodies).toEqual([
      JSON.stringify({ playbackId: 'p1' }),
      JSON.stringify({ playbackId: 'p1' }),
      JSON.stringify({ playbackId: 'p1' }),
    ]);
  });

  it('a Palazzo not yet seen to scope stops is not retried, even for a named stop', async () => {
    const timeouts = controlledTimeouts();
    const { fetchImpl } = scripted([
      'frozen',
      answer({ ok: true, stopped: true }),
    ]);
    const { client } = build(fetchImpl);
    const outcome = client.stopSong(BASE, 'radio-1', 'p1').then(
      () => null,
      (error: unknown) => error,
    );
    await flush();
    timeouts.fire();
    await expect(outcome).resolves.toBeInstanceOf(PalazzoMachineError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a scoped stop answered without `stopped` (a rolled-back Palazzo) is no longer retried after a timeout', async () => {
    const timeouts = controlledTimeouts();
    const { fetchImpl } = scripted([
      answer({ ok: true, stopped: true }),
      answer({ ok: true }),
      'frozen',
    ]);
    const { client } = build(fetchImpl);
    await client.stopSong(BASE, 'radio-1', 'p1');
    await client.stopSong(BASE, 'radio-1', 'p2');
    const outcome = client.stopSong(BASE, 'radio-1', 'p3').then(
      () => null,
      (error: unknown) => error,
    );
    await flush();
    timeouts.fire();
    await expect(outcome).resolves.toBeInstanceOf(PalazzoMachineError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});
