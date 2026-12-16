import { afterEach, describe, expect, it, vi } from 'vitest';

const busSignal = vi.hoisted(() => ({ value: { rms: 0, peak: 0 } }));
vi.mock('./programAudioBus', () => ({ getProgramAudioBusSignalSnapshot: () => busSignal.value }));

import { getProgramInstantSignal, getProgramOutputSignal, readInstantLevels, registerProgramInstantSignal } from './programInstantSignal';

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
