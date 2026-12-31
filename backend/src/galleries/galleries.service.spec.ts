jest.mock('prom-client', () => ({
  ...jest.requireActual('prom-client'),
  collectDefaultMetrics: jest.fn(),
}));
import {
  GalleriesService,
  galleryUrlsOfScenes,
  normalizeGalleryUrl,
} from './galleries.service';

describe('GalleriesService', () => {
  it('normalizes page URLs while retaining gallery ID case and derives feeds only from on-air and staged scene props', () => {
    expect(normalizeGalleryUrl('https://site/mediathek/AbC/?x=1').jsonUrl).toBe(
      'https://site/content/json/galleries/AbC.json',
    );
    expect(
      galleryUrlsOfScenes(
        {
          metadata: JSON.stringify({
            slideshow: { galleryUrl: 'https://site/mediathek/AbC' },
          }),
        },
        {
          metadata: {
            slideshow: { galleryUrl: 'https://site/mediathek/AbC' },
            other: { galleryUrl: 'https://site/mediathek/Other' },
          },
        },
      ),
    ).toEqual(['https://site/mediathek/AbC', 'https://site/mediathek/Other']);
    expect(
      galleryUrlsOfScenes({
        metadata: { a: { galleryUrl: 'https://127.0.0.1/mediathek/no' } },
      }),
    ).toEqual([]);
  });
  it('coalesces and caches reads for ten seconds and retains closed-gallery photos', async () => {
    let now = 0;
    let reads = 0;
    let payload: any = {
      version: 1,
      galleryId: 'A',
      name: 'Gallery',
      state: 'open',
      photos: [{ id: 1, url: 'https://cdn/photo.jpg' }],
    };
    const request = jest.fn((_scheme: string, _options: any) => {
      const { EventEmitter } = require('events');
      const request = new EventEmitter();
      request.end = () => {
        reads++;
        const response = new (require('stream').PassThrough)();
        response.statusCode = 200;
        response.headers = { 'content-type': 'application/json' };
        request.emit('response', response);
        response.end(Buffer.from(JSON.stringify(payload)));
      };
      request.setTimeout = jest.fn();
      request.destroy = jest.fn();
      return request;
    });
    const metrics =
      new (require('../observability/managed-metrics.service').ManagedMetricsService)();
    jest.spyOn(metrics, 'recordOutboundFetch');
    const service = new GalleriesService(
      metrics as never,
      {
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        request: request as never,
      },
      () => now,
    );
    const [a, b] = await Promise.all([
      service.getFeed('https://site/mediathek/A'),
      service.getFeed('https://site/mediathek/A'),
    ]);
    expect(a.photos).toHaveLength(1);
    expect(b.photos).toHaveLength(1);
    expect(reads).toBe(1);
    now = 11_000;
    payload = { ...payload, state: 'closed', photos: [] };
    expect(
      (await service.getFeed('https://site/mediathek/A')).photos,
    ).toHaveLength(1);
    expect(metrics.recordOutboundFetch).toHaveBeenCalledWith('gallery', 'ok');
    expect(await metrics.registry.metrics()).toContain(
      'alcantara_gallery_reads_total{result="ok"} 2',
    );
  });

  it('keeps failure metrics bounded and rate limits an unreachable feed after its first read', async () => {
    let now = 0;
    const metrics =
      new (require('../observability/managed-metrics.service').ManagedMetricsService)();
    const request = jest.fn(() => {
      const { EventEmitter } = require('events');
      const req = new EventEmitter();
      req.setTimeout = jest.fn();
      req.destroy = jest.fn();
      req.end = () =>
        queueMicrotask(() => req.emit('error', new Error('offline')));
      return req;
    });
    const service = new GalleriesService(
      metrics,
      {
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        request: request as never,
      },
      () => now,
    );
    await service.getFeed('https://site/mediathek/RawGalleryID');
    await service.getFeed('https://site/mediathek/RawGalleryID');
    expect(request).toHaveBeenCalledTimes(1);
    const scrape = await metrics.registry.metrics();
    expect(scrape).toContain(
      'alcantara_outbound_fetch_total{path="gallery",result="network"} 1',
    );
    expect(scrape).not.toContain('RawGalleryID');
    expect(scrape).not.toContain('https://');
    expect(scrape).toContain('alcantara_gallery_reads_total{result="error"} 1');
    now = 10_001;
    await service.getFeed('https://site/mediathek/RawGalleryID');
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe('gallery input and feed regressions', () => {
  afterEach(() => jest.restoreAllMocks());
  it.each([
    undefined,
    '',
    'no url',
    'http://site/mediathek/A',
    'https://user:pass@site/mediathek/A',
    'https://site/other/A',
    'https://site/mediathek/a.b',
  ])('rejects invalid page links: %s', (value) => {
    expect(() => normalizeGalleryUrl(value)).toThrow();
  });
  it('ignores malformed scene metadata and incomplete links', () => {
    expect(
      galleryUrlsOfScenes(
        null,
        { metadata: '{' },
        { metadata: [] },
        { metadata: { a: null, b: {}, c: { galleryUrl: 'bad' } } },
      ),
    ).toEqual([]);
  });
  it('bounds photos, ignores unknown fields, removes deleted photos and retains last good feed on malformed reads', async () => {
    const outbound = require('../outbound/safe-fetch');
    let now = 0;
    let payload: any = {
      version: 1,
      galleryId: 'A',
      state: 'open',
      name: 'City',
      photos: [
        null,
        {},
        {
          id: 1,
          url: 'photo',
          width: 1920,
          height: 1080,
          alt: '',
          caption: '',
          photographer: '',
          capturedAt: null,
        },
        ...Array.from({ length: 105 }, (_, id) => ({ id, url: `photo-${id}` })),
      ],
      ignored: true,
    };
    const fetcher = jest
      .spyOn(outbound, 'safeFetch')
      .mockImplementation(async () => ({
        body: Buffer.from(JSON.stringify(payload)),
      }));
    const service = new GalleriesService(undefined, {}, () => now);
    expect(
      (await service.getFeed('https://site/mediathek/A')).photos,
    ).toHaveLength(100);
    expect(
      (await service.getFeed('https://site/mediathek/A', 1)).photos,
    ).toHaveLength(1);
    expect(
      (await service.getFeed('https://site/mediathek/A', NaN)).photos,
    ).toHaveLength(20);
    now += 10000;
    payload.photos = [];
    expect((await service.getFeed('https://site/mediathek/A')).photos).toEqual(
      [],
    );
    now += 10000;
    payload.version = 9;
    expect((await service.getFeed('https://site/mediathek/A')).name).toBe(
      'City',
    );
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('does not evict a fresh gallery when more programs fill the cache', async () => {
    const fetcher = jest
      .spyOn(require('../outbound/safe-fetch'), 'safeFetch')
      .mockRejectedValue(new Error('offline'));
    const service = new GalleriesService(undefined, {}, () => 0);
    for (let i = 0; i < 51; i++)
      await service.getFeed(`https://site/mediathek/G${i}`);
    await service.getFeed('https://site/mediathek/G0');
    expect(fetcher).toHaveBeenCalledTimes(51);
  });
});

it('covers malformed payloads, defaults, 404s and expiry cleanup without live dependencies', async () => {
  const outbound = require('../outbound/safe-fetch');
  const fetcher = jest.spyOn(outbound, 'safeFetch');
  jest.spyOn(Date, 'now').mockReturnValue(0);
  try {
    const defaultService = new GalleriesService();
    fetcher.mockResolvedValue({ body: Buffer.from('null') });
    await defaultService.getFeed('https://site/mediathek/Null');
    fetcher.mockResolvedValue({
      body: Buffer.from(
        JSON.stringify({ version: 1, galleryId: 'A', state: 'closed' }),
      ),
    });
    expect(
      (await new GalleriesService().getFeed('https://site/mediathek/A')).name,
    ).toBe('');
    const missing = new GalleriesService();
    fetcher.mockRejectedValue(new outbound.OutboundRefusal('http_status', 404));
    expect((await missing.getFeed('https://site/mediathek/A')).photos).toEqual(
      [],
    );
    (Date.now as jest.Mock).mockReturnValue(10001);
    expect((await missing.getFeed('https://site/mediathek/A')).photos).toEqual(
      [],
    );
    let clock = 0;
    const cache = new GalleriesService(undefined, {}, () => clock);
    for (let i = 0; i < 50; i++)
      await cache.getFeed(`https://site/mediathek/G${i}`);
    clock = 10001;
    await cache.getFeed('https://site/mediathek/Next');
  } finally {
    jest.restoreAllMocks();
  }
});
