import { useCallback, useEffect, useState } from 'react';
import { authFetch } from '../../services/api';
import { isPan, type ProgramPans } from '../../models/pan';
import type { SourceKey } from '../../models/routes';

// The per-guest pan store (gaulatti/alcantara#902). A source with no row is centred. Saving sends one source's pan and
// keeps the server's answer; a refused value shows its error and leaves the stored pan as it was.

export interface GuestPanApi {
  pans: ReadonlyMap<SourceKey, number>;
  error: string | null;
  setPan(sourceKey: SourceKey, pan: number): Promise<void>;
}

export function useGuestPan(programId: string): GuestPanApi {
  const [pans, setPans] = useState<ReadonlyMap<SourceKey, number>>(new Map());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    authFetch(`/program/${encodeURIComponent(programId)}/pan`)
      .then(async (response) => {
        if (!response.ok) throw new Error('Guest pan could not be read.');
        return (await response.json()) as ProgramPans;
      })
      .then((body) => {
        if (cancelled) return;
        setPans(new Map(body.pans.map((row) => [row.sourceKey, row.pan])));
        setError(null);
      })
      .catch((failure: unknown) => {
        if (!cancelled) setError(failure instanceof Error ? failure.message : 'Guest pan could not be read.');
      });
    return () => {
      cancelled = true;
    };
  }, [programId]);

  const setPan = useCallback(
    async (sourceKey: SourceKey, pan: number) => {
      if (!isPan(pan)) {
        setError('Pan must be from -1 (left) to 1 (right).');
        return;
      }
      try {
        const response = await authFetch(`/program/${encodeURIComponent(programId)}/pan/${encodeURIComponent(sourceKey)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pan }),
        });
        if (!response.ok) throw new Error('Pan was not saved.');
        const saved = (await response.json()) as { pan: number };
        setPans((current) => new Map(current).set(sourceKey, saved.pan));
        setError(null);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : 'Pan was not saved.');
      }
    },
    [programId],
  );

  return { pans, error, setPan };
}
