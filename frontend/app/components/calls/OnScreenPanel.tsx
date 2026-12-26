import { Button } from '@gaulatti/bleecker';
import { programBrand, programWidgets } from '../../program/sceneLibrary';
import type { GuestOnAirApi } from './useGuestOnAir';

export interface OnScreenGuest {
  slot: number;
  name: string;
  connected: boolean;
}

type Cell = { left: number; top: number; width: number; height: number };

/**
 * What viewers see of a television show's guests, and the two actions that change it, in one place at the top of the
 * desk: a map of the live layout, and every guest in one row with Put on air and Feature. The cards below stay for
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
  const cells = layout(onSlots.length, featured === null ? null : onSlots.indexOf(featured));
  const largeShows = onSlots.length === 3 || onSlots.length === 5;
  if (!guests.length && !onSlots.length) return null;

  return (
    <section className='on-screen' aria-label='On screen'>
      <div className='on-screen-map' role='img' aria-label={onSlots.length ? `On screen: ${onSlots.map(nameOf).join(', ')}` : 'No guest on screen'}>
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
        </ul>
        {composed ? (
          <p className='on-screen-note'>These guests are on through “{composed.sceneName}”. Take another scene to change them.</p>
        ) : featured !== null && !largeShows ? (
          <p className='on-screen-note'>{nameOf(featured)} gets the large place when three or five are on. With {onSlots.length}, everyone is the same size.</p>
        ) : null}
      </div>
    </section>
  );
}
