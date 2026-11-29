import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, PageHeader } from '@gaulatti/bleecker';
import type { StatePillTone } from '@gaulatti/bleecker';
import { AppPage } from '../components/AppPage';
import { useGlobalProgramId } from '../utils/globalProgram';
import { apiUrl } from '../utils/apiBaseUrl';
import { authFetch } from '../services/api';
import {
  fetchExternalSources,
  isSelectableLifecycle,
  startExternalSource,
  stopExternalSource,
  type ExternalSource,
  type PublishDetails,
} from '../services/externalSources';
import { useFeatures } from '../hooks/useFeatures';
import { CreateSourceForm } from '../components/sources/CreateSourceForm';
import {
  SourcesSubscriptionProvider,
  useSourcesSubscriptionContext,
} from '../components/sources/SourcesSubscriptionContext';
import { SourceList } from '../components/sources/SourceList';
import type { SourceControls } from '../components/sources/SourceRow';
import { SourcePreviewTile } from '../components/sources/SourcePreviewTile';
import { Room } from 'livekit-client';

export type PreviewAvailability = 'connecting' | 'ready' | 'unconfigured' | 'denied' | 'failed';

export const PREVIEW_UNAVAILABLE_MESSAGES: Record<Exclude<PreviewAvailability, 'ready'>, string> = {
  connecting: 'Connecting live preview...',
  unconfigured: 'Live preview is not available: the media service is not configured on this server.',
  denied: "You don't have permission to preview sources.",
  failed: 'Live preview could not connect.',
};

const PREVIEW_STATUS: Record<PreviewAvailability, { tone: StatePillTone; label: string }> = {
  connecting: { tone: 'info', label: 'Preview connecting' },
  ready: { tone: 'ok', label: 'Preview ready' },
  unconfigured: { tone: 'warn', label: 'Preview off · no media service' },
  denied: { tone: 'bad', label: 'Preview off · not permitted' },
  failed: { tone: 'bad', label: 'Preview off · connection failed' },
};

export function meta() {
  return [{ title: 'External Sources - Alcántara' }];
}

function SourcesManagerContent({
  sources,
  currentProgramId,
  isLoading,
  hasLoaded,
  error,
  onRefresh,
  previewAvailability,
  onRetryPreview,
  controls,
}: {
  controls: SourceControls | null;
  previewAvailability: PreviewAvailability;
  onRetryPreview: () => void;
  sources: ExternalSource[];
  currentProgramId: string;
  isLoading: boolean;
  hasLoaded: boolean;
  error: string | null;
  onRefresh: () => void;
}) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const handleToggleSelect = useCallback((source: ExternalSource) => {
    /* v8 ignore next -- SourceRow calls onToggleSelect only when canPreview holds, and canPreview requires isPreviewable, which requires a selectable lifecycle; this guard is defensive. */
    if (!isSelectableLifecycle(source.lifecycle)) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(source.id)) {
        next.delete(source.id);
      } else {
        next.add(source.id);
      }
      return next;
    });
  }, []);

  const handleDeselect = useCallback((sourceId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(sourceId);
      return next;
    });
  }, []);

  const selectedSources = sources.flatMap((s) =>
    selectedIds.has(s.id) && s.participantIdentity !== null ? [{ ...s, participantIdentity: s.participantIdentity }] : []
  );

  return (
    <div className="flex flex-col gap-6">
      {/* Active Preview Area */}
      {selectedSources.length > 0 && (
        <section aria-labelledby="sources-preview-heading" className="flex flex-col gap-3">
          <h2 id="sources-preview-heading" className="text-sm font-semibold text-zinc-200">
            Active previews ({selectedSources.length})
          </h2>
          <div
            data-testid="preview-tiles-grid"
            className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"
          >
            {selectedSources.map((source) => (
              <SourcePreviewTile
                key={source.id}
                source={source}
                onDeselect={() => handleDeselect(source.id)}
              />
            ))}
          </div>
        </section>
      )}

      {/* Source List Section */}
      <section aria-label="External sources registry">
        <SourceList
          sources={sources}
          currentProgramId={currentProgramId}
          selectedIds={selectedIds}
          onToggleSelect={handleToggleSelect}
          previewUnavailableReason={
            previewAvailability === 'ready' ? null : PREVIEW_UNAVAILABLE_MESSAGES[previewAvailability]
          }
          onRefresh={onRefresh}
          isLoading={isLoading}
          hasLoaded={hasLoaded}
          error={error}
          controls={controls}
          preview={{
            ...PREVIEW_STATUS[previewAvailability],
            reason: previewAvailability === 'ready' ? null : PREVIEW_UNAVAILABLE_MESSAGES[previewAvailability],
            onRetry: previewAvailability === 'failed' ? onRetryPreview : undefined,
          }}
        />
      </section>
    </div>
  );
}

export interface SourcesRouteProps {
  initialSources?: ExternalSource[];
  room?: any;
}

export default function SourcesRoute({ initialSources, room: testRoom }: SourcesRouteProps) {
  const [programId] = useGlobalProgramId();
  const [sources, setSources] = useState<ExternalSource[]>(initialSources ?? []);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [hasLoaded, setHasLoaded] = useState<boolean>(initialSources !== undefined);
  const [error, setError] = useState<string | null>(null);
  const [activeRoom, setActiveRoom] = useState<any>(testRoom ?? null);
  const roomRef = useRef<any>(testRoom ?? null);
  const [previewAvailability, setPreviewAvailability] = useState<PreviewAvailability>(
    testRoom ? 'ready' : 'connecting'
  );
  const [connectAttempt, setConnectAttempt] = useState(0);
  const retryPreview = useCallback(() => setConnectAttempt((n) => n + 1), []);

  const loadSources = useCallback(async () => {
    setIsLoading(true);
    try {
      const data = await fetchExternalSources();
      setSources(data);
      setError(null);
      setHasLoaded(true);
    } catch (err: any) {
      setError(err?.message || 'Failed to fetch external sources');
    } finally {
      setIsLoading(false);
    }
  }, []);

  const { hasPermission } = useFeatures();
  const canOperate = hasPermission('alcantara:webrtc:operate');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [publish, setPublish] = useState<(PublishDetails & { name: string }) | null>(null);

  const run = useCallback(
    async (source: ExternalSource, verb: string, action: () => Promise<PublishDetails | null | void>) => {
      setBusyId(source.id);
      setActionError(null);
      setPublish(null);
      try {
        const details = await action();
        if (details) setPublish({ ...details, name: source.name });
      } catch (err: any) {
        setActionError(`Could not ${verb} ${source.name}: ${err.message}`);
      }
      await loadSources();
      setBusyId(null);
    },
    [loadSources]
  );

  const controls: SourceControls | null = canOperate
    ? {
        busyId,
        onStart: (source) => void run(source, 'start', () => startExternalSource(source.id, programId)),
        onStop: (source) => {
          // The page cannot tell whether a scene using it is on air, so stopping always asks.
          if (!window.confirm(`Stop ${source.name}? Anything showing it loses its picture and sound.`)) return;
          void run(source, 'stop', () => stopExternalSource(source.id));
        },
        // Starting again for the same program answers the running ingress.
        onShowPublish: (source) =>
          void run(source, 'read the publish details for', () =>
            startExternalSource(source.id, source.roomProgramId as string)
          ),
      }
    : null;

  // Connect to LiveKit room for operator preview if not provided
  useEffect(() => {
    if (testRoom) {
      setActiveRoom(testRoom);
      setPreviewAvailability('ready');
      return;
    }
    /* v8 ignore next -- the route is a client-rendered page (no SSR in react-router.config), so window always exists where this effect runs; defensive. */
    if (typeof window === 'undefined') return;

    let cancelled = false;
    let roomInstance: Room | null = null;

    async function connectLiveKit() {
      setPreviewAvailability('connecting');
      try {
        const configRes = await fetch(apiUrl('/webrtc/config'));
        if (!configRes.ok) {
          if (!cancelled) setPreviewAvailability('unconfigured');
          return;
        }
        const config = (await configRes.json()) as { enabled?: boolean };
        if (config.enabled !== true) {
          if (!cancelled) setPreviewAvailability('unconfigured');
          return;
        }

        const tokenRes = await authFetch('/webrtc/operator-token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ programId }),
        });
        if (!tokenRes.ok) {
          if (!cancelled) setPreviewAvailability(tokenRes.status === 401 || tokenRes.status === 403 ? 'denied' : 'failed');
          return;
        }
        const creds = (await tokenRes.json()) as { serverUrl: string; token: string };

        if (cancelled) return;

        // autoSubscribe: false ensures joining subscribes to nothing!
        roomInstance = new Room();
        await roomInstance.connect(creds.serverUrl, creds.token, { autoSubscribe: false });

        if (!cancelled) {
          roomRef.current = roomInstance;
          setActiveRoom(roomInstance);
          setPreviewAvailability('ready');
        } else {
          roomInstance.disconnect();
        }
      } catch {
        if (!cancelled) setPreviewAvailability('failed');
      }
    }

    void connectLiveKit();

    return () => {
      cancelled = true;
      if (roomInstance) {
        roomInstance.disconnect();
      }
    };
  }, [programId, testRoom, connectAttempt]);

  // Initial load and periodic refresh
  useEffect(() => {
    if (!initialSources) {
      void loadSources();
    }
    const interval = setInterval(() => {
      void loadSources();
    }, 10000);

    return () => clearInterval(interval);
  }, [initialSources, loadSources]);

  return (
    <AppPage width="wide">
      <div className="flex flex-col gap-6">
        <PageHeader title="External sources" />

        {actionError && (
          <p role="alert" className="rounded border border-rose-800/60 bg-rose-950/60 px-4 py-2 text-xs text-rose-200">
            {actionError}
          </p>
        )}
        {publish && (
          <section
            aria-label={`Publish details for ${publish.name}`}
            className="flex flex-col gap-2 rounded border border-zinc-800 bg-zinc-950 p-4 text-xs text-zinc-300"
          >
            <h2 className="text-sm font-semibold text-zinc-100">Publish to {publish.name}</h2>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
              <dt className="text-zinc-400">URL</dt>
              <dd className="font-mono break-all select-all">{publish.url}</dd>
              <dt className="text-zinc-400">Stream key</dt>
              <dd className="font-mono break-all select-all">{publish.streamKey}</dd>
            </dl>
            <p className="text-zinc-400">Anyone with the key can publish as this source. Stopping it ends the key.</p>
            <div>
              <Button type="button" variant="secondary" size="sm" onClick={() => setPublish(null)}>
                Hide
              </Button>
            </div>
          </section>
        )}

        {canOperate && <CreateSourceForm currentProgramId={programId} onCreated={loadSources} />}

        <SourcesSubscriptionProvider room={activeRoom}>
          <SourcesManagerContent
            sources={sources}
            currentProgramId={programId}
            isLoading={isLoading}
            hasLoaded={hasLoaded}
            error={error}
            onRefresh={loadSources}
            previewAvailability={previewAvailability}
            onRetryPreview={retryPreview}
            controls={controls}
          />
        </SourcesSubscriptionProvider>
      </div>
    </AppPage>
  );
}
