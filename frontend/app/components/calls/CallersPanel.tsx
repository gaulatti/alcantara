import { Button } from '@gaulatti/bleecker';
import { Mic, MicOff } from 'lucide-react';
import '../CallerDesk.css';
import { callerMuted, cueLive, useConnectedCallers, type Caller } from './guestCalls';

const MUTE_HINT = 'Off the broadcast only. Callers still hear each other.';
import { useGuestOnAir } from './useGuestOnAir';

/**
 * The callers who are admitted and connected, on the TV control page's Director tab: put each on air or take them
 * off, and mute one or all of them on the broadcast only: their Program audio goes off, and they keep hearing each other. Nothing is drawn while no caller is in the call. The Guest calls page
 * keeps everything else (admitting, cues, talkback).
 */
export function CallersPanel({ programId, canOperate }: { programId: string; canOperate: boolean }) {
  const { callers, waiting, admit, busy, error, setMuted } = useConnectedCallers(programId);
  const air = useGuestOnAir(programId, callers.length > 0);
  const waitingRows = waiting.length ? (
    <ul className='on-screen-guests' aria-label='Waiting to join'>
      {waiting.map((caller) => (
        <li key={caller.slot} aria-label={caller.name}>
          <span className='on-screen-name' title={caller.name}>
            {caller.name}
          </span>
          <span className='text-xs text-amber-300'>waiting</span>
          <Button size='xs' variant='primary' disabled={!canOperate} onClick={() => void admit(caller)}>
            Admit
          </Button>
        </li>
      ))}
    </ul>
  ) : null;
  // Always there, so the operator knows where callers show up; nobody has to leave this page to let them in.
  if (!callers.length)
    return (
      <section className='mt-3 border-t border-sand/30 pt-3 text-sm' aria-label='Callers'>
        <span className='font-semibold'>Callers · 0</span>
        {waiting.length ? null : <span className='ml-3 text-text-secondary'>Nobody is connected. They appear here as soon as they open their link.</span>}
        {error ? (
          <p role='alert' className='on-screen-error'>
            {error}
          </p>
        ) : null}
        {waitingRows}
      </section>
    );
  const allMuted = callers.every(callerMuted);
  const onAir = (slot: number) => air.guests.find((guest) => guest.slot === slot);
  const allOn = callers.every((caller) => onAir(caller.slot));
  // On air means seen and heard: the picture goes to Program, and the live cue opens the caller's sound to it.
  const setOne = async (caller: Caller, on: boolean) => {
    await air.set(caller.slot, on);
    if (on) await cueLive(programId, caller.identity);
  };
  // Callers leave Program when another scene is taken, so bringing them all back is one click. One at a time: each
  // answer is the layout the next one joins. A composed scene's guests are not taken off from here.
  const setAll = async (on: boolean) => {
    const targets = callers.filter((caller) => (on ? !onAir(caller.slot) : onAir(caller.slot)?.builtIn));
    for (const caller of targets) await setOne(caller, on);
  };

  return (
    <section className='mt-3 border-t border-sand/30 pt-3' aria-label='Callers'>
      <div className='flex items-center gap-3'>
        <h2 className='text-sm font-semibold'>Callers · {callers.length}</h2>
        <Button size='xs' variant={allMuted ? 'destructive' : 'secondary'} disabled={!canOperate || busy} title={MUTE_HINT} onClick={() => void setMuted(callers, !allMuted)}>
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
      {waitingRows}
      <ul className='on-screen-guests'>
        {callers.map((caller) => {
          const { slot, name } = caller;
          const muted = callerMuted(caller);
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
                onClick={() => void setOne(caller, !shown)}
              >
                {shown ? 'Take off air' : 'Put on air'}
              </Button>
              <Button size='xs' variant={muted ? 'destructive' : 'secondary'} aria-pressed={muted} disabled={!canOperate || busy} title={MUTE_HINT} onClick={() => void setMuted([caller], !muted)}>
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
