/**
 * alcantara#946-1, #946-3: the condell v1 StreamControl port, as the reconciler sees it. The wire shapes are the
 * proto's messages in their JSON form (snake_case fields, enum names). The gRPC client implements it; tests use a
 * fake that implements it with no network.
 */

export const CONDELL_CONTRACT = 'condell/v1';

export type CondellRole = 'DELIVER' | 'DISTRIBUTE' | 'RENDER';

export interface SecretRefWire {
  provider: 'aws-secretsmanager';
  secret_id: string;
  field: string;
}

/** A target carries a SecretRef, never a key: the reconciler has no key field to fill. */
export interface TargetWire {
  id: string;
  url: string;
  key_ref: SecretRefWire;
}

export interface OrderWire {
  stream_id: string;
  role: CondellRole;
  generation: number;
  lease_seconds: number;
  deliver?: { kind: 'TV' | 'RADIO'; hls: boolean; icecast_aac: boolean };
  distribute?: Record<string, never>;
  /** Deliver: the standby image Copacabana shows while the stream is switched on with no feed. */
  fallback?: { url: string; sha256?: string };
  /** Opaque to condell v1; Croccante reads `slate.*` for its no-source slate and `recording.id` (croccante#68). */
  labels?: Record<string, string>;
  render?: {
    web?: { url: string };
    radio_automation?: { ref: string };
    width: number;
    height: number;
    fps: number;
    video_kbps: number;
    audio_kbps: number;
  };
  outputs?: TargetWire[];
}

export interface CapabilitiesWire {
  contract: string;
  roles: CondellRole[];
  service_name?: string;
  service_version?: string;
  /** The RTMP ingest a service takes its input on: the target a render or deliver output points at. */
  ingest_rtmp_url?: string;
  output_schemes?: string[];
}

/** One output of a stream as the service reports it. `last_error` never carries a key (the contract). */
export interface TargetStatusWire {
  id: string;
  state: string;
  last_error?: string;
}

export interface StreamStatusWire {
  stream_id: string;
  generation: number;
  state: string;
  holder_principal_id?: string;
  lease_expires_at?: string;
  input_connected?: boolean;
  input_since?: string;
  outputs?: TargetStatusWire[];
}

/** croccante#68: the Distribute order label that asks Croccante to record the stream, and the output that reports it. */
export const RECORDING_LABEL = 'recording.id';
export const RECORDING_OUTPUT_ID = 'recording';

/**
 * croccante#68: one recorded part as the service lists it. `id` is the service's own id of the part; `label` is the
 * order's `recording.id`. The int64 fields arrive as decimal strings.
 */
export interface RecordingWire {
  id: string;
  /** recording, finalizing, complete, partial or failed. */
  state: string;
  started_at?: string;
  ended_at?: string;
  byte_length?: string | number;
  duration_ms?: string | number;
  sha256?: string;
  label?: string;
}

/**
 * One whole recording as the service lists it: every part recorded under one label, read as one file. `id` is the
 * label, and the `recording_id` ReadRecording takes to read the parts back to back. A service from before this
 * lists none and answers NOT_FOUND to a label.
 */
export interface WholeRecordingWire {
  id: string;
  /** recording, finalizing, complete, partial or failed. */
  state: string;
  started_at?: string;
  ended_at?: string;
  byte_length?: string | number;
  duration_ms?: string | number;
  parts?: string | number;
  discontinuities?: string | number;
  /** The parts' ids, oldest first. */
  part_ids?: string[];
}

/** What ListRecordings answers: the parts, and the whole recordings when the service has them. */
export interface RecordingListWire {
  recordings: RecordingWire[];
  whole_recordings: WholeRecordingWire[];
}

export interface ReadRecordingChunkWire {
  data: Uint8Array;
  offset?: string | number;
}

/** A refusal from a condell service: the gRPC code name and, when the contract gives one, its reason. */
export class CondellError extends Error {
  constructor(
    readonly code: string,
    readonly reason: string | null,
    message?: string,
  ) {
    super(message ?? (reason ? `${code}: ${reason}` : code));
    this.name = 'CondellError';
  }
}

export interface StreamControlClient {
  capabilities(): Promise<CapabilitiesWire>;
  /** Apply (create, update or renew) an order, authorized by a service PAT. */
  apply(order: OrderWire, token: string): Promise<StreamStatusWire>;
  stop(streamId: string, generation: number, token: string): Promise<void>;
  /**
   * croccante#68: the recorded parts of a stream, newest first, and its whole recordings (none from a service that
   * does not join parts yet). `UNIMPLEMENTED` from a service with no recorder.
   */
  listRecordings(streamId: string, token: string): Promise<RecordingListWire>;
  /**
   * croccante#68: the final MPEG-TS of one part, or of a whole recording by its label, from a byte offset, in chunks of at most 1 MiB. Nothing is sent
   * until the first chunk is asked for; ending the iteration early, or the signal, cancels the call.
   */
  readRecording(
    streamId: string,
    recordingId: string,
    offset: number,
    token: string,
    signal?: AbortSignal,
  ): AsyncIterable<ReadRecordingChunkWire>;
}

/** The reasons condell#1's error table names; any other reason is not one this module acts on. */
export const CONDELL_REASONS = [
  'stream-claimed',
  'stale-generation',
  'generation-conflict',
  'capacity',
  'authorizer-unavailable',
] as const;
