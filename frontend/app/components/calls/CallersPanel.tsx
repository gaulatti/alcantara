import { Button } from '@gaulatti/bleecker';
import { Mic, MicOff } from 'lucide-react';
import '../CallerDesk.css';
import { useConnectedCallers } from './guestCalls';
import { useGuestOnAir } from './useGuestOnAir';

/**
 * The callers who are admitted and connected, on the TV control page's Director tab: put each on air or take them
 * off, and mute one or all of them on Program. Nothing is drawn while no caller is in the call. The Guest calls page
 * keeps everything else (admitting, cues, talkback).
 */
export function CallersPanel({ programId, canOperate }: { programId: string; canOperate: boolean }) {
  const { callers, busy, error, setMuted } = useConnectedCallers(programId);
  const air = useGuestOnAir(programId, callers.length > 0);
  if (!callers.length) return null;
  const allMuted = callers.every((caller) => caller.invitation.sourceMuted);
  const onAir = (slot: number) => air.guests.find((guest) => guest.slot === slot);
  const allOn = callers.every((caller) => onAir(caller.slot));
  // Callers leave Program when another scene is taken, so bringing them all back is one click. One at a time: each
  // answer is the layout the next one joins. A composed scene's guests are not taken off from here.
  const setAll = async (on: boolean) => {
    const slots = callers.filter((caller) => (on ? !onAir(caller.slot) : onAir(caller.slot)?.builtIn)).map((caller) => caller.slot);
    for (const slot of slots) await air.set(slot, on);
  };

  return (
    <section className='mt-3 border-t border-sand/30 pt-3' aria-label='Callers'>
      <div className='flex items-center gap-3'>
        <h2 className='text-sm font-semibold'>Callers · {callers.length}</h2>
        <Button size='xs' variant={allMuted ? 'destructive' : 'secondary'} disabled={!canOperate || busy} onClick={() => void setMuted(callers, !allMuted)}>
          {allMuted ? 'Unmute all' : 'Mute all'}
        </Button>
        <Button size='xs' variant={allOn ? 'destructive' : 'primary'} disabled={!canOperate || air.pending !== null} onClick={() => void setAll(!allOn)}>
          {allOn ? 'All off air' : 'All on air'}
        </Button>
        {error ? (
          <p role='alert' className='on-screen-error'>
            {error}
          </p>
        ) : null}
      </div>
      <ul className='on-screen-guests'>
        {callers.map((caller) => {
          const { slot, name } = caller;
          const muted = caller.invitation.sourceMuted;
          const shown = onAir(slot);
          const refused = air.errors.get(slot);
          return (
            <li key={slot} aria-label={name}>
              <span className='on-screen-name' title={name}>
                {name}
              </span>
              <Button
                size='xs'
                variant={shown ? 'destructive' : 'primary'}
                // A composed scene carries its guests itself: they come off when another scene is taken.
                disabled={!canOperate || air.pending !== null || (shown ? !shown.builtIn : false)}
                title={shown && !shown.builtIn ? `On air through “${shown.sceneName}”. Take another scene to change it.` : undefined}
                onClick={() => void air.set(slot, !shown)}
              >
                {shown ? 'Take off air' : 'Put on air'}
              </Button>
              <Button size='xs' variant={muted ? 'destructive' : 'secondary'} aria-pressed={muted} disabled={!canOperate || busy} onClick={() => void setMuted([caller], !muted)}>
                {muted ? <MicOff size={13} /> : <Mic size={13} />}
                {muted ? 'Unmute' : 'Mute'}
              </Button>
              {refused ? (
                <p role='alert' className='on-screen-error'>
                  {refused}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
