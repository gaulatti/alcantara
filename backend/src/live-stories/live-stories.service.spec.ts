import { BadRequestException } from '@nestjs/common';
import { OutboundRefusal } from '../outbound/safe-fetch';
import {
  LiveStoriesService,
  liveStoryUrlsOfScenes,
  normalizeLiveStoryUrl,
  parseLiveStory,
} from './live-stories.service';

const story = (
  updates: Array<{ headline: string; timestamp: string }>,
  statusVariant = 'live',
) => ({
  layout: 'live-story',
  statusVariant,
  body: [
    ...updates.map((update) => ({
      type: 'liveUpdate',
      ...update,
      html: '<p>x</p>',
    })),
    { type: 'paragraph', html: '<p>Body</p>' },
  ],
});

describe('normalizeLiveStoryUrl', () => {
  it('reduces a pasted page address to the page and the JSON beside it', () => {
    expect(
      normalizeLiveStoryUrl(
        ' https://News.Example.com/festival/The-Final/?utm=x#top ',
      ),
    ).toEqual({
      url: 'https://news.example.com/festival/the-final',
      jsonUrl:
        'https://news.example.com/content/json/articles/festival/the-final.json',
    });
    expect(
      normalizeLiveStoryUrl('https://news.example.com/festival/the-final.json')
        .url,
    ).toBe('https://news.example.com/festival/the-final');
  });

  it('refuses anything that is not the https address of a story page', () => {
    for (const bad of [
      undefined,
      '',
      'festival/the-final',
      'http://news.example.com/a',
      'https://news.example.com/',
      'https://u:p@news.example.com/a',
      'https://news.example.com/a//b',
      'https://news.example.com/a%20b',
      `https://news.example.com/${'x'.repeat(301)}`,
    ]) {
      expect(() => normalizeLiveStoryUrl(bad)).toThrow(BadRequestException);
    }
  });
});

describe('liveStoryUrlsOfScenes', () => {
  it('lists the stories the scenes follow, normalized, once each, at most four', () => {
    const scene = (props: Record<string, unknown>) => ({
      metadata: JSON.stringify({ chyron: props, clock: { show: true } }),
    });
    expect(
      liveStoryUrlsOfScenes(
        scene({ liveStoryUrl: 'https://news.example.com/b/' }),
        {
          metadata: { chyron: { liveStoryUrl: 'https://news.example.com/a' } },
        },
        scene({ liveStoryUrl: 'https://news.example.com/B' }),
        scene({ liveStoryUrl: 'half typed' }),
        scene({ liveStoryUrl: '  ' }),
        { metadata: 'not json' },
        { metadata: '[1]' },
        { metadata: { chyron: null, clock: 'text' } },
        null,
      ),
    ).toEqual(['https://news.example.com/a', 'https://news.example.com/b']);
    const many = {
      metadata: Object.fromEntries(
        ['e', 'd', 'c', 'b', 'a'].map((path) => [
          path,
          { liveStoryUrl: `https://news.example.com/${path}` },
        ]),
      ),
    };
    expect(liveStoryUrlsOfScenes(many)).toHaveLength(4);
  });
});

describe('parseLiveStory', () => {
  it('reads the updates newest first, at most five, skipping blocks without a headline', () => {
    const parsed = parseLiveStory(
      story([
        { headline: 'Three', timestamp: '2027-02-15T22:03:00Z' },
        { headline: 'One', timestamp: '2027-02-15T22:01:00Z' },
        { headline: ' ', timestamp: '2027-02-15T22:09:00Z' },
        { headline: 'Six', timestamp: '2027-02-15T22:06:00Z' },
        { headline: 'Two', timestamp: '2027-02-15T22:02:00Z' },
        { headline: 'Five', timestamp: '2027-02-15T22:05:00Z' },
        { headline: 'Four', timestamp: '2027-02-15T22:04:00Z' },
      ]),
    );
    expect(parsed.state).toBe('live');
    expect(parsed.updates.map((update) => update.headline)).toEqual([
      'Six',
      'Five',
      'Four',
      'Three',
      'Two',
    ]);
  });

  it('skips odd blocks and puts updates without a readable time last', () => {
    const parsed = parseLiveStory({
      layout: 'live-story',
      body: [
        null,
        'text',
        { type: 'liveUpdate', headline: 7, timestamp: '2027-02-15T22:00:00Z' },
        { type: 'liveUpdate', headline: 'Undated', timestamp: 42 },
        {
          type: 'liveUpdate',
          headline: 'Dated',
          timestamp: '2027-02-15T22:00:00Z',
        },
        { type: 'liveUpdate', headline: 'Also undated', timestamp: 'soon' },
      ],
    });
    expect(parsed.updates.map((update) => update.headline)).toEqual([
      'Dated',
      'Undated',
      'Also undated',
    ]);
    expect(parsed.updates[1]).toMatchObject({ timestamp: '', id: '|Undated' });
  });

  it('marks an ended story and ignores pages that are not live stories', () => {
    expect(
      parseLiveStory(
        story(
          [{ headline: 'End', timestamp: '2027-02-15T23:00:00Z' }],
          'offline',
        ),
      ).state,
    ).toBe('ended');
    expect(
      parseLiveStory({
        layout: 'article',
        body: [{ type: 'liveUpdate', headline: 'x', timestamp: 't' }],
      }),
    ).toEqual({ state: null, updates: [] });
    expect(parseLiveStory({ layout: 'live-story', body: 'nope' })).toEqual({
      state: 'live',
      updates: [],
    });
    expect(parseLiveStory(null)).toEqual({ state: null, updates: [] });
  });
});

describe('LiveStoriesService', () => {
  const URL_A = 'https://news.example.com/festival/final';
  let nowMs: number;
  let fetchBody: jest.Mock;
  let records: string[];
  let service: LiveStoriesService;

  // safeFetch's transport, faked: answers the JSON fetchBody gives, or the status it throws.
  const request = jest.fn();

  beforeEach(() => {
    nowMs = Date.parse('2027-02-15T22:00:00Z');
    records = [];
    fetchBody = jest.fn();
    service = new LiveStoriesService(
      {
        recordOutboundFetch: (path: string, result: string) =>
          records.push(`${path}:${result}`),
      } as never,
      {
        resolve: () =>
          Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
        request: request as never,
      },
      () => nowMs,
    );
    jest
      .spyOn(service as never, 'fetchJson' as never)
      .mockImplementation(((url: string) => fetchBody(url)) as never);
  });

  it('reads the JSON beside the page, once per ten seconds however many pages ask', async () => {
    fetchBody.mockResolvedValue(
      story([
        { headline: 'The final starts', timestamp: '2027-02-15T21:59:00Z' },
      ]),
    );
    const [a, b] = await Promise.all([
      service.getFeed(URL_A),
      service.getFeed(`${URL_A}/`),
    ]);
    expect(fetchBody).toHaveBeenCalledTimes(1);
    expect(fetchBody).toHaveBeenCalledWith(
      'https://news.example.com/content/json/articles/festival/final.json',
    );
    expect(a).toBe(b);
    expect(a).toMatchObject({
      url: URL_A,
      state: 'live',
      newestSeenAt: '2027-02-15T22:00:00.000Z',
    });
    nowMs += 9_000;
    await service.getFeed(URL_A);
    expect(fetchBody).toHaveBeenCalledTimes(1);
    nowMs += 2_000;
    await service.getFeed(URL_A);
    expect(fetchBody).toHaveBeenCalledTimes(2);
  });

  it('keeps the moment it first saw the newest update until a newer one arrives', async () => {
    fetchBody.mockResolvedValue(
      story([{ headline: 'One', timestamp: '2027-02-15T21:59:00Z' }]),
    );
    expect((await service.getFeed(URL_A)).newestSeenAt).toBe(
      '2027-02-15T22:00:00.000Z',
    );
    nowMs += 20_000;
    expect((await service.getFeed(URL_A)).newestSeenAt).toBe(
      '2027-02-15T22:00:00.000Z',
    );
    fetchBody.mockResolvedValue(
      story([
        { headline: 'Two', timestamp: '2027-02-15T22:00:10Z' },
        { headline: 'One', timestamp: '2027-02-15T21:59:00Z' },
      ]),
    );
    nowMs += 20_000;
    const feed = await service.getFeed(URL_A);
    expect(feed.updates[0].headline).toBe('Two');
    expect(feed.newestSeenAt).toBe('2027-02-15T22:00:40.000Z');
  });

  it('keeps the last good read when the story cannot be read, and shows nothing for a missing story', async () => {
    fetchBody.mockResolvedValueOnce(
      story([{ headline: 'One', timestamp: '2027-02-15T21:59:00Z' }]),
    );
    const good = await service.getFeed(URL_A);
    fetchBody.mockRejectedValueOnce(new OutboundRefusal('http_status', 503));
    nowMs += 11_000;
    expect(await service.getFeed(URL_A)).toBe(good);
    fetchBody.mockRejectedValueOnce(new SyntaxError('Unexpected token'));
    expect(
      (await service.getFeed('https://news.example.com/never')).updates,
    ).toEqual([]);
    fetchBody.mockRejectedValueOnce(new OutboundRefusal('http_status', 404));
    expect(
      await service.getFeed('https://news.example.com/gone'),
    ).toMatchObject({ state: null, updates: [], newestSeenAt: null });
    fetchBody.mockRejectedValueOnce('odd');
    expect(
      (await service.getFeed('https://news.example.com/odd')).updates,
    ).toEqual([]);
  });

  it('forgets the least recently asked story beyond fifty', async () => {
    fetchBody.mockResolvedValue(story([]));
    for (let index = 0; index < 51; index += 1)
      await service.getFeed(`https://news.example.com/s/${index}`);
    fetchBody.mockClear();
    await service.getFeed('https://news.example.com/s/50');
    expect(fetchBody).not.toHaveBeenCalled();
    await service.getFeed('https://news.example.com/s/0');
    expect(fetchBody).toHaveBeenCalledTimes(1);
  });
});
