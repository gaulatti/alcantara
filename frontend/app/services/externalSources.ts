import { authFetch } from './api';

export type ExternalSourceLifecycle =
  | 'unconfigured'
  | 'provisioning'
  | 'waiting'
  | 'connected'
  | 'degraded'
  | 'reconnecting'
  | 'offline'
  | 'revoked';

export type ExternalSourceHealth =
  | 'unknown'
  | 'healthy'
  | 'degraded'
  | 'unavailable';

export interface ExternalSource {
  id: string;
  name: string;
  transport: string;
  lifecycle: ExternalSourceLifecycle;
  health: ExternalSourceHealth;
  participantIdentity: string | null;
  lastConnectedAt: string | null;
  revokedAt: string | null;
  programIds: string[];
  /** The program whose room it is running in. Absent from a server that cannot start sources. */
  roomProgramId?: string | null;
  ingressId?: string | null;
  teamId?: number;
  normalizationProfile?: string;
  credentialVersion?: number;
  createdAt?: string;
  updatedAt?: string;
}

export const PREVIEWABLE_LIFECYCLES: ReadonlySet<ExternalSourceLifecycle> = new Set<ExternalSourceLifecycle>([
  'connected',
  'degraded',
  'reconnecting',
]);

export function isSelectableLifecycle(lifecycle: ExternalSourceLifecycle): boolean {
  return PREVIEWABLE_LIFECYCLES.has(lifecycle);
}

/** A source is previewable only with a previewable lifecycle and an assigned LiveKit participant identity. */
export function isPreviewable(source: Pick<ExternalSource, 'lifecycle' | 'participantIdentity'>): boolean {
  return isSelectableLifecycle(source.lifecycle) && source.participantIdentity !== null;
}

/** True while the server holds an ingress for the source, whether or not it can say in which room. */
export function isRunning(source: Pick<ExternalSource, 'roomProgramId' | 'ingressId'>): boolean {
  return Boolean(source.roomProgramId || source.ingressId);
}

export const isPushTransport = (transport: string) => transport === 'rtmp' || transport === 'whip';

/** Where a publisher sends a push source, and the stream key the ingest checks. Never stored. */
export interface PublishDetails {
  url: string;
  streamKey: string;
}

const ACTION_MESSAGES: Record<string, string> = {
  SOURCE_IN_USE: 'it is running on another program. Stop it first.',
  SOURCE_TRANSPORT_NOT_ENABLED: 'this server does not offer that source type yet.',
  SOURCE_REVOKED: 'the source is revoked.',
  SOURCE_CHANGED: 'the source changed meanwhile. Try again.',
  INGRESS_UNAVAILABLE: 'the ingest service is not available.',
  EXTERNAL_SOURCE_QUOTA_EXCEEDED: 'this team already has as many sources as it may.',
};

async function failure(response: Response, fallback: string): Promise<Error> {
  const errorText = await response.text();
  let message = errorText;
  try {
    const parsed = JSON.parse(errorText) as { message?: string };
    if (parsed.message) {
      message = parsed.message;
    }
  } catch {
    // Use raw text or fallback
  }
  return new Error(ACTION_MESSAGES[message] ?? (message || `${fallback} (${response.status})`));
}

export async function fetchExternalSources(): Promise<ExternalSource[]> {
  const response = await authFetch('/external-sources');
  if (!response.ok) throw await failure(response, 'Failed to fetch external sources');
  return response.json() as Promise<ExternalSource[]>;
}

/** Runs the source in the program's room. Never puts it in Preview or on Program. */
export async function startExternalSource(id: string, programId: string): Promise<PublishDetails | null> {
  const response = await authFetch(`/external-sources/${encodeURIComponent(id)}/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ programId }),
  });
  if (!response.ok) throw await failure(response, 'The request failed');
  return ((await response.json()) as { publish?: PublishDetails }).publish ?? null;
}

export async function stopExternalSource(id: string): Promise<void> {
  const response = await authFetch(`/external-sources/${encodeURIComponent(id)}/stop`, { method: 'POST' });
  if (!response.ok) throw await failure(response, 'The request failed');
}

export interface NewPullSource {
  name: string;
  transport: 'hls' | 'mp4';
  url: string;
  programIds: string[];
}

/** Registers a source the server pulls. It starts nothing. */
export async function createExternalSource({ url, ...source }: NewPullSource): Promise<void> {
  const response = await authFetch('/external-sources', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...source, transportConfig: { url } }),
  });
  if (!response.ok) throw await failure(response, 'The request failed');
}
