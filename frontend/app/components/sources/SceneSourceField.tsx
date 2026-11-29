import { useCallback, useEffect, useState } from 'react';
import { Button, Select } from '@gaulatti/bleecker';
import { fetchExternalSources, type ExternalSource } from '../../services/externalSources';

/**
 * Whether a layout shows an external source: required when it is a video stream alone (the server refuses the
 * scene without one), optional beside other components, and null when it has no video stream.
 */
export function sourceNeed(componentType: string | undefined): 'required' | 'optional' | null {
  if (componentType === 'video-stream') return 'required';
  const parts = (componentType ?? '').split(',').map((part) => part.trim());
  return parts.includes('video-stream') ? 'optional' : null;
}

/** The managed source a video-stream scene shows. */
export function SceneSourceField({
  required,
  value,
  onChange,
}: {
  required: boolean;
  value: string;
  onChange: (sourceId: string) => void;
}) {
  const [sources, setSources] = useState<ExternalSource[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setSources((await fetchExternalSources()).filter((source) => !source.revokedAt));
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const options = (sources ?? []).map((source) => ({ value: source.id, label: `${source.name} (${source.transport})` }));

  return (
    <div>
      <label className='mb-2 block text-sm font-medium text-text-primary dark:text-text-primary'>External source</label>
      {failed ? (
        <p role='alert' className='flex items-center gap-2 text-sm text-terracotta'>
          The sources could not be loaded.
          <Button type='button' variant='secondary' size='sm' onClick={() => void load()}>
            Retry sources
          </Button>
        </p>
      ) : sources === null ? (
        <p role='status' className='text-sm text-text-secondary'>
          Loading sources
        </p>
      ) : required && options.length === 0 ? (
        <p className='text-sm text-text-secondary'>
          There is no source yet. Add one on <a className='underline' href='/sources'>External sources</a> first.
        </p>
      ) : (
        <Select
          aria-label='External source'
          value={value}
          onChange={onChange}
          placeholder='Choose a source'
          options={required ? options : [{ value: '', label: "None (play the scene's URL)" }, ...options]}
        />
      )}
    </div>
  );
}
