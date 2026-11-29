import { describe, expect, it } from 'vitest';
import { guestSourceKey, isPan, panOf, PAN_CENTRE } from '../../models/pan';
import type { SourceKey } from '../../models/routes';

describe('guest pan contract (client)', () => {
  it('keys a guest slot as the routing contract does', () => {
    expect(guestSourceKey(3)).toBe('guest:3');
  });

  it('reads a missing row as centre and a stored row as stored', () => {
    const pans = new Map<SourceKey, number>([['guest:2', -0.5]]);
    expect(panOf(pans, 'guest:2')).toBe(-0.5);
    expect(panOf(pans, 'guest:4')).toBe(PAN_CENTRE);
  });

  it.each([-1, 0, 0.5, 1])('accepts %p', (value) => expect(isPan(value)).toBe(true));
  it.each([-1.01, 1.01, Number.NaN, '0', null])('refuses %p without clamping', (value) => expect(isPan(value)).toBe(false));
});
