import { BadRequestException } from '@nestjs/common';
import { DEFAULT_SLATE, SLATE_MAX_TEXT, parseSlate, slateLabels } from './slate';

describe('program slate', () => {
  it('keeps what the program set and trims it', () => {
    expect(
      parseSlate({ title: ' ModoItaliano.tv ', subtitle: 'Operations Center', location: 'New York', timezone: 'Europe/Rome', tone: false }),
    ).toEqual({ title: 'ModoItaliano.tv', subtitle: 'Operations Center', location: 'New York', timezone: 'Europe/Rome', tone: false, image: '' });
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

describe('the standby image', () => {
  it('keeps an https address and refuses anything else', () => {
    expect(parseSlate({ image: ' https://cdn.example/standby.png ' }).image).toBe(
      'https://cdn.example/standby.png',
    );
    expect(parseSlate({}).image).toBe('');
    expect(() => parseSlate({ image: 'http://cdn.example/standby.png' })).toThrow();
    expect(() => parseSlate({ image: 'standby.png' })).toThrow();
    expect(parseSlate({ image: 'ftp://x/y.png' }, false).image).toBe('');
  });

  it('goes to Croccante too, so both show the same card', () => {
    expect(slateLabels(parseSlate({ image: 'https://cdn.example/standby.png' }))).toEqual({
      'slate.image': 'https://cdn.example/standby.png',
    });
  });
});
