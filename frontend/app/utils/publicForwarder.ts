import { LocalAudioTrack, LocalVideoTrack, Room, RoomEvent, Track } from 'livekit-client';
import { apiUrl } from './apiBaseUrl';

/**
 * Fills a program's public output (gaulatti/alcantara#905) from the server-run
 * return router: the backend says what is on Program, and only that is
 * published into `public-output-<programId>` as `guest-slot-<n>`.
 *
 * It fails closed: whenever the backend's answer cannot be read, nothing stays
 * published. Where the backend has no public output it does nothing.
 */

export const PUBLIC_OUTPUT_POLL_MS = 1_000;
/** How long to wait before asking again where there is no public output. */
export const PUBLIC_OUTPUT_ABSENT_MS = 30_000;

/** One source on Program: a guest's slot or an external source, and the name its tracks take in the public room. */
type Slot = { participantIdentity: string; trackName: string; video: boolean; audio: boolean };
type Wanted = { name: string; kind: 'video' | 'audio'; media: MediaStreamTrack };
type Sent = { source: MediaStreamTrack; track: LocalVideoTrack | LocalAudioTrack };

function parseSlots(payload: unknown): Slot[] {
  const slots = (payload as { slots?: unknown } | null)?.slots;
  if (!Array.isArray(slots)) throw new Error('public output state malformed');
  return slots.flatMap((slot) => {
    if (typeof slot?.participantIdentity !== 'string' || typeof slot.video !== 'boolean' || typeof slot.audio !== 'boolean') return [];
    // A backend that sends no name lists guests only, by their slot.
    const trackName =
      typeof slot.trackName === 'string' ? slot.trackName : Number.isInteger(slot.slotNumber) ? `guest-slot-${slot.slotNumber}` : '';
    return trackName ? [{ participantIdentity: slot.participantIdentity, trackName, video: slot.video, audio: slot.audio }] : [];
  });
}

/** The tracks the program room holds for what is on Program. */
function wantedTracks(programRoom: Room, slots: Slot[]): Wanted[] {
  return slots.flatMap((slot) => {
    const participant = Array.from(programRoom.remoteParticipants.values()).find((candidate) => candidate.identity === slot.participantIdentity);
    if (!participant) return [];
    const publications = Array.from(participant.trackPublications.values());
    const media = (source: Track.Source) => publications.find((publication) => publication.source === source)?.track?.mediaStreamTrack;
    const name = slot.trackName;
    const video = slot.video ? media(Track.Source.Camera) : undefined;
    const audio = slot.audio ? media(Track.Source.Microphone) : undefined;
    return [
      ...(video ? [{ name, kind: 'video' as const, media: video }] : []),
      ...(audio ? [{ name, kind: 'audio' as const, media: audio }] : [])
    ];
  });
}

export function startPublicForwarder({
  programId,
  rendererKey,
  programRoom,
  report
}: {
  programId: string;
  rendererKey: string;
  programRoom: Room;
  /** One bounded line for the runner's log. */
  report: (message: string) => void;
}): () => void {
  let stopped = false;
  let timer = 0;
  let output: Room | null = null;
  let slots: Slot[] = [];
  const sent = new Map<string, Sent>();
  // Changes to what is published run one at a time, in order.
  let queue: Promise<void> = Promise.resolve();

  const post = (path: string, body: object) =>
    fetch(apiUrl(path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Renderer-Key': rendererKey },
      body: JSON.stringify(body)
    });

  const withdraw = async (key: string) => {
    const published = sent.get(key)!;
    sent.delete(key);
    // Stopped first, so nothing more is sent even if unpublishing fails.
    published.track.stop();
    await output?.localParticipant.unpublishTrack(published.track);
  };

  const join = async (): Promise<Room> => {
    if (output) return output;
    const response = await post('/webrtc/renderer-token', { programId, role: 'public-output' });
    if (!response.ok) throw new Error(`token_${response.status}`);
    const credentials = (await response.json()) as { serverUrl: string; token: string };
    const room = new Room({ adaptiveStream: false, dynacast: false });
    room.on(RoomEvent.Disconnected, () => {
      if (output !== room) return;
      output = null;
      sent.forEach((published) => published.track.stop());
      sent.clear();
    });
    await room.connect(credentials.serverUrl, credentials.token, { autoSubscribe: false });
    output = room;
    return room;
  };

  const apply = async () => {
    const wanted = new Map((stopped ? [] : wantedTracks(programRoom, slots)).map((item) => [`${item.name}-${item.kind}`, item]));
    // What leaves Program goes first.
    for (const [key, published] of Array.from(sent)) {
      if (wanted.get(key)?.media !== published.source) await withdraw(key);
    }
    for (const [key, item] of wanted) {
      if (sent.has(key)) continue;
      const room = await join();
      const copy = item.media.clone();
      const track = item.kind === 'video' ? new LocalVideoTrack(copy) : new LocalAudioTrack(copy);
      try {
        await room.localParticipant.publishTrack(track, {
          name: item.name,
          source: item.kind === 'video' ? Track.Source.Camera : Track.Source.Microphone
        });
      } catch (error) {
        track.stop();
        throw error;
      }
      sent.set(key, { source: item.media, track });
      report(`public-output published ${item.kind} ${item.name}`);
    }
  };

  const sync = () => {
    queue = queue.then(apply).catch(() => report('public-output publish failed'));
  };

  const poll = async () => {
    let next = PUBLIC_OUTPUT_POLL_MS;
    try {
      const response = await post('/webrtc/public-output-state', { programId });
      if (response.status === 404) {
        slots = [];
        next = PUBLIC_OUTPUT_ABSENT_MS;
      } else {
        if (!response.ok) throw new Error(`state_${response.status}`);
        slots = parseSlots(await response.json());
      }
    } catch {
      slots = [];
      report('public-output state unavailable');
    }
    if (stopped) return;
    sync();
    timer = window.setTimeout(() => void poll(), next);
  };

  // A guest leaving or changing a track is acted on at once, not at the next poll.
  const roomEvents = [RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed, RoomEvent.ParticipantDisconnected];
  roomEvents.forEach((event) => programRoom.on(event, sync));
  void poll();

  return () => {
    stopped = true;
    window.clearTimeout(timer);
    roomEvents.forEach((event) => programRoom.off(event, sync));
    sync();
    queue = queue.then(async () => {
      const room = output;
      output = null;
      await room?.disconnect();
    });
  };
}
