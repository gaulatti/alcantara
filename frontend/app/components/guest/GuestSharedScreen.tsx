import { tr } from './guestI18n';
import { useEffect, useRef } from 'react';
import type { RemoteTrack } from 'livekit-client';

/** A screen another caller shares: its picture, whose it is, and the track's id, which is how the studio names the share on air. */
export type SharedScreen = { identity: string; name: string; track: RemoteTrack; sid: string };

/** Whether viewers see a shared screen, in a colour and in words. */
export const ScreenAirBadge = ({ onAir }: { onAir: boolean }) => (
  <span
    data-testid='screen-air-badge'
    data-on-air={onAir}
    className={`shrink-0 rounded px-1.5 py-0.5 text-xs font-semibold ${onAir ? 'bg-red-600 text-white' : 'border border-white/30 bg-zinc-800 text-white/80'}`}
  >
    {tr(onAir ? 'On air' : 'Not on air')}
  </span>
);

const ScreenTile = ({ screen, onAir }: { screen: SharedScreen; onAir: boolean }) => {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    screen.track.attach(element);
    return () => {
      screen.track.detach(element);
    };
  }, [screen.track]);
  return (
    <figure data-testid='guest-shared-screen' className='relative mx-auto aspect-video max-h-[45vh] w-full overflow-hidden rounded-lg border border-white/15 bg-black [@media(max-height:500px)]:max-h-[35vh]'>
      {/* Picture only, and whole: a shared computer's sound reaches the call through the return, when the studio puts it on. */}
      <video ref={ref} autoPlay playsInline muted className='h-full w-full object-contain' />
      <figcaption className='absolute inset-x-1 bottom-1 flex items-center justify-between gap-2 rounded bg-zinc-950/70 px-1.5 py-0.5 text-xs'>
        <span className='min-w-0 truncate'>{tr('{name} is sharing their screen', { name: screen.name })}</span>
        <ScreenAirBadge onAir={onAir} />
      </figcaption>
    </figure>
  );
};

/**
 * What a caller shares of their computer, shown to everyone in the call as soon as it is shared, with a mark saying
 * whether viewers see it too. `onAirTrack` is the share the studio has on air, by its track.
 */
export const GuestSharedScreen = ({ screens, onAirTrack }: { screens: SharedScreen[]; onAirTrack: string | null }) =>
  screens.length === 0 ? null : (
    <div aria-label={tr('Shared screen')} className='mt-3 grid gap-2'>
      {screens.map((screen) => (
        <ScreenTile key={screen.sid} screen={screen} onAir={onAirTrack !== null && screen.sid === onAirTrack} />
      ))}
    </div>
  );
