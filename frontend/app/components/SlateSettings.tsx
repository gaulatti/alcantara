import { Button, Checkbox, Input, Modal } from '@gaulatti/bleecker';
import { useEffect, useState } from 'react';
import { fetchProgramSlate, saveProgramSlate, type ProgramSlate } from '../services/program';

const FIELDS: { key: 'title' | 'subtitle' | 'location' | 'timezone'; label: string; placeholder: string }[] = [
  { key: 'title', label: 'Title', placeholder: 'The show ID' },
  { key: 'subtitle', label: 'Subtitle', placeholder: 'MASTER CONTROL' },
  { key: 'location', label: 'Location', placeholder: 'None' },
  { key: 'timezone', label: 'Clock time zone', placeholder: 'America/New_York' },
];

/**
 * The program's no-source slate (owner, 2026-12-24): what Croccante sends, in bars with the program's ident, a
 * clock and tone, whenever the broadcast has no picture. Applied on the reconciler's next pass.
 */
export function SlateSettings({ programId }: { programId: string }) {
  const [open, setOpen] = useState(false);
  const [slate, setSlate] = useState<ProgramSlate | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError(null);
    fetchProgramSlate(programId)
      .then((value) => {
        if (!cancelled) setSlate(value);
      })
      .catch(() => {
        if (!cancelled) setError('The slate could not be loaded.');
      });
    return () => {
      cancelled = true;
    };
  }, [open, programId]);

  const save = async () => {
    if (!slate || saving) return;
    setSaving(true);
    setError(null);
    try {
      setSlate(await saveProgramSlate(programId, slate));
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The slate could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Button size='sm' variant='ghost' onClick={() => setOpen(true)} aria-label={`Slate for ${programId}`}>
        Edit off-air slate
      </Button>
      <Modal isOpen={open} onClose={() => setOpen(false)} title={`No-source slate: ${programId}`}>
        <div className='space-y-4'>
          <p className='text-sm text-text-secondary'>
            What Croccante shows in bars, with a clock, whenever the broadcast has no picture. Text appears in capitals; an empty
            field keeps the default shown.
          </p>
          {FIELDS.map((field) => (
            <div key={field.key}>
              <label htmlFor={`slate-${field.key}`} className='mb-2 block text-sm font-medium text-text-primary'>
                {field.label}
              </label>
              <Input
                id={`slate-${field.key}`}
                value={slate?.[field.key] ?? ''}
                placeholder={field.key === 'title' ? programId.toUpperCase() : field.placeholder}
                maxLength={32}
                disabled={!slate || saving}
                onChange={(event) => slate && setSlate({ ...slate, [field.key]: event.target.value })}
              />
            </div>
          ))}
          <div>
            <label htmlFor='slate-image' className='mb-2 block text-sm font-medium text-text-primary'>
              Standby image
            </label>
            <Input
              id='slate-image'
              value={slate?.image ?? ''}
              placeholder='https://… (a 16:9 still or looping video)'
              maxLength={500}
              disabled={!slate || saving}
              onChange={(event) => slate && setSlate({ ...slate, image: event.target.value })}
            />
            <p className='mt-1 text-xs text-text-secondary'>
              Shown to viewers, silent, whenever the program is switched on and has no picture. Empty: the bars and texts above.
            </p>
          </div>
          <label className='inline-flex cursor-pointer items-center gap-2 text-sm text-text-primary'>
            <Checkbox
              checked={slate?.tone ?? true}
              disabled={!slate || saving}
              onChange={() => slate && setSlate({ ...slate, tone: !slate.tone })}
              aria-label='Tone'
            />
            1 kHz tone at -20 dBFS
          </label>
          {error ? <p className='text-sm text-red-600'>{error}</p> : null}
          <div className='flex justify-end gap-2'>
            <Button variant='ghost' onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={() => void save()} disabled={!slate || saving}>Save</Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
