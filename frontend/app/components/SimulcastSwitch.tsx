import { useCallback, useEffect, useState } from 'react';
import { Radio } from 'lucide-react';
import { fetchSimulcast, saveSimulcast, type SimulcastConfig } from '../services/simulcast';
const t = (text: string, values: Record<string, string> = {}) => text.replace(/\{(\w+)\}/g, (place, key: string) => values[key] ?? place);

/**
 * One switch in the top bar for a television show that can follow a radio: it says whether the simulcast is on and
 * turns it off or on with a click. It appears only once a radio and a song recipe have been chosen for the show (on
 * the Shows page), so turning it on never needs anything else.
 */
export function SimulcastSwitch({ programId }: { programId: string }) {
  const [config, setConfig] = useState<SimulcastConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setConfig(await fetchSimulcast(programId));
    } catch {
      // A show with no simulcast, or one that cannot be read, shows no switch.
      setConfig(null);
    }
  }, [programId]);

  useEffect(() => {
    setConfig(null);
    setError('');
    void load();
    const timer = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(timer);
  }, [load]);

  if (!config || !config.radioProgramId || config.recipeId === null) return null;
  const on = config.enabled;
  const toggle = async () => {
    setSaving(true);
    setError('');
    try {
      setConfig(await saveSimulcast(programId, { ...config, enabled: !on }));
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : 'The simulcast could not be changed.');
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
    {error ? (
      // The reason is on screen, not only in a tooltip: a red switch with no words says nothing.
      <span role='alert' className='max-w-xs text-xs text-red-500'>
        {t(error)}
      </span>
    ) : null}
    <button
      type='button'
      aria-pressed={on}
      disabled={saving}
      onClick={() => void toggle()}
      title={
        error
          ? t(error)
          : on
            ? t('Following {radio}. Click to stop following and run this show yourself.', { radio: config.radioProgramId })
            : t('Click to follow {radio} again.', { radio: config.radioProgramId })
      }
      className={`inline-flex items-center gap-2 rounded-[var(--radius-ui)] border px-3 py-1.5 text-sm font-semibold disabled:opacity-60 ${
        error
          ? 'border-red-500/60 bg-red-500/10 text-red-500'
          : on
            ? 'border-accent-yellow/60 bg-accent-yellow/15 text-accent-yellow'
            : 'border-border-subtle text-text-secondary'
      }`}
    >
      <Radio size={15} strokeWidth={1.8} />
      {on ? t('Simulcast on') : t('Simulcast off')}
    </button>
    </>
  );
}
