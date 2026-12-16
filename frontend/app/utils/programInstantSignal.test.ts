import { afterEach, describe, expect, it, vi } from 'vitest';

const busSignal = vi.hoisted(() => ({ value: { rms: 0, peak: 0 } }));
vi.mock('./programAudioBus', () => ({ getProgramAudioBusSignalSnapshot: () => busSignal.value }));

import {
  getProgramInstantSignal,
  getProgramOutputFrequencies,
  getProgramOutputSignal,
  readInstantFrequencies,
  readInstantLevels,
  registerProgramInstantFrequencies,
  registerProgramInstantSignal
} from './programInstantSignal';

function meter(samples: number[]) {
  return {
    meterAnalyser: { getFloatTimeDomainData: (buffer: Float32Array) => buffer.set(samples) } as unknown as AnalyserNode,
    meterBuffer: new Float32Array(samples.length)
  };
}
const audio = (paused = false, ended = false) => ({ paused, ended }) as HTMLAudioElement;

describe('program instant signal', () => {
  afterEach(() => {
    busSignal.value = { rms: 0, peak: 0 };
  });

  it('reads the loudest playing instant and skips paused, ended and unmetered ones', () => {
    const level = readInstantLevels([
      [audio(), meter([0.5, -0.5])],
      [audio(true), meter([0.9, 0.9])],
      [audio(false, true), meter([0.9, 0.9])],
      [audio(), { meterAnalyser: null, meterBuffer: null }],
      [audio(), meter([0.1, -0.2])]
    ]);
    expect(level.peak).toBeCloseTo(0.5);
    expect(level.rms).toBeCloseTo(0.5);
  });

  it('is silent with nothing registered and unregisters only its own reader', () => {
    expect(getProgramInstantSignal('p')).toEqual({ rms: 0, peak: 0 });
    const first = registerProgramInstantSignal('p', () => ({ rms: 0.1, peak: 0.2 }));
    const second = registerProgramInstantSignal('p', () => ({ rms: 0.3, peak: 0.4 }));
    first();
    expect(getProgramInstantSignal('p')).toEqual({ rms: 0.3, peak: 0.4 });
    second();
    expect(getProgramInstantSignal('p')).toEqual({ rms: 0, peak: 0 });
  });

  it('shows the song bus while it sounds, else the instants', () => {
    const off = registerProgramInstantSignal('p', () => ({ rms: 0.3, peak: 0.4 }));
    expect(getProgramOutputSignal('p')).toEqual({ rms: 0.3, peak: 0.4 });
    busSignal.value = { rms: 0.6, peak: 0.7 };
    expect(getProgramOutputSignal('p')).toEqual({ rms: 0.6, peak: 0.7 });
    off();
  });
});

describe('program instant spectrum', () => {
  const spectrum = (bins: number[]) =>
    ({ getByteFrequencyData: (into: Uint8Array) => into.set(bins.slice(0, into.length)) }) as unknown as AnalyserNode;
  const playing = (paused = false, ended = false) => ({ paused, ended }) as HTMLAudioElement;

  it('takes the loudest playing instant per band, and nothing from a paused, ended or unmetered one', () => {
    const into = new Uint8Array(3).fill(9);
    const sounding = readInstantFrequencies(
      [
        [playing(), { meterSpectrum: spectrum([10, 50, 0]) }],
        [playing(), { meterSpectrum: spectrum([30, 20, 0]) }],
        [playing(true), { meterSpectrum: spectrum([255, 255, 255]) }],
        [playing(false, true), { meterSpectrum: spectrum([255, 255, 255]) }],
        [playing(), { meterSpectrum: null }],
        [playing(), {}]
      ],
      into
    );
    expect(sounding).toBe(true);
    expect([...into]).toEqual([30, 50, 0]);
  });

  it('is silent with nothing playing', () => {
    const into = new Uint8Array(2).fill(7);
    expect(readInstantFrequencies([], into)).toBe(false);
    expect([...into]).toEqual([0, 0]);
  });

  it('reads the registered program page, and is silent for a program none reads', () => {
    const into = new Uint8Array(2).fill(7);
    expect(getProgramOutputFrequencies('spectrum-program', into)).toBe(false);
    expect([...into]).toEqual([0, 0]);
    const reader = vi.fn((buffer: Uint8Array) => {
      buffer.fill(5);
      return true;
    });
    const unregister = registerProgramInstantFrequencies('spectrum-program', reader);
    expect(getProgramOutputFrequencies('spectrum-program', into)).toBe(true);
    expect([...into]).toEqual([5, 5]);
    const other = registerProgramInstantFrequencies('spectrum-program', () => false);
    unregister();
    expect(getProgramOutputFrequencies('spectrum-program', into)).toBe(false);
    other();
    expect(getProgramOutputFrequencies('spectrum-program', into)).toBe(false);
  });
});
