import { BadRequestException } from '@nestjs/common';
import { DEFAULT_SLATE, SLATE_MAX_TEXT, parseSlate, slateLabels } from './slate';

describe('program slate', () => {
  it('keeps what the program set and trims it', () => {
    expect(
      parseSlate({ title: ' ModoItaliano.tv ', subtitle: 'Operations Center', location: 'New York', timezone: 'Europe/Rome', tone: false }),
    ).toEqual({ title: 'ModoItaliano.tv', subtitle: 'Operations Center', location: 'New York', timezone: 'Europe/Rome', tone: false });
  });

  it('refuses malformed input when submitted', () => {
    for (const input of [null, [], { title: 3 }, { tone: 'no' }, { timezone: 'Mars/Olympus' }, { title: 'x'.repeat(SLATE_MAX_TEXT + 1) }])
      expect(() => parseSlate(input)).toThrow(BadRequestException);
  });

  it('drops malformed stored fields instead of failing', () => {
    expect(parseSlate({ title: 3, timezone: 'Mars/Olympus', tone: 'no' }, false)).toEqual(DEFAULT_SLATE);
    expect(parseSlate('junk', false)).toEqual(DEFAULT_SLATE);
  });

  it('labels only what was set, tone only when off', () => {
    expect(slateLabels(DEFAULT_SLATE)).toEqual({});
    expect(slateLabels({ ...DEFAULT_SLATE, title: 'FifthBell', tone: false })).toEqual({
      'slate.title': 'FifthBell',
      'slate.tone': 'off',
    });
  });
});
