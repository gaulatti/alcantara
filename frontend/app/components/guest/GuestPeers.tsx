import { tr } from './guestI18n';
import { useEffect, useRef } from 'react';
import type { RemoteTrack } from 'livekit-client';
import { GuestLevelMeter } from './GuestLevelMeter';

export type GuestPeer = { identity: string; name: string; track: RemoteTrack; muted?: boolean };

const PeerTile = ({ peer, level }: { peer: GuestPeer; level: (identity: string) => number }) => {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    peer.track.attach(element);
    return () => {
      peer.track.detach(element);
    };
  }, [peer.track]);
  return (
    <figure data-testid='guest-peer' className='relative aspect-video overflow-hidden rounded-lg border border-white/15 bg-black'>
      {/* Picture only: the other guests are heard through the mix-minus return, never twice. */}
      <video ref={ref} autoPlay playsInline muted className='h-full w-full object-cover' />
      <figcaption className='absolute inset-x-1 bottom-1 flex items-center justify-between gap-2 rounded bg-zinc-950/70 px-1.5 py-0.5 text-xs'>
        <span className='min-w-0 truncate'>{peer.name}</span>
        {/* Who is talking and how loud, as the room reports it: this page does not receive the other guests' sound. */}
        <GuestLevelMeter read={() => level(peer.identity)} muted={peer.muted === true} label={tr('{name}: microphone level', { name: peer.name })} className='w-10 shrink-0' />
      </figcaption>
    </figure>
  );
};

/** The other guests in the studio, so everyone on the call sees each other beside the program picture. */
export const GuestPeers = ({ peers, level = () => 0 }: { peers: GuestPeer[]; level?: (identity: string) => number }) =>
  peers.length === 0 ? null : (
    <div aria-label={tr('Others in the studio')} className='mt-3 grid grid-cols-3 gap-2 sm:grid-cols-5'>
      {peers.map((peer) => (
        <PeerTile key={peer.identity} peer={peer} level={level} />
      ))}
    </div>
  );
