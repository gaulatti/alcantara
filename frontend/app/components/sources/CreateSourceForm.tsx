import React, { useState } from 'react';
import { Button, Card, Field, Input, Select } from '@gaulatti/bleecker';
import { apiUrl } from '../../utils/apiBaseUrl';
import { createExternalSource, type NewPullSource } from '../../services/externalSources';

// The types the server can start. WHIP, RTMP and SRT join when it offers them.
const TYPES = [
  { value: 'hls', label: 'HLS playlist' },
  { value: 'mp4', label: 'MP4 file' },
];

async function fetchProgramIds(): Promise<string[]> {
  const response = await fetch(apiUrl('/program'));
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return ((await response.json()) as { programId: string }[]).map((program) => program.programId);
}

/** Registers an HLS or MP4 source for one or more programs. */
export function CreateSourceForm({
  currentProgramId,
  onCreated,
}: {
  currentProgramId: string;
  onCreated: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [programIds, setProgramIds] = useState<string[] | null>(null);
  const [programsFailed, setProgramsFailed] = useState(false);
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<NewPullSource['transport']>('hls');
  const [url, setUrl] = useState('');
  const [chosen, setChosen] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);

  const loadPrograms = async () => {
    setProgramsFailed(false);
    try {
      setProgramIds(await fetchProgramIds());
    } catch {
      setProgramsFailed(true);
    }
  };

  const show = () => {
    setOpen(true);
    setName('');
    setUrl('');
    setChosen([currentProgramId]);
    setError(null);
    setAdded(null);
    void loadPrograms();
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await createExternalSource({ name: name.trim(), transport, url: url.trim(), programIds: chosen });
      setAdded(`Added ${name.trim()} to ${chosen.join(', ')}.`);
      setOpen(false);
      onCreated();
    } catch (err: any) {
      setError(`Could not add the source: ${err.message}`);
    }
    setSaving(false);
  };

  if (!open) {
    return (
      <div className="flex items-center gap-3">
        <Button type="button" variant="secondary" size="sm" onClick={show}>
          Add source
        </Button>
        {added && (
          <p role="status" className="text-xs text-zinc-400">
            {added}
          </p>
        )}
      </div>
    );
  }

  const ready = name.trim() !== '' && url.trim() !== '' && chosen.length > 0 && !saving;

  return (
    <Card className="border border-zinc-800 bg-zinc-950 p-4">
      <form aria-label="Add source" onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Name">
          <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={120} />
        </Field>
        <Field label="Type">
          <Select value={transport} onChange={(value) => setTransport(value as NewPullSource['transport'])} options={TYPES} />
        </Field>
        <Field label="Address (public https)">
          <Input type="url" value={url} onChange={(event) => setUrl(event.target.value)} maxLength={2048} />
        </Field>
        <fieldset className="flex flex-col gap-1 text-sm text-zinc-200">
          <legend className="mb-1 text-xs text-zinc-400">Programs</legend>
          {programsFailed ? (
            <p role="alert" className="flex items-center gap-2 text-xs text-rose-200">
              The program list could not be loaded.
              <Button type="button" variant="secondary" size="sm" onClick={() => void loadPrograms()}>
                Retry programs
              </Button>
            </p>
          ) : programIds === null ? (
            <p role="status" className="text-xs text-zinc-400">
              Loading programs
            </p>
          ) : (
            programIds.map((id) => (
              <label key={id} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={chosen.includes(id)}
                  onChange={(event) =>
                    setChosen((prev) => (event.target.checked ? [...prev, id] : prev.filter((item) => item !== id)))
                  }
                />
                {id}
              </label>
            ))
          )}
        </fieldset>
        {error && (
          <p role="alert" className="text-xs text-rose-200">
            {error}
          </p>
        )}
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={!ready}>
            {saving ? 'Adding' : 'Add'}
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(false)}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}
