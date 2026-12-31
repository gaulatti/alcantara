/** Retained promotion fixture: run manually against a local fixture server when validating CMS feeds. CI and deploy do not invoke integration specs. */
import { GalleriesService } from './galleries.service';

describe('gallery feed integration fixture states', () => {
  it('accepts empty and growing feeds and keeps the last photos when the CMS is unreachable', async () => {
    // The outbound transport remains mocked here; these payloads are the CMS fixture contract.
    const payloads = [
      {
        version: 1,
        galleryId: 'fixture',
        name: 'Fixture',
        state: 'open',
        photos: [],
      },
      {
        version: 1,
        galleryId: 'fixture',
        name: 'Fixture',
        state: 'open',
        photos: [{ id: 1, url: 'https://cdn.example/photo.jpg' }],
      },
    ];
    let index = 0;
    let unreachable = false;
    const request = jest.fn((_scheme: string, _options: any) => {
      const { EventEmitter } = require('events');
      const req = new EventEmitter();
      req.setTimeout = jest.fn();
      req.destroy = jest.fn();
      req.end = () => {
        if (unreachable) {
          queueMicrotask(() =>
            req.emit('error', new Error('fixture unavailable')),
          );
          return;
        }
        const res = new (require('stream').PassThrough)();
        res.statusCode = 200;
        res.headers = { 'content-type': 'application/json' };
        req.emit('response', res);
        res.end(
          Buffer.from(
            JSON.stringify(payloads[Math.min(index++, payloads.length - 1)]),
          ),
        );
      };
      return req;
    });
    let now = 0;
    const service = new GalleriesService(
      undefined,
      {
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        request: request as never,
      },
      () => now,
    );
    expect(
      (await service.getFeed('https://site/mediathek/fixture')).photos,
    ).toEqual([]);
    now = 11_000;
    expect(
      (await service.getFeed('https://site/mediathek/fixture')).photos,
    ).toHaveLength(1);
    now = 22_000;
    unreachable = true;
    expect(
      (await service.getFeed('https://site/mediathek/fixture')).photos,
    ).toHaveLength(1);
  });
});
