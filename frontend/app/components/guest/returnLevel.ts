// The level of the studio sound this page receives, read from the track itself. The room server's level of the
// sender is only sent while it counts that sender as speaking, so it can stay at zero while the guest hears sound.
// Nothing is connected to the speakers: the reading changes no audio.

/** The quietest level the meter shows. */
const FLOOR_DB = -60;

export interface ReturnLevel {
  /** 0 to 1; 0 when there is no track to read. */
  read(track: MediaStreamTrack | null | undefined): number;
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
  let meter: { track: MediaStreamTrack; source: MediaStreamAudioSourceNode; analyser: AnalyserNode } | null = null;
  const clear = () => {
    meter?.source.disconnect();
    meter = null;
  };
  return {
    read(track) {
      if (!track) return 0;
      try {
        // A context the browser held back starts once the page may make sound.
        if (context.state === 'suspended') void context.resume().catch(() => {});
        if (meter?.track !== track) {
          clear();
          const source = context.createMediaStreamSource(new MediaStream([track]));
          const analyser = context.createAnalyser();
          analyser.fftSize = buffer.length;
          source.connect(analyser);
          meter = { track, source, analyser };
        }
        meter.analyser.getFloatTimeDomainData(buffer);
        const power = buffer.reduce((sum, sample) => sum + sample * sample, 0) / buffer.length;
        return Math.max(0, Math.min(1, 1 - (10 * Math.log10(power)) / FLOOR_DB));
      } catch {
        return 0;
      }
    },
    clear,
    close() {
      clear();
      void Promise.resolve(context.close()).catch(() => {});
    }
  };
}
