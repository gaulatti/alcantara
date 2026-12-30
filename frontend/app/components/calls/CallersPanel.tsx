import { Button } from '@gaulatti/bleecker';
import { Mic, MicOff, Pencil } from 'lucide-react';
import { useRef, useState } from 'react';
import '../CallerDesk.css';
import { GUEST_NAME_MAX, callerMuted, cueLive, useConnectedCallers, type Caller } from './guestCalls';

const MUTE_HINT = 'Off the broadcast only. Callers still hear each other.';
import { useGuestOnAir } from './useGuestOnAir';
import { ScreenRow } from './ScreenRow';
import { programBrand } from '../../program/sceneLibrary';

/**
 * A caller's name with its rename control: the pencil turns the name into a field. Enter or leaving the field saves,
 * Escape cancels; an empty or unchanged name does nothing.
 */
function CallerName({ name, canOperate, onRename }: { name: string; canOperate: boolean; onRename: (name: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  // Removing the field can make the browser report it as left: after Escape that must not save.
  const cancelled = useRef(false);
  if (draft === null)
    return (
      <>
        <span className='on-screen-name' title={name}>
          {name}
        </span>
        <Button size='xs' variant='ghost' aria-label={`Rename ${name}`} title={`Rename ${name}`} disabled={!canOperate} onClick={() => {
            cancelled.current = false;
            setDraft(name);
          }}
        >
          <Pencil size={13} />
        </Button>
      </>
    );
  const save = () => {
    if (cancelled.current) return;
    cancelled.current = true;
    setDraft(null);
    onRename(draft);
  };
  return (
    <input
      className='on-screen-name rounded border border-sand/40 bg-transparent px-1 py-0.5'
      aria-label={`New name for ${name}`}
      value={draft}
      maxLength={GUEST_NAME_MAX}
      autoFocus
      onFocus={(event) => event.target.select()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={save}
      onKeyDown={(event) => {
        if (event.key === 'Enter') save();
        // Leaving the field would save: the draft is dropped first, so nothing is sent.
        if (event.key === 'Escape') {
          cancelled.current = true;
          setDraft(null);
        }
      }}
    />
  );
}

/**
 * The callers who are admitted and connected, on the TV control page's Director tab: put each on air or take them
 * off, and mute one or all of them on the broadcast only: their Program audio goes off, and they keep hearing each other. Nothing is drawn while no caller is in the call. The Guest calls page
 * keeps everything else (admitting, cues, talkback).
 */
export function CallersPanel({ programId, canOperate }: { programId: string; canOperate: boolean }) {
  const { callers, waiting, admit, busy, error, setMuted, rename } = useConnectedCallers(programId);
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
  // A shared screen goes on air where the Guest calls page puts it: ModoItaliano's scenes, on a backend that can.
  const sharing = programBrand(programId) === 'modoitaliano' && air.screen !== undefined ? callers.filter((caller) => caller.screen) : [];
  // A composed scene carries its guests itself: the screen is not changed from here while one is on.
  const composed = air.guests.some((guest) => !guest.builtIn);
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
              <CallerName name={name} canOperate={canOperate} onRename={(next) => void rename(caller, next)} />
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
        {sharing.map((caller) => (
          <ScreenRow
            key={`screen-${caller.slot}-${caller.screen!.track}`}
            programId={programId}
            name={caller.name}
            screen={caller.screen!}
            // A share that ended is still stored until the next change: only the share being made now counts.
            shown={air.screen?.slot === caller.slot && air.screen.track === caller.screen!.track}
            sound={air.screen?.sound === true}
            disabled={!canOperate || air.pending !== null || composed}
            onToggle={(onAir) => void air.setScreen(caller.slot, onAir)}
            onSound={(sound) => void air.setScreen(caller.slot, true, sound)}
          />
        ))}
      </ul>
    </section>
  );
}
