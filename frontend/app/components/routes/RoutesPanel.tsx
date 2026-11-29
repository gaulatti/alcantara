import { Button } from '@gaulatti/bleecker';
import { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../../services/api';
import type { ProgramRoutes, SourceKey, SourceOnline, SourceRoute } from '../../models/routes';
import { panOf } from '../../models/pan';
import { useGuestPan } from '../calls/useGuestPan';
import { BusMonitorControl } from './BusMonitorControl';

/**
 * A program's per-source routes on /calls (gaulatti/alcantara#899): Preview video and audio set freely, Program shown
 * with a way off, audio-follow-video, and one TAKE for the routes. The scene TAKE is separate and unchanged.
 */
type Field = 'previewVideo' | 'previewAudio' | 'programVideo' | 'programAudio' | 'audioFollowsVideo';
type Refusal = { sourceKey: SourceKey; ready: boolean; reason?: string };

const REFRESH_MS = 3_000;

export function sourceLabel(sourceKey: SourceKey): string {
  if (sourceKey.startsWith('guest:')) return `Slot ${sourceKey.slice('guest:'.length)}`;
  return `Source ${sourceKey.slice('external:'.length, 'external:'.length + 8)}`;
}

const ONLINE_LABEL: Record<SourceOnline, string> = {
  connected: 'connected',
  reconnecting: 'reconnecting',
  offline: 'offline',
  unknown: 'unknown'
};

async function readError(response: Response): Promise<{ message: string; body: unknown }> {
  const text = await response.text();
  try {
    const body = JSON.parse(text) as { message?: unknown };
    return { message: typeof body.message === 'string' ? body.message : text, body };
  } catch {
    return { message: text || `Request failed (${response.status})`, body: null };
  }
}

/** The position in words for a screen reader: centre, or the percentage left or right. */
function panText(pan: number): string {
  if (pan === 0) return 'centre';
  return pan < 0 ? `${Math.round(-pan * 100)}% left` : `${Math.round(pan * 100)}% right`;
}

export function RoutesPanel({ programId, canOperate }: { programId: string; canOperate: boolean }) {
  // The per-source pan store (gaulatti/alcantara#902): an external source's pan is set here, beside its routes.
  const guestPan = useGuestPan(programId);
  const [routes, setRoutes] = useState<ProgramRoutes | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refusals, setRefusals] = useState<Refusal[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const response = await authFetch(`/program/${encodeURIComponent(programId)}/routes`);
    if (!response.ok) {
      setError((await readError(response)).message);
      return;
    }
    setRoutes((await response.json()) as ProgramRoutes);
    setError(null);
  }, [programId]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);


  if (error) {
    return (
      <section aria-label='Routes' className='rounded border border-border p-3 text-sm'>
        <p role='alert'>Routes could not be loaded: {error}</p>
      </section>
    );
  }
  if (!routes) {
    return (
      <section aria-label='Routes' className='rounded border border-border p-3 text-sm'>
        <p role='status'>Loading routes…</p>
      </section>
    );
  }

  /** Sends a change; a stale version adopts the current routes and says so, a refused TAKE lists why. */
  // Below the loading guard, so the routes it starts from are known.
  const current = routes;
  const send = async (path: string, method: 'PATCH' | 'POST', body: Record<string, unknown>) => {
    setBusy(true);
    setNotice(null);
    setRefusals([]);
    try {
      const response = await authFetch(`/program/${encodeURIComponent(programId)}/routes${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: current.version, ...body })
      });
      if (response.ok) {
        setRoutes((await response.json()) as ProgramRoutes);
        return;
      }
      const { message, body: answer } = await readError(response);
      const record = (answer ?? {}) as { routes?: ProgramRoutes; checks?: Refusal[] };
      if (response.status === 409 && record.routes) {
        setRoutes(record.routes);
        setNotice('The routes changed meanwhile: check them and try again.');
      } else if (response.status === 409 && Array.isArray(record.checks)) {
        setRefusals(record.checks.filter((check) => !check.ready));
        setNotice('TAKE refused: not every source is ready.');
      } else {
        setNotice(message);
      }
    } finally {
      setBusy(false);
    }
  };

  const setField = (sourceKey: SourceKey, field: Field, value: boolean) =>
    void send(`/${encodeURIComponent(sourceKey)}`, 'PATCH', { [field]: value });
  const take = () => void send('/take', 'POST', {});

  const onPreview = routes.sources.some(({ route }) => route && (route.previewVideo || route.previewAudio));
  const toggle = (sourceKey: SourceKey, route: SourceRoute | null, field: 'previewVideo' | 'previewAudio' | 'audioFollowsVideo', label: string) => {
    const on = Boolean(route?.[field]);
    return (
      <label className='flex items-center gap-1'>
        <input
          type='checkbox'
          aria-label={`${label} for ${sourceLabel(sourceKey)}`}
          checked={on}
          disabled={!canOperate || busy}
          onChange={() => setField(sourceKey, field, !on)}
        />
        {label}
      </label>
    );
  };

  return (
    <section aria-label='Routes' className='flex flex-col gap-2 rounded border border-border p-3 text-sm'>
      <header className='flex items-center justify-between gap-2'>
        <h2 className='font-semibold'>Routes</h2>
        <Button size='sm' disabled={!canOperate || busy || !onPreview} onClick={take}>
          TAKE routes
        </Button>
      </header>
      {canOperate ? <BusMonitorControl programId={programId} /> : null}
      {notice ? <p role='status'>{notice}</p> : null}
      {refusals.length ? (
        <ul aria-label='Not ready'>
          {refusals.map((refusal) => (
            <li key={refusal.sourceKey}>
              {sourceLabel(refusal.sourceKey)}: {refusal.reason ?? 'not ready'}
            </li>
          ))}
        </ul>
      ) : null}
      {routes.sources.length === 0 ? (
        <p>No sources yet: a guest slot or an external source of this program appears here.</p>
      ) : (
        <ul className='flex flex-col gap-1'>
          {routes.sources.map(({ sourceKey, online, route }) => (
            <li key={sourceKey} aria-label={sourceLabel(sourceKey)} className='flex flex-wrap items-center gap-3'>
              <span className='w-28 font-medium'>{sourceLabel(sourceKey)}</span>
              <span className='w-24 text-xs text-text-secondary'>{ONLINE_LABEL[online]}</span>
              <span className='text-xs text-text-secondary'>Preview</span>
              {toggle(sourceKey, route, 'previewVideo', 'Video')}
              {toggle(sourceKey, route, 'previewAudio', 'Audio')}
              <span className='text-xs text-text-secondary'>Program</span>
              <span aria-label={`Program for ${sourceLabel(sourceKey)}`}>
                {route?.programVideo ? 'V' : '–'}
                {route?.programAudio ? 'A' : '–'}
                {route ? '' : ' (no route: as before)'}
              </span>
              {route && (route.programVideo || route.programAudio) ? (
                <Button
                  size='sm'
                  variant='ghost'
                  disabled={!canOperate || busy}
                  onClick={() => void send(`/${encodeURIComponent(sourceKey)}`, 'PATCH', { programVideo: false, programAudio: false })}
                >
                  Off Program
                </Button>
              ) : null}
              {toggle(sourceKey, route, 'audioFollowsVideo', 'AFV')}
              {sourceKey.startsWith('external:') ? (
                <label className='flex items-center gap-2 text-xs text-text-secondary'>
                  <span>Pan</span>
                  <input
                    type='range'
                    min={-1}
                    max={1}
                    step={0.05}
                    value={panOf(guestPan.pans, sourceKey)}
                    disabled={!canOperate}
                    aria-label={`Pan for ${sourceLabel(sourceKey)}`}
                    aria-valuetext={panText(panOf(guestPan.pans, sourceKey))}
                    onChange={(event) => void guestPan.setPan(sourceKey, Number(event.target.value))}
                  />
                </label>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
