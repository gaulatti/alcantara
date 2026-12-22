import { createHash } from 'node:crypto';
import { condellStreamId } from './stream-id';

const hashed = (programId: string) =>
  `p-${createHash('sha256').update(programId, 'utf8').digest('hex').slice(0, 16)}`;

describe('condellStreamId (alcantara#946-1, condell#1 stream ids)', () => {
  it('uses a fitting program id as it is', () => {
    expect(condellStreamId('modoitaliano.tv')).toBe('modoitaliano.tv');
    expect(condellStreamId('Radio_1-A')).toBe('Radio_1-A');
  });

  it('keeps a fitting id of exactly 64 characters', () => {
    const id = `a${'b'.repeat(63)}`;
    expect(id).toHaveLength(64);
    expect(condellStreamId(id)).toBe(id);
  });

  it('maps a 200-character id to p- and the first 16 hex characters of its SHA-256', () => {
    const id = 'x'.repeat(200);
    expect(condellStreamId(id)).toBe(hashed(id));
    expect(condellStreamId(id)).toMatch(/^p-[0-9a-f]{16}$/);
  });

  it('maps an id of 65 characters, one past the limit, to the hashed form', () => {
    const id = `a${'b'.repeat(64)}`;
    expect(condellStreamId(id)).toBe(hashed(id));
  });

  it('maps ids with unsupported characters to the hashed form', () => {
    for (const id of [
      'Radio One',
      'news/live',
      'tv+radio',
      'café',
      '-leading-dash',
      '.leading-dot',
    ]) {
      expect(condellStreamId(id)).toBe(hashed(id));
    }
  });

  it('hashes the id exactly as given, so case matters', () => {
    expect(condellStreamId('Radio One')).not.toBe(condellStreamId('radio one'));
  });
});
