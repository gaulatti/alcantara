import { CapabilityDetector } from './capability-detector';
import { CondellReconciler } from './condell-reconciler';
import {
  CondellRecorder,
  READ_BUSY_WAIT_MS,
  RECORDER_ABSENT_TTL_MS,
  RecorderRejectedError,
  RecorderUnavailableError,
  byteRange,
  newRecordingId,
  type RecorderStore,
} from './condell-recorder';
import {
  FIXTURE_SERVICE_TOKEN,
  FakeCondell,
  TV_ENDPOINTS,
  fakeClock,
  fakeLog,
  fullTvCapabilities,
  fullTvProgram,
} from './condell.testing';
import type { ProgramChain } from './order-plan';
import { CONDELL_STREAM_ID_PATTERN } from './stream-id';
import { CondellError, RECORDING_LABEL } from './stream-control';

const PROGRAM = 'modoitaliano.tv';
const CROCCANTE = TV_ENDPOINTS.croccante;

/**
 * The recorder on a real reconciler and the fake condell services: the store is the media chain row, read by the
 * on-air source exactly as the database row is.
 */
function build(options: { enabled?: boolean; recorder?: boolean } = {}) {
  const clock = fakeClock(Date.UTC(2026, 11, 27, 15, 30, 12));
  const fake = new FakeCondell(fullTvCapabilities());
  if (options.recorder !== false) fake.recorders.add(CROCCANTE);
  const row: { distributeUrl: string | null; recordingId: string | null } = {
    distributeUrl: CROCCANTE,
    recordingId: null,
  };
  const state = { onAir: true, broadcast: true };
  const store: RecorderStore = {
    read: (programId) =>
      Promise.resolve(
        programId === PROGRAM && state.broadcast ? { ...row } : null,
      ),
    write: (_programId, recordingId) => {
      row.recordingId = recordingId;
      return Promise.resolve();
    },
  };
  const tokens = {
    token: jest.fn(() => Promise.resolve(FIXTURE_SERVICE_TOKEN)),
  };
  const detector = new CapabilityDetector(fake.probe, clock.now);
  const reconciler = new CondellReconciler({
    source: {
      list: (): Promise<ProgramChain[]> =>
        Promise.resolve(
          state.onAir
            ? [{ ...fullTvProgram(PROGRAM), recordingId: row.recordingId }]
            : [],
        ),
    },
    endpoint: fake.endpoint,
    detector,
    tokens,
    publishRef: {
      provider: 'aws-secretsmanager',
      secret_id: 'alcantara/condell/publish-pat',
      field: 'token',
    },
    now: clock.now,
    log: fakeLog(),
    recordingEnded: (programId) => store.write(programId, null),
  });
  const recorder = new CondellRecorder({
    enabled: options.enabled ?? true,
    store,
    detector,
    endpoint: fake.endpoint,
    tokens,
    reconciler,
    now: clock.now,
  });
  const target = async () => (await recorder.target(PROGRAM))!;
  const distributeOrders = () =>
    fake.applied
      .filter((entry) => entry.order.role === 'DISTRIBUTE')
      .map((entry) => entry.order.labels?.[RECORDING_LABEL] ?? null);
  return {
    clock,
    fake,
    row,
    state,
    tokens,
    reconciler,
    recorder,
    target,
    distributeOrders,
  };
}

async function drain(body: NodeJS.ReadableStream): Promise<Buffer> {
  const pieces: Buffer[] = [];
  for await (const piece of body) pieces.push(piece as Buffer);
  return Buffer.concat(pieces);
}

const part = (
  id: string,
  state: string,
  label: string,
  bytes = 0,
  extra: Record<string, unknown> = {},
) => ({
  id,
  state,
  label,
  started_at: '2026-12-27T15:30:20Z',
  ended_at: state === 'recording' ? '' : '2026-12-27T16:30:20Z',
  byte_length: String(bytes),
  duration_ms: '3600000',
  sha256: 'a'.repeat(64),
  ...extra,
});

describe('CondellRecorder (croccante#68)', () => {
  describe('which programs it records', () => {
    it('is Croccante for a program whose chain distributes over condell, on air or not', async () => {
      const { recorder, state } = build();
      state.onAir = false;
      await expect(recorder.target(PROGRAM)).resolves.toEqual({
        endpoint: CROCCANTE,
        streamId: PROGRAM,
        wanted: null,
      });
    });

    it('leaves every other program on the legacy recorder', async () => {
      const off = build({ enabled: false });
      await expect(off.recorder.target(PROGRAM)).resolves.toBeNull();

      const { recorder, row, state, fake } = build();
      await expect(recorder.target('another')).resolves.toBeNull();
      state.broadcast = false;
      await expect(recorder.target(PROGRAM)).resolves.toBeNull();
      state.broadcast = true;
      row.distributeUrl = null;
      await expect(recorder.target(PROGRAM)).resolves.toBeNull();
      // A distribute endpoint that does not answer as condell (a legacy control URL).
      row.distributeUrl = 'https://legacy.example';
      await expect(recorder.target(PROGRAM)).resolves.toBeNull();
      expect(fake.listed).toEqual([]);
    });
  });

  describe('start and stop', () => {
    it('starts by putting a new label on the Distribute order, and reports it armed, then recording', async () => {
      const {
        clock,
        fake,
        row,
        reconciler,
        recorder,
        target,
        distributeOrders,
      } = build();
      await reconciler.runDue();
      const status = await recorder.start(PROGRAM, await target());
      expect(row.recordingId).toBe(status.recordingId);
      expect(status.recordingId).toMatch(CONDELL_STREAM_ID_PATTERN);
      expect(status.recordingId).toMatch(/^rec-20261227T153012Z-[0-9a-f]{6}$/);
      expect(distributeOrders()).toEqual([null, status.recordingId]);
      // Render and deliver were sent their start order and nothing since.
      expect(
        fake.applied.filter((entry) => entry.order.role !== 'DISTRIBUTE'),
      ).toHaveLength(2);
      expect(status).toMatchObject({
        recorder: 'croccante',
        enabled: true,
        state: 'requested',
        error: null,
        recordings: [],
        commandResult: { action: 'start', status: 202, result: 'accepted' },
      });

      // The next renewal's answer says LIVE: recording.
      fake.recordingOutput.set(CROCCANTE, { state: 'LIVE' });
      fake.recordings.set(CROCCANTE, [
        part('p1', 'recording', status.recordingId!, 1_000),
      ]);
      clock.advance(30_000);
      await reconciler.runDue();
      await expect(
        recorder.status(PROGRAM, await target()),
      ).resolves.toMatchObject({
        state: 'active',
        startedAt: '2026-12-27T15:30:20Z',
        bytes: 1_000,
        durationSeconds: 3_600,
        segmentCount: 1,
      });
    });

    it('reads a part listed as recording as active before the next renewal says LIVE', async () => {
      const { fake, reconciler, recorder, target } = build();
      await reconciler.runDue();
      const { recordingId } = await recorder.start(PROGRAM, await target());
      fake.recordings.set(CROCCANTE, [part('p1', 'recording', recordingId!)]);
      await expect(
        recorder.status(PROGRAM, await target()),
      ).resolves.toMatchObject({ state: 'active' });
    });

    it('reports FAILED with the closed error code, and unknown for any other text', async () => {
      const { clock, fake, reconciler, recorder, target } = build();
      await reconciler.runDue();
      await recorder.start(PROGRAM, await target());
      fake.recordingOutput.set(CROCCANTE, {
        state: 'FAILED',
        last_error: 'disk-exhausted',
      });
      clock.advance(30_000);
      await reconciler.runDue();
      await expect(
        recorder.status(PROGRAM, await target()),
      ).resolves.toMatchObject({ state: 'failed', error: 'disk-exhausted' });

      fake.recordingOutput.set(CROCCANTE, {
        state: 'FAILED',
        last_error: 'something else',
      });
      clock.advance(30_000);
      await reconciler.runDue();
      await expect(
        recorder.status(PROGRAM, await target()),
      ).resolves.toMatchObject({ state: 'failed', error: 'unknown' });
    });

    it('replaces a recording Croccante reports as FAILED with a new one on the next start', async () => {
      const {
        clock,
        fake,
        row,
        reconciler,
        recorder,
        target,
        distributeOrders,
      } = build();
      await reconciler.runDue();
      const first = await recorder.start(PROGRAM, await target());
      fake.recordingOutput.set(CROCCANTE, { state: 'FAILED' });
      clock.advance(30_000);
      await reconciler.runDue();
      fake.recordingOutput.delete(CROCCANTE);
      const second = await recorder.start(PROGRAM, await target());
      expect(second.recordingId).not.toBe(first.recordingId);
      expect(row.recordingId).toBe(second.recordingId);
      expect(second.state).toBe('requested');
      expect(distributeOrders().slice(-1)).toEqual([second.recordingId]);
    });

    it('reads an EXPIRED recording as over, and lists every part of one recording under it', async () => {
      const { clock, fake, reconciler, recorder, target } = build();
      await reconciler.runDue();
      const { recordingId } = await recorder.start(PROGRAM, await target());
      // One label, several parts: a new part every hour, after a deploy, after the bus returns.
      fake.recordings.set(CROCCANTE, [
        part('h3', 'recording', recordingId!, 100),
        part('h2', 'complete', recordingId!, 200),
        part('h1', 'complete', recordingId!, 300),
      ]);
      const live = await recorder.status(PROGRAM, await target());
      expect(live).toMatchObject({
        state: 'active',
        segmentCount: 3,
        bytes: 600,
      });
      expect(
        live.recordings.map((entry) => [entry.id, entry.downloadable]),
      ).toEqual([
        ['h3', false],
        ['h2', true],
        ['h1', true],
      ]);

      fake.recordingOutput.set(CROCCANTE, { state: 'EXPIRED' });
      clock.advance(30_000);
      await reconciler.runDue();
      await expect(
        recorder.status(PROGRAM, await target()),
      ).resolves.toMatchObject({ state: 'failed', error: 'unknown' });
      fake.recordingOutput.delete(CROCCANTE);
      const next = await recorder.start(PROGRAM, await target());
      expect(next.recordingId).not.toBe(recordingId);
    });

    it('stops by taking the label off, and reports the closing recording, then the complete one', async () => {
      const { fake, row, reconciler, recorder, target, distributeOrders } =
        build();
      await reconciler.runDue();
      const { recordingId } = await recorder.start(PROGRAM, await target());
      fake.recordings.set(CROCCANTE, [
        part('p2', 'finalizing', recordingId!, 0),
        part('p1', 'partial', recordingId!, 4_000),
        part('p0', 'complete', 'rec-older', 9_000),
      ]);
      const stopped = await recorder.stop(PROGRAM, await target());
      expect(row.recordingId).toBeNull();
      expect(distributeOrders()).toEqual([null, recordingId, null]);
      expect(stopped).toMatchObject({
        state: 'finalizing',
        recordingId: null,
        finalizationState: 'pending',
        segmentCount: 2,
        commandResult: { action: 'stop', status: 200, result: 'accepted' },
      });

      fake.recordings.set(CROCCANTE, [
        part('p2', 'complete', recordingId!, 6_000),
        part('p1', 'partial', recordingId!, 4_000),
        part('p0', 'complete', 'rec-older', 9_000),
      ]);
      const done = await recorder.status(PROGRAM, await target());
      expect(done).toMatchObject({
        state: 'complete',
        finalizationState: 'verified',
        finalBytes: 10_000,
        bytes: 10_000,
        stoppedAt: '2026-12-27T16:30:20Z',
        finalizedAt: '2026-12-27T16:30:20Z',
      });
      expect(done.recordings.map((entry) => entry.id)).toEqual([
        'p2',
        'p1',
        'p0',
      ]);
      expect(done.recordings[0]).toEqual({
        id: 'p2',
        recordingId,
        state: 'complete',
        startedAt: '2026-12-27T15:30:20Z',
        endedAt: '2026-12-27T16:30:20Z',
        bytes: 6_000,
        durationSeconds: 3_600,
        sha256: 'a'.repeat(64),
        downloadable: true,
      });
    });

    it('is idle with nothing recorded, and failed when the last recording left no file', async () => {
      const { fake, recorder, target } = build();
      await expect(
        recorder.status(PROGRAM, await target()),
      ).resolves.toMatchObject({ state: 'idle', recordings: [] });
      fake.recordings.set(CROCCANTE, [part('p1', 'failed', 'rec-1')]);
      await expect(
        recorder.status(PROGRAM, await target()),
      ).resolves.toMatchObject({ state: 'failed', error: 'unknown' });
    });

    it('refuses a second start, a stop with nothing wanted, and a start off air', async () => {
      const { state, reconciler, recorder, target } = build();
      await expect(recorder.start(PROGRAM, await target())).rejects.toEqual(
        new RecorderRejectedError('not-on-air'),
      );
      await expect(recorder.stop(PROGRAM, await target())).rejects.toEqual(
        new RecorderRejectedError('not-active'),
      );
      await reconciler.runDue();
      await recorder.start(PROGRAM, await target());
      await expect(recorder.start(PROGRAM, await target())).rejects.toEqual(
        new RecorderRejectedError('already-active'),
      );
      // Leaving the air forgets the wanted recording: it does not start again by itself next time.
      state.onAir = false;
      await reconciler.runDue();
      expect((await target()).wanted).toBeNull();
    });

    it('keeps a wanted recording through a backend restart: one label, the same one', async () => {
      const first = build();
      await first.reconciler.runDue();
      const { recordingId } = await first.recorder.start(
        PROGRAM,
        await first.target(),
      );
      // A new process: nothing in memory, the row as it was left.
      const second = build();
      second.row.recordingId = recordingId;
      await second.reconciler.runDue();
      expect(second.distributeOrders()).toEqual([recordingId]);
      await expect(
        second.recorder.status(PROGRAM, await second.target()),
      ).resolves.toMatchObject({ state: 'requested', recordingId });
    });
  });

  describe('new source if present, else unavailable', () => {
    it('says the recorder is not there when Croccante answers UNIMPLEMENTED, and never labels the order', async () => {
      const { row, reconciler, recorder, target, distributeOrders } = build({
        recorder: false,
      });
      await reconciler.runDue();
      const reason = new RecorderUnavailableError('recorder-not-implemented');
      expect(reason.message).toBe('Croccante does not have a recorder yet.');
      await expect(recorder.status(PROGRAM, await target())).rejects.toEqual(
        reason,
      );
      await expect(recorder.start(PROGRAM, await target())).rejects.toEqual(
        reason,
      );
      await expect(
        recorder.open(await target(), undefined, undefined),
      ).rejects.toEqual(reason);
      expect(row.recordingId).toBeNull();
      expect(distributeOrders()).toEqual([null]);
    });

    it('does not ask a Croccante without a recorder again for a minute', async () => {
      const { clock, fake, recorder, target } = build({ recorder: false });
      const list = jest.spyOn(fake, 'endpoint');
      const reason = new RecorderUnavailableError('recorder-not-implemented');
      await expect(recorder.status(PROGRAM, await target())).rejects.toEqual(
        reason,
      );
      const asked = list.mock.calls.length;
      await expect(recorder.status(PROGRAM, await target())).rejects.toEqual(
        reason,
      );
      expect(list.mock.calls.length).toBe(asked);
      // Croccante is deployed with its recorder: found within the minute after.
      fake.recorders.add(CROCCANTE);
      clock.advance(RECORDER_ABSENT_TTL_MS);
      await expect(
        recorder.status(PROGRAM, await target()),
      ).resolves.toMatchObject({ state: 'idle' });
    });

    it('takes the label off again when Croccante accepts it and reports no recording', async () => {
      const { fake, row, reconciler, recorder, target, distributeOrders } =
        build();
      fake.silentRecorders.add(CROCCANTE);
      await reconciler.runDue();
      await expect(recorder.start(PROGRAM, await target())).rejects.toEqual(
        new RecorderUnavailableError('recorder-not-reported'),
      );
      expect(row.recordingId).toBeNull();
      expect(distributeOrders()).toEqual([
        null,
        expect.stringMatching(/^rec-/),
        null,
      ]);
    });

    it('is unavailable while a wanted recording is on the order and Croccante reports none', async () => {
      const { fake, clock, reconciler, recorder, target } = build();
      await reconciler.runDue();
      await recorder.start(PROGRAM, await target());
      fake.silentRecorders.add(CROCCANTE);
      clock.advance(30_000);
      await reconciler.runDue();
      await expect(recorder.status(PROGRAM, await target())).rejects.toEqual(
        new RecorderUnavailableError('recorder-not-reported'),
      );
    });

    it('is unavailable when Croccante cannot be reached or the credential cannot be read', async () => {
      const { fake, tokens, recorder, target } = build();
      fake.recordingRefusals.set(
        CROCCANTE,
        new CondellError('UNAVAILABLE', null),
      );
      await expect(recorder.status(PROGRAM, await target())).rejects.toEqual(
        new RecorderUnavailableError('recorder-unreachable'),
      );
      tokens.token.mockRejectedValueOnce(new Error('denied'));
      await expect(recorder.status(PROGRAM, await target())).rejects.toEqual(
        new RecorderUnavailableError('token-unavailable'),
      );
    });
  });

  describe('list', () => {
    it('lists the stream with the service token, drops what is not a contract id, and bounds the rest', async () => {
      const { fake, recorder, target } = build();
      fake.recordings.set(CROCCANTE, [
        part('ok', 'complete', 'rec-1', 5),
        part('bad id', 'complete', 'rec-1', 5),
        {
          id: 'odd',
          state: 'new-state',
          label: 'not a label',
          started_at: 'yesterday',
          byte_length: -4,
          sha256: 'short',
        } as never,
      ]);
      const parts = await recorder.list(await target());
      expect(fake.listed).toEqual([
        {
          endpoint: CROCCANTE,
          streamId: PROGRAM,
          token: FIXTURE_SERVICE_TOKEN,
        },
      ]);
      expect(parts.map((entry) => entry.id)).toEqual(['ok', 'odd']);
      expect(parts[1]).toEqual({
        id: 'odd',
        recordingId: '',
        state: 'failed',
        startedAt: null,
        endedAt: null,
        bytes: 0,
        durationSeconds: 0,
        sha256: null,
        downloadable: false,
      });
    });

    it('never returns the token in a status', async () => {
      const { reconciler, recorder, target } = build();
      await reconciler.runDue();
      const status = await recorder.start(PROGRAM, await target());
      expect(JSON.stringify(status)).not.toContain(FIXTURE_SERVICE_TOKEN);
    });
  });

  describe('download', () => {
    const FILE = Buffer.from(
      Array.from({ length: 1000 }, (_, index) => index % 251),
    );

    function withFile() {
      const built = build();
      built.fake.chunkBytes = 100;
      built.fake.recordings.set(CROCCANTE, [
        part('open', 'recording', 'rec-2', 50),
        part('p1', 'complete', 'rec-1', FILE.length),
        part('p0', 'partial', 'rec-0', FILE.length),
      ]);
      built.fake.files.set('p1', FILE);
      built.fake.files.set('p0', FILE);
      return built;
    }

    it('streams the newest part that has a file, whole, as MPEG-TS', async () => {
      const { fake, recorder, target } = withFile();
      const file = await recorder.open(await target(), undefined, undefined);
      expect(file.status).toBe(200);
      expect(file.headers).toEqual({
        'content-type': 'video/mp2t',
        'content-length': '1000',
        'accept-ranges': 'bytes',
        'content-disposition': `attachment; filename="${PROGRAM}-rec-1-p1.ts"`,
      });
      expect((await drain(file.body!)).equals(FILE)).toBe(true);
      expect(fake.reads).toEqual([
        {
          endpoint: CROCCANTE,
          streamId: PROGRAM,
          recordingId: 'p1',
          offset: 0,
          token: FIXTURE_SERVICE_TOKEN,
          chunks: 10,
          cancelled: false,
        },
      ]);
    });

    it('asks Croccante for the offset of an open-ended range and answers 206', async () => {
      const { fake, recorder, target } = withFile();
      const file = await recorder.open(await target(), 'p0', 'bytes=250-');
      expect(file.status).toBe(206);
      expect(file.headers).toMatchObject({
        'content-length': '750',
        'content-range': 'bytes 250-999/1000',
      });
      expect((await drain(file.body!)).equals(FILE.subarray(250))).toBe(true);
      expect(fake.reads[0]).toMatchObject({ recordingId: 'p0', offset: 250 });
    });

    it('cuts a closed range at its last byte and ends the call there', async () => {
      const { fake, recorder, target } = withFile();
      const file = await recorder.open(await target(), 'p1', 'bytes=100-349');
      expect(file.headers).toMatchObject({
        'content-length': '250',
        'content-range': 'bytes 100-349/1000',
      });
      expect((await drain(file.body!)).equals(FILE.subarray(100, 350))).toBe(
        true,
      );
      expect(fake.reads[0]).toMatchObject({
        offset: 100,
        chunks: 3,
        cancelled: true,
      });
    });

    it('answers the last bytes for a suffix range', async () => {
      const { recorder, target } = withFile();
      const file = await recorder.open(await target(), 'p1', 'bytes=-10');
      expect(file.headers['content-range']).toBe('bytes 990-999/1000');
      expect((await drain(file.body!)).equals(FILE.subarray(990))).toBe(true);
    });

    it('answers 416 for a range past the end, without calling ReadRecording', async () => {
      const { fake, recorder, target } = withFile();
      const file = await recorder.open(await target(), 'p1', 'bytes=1000-');
      expect(file).toMatchObject({
        status: 416,
        body: null,
        headers: { 'content-range': 'bytes */1000' },
      });
      expect(fake.reads).toEqual([]);
    });

    it('answers 404 for a part that is not listed, is still open, or has no final file yet', async () => {
      const { fake, recorder, target } = withFile();
      expect(
        (await recorder.open(await target(), 'nope', undefined)).status,
      ).toBe(404);
      expect(
        (await recorder.open(await target(), 'open', undefined)).status,
      ).toBe(404);
      fake.files.delete('p1');
      expect(
        (await recorder.open(await target(), 'p1', undefined)).status,
      ).toBe(404);
    });

    it('reads from Croccante only as fast as the reader takes it, never the whole file ahead', async () => {
      const { fake, recorder, target } = withFile();
      const file = await recorder.open(await target(), 'p1', undefined);
      const reader = file.body![Symbol.asyncIterator]();
      const first = await reader.next();
      expect((first.value as Buffer).length).toBe(100);
      await new Promise((resolve) => setImmediate(resolve));
      // Ten chunks in the file; at most the one handed over and the next are out of Croccante.
      expect(fake.reads[0].chunks).toBeLessThanOrEqual(2);
      // The reader goes away: the call is cancelled, the rest is never read.
      file.abort();
      file.body!.destroy();
      await new Promise((resolve) => setImmediate(resolve));
      expect(fake.reads[0].chunks).toBeLessThanOrEqual(3);
      expect(fake.reads[0].cancelled).toBe(true);
    });

    it('tries again when Croccante is busy with other downloads, then says so', async () => {
      const built = withFile();
      const waits: number[] = [];
      const recorder = new CondellRecorder({
        enabled: true,
        store: {
          read: () =>
            Promise.resolve({ distributeUrl: CROCCANTE, recordingId: null }),
          write: () => Promise.resolve(),
        },
        detector: new CapabilityDetector(built.fake.probe, built.clock.now),
        endpoint: built.fake.endpoint,
        tokens: built.tokens,
        reconciler: built.reconciler,
        now: built.clock.now,
        sleep: (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
      });
      const busy = () => new CondellError('RESOURCE_EXHAUSTED', null);
      built.fake.readRefusals.push(busy(), busy());
      const file = await recorder.open(await built.target(), 'p1', undefined);
      expect(file.status).toBe(200);
      expect((await drain(file.body!)).equals(FILE)).toBe(true);
      expect(waits).toEqual([READ_BUSY_WAIT_MS, READ_BUSY_WAIT_MS]);

      built.fake.readRefusals.push(busy(), busy(), busy());
      const refusal = new RecorderUnavailableError('recorder-busy');
      expect(refusal.message).toBe(
        'Croccante is sending other recordings right now. Try again in a moment.',
      );
      await expect(
        recorder.open(await built.target(), 'p1', undefined),
      ).rejects.toEqual(refusal);
      expect(built.fake.readRefusals).toEqual([]);
    });

    it('answers 416 when Croccante says the offset is outside the file, and says when it refuses the stream', async () => {
      const { fake, recorder, target } = withFile();
      fake.readRefusals.push(new CondellError('INVALID_ARGUMENT', null));
      await expect(
        recorder.open(await target(), 'p1', 'bytes=900-'),
      ).resolves.toMatchObject({
        status: 416,
        body: null,
        headers: { 'content-range': 'bytes */1000' },
      });
      fake.readRefusals.push(new CondellError('PERMISSION_DENIED', null));
      await expect(
        recorder.open(await target(), 'p1', undefined),
      ).rejects.toEqual(new RecorderUnavailableError('recorder-refused'));
      fake.recordingRefusals.set(
        CROCCANTE,
        new CondellError('PERMISSION_DENIED', null),
      );
      await expect(recorder.list(await target())).rejects.toEqual(
        new RecorderUnavailableError('recorder-refused'),
      );
    });

    it('fails the answer when Croccante sends fewer bytes than the part has', async () => {
      const { fake, recorder, target } = withFile();
      fake.files.set('p1', FILE.subarray(0, 400));
      const file = await recorder.open(await target(), 'p1', undefined);
      await expect(drain(file.body!)).rejects.toThrow('recording ended early');
    });
  });

  describe('whole recordings', () => {
    const PARTS = [0, 1, 2].map((index) =>
      Buffer.from(
        Array.from({ length: 400 }, (_, at) => (at + index * 7) % 251),
      ),
    );
    const WHOLE = Buffer.concat(PARTS);

    const whole = (
      id: string,
      state: string,
      bytes: number,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      state,
      started_at: '2026-12-27T15:30:20Z',
      ended_at: state === 'recording' ? '' : '2026-12-27T17:40:20Z',
      byte_length: String(bytes),
      duration_ms: '7800000',
      parts: '3',
      discontinuities: '0',
      part_ids: ['p0', 'p1', 'p2'],
      ...extra,
    });

    /** One recording of three parts. `joined` is the Croccante that lists it whole and reads it by its label. */
    function taped(joined: boolean) {
      const built = build();
      built.fake.chunkBytes = 100;
      built.fake.recordings.set(CROCCANTE, [
        part('p2', 'complete', 'rec-1', 400),
        part('p1', 'complete', 'rec-1', 400),
        part('p0', 'complete', 'rec-1', 400),
      ]);
      PARTS.forEach((file, index) => built.fake.files.set(`p${index}`, file));
      if (joined) {
        built.fake.wholeRecordings.set(CROCCANTE, [
          whole('rec-1', 'complete', WHOLE.length),
        ]);
        built.fake.files.set('rec-1', WHOLE);
      }
      return built;
    }

    it('puts one entry per recording in the status, next to every field it had', async () => {
      const { fake, recorder, target } = taped(true);
      const before = await taped(false).recorder.status(
        PROGRAM,
        await target(),
      );
      const status = await recorder.status(PROGRAM, await target());
      expect(status.wholeRecordings).toEqual([
        {
          id: 'rec-1',
          state: 'complete',
          startedAt: '2026-12-27T15:30:20Z',
          endedAt: '2026-12-27T17:40:20Z',
          bytes: 1200,
          durationSeconds: 7800,
          parts: 3,
          discontinuities: 0,
          partIds: ['p0', 'p1', 'p2'],
          downloadable: true,
        },
      ]);
      // Everything else is what a Croccante without whole recordings gives for the same parts.
      expect({ ...status, wholeRecordings: undefined }).toEqual(before);
      expect(fake.listed).toHaveLength(1);
    });

    it('has no such field against a Croccante that lists none: the status is the one from before', async () => {
      const { recorder, target } = taped(false);
      const status = await recorder.status(PROGRAM, await target());
      expect('wholeRecordings' in status).toBe(false);
      expect(status.recordings.map((entry) => entry.id)).toEqual([
        'p2',
        'p1',
        'p0',
      ]);
      expect(status.state).toBe('complete');
    });

    it('bounds what is listed: no contract id is dropped, an open or failed one has no file', async () => {
      const { fake, recorder, target } = taped(true);
      fake.wholeRecordings.set(CROCCANTE, [
        whole('rec-3', 'recording', 50),
        whole('rec-2', 'partial', 800, {
          discontinuities: '2',
          parts: '4',
          part_ids: ['a', 'bad id', 7, 'b'],
        }),
        whole('bad label', 'complete', 5),
        { id: 'rec-0', state: 'new-state', byte_length: -1 } as never,
        whole('rec-e', 'complete', 0),
      ]);
      const status = await recorder.status(PROGRAM, await target());
      expect(
        status.wholeRecordings!.map((entry) => [
          entry.id,
          entry.state,
          entry.downloadable,
        ]),
      ).toEqual([
        ['rec-3', 'recording', false],
        ['rec-2', 'partial', true],
        ['rec-0', 'failed', false],
        ['rec-e', 'complete', false],
      ]);
      expect(status.wholeRecordings![1]).toMatchObject({
        parts: 4,
        discontinuities: 2,
        partIds: ['a', 'b'],
      });
      expect(status.wholeRecordings![2]).toEqual({
        id: 'rec-0',
        state: 'failed',
        startedAt: null,
        endedAt: null,
        bytes: 0,
        durationSeconds: 0,
        parts: 0,
        discontinuities: 0,
        partIds: [],
        downloadable: false,
      });
    });

    it('downloads a whole recording as one file named after the program and the recording', async () => {
      const { fake, recorder, target } = taped(true);
      const file = await recorder.open(await target(), 'rec-1', undefined);
      expect(file.status).toBe(200);
      expect(file.headers).toEqual({
        'content-type': 'video/mp2t',
        'content-length': '1200',
        'accept-ranges': 'bytes',
        'content-disposition': `attachment; filename="${PROGRAM}-rec-1.ts"`,
      });
      expect((await drain(file.body!)).equals(WHOLE)).toBe(true);
      expect(fake.reads).toEqual([
        {
          endpoint: CROCCANTE,
          streamId: PROGRAM,
          recordingId: 'rec-1',
          offset: 0,
          token: FIXTURE_SERVICE_TOKEN,
          chunks: 12,
          cancelled: false,
        },
      ]);
    });

    it('resumes a whole recording from the offset of a Range, across the join of two parts', async () => {
      const { fake, recorder, target } = taped(true);
      const open = await recorder.open(await target(), 'rec-1', 'bytes=350-');
      expect(open.status).toBe(206);
      expect(open.headers['content-length']).toBe('850');
      expect(open.headers['content-range']).toBe('bytes 350-1199/1200');
      expect((await drain(open.body!)).equals(WHOLE.subarray(350))).toBe(true);
      expect(fake.reads[0].offset).toBe(350);

      const closed = await recorder.open(
        await target(),
        'rec-1',
        'bytes=390-409',
      );
      expect(closed.headers['content-range']).toBe('bytes 390-409/1200');
      expect((await drain(closed.body!)).equals(WHOLE.subarray(390, 410))).toBe(
        true,
      );

      const past = await recorder.open(await target(), 'rec-1', 'bytes=1200-');
      expect(past.status).toBe(416);
      expect(past.headers).toEqual({ 'content-range': 'bytes */1200' });
      expect(fake.reads).toHaveLength(2);
    });

    it('still downloads a part by its id, and looks for a part before a recording', async () => {
      const { fake, recorder, target } = taped(true);
      const one = await recorder.open(await target(), 'p1', undefined);
      expect(one.headers['content-disposition']).toBe(
        `attachment; filename="${PROGRAM}-rec-1-p1.ts"`,
      );
      expect((await drain(one.body!)).equals(PARTS[1])).toBe(true);
      // A part that has no file yet is not read as a recording of the same name.
      fake.recordings.set(CROCCANTE, [part('rec-1', 'recording', 'rec-1', 50)]);
      expect(
        (await recorder.open(await target(), 'rec-1', undefined)).status,
      ).toBe(404);
      expect(fake.reads).toHaveLength(1);
    });

    it('answers 404 for a recording that is open, failed or not listed, without asking for it', async () => {
      const { fake, recorder, target } = taped(true);
      fake.wholeRecordings.set(CROCCANTE, [
        whole('rec-2', 'recording', 50),
        whole('rec-0', 'failed', 0),
      ]);
      for (const id of ['rec-2', 'rec-0', 'rec-9'])
        expect(
          (await recorder.open(await target(), id, undefined)).status,
        ).toBe(404);
      expect(fake.reads).toEqual([]);
    });

    it("answers 404 against today's Croccante, which lists no whole recording and knows no label", async () => {
      const { fake, recorder, target } = taped(false);
      // What that Croccante would say if it were asked: NOT_FOUND. It is not asked.
      expect(
        (await recorder.open(await target(), 'rec-1', undefined)).status,
      ).toBe(404);
      expect(fake.reads).toEqual([]);
      // Its parts download as they always did.
      const newest = await recorder.open(await target(), undefined, undefined);
      expect((await drain(newest.body!)).equals(PARTS[2])).toBe(true);
    });

    it('answers 404 when Croccante no longer has the recording, and 416 when it is shorter than listed', async () => {
      const { fake, recorder, target } = taped(true);
      fake.readRefusals.push(new CondellError('NOT_FOUND', null));
      expect(
        (await recorder.open(await target(), 'rec-1', undefined)).status,
      ).toBe(404);
      fake.readRefusals.push(new CondellError('INVALID_ARGUMENT', null));
      const short = await recorder.open(await target(), 'rec-1', 'bytes=900-');
      expect(short.status).toBe(416);
      expect(short.headers).toEqual({ 'content-range': 'bytes */1200' });
      fake.readRefusals.push(new CondellError('PERMISSION_DENIED', null));
      await expect(
        recorder.open(await target(), 'rec-1', undefined),
      ).rejects.toEqual(new RecorderUnavailableError('recorder-refused'));
    });

    it('tries a busy Croccante again for a whole recording, then says it is busy', async () => {
      const built = taped(true);
      const waits: number[] = [];
      const recorder = new CondellRecorder({
        enabled: true,
        store: {
          read: () =>
            Promise.resolve({ distributeUrl: CROCCANTE, recordingId: null }),
          write: () => Promise.resolve(),
        },
        detector: new CapabilityDetector(built.fake.probe, built.clock.now),
        endpoint: built.fake.endpoint,
        tokens: built.tokens,
        reconciler: built.reconciler,
        now: built.clock.now,
        sleep: (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
      });
      const busy = () => new CondellError('RESOURCE_EXHAUSTED', null);
      built.fake.readRefusals.push(busy());
      const file = await recorder.open(
        await built.target(),
        'rec-1',
        undefined,
      );
      expect((await drain(file.body!)).equals(WHOLE)).toBe(true);
      expect(waits).toEqual([READ_BUSY_WAIT_MS]);

      built.fake.readRefusals.push(busy(), busy(), busy());
      await expect(
        recorder.open(await built.target(), 'rec-1', undefined),
      ).rejects.toEqual(new RecorderUnavailableError('recorder-busy'));
    });

    it('fails the answer when Croccante sends fewer bytes than the recording has', async () => {
      const { fake, recorder, target } = taped(true);
      fake.files.set('rec-1', WHOLE.subarray(0, 500));
      const file = await recorder.open(await target(), 'rec-1', undefined);
      await expect(drain(file.body!)).rejects.toThrow('recording ended early');
    });
  });

  it('parses byte ranges', () => {
    expect(byteRange(undefined, 10)).toEqual({
      start: 0,
      end: 9,
      partial: false,
    });
    expect(byteRange('bytes=-', 10)).toEqual({
      start: 0,
      end: 9,
      partial: false,
    });
    expect(byteRange('items=1-2', 10)).toEqual({
      start: 0,
      end: 9,
      partial: false,
    });
    expect(byteRange('bytes=2-', 10)).toEqual({
      start: 2,
      end: 9,
      partial: true,
    });
    expect(byteRange('bytes=2-99', 10)).toEqual({
      start: 2,
      end: 9,
      partial: true,
    });
    expect(byteRange('bytes=-3', 10)).toEqual({
      start: 7,
      end: 9,
      partial: true,
    });
    expect(byteRange('bytes=-99', 10)).toEqual({
      start: 0,
      end: 9,
      partial: true,
    });
    expect(byteRange('bytes=-0', 10)).toBeNull();
    expect(byteRange('bytes=10-', 10)).toBeNull();
    expect(byteRange('bytes=5-2', 10)).toBeNull();
  });

  it('makes ids that fit the label pattern', () => {
    expect(newRecordingId(Date.UTC(2026, 0, 2, 3, 4, 5, 678))).toMatch(
      /^rec-20260102T030405Z-[0-9a-f]{6}$/,
    );
  });
});
