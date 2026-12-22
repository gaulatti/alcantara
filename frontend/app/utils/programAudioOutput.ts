import { getProgramAudioBusSignalSnapshot } from './programAudioBus';
import { attachShadowMeter, type ShadowMeter } from './meteredAudio';

// Only song widgets in the on-air layer qualify. Never inspect a video or a guest's audio.
export const PROGRAM_SONG_AUDIO_SELECTOR = '[data-scene-layer="on-air"] [data-program-song-output] audio';

/** Reads library-owned song players when the program bus has no signal. */
export function createProgramSongOutput(root: ParentNode, createContext: () => AudioContext | null) {
  let context: AudioContext | null = null;
  const meters = new Map<HTMLAudioElement, { url: string; meter: ShadowMeter; buffer: Float32Array<ArrayBuffer> }>();
  const stopMeter = (audio: HTMLAudioElement) => {
    const entry = meters.get(audio);
    if (entry) {
      entry.meter.stop();
      entry.meter.analyser.disconnect();
      meters.delete(audio);
    }
  };
  return {
    read(programId: string) {
      const bus = getProgramAudioBusSignalSnapshot(programId);
      if (bus.peak > 0.001) {
        for (const audio of meters.keys()) stopMeter(audio);
        return bus;
      }
      const audios = new Set(root.querySelectorAll<HTMLAudioElement>(PROGRAM_SONG_AUDIO_SELECTOR));
      for (const audio of meters.keys()) {
        if (!audios.has(audio) || meters.get(audio)?.url !== (audio.currentSrc || audio.src)) stopMeter(audio);
      }
      let rms = 0;
      let peak = 0;
      for (const audio of audios) {
        if (audio.paused || audio.ended || audio.muted || audio.volume <= 0) {
          stopMeter(audio);
          continue;
        }
        let entry = meters.get(audio);
        if (!entry) {
          context ??= createContext();
          try {
            const meter = context && attachShadowMeter(audio, context);
            if (meter) {
              entry = { url: audio.currentSrc || audio.src, meter, buffer: new Float32Array(meter.analyser.fftSize) };
              meters.set(audio, entry);
            }
          } catch {
            // An unavailable meter must not interrupt the playing song.
          }
        }
        if (entry) {
          entry.meter.analyser.getFloatTimeDomainData(entry.buffer);
          let squares = 0;
          for (const sample of entry.buffer) {
            squares += sample * sample;
            peak = Math.max(peak, Math.abs(sample));
          }
          rms = Math.max(rms, Math.sqrt(squares / entry.buffer.length));
        } else {
          // Match the bus's post-fader fallback when Web Audio is unavailable.
          rms = Math.max(rms, audio.volume);
          peak = Math.max(peak, audio.volume);
        }
      }
      return { rms, peak };
    },
    stop() {
      for (const audio of meters.keys()) stopMeter(audio);
      void context?.close().catch(() => undefined);
      context = null;
    },
  };
}

/**
 * The program's audio output registry: the Web Audio node that guest widgets connect to, so their
 * sound joins the program bus (meters, master fader). Absent until the bus registers one.
 */
export interface ProgramAudioOutput {
  context: AudioContext;
  destination: AudioNode;
}

const outputs = new Map<string, ProgramAudioOutput>();

export function registerProgramAudioOutput(programId: string, output: ProgramAudioOutput): () => void {
  outputs.set(programId, output);
  return () => {
    if (outputs.get(programId) === output) outputs.delete(programId);
  };
}

export function getProgramAudioOutput(programId: string | null | undefined): ProgramAudioOutput | null {
  return programId ? (outputs.get(programId) ?? null) : null;
}
