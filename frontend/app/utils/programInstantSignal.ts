import { getProgramAudioBusSignalSnapshot, type ProgramAudioBusSignalSnapshot } from './programAudioBus';

/** What an instant's meter keeps: the analyser reading it and a buffer to read into. */
export interface InstantMeterReading {
  meterAnalyser: AnalyserNode | null;
  meterBuffer: Float32Array<ArrayBuffer> | null;
}

type Reader = () => ProgramAudioBusSignalSnapshot;

const SILENT: ProgramAudioBusSignalSnapshot = { rms: 0, peak: 0 };
const readers = new Map<string, Reader>();

/** The loudest of the playing instants, from each one's analyser; a paused or unmetered instant adds nothing. */
export function readInstantLevels(
  instants: Iterable<[HTMLAudioElement, InstantMeterReading]>
): ProgramAudioBusSignalSnapshot {
  let rms = 0;
  let peak = 0;
  for (const [audio, meter] of instants) {
    if (audio.paused || audio.ended || !meter.meterAnalyser || !meter.meterBuffer) continue;
    meter.meterAnalyser.getFloatTimeDomainData(meter.meterBuffer);
    let sumSquares = 0;
    for (const sample of meter.meterBuffer) {
      sumSquares += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
    }
    rms = Math.max(rms, Math.sqrt(sumSquares / meter.meterBuffer.length));
  }
  return { rms, peak };
}

/** The program page registers how to read its instants' level; the returned function unregisters it. */
export function registerProgramInstantSignal(programId: string, reader: Reader): () => void {
  readers.set(programId, reader);
  return () => {
    if (readers.get(programId) === reader) readers.delete(programId);
  };
}

/** The instants' level on a program, silent when no program page reads them. */
export function getProgramInstantSignal(programId: string): ProgramAudioBusSignalSnapshot {
  return readers.get(programId)?.() ?? SILENT;
}

/**
 * The level the on-air meters show: the song bus while it sounds, else the instants. A show whose
 * audio plays as instants (as rundowns that open the instants channel do) still moves the meter.
 */
export function getProgramOutputSignal(programId: string): ProgramAudioBusSignalSnapshot {
  const bus = getProgramAudioBusSignalSnapshot(programId);
  return bus.peak > 0.001 ? bus : getProgramInstantSignal(programId);
}
