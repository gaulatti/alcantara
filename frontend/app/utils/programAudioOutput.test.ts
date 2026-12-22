import { describe, expect, it } from 'vitest';
import {
  getProgramAudioOutput,
  PROGRAM_AUDIO_CHANNEL_IDS,
  registerProgramAudioOutput,
  type ProgramAudioOutput
} from './programAudioOutput';

const output = (): ProgramAudioOutput => ({
  getLevels: () => ({ channels: {} as never, master: { rms: 0, peak: 0 } }),
  attachElement: () => null,
  attachTrack: () => null
});

describe('program audio output registry', () => {
  it('registers, looks up and unregisters a program output', () => {
    const bus = output();
    const unregister = registerProgramAudioOutput('registry-a', bus);
    expect(getProgramAudioOutput('registry-a')).toBe(bus);
    unregister();
    expect(getProgramAudioOutput('registry-a')).toBeUndefined();
  });

  it('lets the second registration win, and the first one\'s cleanup keeps it', () => {
    const first = output();
    const second = output();
    const unregisterFirst = registerProgramAudioOutput('registry-b', first);
    const unregisterSecond = registerProgramAudioOutput('registry-b', second);
    expect(getProgramAudioOutput('registry-b')).toBe(second);
    unregisterFirst();
    expect(getProgramAudioOutput('registry-b')).toBe(second);
    unregisterSecond();
    expect(getProgramAudioOutput('registry-b')).toBeUndefined();
  });

  it('trims the program id and reads nothing for a missing or non-string id', () => {
    const bus = output();
    const unregister = registerProgramAudioOutput('  registry-c ', bus);
    expect(getProgramAudioOutput('registry-c')).toBe(bus);
    expect(getProgramAudioOutput('')).toBeUndefined();
    expect(getProgramAudioOutput(undefined as unknown as string)).toBeUndefined();
    unregister();
  });

  it('names the four channels', () => {
    expect([...PROGRAM_AUDIO_CHANNEL_IDS]).toEqual(['song', 'instants', 'sceneInstant', 'stream']);
  });
});
