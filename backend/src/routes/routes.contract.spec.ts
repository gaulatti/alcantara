import { BadRequestException } from '@nestjs/common';
import {
  GUEST_SLOTS,
  SOURCE_ONLINE_STATES,
  guestKey,
  isSourceKey,
  parseSourceKey,
} from './routes.contract';
import {
  NoReadinessTakeGate,
  READINESS_NOT_CHECKED,
  TAKE_GATE,
} from './take-gate';

describe('routes contract (gaulatti/alcantara#899)', () => {
  it('takes a guest slot 1..6 or an external source id as a source key', () => {
    for (let slot = 1; slot <= GUEST_SLOTS; slot += 1) {
      expect(isSourceKey(`guest:${slot}`)).toBe(true);
    }
    expect(isSourceKey('external:0b8e6f7a-2c3d-4e5f-8a9b-1c2d3e4f5a6b')).toBe(
      true,
    );
  });

  it('refuses anything else, including participant identities and out-of-range slots', () => {
    for (const value of [
      'guest:0',
      'guest:7',
      'guest:01',
      'guest:-1',
      'guest:',
      'guest-0b8e6f7a-2c3d-4e5f-8a9b-1c2d3e4f5a6b',
      'external:not-a-uuid',
      'external:0B8E6F7A-2C3D-4E5F-8A9B-1C2D3E4F5A6B',
      'program:main',
      '',
      7,
      null,
      undefined,
    ]) {
      expect(isSourceKey(value)).toBe(false);
      expect(() => parseSourceKey(value)).toThrow(BadRequestException);
    }
  });

  it('names a guest by its slot', () => {
    expect(guestKey(3)).toBe('guest:3');
    expect(() => guestKey(9)).toThrow(BadRequestException);
  });

  it('lists the online states a source can be in', () => {
    expect(SOURCE_ONLINE_STATES).toEqual([
      'connected',
      'reconnecting',
      'offline',
      'unknown',
    ]);
  });

  it('lets every source through until #8, saying that readiness was not checked', async () => {
    const gate = new NoReadinessTakeGate();
    await expect(
      gate.check('tv-demo', [
        'guest:1',
        'external:0b8e6f7a-2c3d-4e5f-8a9b-1c2d3e4f5a6b',
      ]),
    ).resolves.toEqual([
      { sourceKey: 'guest:1', ready: true, reason: READINESS_NOT_CHECKED },
      {
        sourceKey: 'external:0b8e6f7a-2c3d-4e5f-8a9b-1c2d3e4f5a6b',
        ready: true,
        reason: READINESS_NOT_CHECKED,
      },
    ]);
    await expect(gate.check('tv-demo', [])).resolves.toEqual([]);
    expect(typeof TAKE_GATE).toBe('symbol');
  });
});
