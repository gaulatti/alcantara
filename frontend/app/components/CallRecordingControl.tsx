import { Button } from '@gaulatti/bleecker';
import { useCallback, useEffect, useRef, useState } from 'react';
import { authFetch } from '../services/api';

/** How often the recording is asked after. */
export const CALL_RECORDING_REFRESH_MS = 5_000;

type Recording = {
  active: boolean;
  files: Array<{ participantIdentity: string; source: string; status: string }>;
};

const SOURCE_WORDS = (count: number) => (count === 1 ? '1 source' : `${count} sources`);

/**
 * Starts and stops recording a show's call sources (gaulatti/alcantara#897). It shows only what the API says, and
 * nothing at all until the API answers: a backend without recording has no route for it.
 */
export function CallRecordingControl({ programId, canOperate, className = '' }: { programId: string; canOperate: boolean; className?: string }) {
  const [read, setRead] = useState<{ programId: string; recording: Recording | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Answers are applied in the order they were asked, so a slow read never undoes what Start or Stop returned.
  const asked = useRef(0);
  const applied = useRef(0);
  const path = `/webrtc/rooms/${encodeURIComponent(programId)}/recording`;

  const apply = useCallback(
    async (request: number, response: Response) => {
      const body = (await response.json()) as { recording: Recording | null };
      if (request < applied.current) return;
      applied.current = request;
      setRead({ programId, recording: body.recording });
    },
    [programId]
  );

  useEffect(() => {
    const load = async () => {
      const request = ++asked.current;
      try {
        const response = await authFetch(path);
        if (response.ok) await apply(request, response);
      } catch {
        // Unknown: the last answer stays.
      }
    };
    setError('');
    void load();
    const timer = window.setInterval(() => void load(), CALL_RECORDING_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [path, apply]);

  // Another show's answer is never shown for this one.
  if (read?.programId !== programId) return null;
  const active = Boolean(read.recording?.active);
  const writing = read.recording?.files.filter((file) => file.status === 'recording').length ?? 0;

  const send = async (action: 'start' | 'stop') => {
    setBusy(true);
    setError('');
    const request = ++asked.current;
    const failed = action === 'start' ? 'Recording did not start.' : 'Recording did not stop.';
    try {
      const response = await authFetch(`${path}/${action}`, { method: 'POST' });
      if (response.ok) await apply(request, response);
      else setError(response.status === 503 ? `${failed} The recording service is not answering.` : failed);
    } catch {
      setError(failed);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label='Call recording' className={`flex flex-wrap items-center gap-3 ${className}`}>
      <Button variant={active ? 'destructive' : 'secondary'} size='sm' loading={busy} disabled={!canOperate} onClick={() => void send(active ? 'stop' : 'start')}>
        {active ? 'Stop recording' : 'Record sources'}
      </Button>
      <p role='status' className='text-sm text-text-primary'>
        {!active ? 'Not recording.' : writing ? `Recording ${SOURCE_WORDS(writing)}.` : 'Recording is on. Nothing is being written: no source is being recorded yet.'}
      </p>
      {error ? (
        <p role='alert' className='text-sm text-terracotta'>
          {error}
        </p>
      ) : null}
    </section>
  );
}
