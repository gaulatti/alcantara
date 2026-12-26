import { Room, RoomEvent, type RemoteTrack, type RemoteTrackPublication } from 'livekit-client';
import { useEffect, useRef, useState } from 'react';
import { authFetch } from '../../services/api';

/** What a guest is sharing, seen only here: it joins the call to watch that one track, silent, and sends nothing. */
export function ScreenPreview({ programId, track, name }: { programId: string; track: string; name: string }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [state, setState] = useState<'loading' | 'live' | 'failed'>('loading');

  useEffect(() => {
    let closed = false;
    let shown: RemoteTrack | null = null;
    const room = new Room({ adaptiveStream: true });
    const want = (publication: RemoteTrackPublication) => {
      if (publication.trackSid === track) publication.setSubscribed(true);
    };
    room.on(RoomEvent.TrackPublished, want);
    room.on(RoomEvent.TrackSubscribed, (remote: RemoteTrack, publication: RemoteTrackPublication) => {
      if (closed || publication.trackSid !== track || !videoRef.current) return;
      shown = remote;
      remote.attach(videoRef.current);
      setState('live');
    });
    void (async () => {
      try {
        const response = await authFetch('/webrtc/operator-token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ programId })
        });
        if (!response.ok) throw new Error(`token ${response.status}`);
        const { serverUrl, token } = (await response.json()) as { serverUrl: string; token: string };
        if (closed) return;
        await room.connect(serverUrl, token, { autoSubscribe: false });
        if (closed) return void room.disconnect();
        room.remoteParticipants.forEach((participant) => participant.trackPublications.forEach(want));
      } catch {
        if (!closed) setState('failed');
      }
    })();
    return () => {
      closed = true;
      shown?.detach();
      room.disconnect();
    };
  }, [programId, track]);

  return (
    <div className='on-screen-preview'>
      <video ref={videoRef} autoPlay playsInline muted aria-label={`Preview of ${name}`} />
      {state === 'live' ? null : <span>{state === 'loading' ? 'Opening the preview…' : 'The preview could not be opened. Close it and try again.'}</span>}
    </div>
  );
}
