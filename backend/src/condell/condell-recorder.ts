import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import type { RecordingStatus } from '../recording/recording.contract';
import { CapabilityDetector } from './capability-detector';
import type {
  CondellReconciler,
  ServiceTokenSource,
} from './condell-reconciler';
import { CONDELL_STREAM_ID_PATTERN, condellStreamId } from './stream-id';
import {
  CondellError,
  RECORDING_OUTPUT_ID,
  type ReadRecordingChunkWire,
  type RecordingWire,
  type StreamControlClient,
  type WholeRecordingWire,
} from './stream-control';

/**
 * croccante#68: the recorder of a program that is on air through Condell orders. Croccante (the Distribute role)
 * records the stream while its order carries the `recording.id` label; this class sets and removes that label
 * through the reconciler, reads the state from the `recording` output of the order's status, and lists and reads the
 * recorded parts with ListRecordings and ReadRecording. It keeps no state of its own: the wanted recording is in the
 * program's media chain row.
 *
 * A Croccante without the two methods answers UNIMPLEMENTED: the recorder is then reported as unavailable and the
 * order is never given the label.
 */

/** Why the recorder cannot be used right now. Each has one plain sentence in RECORDER_UNAVAILABLE_TEXT. */
export type RecorderUnavailableReason =
  | 'recorder-not-implemented'
  | 'recorder-not-reported'
  | 'recorder-busy'
  | 'recorder-refused'
  | 'recorder-unreachable'
  | 'token-unavailable';

export const RECORDER_UNAVAILABLE_TEXT: Record<
  RecorderUnavailableReason,
  string
> = {
  'recorder-not-implemented': 'Croccante does not have a recorder yet.',
  'recorder-not-reported':
    'Croccante took the order but did not report a recording for it.',
  'recorder-busy':
    'Croccante is sending other recordings right now. Try again in a moment.',
  'recorder-refused':
    'Croccante refused to give the recordings of this program.',
  'recorder-unreachable': 'The recorder in Croccante could not be reached.',
  'token-unavailable': 'The service credential could not be read.',
};

export class RecorderUnavailableError extends Error {
  constructor(readonly reason: RecorderUnavailableReason) {
    super(RECORDER_UNAVAILABLE_TEXT[reason]);
    this.name = 'RecorderUnavailableError';
  }
}

/** A start or stop that does not apply to where the recording is. */
export type RecorderRejectedReason =
  | 'already-active'
  | 'not-active'
  | 'not-on-air';

export class RecorderRejectedError extends Error {
  constructor(readonly reason: RecorderRejectedReason) {
    super(reason);
    this.name = 'RecorderRejectedError';
  }
}

export const RECORDING_PART_STATES = [
  'recording',
  'finalizing',
  'complete',
  'partial',
  'failed',
] as const;
export type RecordingPartState = (typeof RECORDING_PART_STATES)[number];

/** One recorded part, as listed to an operator. A recording normally has several (one an hour, more after a deploy). */
export interface RecordingPart {
  /** Croccante's id of the part: what a download names. */
  id: string;
  /** The recording it belongs to (the order's `recording.id`); empty when Croccante did not say. */
  recordingId: string;
  state: RecordingPartState;
  startedAt: string | null;
  endedAt: string | null;
  bytes: number;
  durationSeconds: number;
  sha256: string | null;
  /** Whether the part has a final file to download. */
  downloadable: boolean;
}

/**
 * One whole recording, as listed to an operator: every part recorded under one label, downloaded as one file.
 * Croccante joins the parts as it sends them; a Croccante from before that lists none.
 */
export interface WholeRecording {
  /** The recording's id (the order's `recording.id`): what a download names. */
  id: string;
  state: RecordingPartState;
  startedAt: string | null;
  endedAt: string | null;
  /** The size of the one file. */
  bytes: number;
  durationSeconds: number;
  /** How many parts the recording has. */
  parts: number;
  /** The joins in the file where the capture did not run on: the picture may jump there. */
  discontinuities: number;
  /** The parts' ids, oldest first. */
  partIds: string[];
  /** Whether the recording has a file to download (complete or partial). */
  downloadable: boolean;
}

/** The console's recording status, plus what only this recorder knows: the wanted recording and the parts. */
export type CondellRecordingStatus = RecordingStatus & {
  recorder: 'croccante';
  recordingId: string | null;
  recordings: RecordingPart[];
  /** The whole recordings, newest first. Absent when Croccante lists none (one from before it joined parts). */
  wholeRecordings?: WholeRecording[];
};

export interface RecorderStore {
  /** The distribute endpoint and the wanted recording of a program that broadcasts through its chain; else null. */
  read(programId: string): Promise<{
    distributeUrl: string | null;
    recordingId: string | null;
  } | null>;
  write(programId: string, recordingId: string | null): Promise<void>;
}

export interface RecorderTarget {
  endpoint: string;
  streamId: string;
  /** The recording the program wants (the label), or null. */
  wanted: string | null;
}

export interface RecordingFile {
  status: 200 | 206 | 404 | 416;
  headers: Record<string, string>;
  body: Readable | null;
  abort: () => void;
}

export interface CondellRecorderOptions {
  /** False while the reconciler is off: every program then stays on the legacy recorder. */
  enabled: boolean;
  store: RecorderStore;
  detector: CapabilityDetector;
  endpoint: (endpoint: string) => StreamControlClient;
  tokens: ServiceTokenSource;
  reconciler: Pick<
    CondellReconciler,
    'chainState' | 'appliedRecording' | 'runDue'
  >;
  now: () => number;
  /** A new `recording.id`; the default is `rec-<UTC time>-<6 hex>`. */
  newId?: (now: number) => string;
  /** The wait between tries of a download Croccante is too busy to start; a test passes its own. */
  sleep?: (ms: number) => Promise<void>;
}

const partStates = new Set<string>(RECORDING_PART_STATES);
const FAILURE_REASONS = new Set<string>([
  'disk-exhausted',
  'quota-exhausted',
  'capture-failed',
  'restart-exhausted',
  'manifest-corrupt',
  'segment-corrupt',
  'finalize-failed',
  'final-artifact-invalid',
]);

/** `rec-20261227T153012Z-a1b2c3`: fits the label pattern, and says when the recording was asked for. */
export function newRecordingId(now: number): string {
  const stamp = new Date(now)
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
    .replace(/[-:]/g, '');
  return `rec-${stamp}-${randomBytes(3).toString('hex')}`;
}

function count(value: unknown): number {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0
    ? parsed
    : 0;
}

function timestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 40)
    return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

/** A listed part, bounded: an id that is not a contract id is dropped, an unknown state reads as failed. */
function partOf(wire: RecordingWire): RecordingPart | null {
  if (typeof wire?.id !== 'string' || !CONDELL_STREAM_ID_PATTERN.test(wire.id))
    return null;
  const state = partStates.has(wire.state)
    ? (wire.state as RecordingPartState)
    : 'failed';
  const bytes = count(wire.byte_length);
  return {
    id: wire.id,
    recordingId:
      typeof wire.label === 'string' &&
      CONDELL_STREAM_ID_PATTERN.test(wire.label)
        ? wire.label
        : '',
    state,
    startedAt: timestamp(wire.started_at),
    endedAt: timestamp(wire.ended_at),
    bytes,
    durationSeconds: count(wire.duration_ms) / 1000,
    sha256:
      typeof wire.sha256 === 'string' && /^[0-9a-f]{64}$/.test(wire.sha256)
        ? wire.sha256
        : null,
    downloadable: (state === 'complete' || state === 'partial') && bytes > 0,
  };
}

/** A hard bound on the part ids kept of one recording: a day of hourly parts is 24. */
const MAX_PART_IDS = 1000;

/** A listed whole recording, bounded the same way as a part. */
function wholeOf(wire: WholeRecordingWire): WholeRecording | null {
  if (typeof wire?.id !== 'string' || !CONDELL_STREAM_ID_PATTERN.test(wire.id))
    return null;
  const state = partStates.has(wire.state)
    ? (wire.state as RecordingPartState)
    : 'failed';
  const bytes = count(wire.byte_length);
  return {
    id: wire.id,
    state,
    startedAt: timestamp(wire.started_at),
    endedAt: timestamp(wire.ended_at),
    bytes,
    durationSeconds: count(wire.duration_ms) / 1000,
    parts: Math.floor(count(wire.parts)),
    discontinuities: Math.floor(count(wire.discontinuities)),
    partIds: (Array.isArray(wire.part_ids) ? wire.part_ids : [])
      .filter(
        (id): id is string =>
          typeof id === 'string' && CONDELL_STREAM_ID_PATTERN.test(id),
      )
      .slice(0, MAX_PART_IDS),
    downloadable: (state === 'complete' || state === 'partial') && bytes > 0,
  };
}

const RANGE = /^bytes=(\d*)-(\d*)$/;

/** The first and last byte a Range header asks for, `null` for an unsatisfiable one, the whole file with no header. */
export function byteRange(
  range: string | undefined,
  length: number,
): { start: number; end: number; partial: boolean } | null {
  const whole = { start: 0, end: length - 1, partial: false };
  if (!range) return whole;
  const match = RANGE.exec(range.trim());
  if (!match || (match[1] === '' && match[2] === '')) return whole;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix <= 0) return null;
    return {
      start: Math.max(0, length - suffix),
      end: length - 1,
      partial: true,
    };
  }
  const start = Number(match[1]);
  const end =
    match[2] === '' ? length - 1 : Math.min(Number(match[2]), length - 1);
  if (!Number.isSafeInteger(start) || start >= length || end < start)
    return null;
  return { start, end, partial: true };
}

/**
 * How long an endpoint that answered UNIMPLEMENTED is not asked again. The console reads the status every few
 * seconds; a Croccante without a recorder is not sent an unknown call each time.
 */
export const RECORDER_ABSENT_TTL_MS = 60_000;

/** Croccante sends at most two downloads at once (RESOURCE_EXHAUSTED): a download is tried this often, this far apart. */
export const READ_BUSY_TRIES = 3;
export const READ_BUSY_WAIT_MS = 700;

/** The recording output states that mean the wanted recording is over without being asked to stop. */
const ENDED_OUTPUT_STATES = new Set(['FAILED', 'EXPIRED']);

export class CondellRecorder {
  private readonly absentUntil = new Map<string, number>();

  constructor(private readonly options: CondellRecorderOptions) {}

  /**
   * Where a program's recorder is, when it is Croccante: the program broadcasts through its chain and the chain's
   * distribute endpoint serves Distribute over condell. Null for every other program, which stays on the legacy
   * recorder. Recordings outlive their stream, so this does not ask whether the program is on air now.
   */
  async target(programId: string): Promise<RecorderTarget | null> {
    if (!this.options.enabled) return null;
    const row = await this.options.store.read(programId);
    if (!row?.distributeUrl) return null;
    if (
      !(await this.options.detector.supports(row.distributeUrl, 'DISTRIBUTE'))
    )
      return null;
    return {
      endpoint: row.distributeUrl,
      streamId: condellStreamId(programId),
      wanted: row.recordingId,
    };
  }

  private async token(): Promise<string> {
    try {
      return await this.options.tokens.token();
    } catch {
      throw new RecorderUnavailableError('token-unavailable');
    }
  }

  /** The recorded parts of the program's stream, newest first. */
  async list(target: RecorderTarget): Promise<RecordingPart[]> {
    return (await this.listing(target)).parts;
  }

  /** One ListRecordings call: the parts, and the whole recordings when Croccante lists them (else none). */
  private async listing(
    target: RecorderTarget,
  ): Promise<{ parts: RecordingPart[]; whole: WholeRecording[] }> {
    if ((this.absentUntil.get(target.endpoint) ?? 0) > this.options.now())
      throw new RecorderUnavailableError('recorder-not-implemented');
    const token = await this.token();
    let wire: {
      recordings?: RecordingWire[];
      whole_recordings?: WholeRecordingWire[];
    };
    try {
      wire = await this.options
        .endpoint(target.endpoint)
        .listRecordings(target.streamId, token);
    } catch (error) {
      const refusal = unavailable(error);
      if (refusal.reason === 'recorder-not-implemented')
        this.absentUntil.set(
          target.endpoint,
          this.options.now() + RECORDER_ABSENT_TTL_MS,
        );
      throw refusal;
    }
    const entries = <T>(value: T[] | undefined) =>
      Array.isArray(value) ? value : [];
    return {
      parts: entries(wire?.recordings).flatMap((entry) => partOf(entry) ?? []),
      whole: entries(wire?.whole_recordings).flatMap(
        (entry) => wholeOf(entry) ?? [],
      ),
    };
  }

  /** The `recording` output of the program's Distribute order, as Croccante last answered it. */
  private output(programId: string) {
    return this.options.reconciler
      .chainState(programId)
      ?.find((role) => role.role === 'DISTRIBUTE')
      ?.outputs.find((output) => output.id === RECORDING_OUTPUT_ID);
  }

  async status(
    programId: string,
    target: RecorderTarget,
  ): Promise<CondellRecordingStatus> {
    const { parts, whole } = await this.listing(target);
    const wanted = target.wanted;
    const base = {
      recorder: 'croccante' as const,
      enabled: true,
      recordingId: wanted,
      recordings: parts,
      // Only when Croccante lists them: a status without the field is the one from before, part by part.
      ...(whole.length > 0 ? { wholeRecordings: whole } : {}),
      requestedAt: null,
      updatedAt: new Date(this.options.now()).toISOString(),
      droppedFrames: 0,
      errors: 0,
      restarts: 0,
      disk: null,
    };
    if (wanted) {
      const mine = parts.filter((part) => part.recordingId === wanted);
      const output = this.output(programId);
      const applied = this.options.reconciler.appliedRecording(programId);
      // The label is on the order and Croccante says nothing of a recording: it has no recorder for this stream.
      if (applied === wanted && !output)
        throw new RecorderUnavailableError('recorder-not-reported');
      // ACCEPTED is armed (media is a few seconds away), never a failure. FAILED and EXPIRED are.
      const failed =
        applied === wanted && ENDED_OUTPUT_STATES.has(output?.state ?? '');
      // The order's status is as old as the last renewal; a part listed as recording is newer.
      const live =
        applied === wanted &&
        (output?.state === 'LIVE' ||
          mine.some((part) => part.state === 'recording'));
      return {
        ...base,
        state: failed ? 'failed' : live ? 'active' : 'requested',
        startedAt: earliest(mine),
        stoppedAt: null,
        finalizedAt: null,
        segmentCount: mine.length,
        bytes: sum(mine, 'bytes'),
        durationSeconds: sum(mine, 'durationSeconds'),
        finalizationState: 'not-requested',
        finalBytes: 0,
        error: failed
          ? output?.state === 'FAILED'
            ? failureReason(output.lastError)
            : 'unknown'
          : null,
      };
    }
    // No recording is wanted: the newest recording listed is the last one, being closed or already closed.
    const newest = parts[0];
    if (!newest)
      return {
        ...base,
        state: 'idle',
        startedAt: null,
        stoppedAt: null,
        finalizedAt: null,
        segmentCount: 0,
        bytes: 0,
        durationSeconds: 0,
        finalizationState: 'not-requested',
        finalBytes: 0,
        error: null,
      };
    const last = newest.recordingId
      ? parts.filter((part) => part.recordingId === newest.recordingId)
      : [newest];
    const closing = last.some(
      (part) => part.state === 'recording' || part.state === 'finalizing',
    );
    const finalBytes = sum(
      last.filter((part) => part.downloadable),
      'bytes',
    );
    const state = closing
      ? 'finalizing'
      : finalBytes > 0
        ? 'complete'
        : 'failed';
    return {
      ...base,
      state,
      startedAt: earliest(last),
      stoppedAt: newest.endedAt,
      finalizedAt:
        state === 'complete' ? (newest.endedAt ?? base.updatedAt) : null,
      segmentCount: last.length,
      bytes: sum(last, 'bytes'),
      durationSeconds: sum(last, 'durationSeconds'),
      finalizationState:
        state === 'complete'
          ? 'verified'
          : state === 'finalizing'
            ? 'pending'
            : 'failed',
      finalBytes: state === 'complete' ? finalBytes : 0,
      error: state === 'failed' ? 'unknown' : null,
    };
  }

  /**
   * Starts a recording: asks Croccante for its recordings first (a Croccante without a recorder is refused here,
   * before the order is touched), stores a new id as the wanted recording, and has the reconciler send the
   * Distribute order with the label. A wanted recording that Croccante reports as FAILED is replaced by the new
   * one (so is an EXPIRED one): the label changes, which closes the failed recording and opens another.
   */
  async start(
    programId: string,
    target: RecorderTarget,
  ): Promise<CondellRecordingStatus> {
    const applied = this.options.reconciler.appliedRecording(programId);
    const failed =
      applied === target.wanted &&
      ENDED_OUTPUT_STATES.has(this.output(programId)?.state ?? '');
    if (target.wanted && !failed)
      throw new RecorderRejectedError('already-active');
    if (applied === undefined) throw new RecorderRejectedError('not-on-air');
    await this.list(target);
    const id = (this.options.newId ?? newRecordingId)(this.options.now());
    await this.options.store.write(programId, id);
    await this.pass();
    if (
      this.options.reconciler.appliedRecording(programId) === id &&
      !this.output(programId)
    ) {
      // Croccante accepted the order and reported no recording: take the label off again and say so.
      await this.options.store.write(programId, null);
      await this.pass();
      throw new RecorderUnavailableError('recorder-not-reported');
    }
    return {
      ...(await this.status(programId, { ...target, wanted: id })),
      commandResult: {
        action: 'start',
        status: 202,
        result: 'accepted',
        duplicate: false,
      },
    };
  }

  /** Stops the recording: forgets the wanted recording and has the reconciler send the order without the label. */
  async stop(
    programId: string,
    target: RecorderTarget,
  ): Promise<CondellRecordingStatus> {
    if (!target.wanted) throw new RecorderRejectedError('not-active');
    await this.options.store.write(programId, null);
    await this.pass();
    return {
      ...(await this.status(programId, { ...target, wanted: null })),
      commandResult: {
        action: 'stop',
        status: 200,
        result: 'accepted',
        duplicate: false,
      },
    };
  }

  /** A reconciler pass now, so the label does not wait for the next tick. A failed pass is retried by the scheduler. */
  private async pass(): Promise<void> {
    try {
      await this.options.reconciler.runDue();
    } catch {
      // The wanted recording is stored; the scheduler's next pass sends it.
    }
  }

  /**
   * Opens one part's final MPEG-TS as a byte stream, from the offset a Range header asks for. With no part named it
   * is the newest one that has a file. An id that is no part's is a whole recording's (its label), as Croccante
   * itself reads it: the parts back to back, as one file named `<stream>-<label>.ts`. A Croccante that lists no
   * whole recordings is never asked for one: the answer is 404. The body is read from Croccante one chunk at a time, as fast as the reader
   * takes it; the caller owns it and calls `abort` when the reader goes away.
   */
  async open(
    target: RecorderTarget,
    partId: string | undefined,
    range: string | undefined,
  ): Promise<RecordingFile> {
    const missing: RecordingFile = {
      status: 404,
      headers: {},
      body: null,
      abort: () => undefined,
    };
    const listed = await this.listing(target);
    const parts = listed.parts.filter((entry) => entry.downloadable);
    const one = partId ? parts.find((entry) => entry.id === partId) : parts[0];
    // A part's id is looked for first, among every listed part: an id of a part with no file is never a label.
    const whole =
      partId && !listed.parts.some((entry) => entry.id === partId)
        ? listed.whole.find(
            (entry) => entry.id === partId && entry.downloadable,
          )
        : undefined;
    const part = one
      ? {
          id: one.id,
          bytes: one.bytes,
          name: [target.streamId, one.recordingId, one.id]
            .filter((piece) => piece.length > 0)
            .join('-'),
        }
      : whole
        ? {
            id: whole.id,
            bytes: whole.bytes,
            name: `${target.streamId}-${whole.id}`,
          }
        : null;
    if (!part) return missing;
    const span = byteRange(range, part.bytes);
    const unsatisfiable: RecordingFile = {
      ...missing,
      status: 416,
      headers: { 'content-range': `bytes */${part.bytes}` },
    };
    if (!span) return unsatisfiable;
    const token = await this.token();
    const sleep =
      this.options.sleep ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let controller = new AbortController();
    let chunks: AsyncIterator<ReadRecordingChunkWire>;
    let first: IteratorResult<ReadRecordingChunkWire>;
    for (let attempt = 1; ; attempt += 1) {
      controller = new AbortController();
      chunks = this.options
        .endpoint(target.endpoint)
        .readRecording(
          target.streamId,
          part.id,
          span.start,
          token,
          controller.signal,
        )
        [Symbol.asyncIterator]();
      try {
        // The first chunk is read before the answer starts, so a refusal is an HTTP status and not a cut download.
        first = await chunks.next();
        break;
      } catch (error) {
        const code = error instanceof CondellError ? error.code : '';
        if (code === 'NOT_FOUND') return missing;
        // The file is shorter than the list said: the offset is outside it.
        if (code === 'INVALID_ARGUMENT') return unsatisfiable;
        if (code !== 'RESOURCE_EXHAUSTED') throw unavailable(error);
        if (attempt >= READ_BUSY_TRIES)
          throw new RecorderUnavailableError('recorder-busy');
        await sleep(READ_BUSY_WAIT_MS);
      }
    }
    const call = controller;
    const length = span.end - span.start + 1;
    return {
      status: span.partial ? 206 : 200,
      headers: {
        'content-type': 'video/mp2t',
        'content-length': String(length),
        'accept-ranges': 'bytes',
        'content-disposition': `attachment; filename="${part.name}.ts"`,
        ...(span.partial
          ? {
              'content-range': `bytes ${span.start}-${span.end}/${part.bytes}`,
            }
          : {}),
      },
      body: Readable.from(bounded(first, chunks, length), {
        objectMode: false,
      }),
      abort: () => call.abort(),
    };
  }
}

/** The bytes of the chunks, cut at `length`; the call is ended when the reader has all of it or goes away. */
async function* bounded(
  first: IteratorResult<ReadRecordingChunkWire>,
  chunks: AsyncIterator<ReadRecordingChunkWire>,
  length: number,
): AsyncGenerator<Buffer> {
  let remaining = length;
  try {
    for (let next = first; !next.done; next = await chunks.next()) {
      const data = Buffer.from(
        next.value.data.buffer,
        next.value.data.byteOffset,
        next.value.data.byteLength,
      );
      if (data.length === 0) continue;
      yield data.length > remaining ? data.subarray(0, remaining) : data;
      remaining -= Math.min(data.length, remaining);
      if (remaining === 0) return;
    }
    // Fewer bytes than promised: fail the answer instead of ending it as if it were whole.
    if (remaining > 0) throw new Error('recording ended early');
  } finally {
    await chunks.return?.();
  }
}

function unavailable(error: unknown): RecorderUnavailableError {
  if (error instanceof RecorderUnavailableError) return error;
  const code = error instanceof CondellError ? error.code : '';
  return new RecorderUnavailableError(
    code === 'UNIMPLEMENTED'
      ? 'recorder-not-implemented'
      : code === 'PERMISSION_DENIED'
        ? 'recorder-refused'
        : code === 'RESOURCE_EXHAUSTED'
          ? 'recorder-busy'
          : 'recorder-unreachable',
  );
}

function sum(parts: RecordingPart[], field: 'bytes' | 'durationSeconds') {
  return parts.reduce((total, part) => total + part[field], 0);
}

function earliest(parts: RecordingPart[]): string | null {
  const times = parts
    .map((part) => part.startedAt)
    .filter((time): time is string => time !== null)
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return times[0] ?? null;
}

/** Croccante's closed error code, when it is one the console names; anything else is unknown. */
function failureReason(code: string | null | undefined) {
  return code && FAILURE_REASONS.has(code)
    ? (code as NonNullable<RecordingStatus['error']>)
    : 'unknown';
}
