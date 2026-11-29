import { describe, expect, it } from 'vitest';
import { GUEST_SLOTS, SOURCE_ONLINE_STATES, isSourceKey } from './routes';

describe('routes model (gaulatti/alcantara#899)', () => {
  it('takes guest slots 1..6 and external source ids as source keys', () => {
    for (let slot = 1; slot <= GUEST_SLOTS; slot += 1) expect(isSourceKey(`guest:${slot}`)).toBe(true);
    expect(isSourceKey('external:0b8e6f7a-2c3d-4e5f-8a9b-1c2d3e4f5a6b')).toBe(true);
  });

  it('refuses identities, bad slots and other values', () => {
    for (const value of ['guest:0', 'guest:7', 'guest:01', 'guest-1', 'external:x', 'program:main', '', 3, null]) {
      expect(isSourceKey(value)).toBe(false);
    }
  });

  it('matches the backend online states', () => {
    expect(SOURCE_ONLINE_STATES).toEqual(['connected', 'reconnecting', 'offline', 'unknown']);
  });
});
