import { Checkbox, Select, StatePill } from '@gaulatti/bleecker';
import { useEffect, useState } from 'react';
import { fetchRecipes, type Recipe } from '../services/recipes';
import { fetchSimulcast, saveSimulcast, type SimulcastConfig } from '../services/simulcast';

/**
 * Attaches a television program to a radio (owner, 2026-12-24). On, the radio commands: the program plays the radio's
 * audio, and each song the radio plays shows the recipe's bumper and then its slideshow until the song is over.
 */
export function SimulcastSettings({ programId, radios }: { programId: string; radios: string[] }) {
  const [config, setConfig] = useState<SimulcastConfig | null>(null);
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([fetchSimulcast(programId), fetchRecipes(programId)])
      .then(([stored, list]) => {
        if (cancelled) return;
        setConfig(stored);
        setRecipes((list ?? []).filter((recipe) => recipe.slideshowSceneId !== null));
      })
      .catch(() => {
        if (!cancelled) setError('Simulcast setting could not be loaded.');
      });
    return () => {
      cancelled = true;
    };
  }, [programId]);

  if (radios.length === 0) return null;
  const radio = config?.radioProgramId ?? radios[0];
  const recipe = config?.recipeId ?? null;

  const save = async (change: Partial<SimulcastConfig>) => {
    if (!config || saving) return;
    setSaving(true);
    setError(null);
    try {
      setConfig(await saveSimulcast(programId, { ...config, radioProgramId: radio, ...change }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Simulcast setting could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className='mt-3 flex flex-wrap items-center gap-2 text-xs text-text-secondary'>
      <label className='inline-flex cursor-pointer items-center gap-2'>
        <Checkbox
          checked={config?.enabled === true}
          disabled={!config || saving || (!config.enabled && recipe === null)}
          onChange={() => void save({ enabled: !config?.enabled })}
          aria-label={`Simulcast ${programId}`}
        />
        <span className='font-medium text-text-primary'>Simulcast</span>
      </label>
      {config?.enabled ? <StatePill tone='ok' label={`Commanded by ${radio}`} /> : null}
      <label className='inline-flex items-center gap-2'>
        <span>Follows radio</span>
        <Select
          aria-label={`Radio for ${programId}`}
          value={radio}
          disabled={!config || saving || config.enabled}
          onChange={(next) => void save({ radioProgramId: next })}
          options={radios.map((id) => ({ value: id, label: id }))}
        />
      </label>
      <label className='inline-flex items-center gap-2'>
        <span>Each song shows</span>
        <Select
          aria-label={`Song recipe for ${programId}`}
          value={recipe === null ? '' : String(recipe)}
          disabled={!config || saving || config.enabled}
          onChange={(next) => void save({ recipeId: next ? Number(next) : null })}
          options={[{ value: '', label: 'Choose a song recipe' }, ...recipes.map((entry) => ({ value: String(entry.id), label: entry.name }))]}
        />
      </label>
      <span className='basis-full'>
        {config?.enabled
          ? 'The radio decides what plays and what shows. Turn simulcast off to change the radio or the recipe.'
          : recipe === null
            ? 'Choose a song recipe to turn simulcast on. The radio then decides what plays and what shows: its audio, and each song\'s bumper and slideshow.'
            : 'The radio decides what plays and what shows: its audio, and each song\'s bumper and slideshow.'}
      </span>
      {error ? <span className='text-red-600'>{error}</span> : null}
    </div>
  );
}
