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

/** What an instant's spectrum keeps: the analyser the podcast player draws from. */
export interface InstantSpectrumReading {
  meterSpectrum?: AnalyserNode | null;
}

type SpectrumReader = (into: Uint8Array) => boolean;
const spectrumReaders = new Map<string, SpectrumReader>();

/**
 * The spectrum of the playing instants into `into` (the loudest of them per band), and whether any
 * sounds; a paused or unmetered instant adds nothing.
 */
export function readInstantFrequencies(
  instants: Iterable<[HTMLAudioElement, InstantSpectrumReading]>,
  into: Uint8Array
): boolean {
  into.fill(0);
  let scratch: Uint8Array<ArrayBuffer> | null = null;
  for (const [audio, meter] of instants) {
    if (audio.paused || audio.ended || !meter.meterSpectrum) continue;
    scratch ??= new Uint8Array(into.length);
    meter.meterSpectrum.getByteFrequencyData(scratch);
    for (let index = 0; index < into.length; index += 1) {
      into[index] = Math.max(into[index], scratch[index]);
    }
  }
  return into.some((value) => value > 0);
}

/** The program page registers how to read its instants' spectrum; the returned function unregisters it. */
export function registerProgramInstantFrequencies(programId: string, reader: SpectrumReader): () => void {
  spectrumReaders.set(programId, reader);
  return () => {
    if (spectrumReaders.get(programId) === reader) spectrumReaders.delete(programId);
  };
}

/** The spectrum the podcast player draws for a program: its instants', none when no program page reads them. */
export function getProgramOutputFrequencies(programId: string, into: Uint8Array): boolean {
  const reader = spectrumReaders.get(programId);
  if (!reader) {
    into.fill(0);
    return false;
  }
  return reader(into);
}
