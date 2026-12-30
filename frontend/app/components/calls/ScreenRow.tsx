import { Button } from '@gaulatti/bleecker';
import { useState } from 'react';
import { ScreenPreview } from './ScreenPreview';

/** What a guest is sharing of their computer now: the share's track, and whether it comes with sound. */
export type SharedScreenTrack = { track: string; hasSound: boolean };

/**
 * One guest's shared screen on a desk (the Guest calls page's On screen panel, the Director's Callers panel): a mark
 * saying whether viewers see it, a preview, and Put on air / Take off air. Everyone in the call sees the share as soon
 * as it is shared; viewers see it only once it is put on air here.
 */
export function ScreenRow({
  programId,
  name,
  screen,
  shown,
  sound,
  disabled,
  onToggle,
  onSound
}: {
  programId: string;
  /** Whose screen it is. */
  name: string;
  screen: SharedScreenTrack;
  /** This share is on air now. */
  shown: boolean;
  /** Whether its sound is on air with it. */
  sound: boolean;
  /** No change can be sent now: no permission, a click in flight, or a composed scene carrying the guests. */
  disabled: boolean;
  onToggle: (onAir: boolean) => void;
  onSound: (sound: boolean) => void;
}) {
  const label = `${name}’s screen`;
  // A new share is a new row (keyed by its track), so a preview never carries over to it.
  const [open, setOpen] = useState(false);
  return (
    <li aria-label={label}>
      <span className='on-screen-name' title={label}>
        {label}
      </span>
      <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${shown ? 'bg-red-600 text-white' : 'border border-sand/40 text-text-secondary'}`} data-on-air={shown}>
        {shown ? 'On air' : 'Not on air'}
      </span>
      <Button size='xs' variant='secondary' aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Close preview' : 'Preview'}
      </Button>
      <Button size='xs' variant={shown ? 'destructive' : 'primary'} disabled={disabled} onClick={() => onToggle(!shown)}>
        {shown ? 'Take off air' : 'Put on air'}
      </Button>
      {shown && screen.hasSound ? (
        <Button size='xs' variant={sound ? 'primary' : 'secondary'} aria-pressed={sound} disabled={disabled} title='Whether viewers and the other guests hear what this computer plays' onClick={() => onSound(!sound)}>
          {sound ? 'Sound on' : 'Sound off'}
        </Button>
      ) : null}
      {open ? <ScreenPreview programId={programId} track={screen.track} name={label} /> : null}
    </li>
  );
}
