import { Checkbox } from '@gaulatti/bleecker';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { fetchStreamTargets, reconnectStreamTarget, saveStreamTarget, type StreamTarget } from '../services/program';

/**
 * Where else a program streams to (YouTube, Twitch, Kick, Facebook, TikTok, custom): one switch per saved destination.
 * On, Croccante relays the program's feed there while it broadcasts. Keys are set once, under Broadcasts.
 */
export function StreamTargets({ programId }: { programId: string }) {
  const [targets, setTargets] = useState<StreamTarget[] | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchStreamTargets(programId)
      .then((value) => {
        if (!cancelled) setTargets(value);
      })
      .catch(() => {
        if (!cancelled) setError('Destinations could not be loaded.');
      });
    return () => {
      cancelled = true;
    };
  }, [programId]);

  const toggle = async (target: StreamTarget) => {
    if (saving) return;
    setSaving(target.id);
    setError(null);
    try {
      setTargets(await saveStreamTarget(programId, target.id, !target.enabled));
    } catch {
      setError(`${target.displayName} could not be saved.`);
    } finally {
      setSaving(null);
    }
  };

  const reconnect = async (target: StreamTarget) => {
    if (saving) return;
    setSaving(target.id);
    setError(null);
    try {
      setTargets(await reconnectStreamTarget(programId, target.id));
    } catch {
      setError(`${target.displayName} could not be reconnected.`);
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className='mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-secondary'>
      <span className='font-medium text-text-primary'>Also stream to</span>
      {targets?.map((target) => (
        <span key={target.id} className='inline-flex items-center gap-2'>
          <label className='inline-flex cursor-pointer items-center gap-2'>
            <Checkbox
              checked={target.enabled}
              disabled={saving !== null}
              onChange={() => void toggle(target)}
              aria-label={`Stream ${programId} to ${target.displayName}`}
            />
            <span>{target.displayName}</span>
          </label>
          {target.enabled ? (
            <button
              type='button'
              className='underline disabled:opacity-50'
              disabled={saving !== null}
              onClick={() => void reconnect(target)}
              title={`Close and reopen the connection to ${target.displayName}. Nothing else is interrupted.`}
            >
              Reconnect
            </button>
          ) : null}
        </span>
      ))}
      {targets?.length === 0 ? <span>No destinations saved yet.</span> : null}
      <Link to='/broadcasts' className='underline'>
        Add or change keys
      </Link>
      {error ? <span className='text-red-600'>{error}</span> : null}
    </div>
  );
}
