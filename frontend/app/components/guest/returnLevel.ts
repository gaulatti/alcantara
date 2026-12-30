// The levels of the sound on this page, read from the tracks themselves: the studio sound the guest receives and the
// guest's own microphone. The room server's level of a sender is only sent while it counts that sender as speaking, so
// it can stay at zero while the guest hears sound. Nothing is connected to the speakers: a reading changes no audio.
// One AudioContext serves every track read.

/** The quietest level the meters show. */
const FLOOR_DB = -60;

/** 0 to 1 on the meters' scale (silence at -60 dB, full scale at 0) for a mean power. */
function levelOfPower(power: number): number {
  return Math.max(0, Math.min(1, 1 - (10 * Math.log10(power)) / FLOOR_DB));
}

/** The same scale for the room server's level of a speaker, which is a linear amplitude from 0 to 1. */
export function levelOfAmplitude(amplitude: number): number {
  return Number.isFinite(amplitude) && amplitude > 0 ? levelOfPower(amplitude * amplitude) : 0;
}

export interface ReturnLevel {
  /** 0 to 1; 0 when there is no track to read. */
  read(track: MediaStreamTrack | null | undefined): number;
  /** Stops reading one track. */
  release(track: MediaStreamTrack | null | undefined): void;
  clear(): void;
  close(): void;
}

export function createReturnLevel(): ReturnLevel | null {
  let context: AudioContext;
  try {
    context = new AudioContext();
  } catch {
    return null;
  }
  const buffer = new Float32Array(1024);
  const meters = new Map<MediaStreamTrack, { source: MediaStreamAudioSourceNode; analyser: AnalyserNode }>();
  const release = (track: MediaStreamTrack | null | undefined) => {
    if (!track) return;
    meters.get(track)?.source.disconnect();
    meters.delete(track);
  };
  const clear = () => {
    for (const track of [...meters.keys()]) release(track);
  };
  return {
    read(track) {
      if (!track) return 0;
      try {
        // A context the browser held back starts once the page may make sound.
        if (context.state === 'suspended') void context.resume().catch(() => {});
        let meter = meters.get(track);
        if (!meter) {
          // A track that ended (a device change, a new return) is not read again: its source is let go.
          for (const other of [...meters.keys()]) if (other.readyState === 'ended') release(other);
          const source = context.createMediaStreamSource(new MediaStream([track]));
          const analyser = context.createAnalyser();
          analyser.fftSize = buffer.length;
          source.connect(analyser);
          meter = { source, analyser };
          meters.set(track, meter);
        }
        meter.analyser.getFloatTimeDomainData(buffer);
        return levelOfPower(buffer.reduce((sum, sample) => sum + sample * sample, 0) / buffer.length);
      } catch {
        return 0;
      }
    },
    release,
    clear,
    close() {
      clear();
      void Promise.resolve(context.close()).catch(() => {});
    }
  };
}
