import { LiveStoriesService } from './live-stories.service';
import { safeFetch } from '../outbound/safe-fetch';

jest.mock('../outbound/safe-fetch', () => ({
  ...jest.requireActual('../outbound/safe-fetch'),
  safeFetch: jest.fn(),
}));

describe('LiveStoriesService reading a story', () => {
  it('fetches the JSON under the outbound policy and counts the result', async () => {
    const records: string[] = [];
    const deps = { resolve: jest.fn() };
    (safeFetch as jest.Mock).mockImplementation(
      (
        _url: string,
        options: { allowContentType: (t: string) => boolean },
        given: { record: (p: string, r: string) => void },
      ) => {
        expect(options.allowContentType('application/json')).toBe(true);
        expect(options.allowContentType('text/html')).toBe(false);
        given.record('live_story', 'ok');
        return Promise.resolve({
          status: 200,
          body: Buffer.from(
            JSON.stringify({
              layout: 'live-story',
              body: [
                {
                  type: 'liveUpdate',
                  headline: 'Hi',
                  timestamp: '2027-01-01T00:00:00Z',
                },
              ],
            }),
          ),
        });
      },
    );
    const service = new LiveStoriesService(
      {
        recordOutboundFetch: (p: string, r: string) =>
          records.push(`${p}:${r}`),
      } as never,
      deps as never,
    );
    const feed = await service.getFeed('https://news.example.com/a/b');
    expect(feed.updates[0].headline).toBe('Hi');
    const [url, options, given] = (safeFetch as jest.Mock).mock.calls[0];
    expect(url).toBe('https://news.example.com/content/json/articles/a/b.json');
    expect(options).toMatchObject({
      path: 'live_story',
      maxBytes: 2097152,
      timeoutMs: 5000,
      maxRedirects: 2,
      headers: { Accept: 'application/json' },
    });
    expect(given.resolve).toBe(deps.resolve);
    expect(records).toEqual(['live_story:ok']);
  });

  it('works without metrics or dependencies', async () => {
    (safeFetch as jest.Mock).mockImplementation(
      (
        _u: string,
        _o: unknown,
        given: { record: (p: string, r: string) => void },
      ) => {
        given.record('live_story', 'ok');
        return Promise.resolve({ status: 200, body: Buffer.from('{}') });
      },
    );
    await expect(
      new LiveStoriesService().getFeed('https://news.example.com/a'),
    ).resolves.toMatchObject({ state: null, updates: [] });
  });
});
