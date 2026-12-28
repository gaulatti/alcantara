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
  /** Opaque to condell v1; Croccante reads `slate.*` for its no-source slate. */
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
}

/** The reasons condell#1's error table names; any other reason is not one this module acts on. */
export const CONDELL_REASONS = [
  'stream-claimed',
  'stale-generation',
  'generation-conflict',
  'capacity',
  'authorizer-unavailable',
] as const;
