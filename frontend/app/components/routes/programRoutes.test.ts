import { describe, expect, it } from 'vitest';
import { applyRoutesChanged, externalShownOnProgram, guestHeardOnProgram, guestShownOnProgram, parseProgramRoutes } from './programRoutes';

describe('program routes on the output page (gaulatti/alcantara#899)', () => {
  it('shows a slotted guest with no route, as before routing', () => {
    const routes = parseProgramRoutes([]);
    expect(guestShownOnProgram(routes, 2)).toBe(true);
    expect(guestShownOnProgram(routes, undefined)).toBe(true);
    expect(guestShownOnProgram(routes, 9)).toBe(true);
  });

  it('shows a routed guest only while its Program video is on', () => {
    const routes = parseProgramRoutes([
      { sourceKey: 'guest:2', programVideo: false, programAudio: true },
      { sourceKey: 'guest:3', programVideo: true, programAudio: false },
    ]);
    expect(guestShownOnProgram(routes, 2)).toBe(false);
    expect(guestShownOnProgram(routes, 3)).toBe(true);
  });

  it('hears a guest by its Program audio, apart from its picture (#903), and as before with no route', () => {
    const routes = parseProgramRoutes([
      { sourceKey: 'guest:2', programVideo: false, programAudio: true },
      { sourceKey: 'guest:3', programVideo: true, programAudio: false },
    ]);
    expect(guestHeardOnProgram(routes, 2)).toBe(true);
    expect(guestHeardOnProgram(routes, 3)).toBe(false);
    expect(guestHeardOnProgram(routes, 4)).toBe(true);
    expect(guestHeardOnProgram(routes, undefined)).toBe(true);
  });

  it('leaves out malformed routes', () => {
    const routes = parseProgramRoutes([
      null,
      'guest:2',
      { sourceKey: 'guest-2', programVideo: false, programAudio: false },
      { sourceKey: 'guest:2', programVideo: 'no', programAudio: false },
      { sourceKey: 'guest:4', programVideo: false, programAudio: false },
    ]);
    expect([...routes.keys()]).toEqual(['guest:4']);
    expect(parseProgramRoutes(undefined).size).toBe(0);
  });

  it('applies a routes change over what the page knows', () => {
    const before = parseProgramRoutes([{ sourceKey: 'guest:2', programVideo: false, programAudio: false }]);
    const after = applyRoutesChanged(before, [
      { sourceKey: 'guest:2', programVideo: true, programAudio: true },
      { sourceKey: 'guest:5', programVideo: false, programAudio: false },
    ]);
    expect(guestShownOnProgram(after, 2)).toBe(true);
    expect(guestShownOnProgram(after, 5)).toBe(false);
    expect(guestShownOnProgram(before, 2)).toBe(false);
    expect(applyRoutesChanged(before, 'nothing')).toEqual(before);
  });
});

describe('externalShownOnProgram', () => {
  it("shows an unrouted source and follows a routed one's programVideo", () => {
    const id = '2b1f6c1e-8a52-4a53-9d3e-0c9a1f4b7d10';
    const routes = parseProgramRoutes([{ sourceKey: `external:${id}`, programVideo: false, programAudio: false }]);
    expect(externalShownOnProgram(routes, id)).toBe(false);
    expect(externalShownOnProgram(routes, 'other')).toBe(true);
  });
});
