import { Button } from '@gaulatti/bleecker';
import { useState } from 'react';
import { extendedWidgets, programBrand, programWidgets } from '../../program/sceneLibrary';
import { ScreenPreview } from './ScreenPreview';
import type { GuestOnAirApi } from './useGuestOnAir';

export interface OnScreenGuest {
  slot: number;
  name: string;
  connected: boolean;
  /** What they share of their computer now: the share's track, and whether it comes with sound. */
  screen?: { track: string; hasSound: boolean } | null;
}

type Cell = { left: number; top: number; width: number; height: number };

/**
 * What viewers see of a television show's guests, and the two actions that change it, in one place at the top of the
 * desk: a map of the live layout, and every guest in one row with Put on air and Feature. A guest's shared screen is a
 * row of its own: nobody but the desk sees it until it is put on air. The cards below stay for
 * each guest's own call. The map is drawn from the brand package's own layout, so it cannot disagree with Program.
 */
export function OnScreenPanel({ programId, guests, air, canOperate }: { programId: string; guests: OnScreenGuest[]; air: GuestOnAirApi; canOperate: boolean }) {
  const brand = programBrand(programId);
  // Only Giorgia has a featured layout, and only a backend that answers `featured` can set it.
  const canFeature = brand === 'modoitaliano' && air.featured !== undefined;
  const onSlots = air.guests.map((guest) => guest.slot);
  const composed = air.guests.find((guest) => !guest.builtIn);
  const nameOf = (slot: number) => guests.find((guest) => guest.slot === slot)?.name ?? `Slot ${slot}`;
  // Brokaw's layout takes the count alone and ignores the second value.
  const layout = programWidgets(brand).guestCells as (count: number, featured?: number | null) => Cell[];
  const featured = air.featured ?? null;
  const [previewing, setPreviewing] = useState<string | null>(null);
  const sharing = canFeature && air.screen !== undefined ? guests.filter((guest) => guest.screen) : [];
  // A share that ended is still stored until the next change, but viewers no longer see it.
  const screenOn = sharing.find((guest) => guest.slot === air.screen?.slot && guest.screen?.track === air.screen.track) ?? null;
  const withScreen = screenOn ? extendedWidgets.screenCells(onSlots.length) : null;
  const cells: Cell[] = withScreen?.guests ?? layout(onSlots.length, featured === null ? null : onSlots.indexOf(featured));
  const largeShows = !screenOn && (onSlots.length === 3 || onSlots.length === 5);
  if (!guests.length && !onSlots.length) return null;

  return (
    <section className='on-screen' aria-label='On screen'>
      <div className='on-screen-map' role='img' aria-label={onSlots.length ? `On screen: ${[...(screenOn ? [`${screenOn.name}’s screen`] : []), ...onSlots.map(nameOf)].join(', ')}` : 'No guest on screen'}>
        {withScreen ? (
          <span className='on-screen-cell' data-screen='true' style={{ left: 0, top: 0, width: `${withScreen.screen.width}%`, height: '100%' }}>
            <span>{screenOn!.name}’s screen</span>
          </span>
        ) : null}
        {onSlots.length ? (
          onSlots.map((slot, index) => {
            const { left, top, width, height } = cells[index];
            return (
              <span key={slot} className='on-screen-cell' data-featured={largeShows && slot === featured} style={{ left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` }}>
                <span>{nameOf(slot)}</span>
              </span>
            );
          })
        ) : (
          <span className='on-screen-empty'>No guest on screen</span>
        )}
      </div>
      <div className='on-screen-side'>
        <h2 className='text-sm font-semibold'>On screen · {onSlots.length}</h2>
        <ul className='on-screen-guests'>
          {guests.map(({ slot, name, connected }) => {
            const shown = air.guests.find((guest) => guest.slot === slot);
            const error = air.errors.get(slot);
            return (
              <li key={slot} aria-label={name}>
                <span className='on-screen-name' title={name}>
                  {name}
                </span>
                <Button
                  size='xs'
                  variant={shown ? 'destructive' : 'primary'}
                  disabled={!canOperate || air.pending !== null || (shown ? !shown.builtIn : !connected)}
                  onClick={() => void air.set(slot, !shown)}
                >
                  {shown ? 'Take off air' : 'Put on air'}
                </Button>
                {canFeature ? (
                  <Button
                    size='xs'
                    variant={slot === featured ? 'primary' : 'secondary'}
                    aria-pressed={slot === featured}
                    disabled={!canOperate || air.pending !== null || !shown?.builtIn}
                    title='Give this guest the large place when three or five are on'
                    onClick={() => void air.feature(slot, slot !== featured)}
                  >
                    {slot === featured ? 'Featured' : 'Feature'}
                  </Button>
                ) : null}
                {error ? (
                  <p role='alert' className='on-screen-error'>
                    {error}
                  </p>
                ) : null}
              </li>
            );
          })}
          {sharing.map(({ slot, name, screen }) => {
            const label = `${name}’s screen`;
            const shown = screenOn?.slot === slot;
            const open = previewing === screen!.track;
            return (
              <li key={`screen-${slot}`} aria-label={label}>
                <span className='on-screen-name' title={label}>
                  {label}
                </span>
                <Button size='xs' variant='secondary' aria-expanded={open} onClick={() => setPreviewing(open ? null : screen!.track)}>
                  {open ? 'Close preview' : 'Preview'}
                </Button>
                <Button
                  size='xs'
                  variant={shown ? 'destructive' : 'primary'}
                  disabled={!canOperate || air.pending !== null || Boolean(composed)}
                  onClick={() => void air.setScreen(slot, !shown)}
                >
                  {shown ? 'Take off air' : 'Put on air'}
                </Button>
                {shown && screen!.hasSound ? (
                  <Button
                    size='xs'
                    variant={air.screen!.sound ? 'primary' : 'secondary'}
                    aria-pressed={air.screen!.sound}
                    disabled={!canOperate || air.pending !== null}
                    title='Whether viewers and the other guests hear what this computer plays'
                    onClick={() => void air.setScreen(slot, true, !air.screen!.sound)}
                  >
                    {air.screen!.sound ? 'Sound on' : 'Sound off'}
                  </Button>
                ) : null}
                {open ? <ScreenPreview programId={programId} track={screen!.track} name={label} /> : null}
              </li>
            );
          })}
        </ul>
        {composed ? (
          <p className='on-screen-note'>These guests are on through “{composed.sceneName}”. Take another scene to change them.</p>
        ) : featured !== null && screenOn ? (
          <p className='on-screen-note'>{nameOf(featured)} gets the large place back when the shared screen comes off.</p>
        ) : featured !== null && !largeShows ? (
          <p className='on-screen-note'>{nameOf(featured)} gets the large place when three or five are on. With {onSlots.length}, everyone is the same size.</p>
        ) : null}
      </div>
    </section>
  );
}
