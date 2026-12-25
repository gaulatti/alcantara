import {
  CAPABILITY_FAILED_TTL_MS,
  CAPABILITY_TTL_MS,
  CapabilityDetector,
} from './capability-detector';
import { condellCapabilities, fakeClock } from './condell.testing';

describe('CapabilityDetector (alcantara#946-4)', () => {
  it('caches a detection for five minutes on the injected clock, then probes again', async () => {
    const clock = fakeClock();
    const probe = jest.fn(() =>
      Promise.resolve(condellCapabilities(['RENDER'])),
    );
    const detector = new CapabilityDetector(probe, clock.now);

    expect(await detector.supports('https://alana.example', 'RENDER')).toBe(
      true,
    );
    clock.advance(CAPABILITY_TTL_MS - 1);
    expect(await detector.supports('https://alana.example', 'RENDER')).toBe(
      true,
    );
    expect(probe).toHaveBeenCalledTimes(1);

    clock.advance(1);
    expect(await detector.supports('https://alana.example', 'RENDER')).toBe(
      true,
    );
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('uses five minutes as the default lifetime', () => {
    expect(CAPABILITY_TTL_MS).toBe(5 * 60 * 1000);
  });

  it('keeps a failed probe for 15 seconds only, then finds the endpoint condell-capable', async () => {
    const clock = fakeClock();
    let online = false;
    const probe = jest.fn(() =>
      online
        ? Promise.resolve(condellCapabilities(['DELIVER']))
        : Promise.reject(new Error('unreachable')),
    );
    const detector = new CapabilityDetector(probe, clock.now);
    expect(await detector.supports('https://copa.example', 'DELIVER')).toBe(
      false,
    );
    online = true;
    clock.advance(CAPABILITY_FAILED_TTL_MS - 1);
    expect(await detector.supports('https://copa.example', 'DELIVER')).toBe(
      false,
    );
    clock.advance(1);
    expect(await detector.supports('https://copa.example', 'DELIVER')).toBe(
      true,
    );
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('keeps an answer that is not condell/v1 for 15 seconds only', async () => {
    const clock = fakeClock();
    const probe = jest.fn(() =>
      Promise.resolve({
        ...condellCapabilities(['RENDER']),
        contract: 'alana/v0',
      }),
    );
    const detector = new CapabilityDetector(probe, clock.now);
    expect(CAPABILITY_FAILED_TTL_MS).toBe(15 * 1000);
    expect(await detector.capabilities('https://alana.example')).toBeNull();
    clock.advance(CAPABILITY_FAILED_TTL_MS);
    expect(await detector.capabilities('https://alana.example')).toBeNull();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('treats an answer that is not condell/v1 as no capabilities', async () => {
    const clock = fakeClock();
    const detector = new CapabilityDetector(
      () => Promise.resolve({ contract: 'alana/v0', roles: ['RENDER'] }),
      clock.now,
    );
    expect(await detector.capabilities('https://alana.example')).toBeNull();
    expect(await detector.supports('https://alana.example', 'RENDER')).toBe(
      false,
    );
  });

  it('treats an unreachable endpoint as no capabilities, and caches that answer', async () => {
    const clock = fakeClock();
    const probe = jest.fn(() => Promise.reject(new Error('connect refused')));
    const detector = new CapabilityDetector(probe, clock.now);
    expect(await detector.capabilities('https://palazzo.example')).toBeNull();
    expect(await detector.capabilities('https://palazzo.example')).toBeNull();
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('answers a role as unsupported when the service serves other roles only', async () => {
    const clock = fakeClock();
    const detector = new CapabilityDetector(
      () => Promise.resolve(condellCapabilities(['DISTRIBUTE'])),
      clock.now,
    );
    expect(await detector.supports('https://croccante.example', 'RENDER')).toBe(
      false,
    );
    expect(
      await detector.supports('https://croccante.example', 'DISTRIBUTE'),
    ).toBe(true);
  });

  it('tolerates an answer with no roles list', async () => {
    const clock = fakeClock();
    const detector = new CapabilityDetector(
      () => Promise.resolve({ contract: 'condell/v1' }) as never,
      clock.now,
    );
    expect(await detector.supports('https://x.example', 'DELIVER')).toBe(false);
  });

  it('treats an empty answer as no capabilities', async () => {
    const clock = fakeClock();
    const detector = new CapabilityDetector(
      () => Promise.resolve(undefined) as never,
      clock.now,
    );
    expect(await detector.capabilities('https://x.example')).toBeNull();
  });
});
