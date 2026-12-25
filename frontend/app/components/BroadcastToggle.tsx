import { Checkbox, StatePill } from '@gaulatti/bleecker';
import { useEffect, useState } from 'react';
import { fetchProgramBroadcast, saveProgramBroadcast } from '../services/program';
import { SlateSettings } from './SlateSettings';

/**
 * A program's opt-in to broadcasting (owner, 2026-12-24). On, while the program is on air, Alcántara renders it on
 * Alana and sends it through Croccante to Copacabana; off, the chain stops on the next pass.
 */
export function BroadcastToggle({ programId }: { programId: string }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchProgramBroadcast(programId)
      .then((value) => {
        if (!cancelled) setEnabled(value);
      })
      .catch(() => {
        if (!cancelled) setError('Broadcast setting could not be loaded.');
      });
    return () => {
      cancelled = true;
    };
  }, [programId]);

  const toggle = async () => {
    if (enabled === null || saving) return;
    setSaving(true);
    setError(null);
    try {
      setEnabled(await saveProgramBroadcast(programId, !enabled));
    } catch {
      setError('Broadcast setting could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className='mt-3 flex flex-wrap items-center gap-2 text-xs text-text-secondary'>
      <label className='inline-flex cursor-pointer items-center gap-2'>
        <Checkbox
          checked={enabled === true}
          disabled={enabled === null || saving}
          onChange={() => void toggle()}
          aria-label={`Broadcast ${programId}`}
        />
        <span className='font-medium text-text-primary'>Broadcast</span>
      </label>
      {enabled ? <StatePill tone='ok' label='On air chain' /> : null}
      <SlateSettings programId={programId} />
      <span>Renders on Alana and delivers through Croccante to Copacabana while the show is on air.</span>
      {error ? <span className='text-red-600'>{error}</span> : null}
    </div>
  );
}
