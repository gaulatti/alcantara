import { describe, expect, it } from 'vitest';
import { parseProgramPans, programPan } from './programPans';

describe('the Program page pans', () => {
  it('keeps the well-formed positions and leaves every other source centred', () => {
    const pans = parseProgramPans([
      { sourceKey: 'guest:1', pan: -0.5 },
      { sourceKey: 'guest:2', pan: 2 },
      { sourceKey: 'guest:3', pan: '1' },
      { pan: 1 },
      null,
    ]);
    expect([...pans]).toEqual([['guest:1', -0.5]]);
    expect(programPan(pans, 'guest', 1)).toBe(-0.5);
    expect(programPan(pans, 'guest', 2)).toBe(0);
    expect(programPan(pans, 'external', 'abc')).toBe(0);
  });

  it('reads anything but a list as no pans', () => {
    expect(parseProgramPans(undefined).size).toBe(0);
    expect(parseProgramPans({ pans: [] }).size).toBe(0);
  });
});
