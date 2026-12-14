import {
  localWeekdayAndMinute,
  parsePresenterWindows,
  parseProgramStateId,
  windowContains,
} from './presenter-time';

// gaulatti/alcantara#925: test values only.
const SENTINEL = 'sentinel-window-value-0002';

describe('presenter windows in program time', () => {
  it('reads the weekday (Sunday 0) and minute in the grid time zone', () => {
    // 2026-12-14 is a Monday; 09:30 UTC is 10:30 in Europe/Rome (UTC+1 in December).
    const now = new Date('2026-12-14T09:30:00Z');
    expect(localWeekdayAndMinute(now, 'Europe/Rome')).toEqual({
      dayOfWeek: 1,
      minute: 630,
    });
    expect(localWeekdayAndMinute(now, 'UTC')).toEqual({
      dayOfWeek: 1,
      minute: 570,
    });
  });

  it('returns null for a time zone the runtime does not know (fail closed)', () => {
    expect(localWeekdayAndMinute(new Date(), 'Not/AZone')).toBeNull();
  });

  it('includes the start and excludes the end, on the same weekday only', () => {
    const window = { dayOfWeek: 1, startMinute: 600, endMinute: 660 };
    expect(windowContains(window, { dayOfWeek: 1, minute: 600 })).toBe(true);
    expect(windowContains(window, { dayOfWeek: 1, minute: 659 })).toBe(true);
    expect(windowContains(window, { dayOfWeek: 1, minute: 660 })).toBe(false);
    expect(windowContains(window, { dayOfWeek: 2, minute: 630 })).toBe(false);
  });

  it('accepts a valid window list and names fields only on errors', () => {
    expect(
      parsePresenterWindows([
        { dayOfWeek: 0, startMinute: 0, endMinute: 1440 },
      ]),
    ).toEqual([{ dayOfWeek: 0, startMinute: 0, endMinute: 1440 }]);
    const bad = [
      { dayOfWeek: 7, startMinute: 0, endMinute: 60 },
      { dayOfWeek: 1, startMinute: 1440, endMinute: 1440 },
      { dayOfWeek: 1, startMinute: 600, endMinute: 600 },
      { dayOfWeek: 1, startMinute: 1200, endMinute: 60 },
      { dayOfWeek: 1, startMinute: 0, endMinute: 1441 },
    ];
    for (const entry of bad) {
      expect(() => parsePresenterWindows([entry])).toThrow(
        /windows\[0\]\.(dayOfWeek|startMinute|endMinute)/,
      );
    }
    expect(() => parsePresenterWindows('nope')).toThrow(
      'windows must be a list',
    );
    expect(() => parsePresenterWindows([null])).toThrow(
      'windows[0] must be an object',
    );
  });

  it('never echoes a submitted value in a window error', () => {
    try {
      parsePresenterWindows([
        { dayOfWeek: SENTINEL, startMinute: 0, endMinute: 60 },
      ]);
      throw new Error('expected a validation error');
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(SENTINEL);
      expect((error as Error).message).toContain('windows[0].dayOfWeek');
    }
  });

  it('parses a program state id as a positive integer and names the field only', () => {
    expect(parseProgramStateId(7)).toBe(7);
    for (const value of [0, -1, 1.5, '7']) {
      expect(() => parseProgramStateId(value)).toThrow(
        'programStateId must be a positive integer',
      );
    }
  });
});

describe('localWeekdayAndMinute with an unusable formatter result', () => {
  afterEach(() => jest.restoreAllMocks());

  const withParts = (parts: Intl.DateTimeFormatPart[]) =>
    jest.spyOn(Intl, 'DateTimeFormat').mockImplementation(
      () =>
        ({
          formatToParts: () => parts,
        }) as unknown as Intl.DateTimeFormat,
    );

  it('returns null when the weekday part is missing', () => {
    withParts([
      { type: 'hour', value: '10' },
      { type: 'minute', value: '30' },
    ]);
    expect(localWeekdayAndMinute(new Date(), 'UTC')).toBeNull();
  });

  it('returns null when the hour or minute is not a whole number', () => {
    withParts([
      { type: 'weekday', value: 'Mon' },
      { type: 'hour', value: 'xx' },
      { type: 'minute', value: '30' },
    ]);
    expect(localWeekdayAndMinute(new Date(), 'UTC')).toBeNull();
    withParts([
      { type: 'weekday', value: 'Mon' },
      { type: 'hour', value: '10' },
      { type: 'minute', value: 'xx' },
    ]);
    expect(localWeekdayAndMinute(new Date(), 'UTC')).toBeNull();
  });
});
