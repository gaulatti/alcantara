import { describe, expect, it, vi } from 'vitest';
import {
  liveStoryTextSequence,
  liveStoryUrlOf,
  liveStoryUrlsOfScenes,
  loadProgramLiveStories,
  normalizeLiveStoryUrl,
  withLiveStoryText,
  type LiveStoryFeed
} from './liveStoryChyron';

const URL_A = 'https://news.example.com/festival/final';

const feed = (overrides: Partial<LiveStoryFeed> = {}): LiveStoryFeed => ({
  url: URL_A,
  state: 'live',
  updates: [
    { id: '2027-02-15T22:05:00Z|The winner is announced', headline: 'The winner is announced', timestamp: '2027-02-15T22:05:00Z' },
    { id: '2027-02-15T22:01:00Z|The top five', headline: 'The top five', timestamp: '2027-02-15T22:01:00Z' }
  ],
  newestSeenAt: '2027-02-15T22:05:10.000Z',
  fetchedAt: '2027-02-15T22:05:12.000Z',
  ...overrides
});

const operatorText = { mode: 'manual', items: [{ id: 'own', kind: 'preset', text: 'Live tonight' }], activeItemId: 'own' };

describe('the live story a component follows', () => {
  it('normalizes a pasted page address the way the backend keys it', () => {
    expect(normalizeLiveStoryUrl(' https://News.Example.com/Festival/Final/?x=1#top ')).toBe(URL_A);
    expect(normalizeLiveStoryUrl('https://news.example.com/festival/final.json')).toBe(URL_A);
    expect(normalizeLiveStoryUrl(' festival/final ')).toBe('festival/final');
    expect(normalizeLiveStoryUrl('http://news.example.com/a')).toBe('http://news.example.com/a');
    expect(normalizeLiveStoryUrl('https://news.example.com/')).toBe('https://news.example.com/');
  });

  it('reads the address from the props', () => {
    expect(liveStoryUrlOf({ liveStoryUrl: `${URL_A}/` })).toBe(URL_A);
    expect(liveStoryUrlOf({ liveStoryUrl: '  ' })).toBeNull();
    expect(liveStoryUrlOf({ liveStoryUrl: 3 })).toBeNull();
    expect(liveStoryUrlOf(null)).toBeNull();
  });

  it('lists the stories the active and staged scenes follow, once each', () => {
    const scene = (props: unknown) => ({ metadata: JSON.stringify({ chyron: props, clock: { show: true } }) });
    expect(
      liveStoryUrlsOfScenes(
        scene({ liveStoryUrl: 'https://news.example.com/b' }),
        scene({ liveStoryUrl: 'https://news.example.com/a' }),
        scene({ liveStoryUrl: 'https://news.example.com/B/' }),
        null,
        { metadata: 'not json' },
        { metadata: { chyron: { liveStoryUrl: 'https://news.example.com/c' } } }
      )
    ).toEqual(['https://news.example.com/a', 'https://news.example.com/b', 'https://news.example.com/c']);
    expect(liveStoryUrlsOfScenes(undefined, { metadata: '[1]' }, { metadata: 7 })).toEqual([]);
  });
});

describe('the text from the story', () => {
  it('is the newest headline while the story is live', () => {
    expect(liveStoryTextSequence(feed())).toEqual({
      mode: 'manual',
      items: [{ id: 'live-story:2027-02-15T22:05:00Z|The winner is announced', kind: 'preset', text: 'The winner is announced', useMarquee: false }],
      activeItemId: 'live-story:2027-02-15T22:05:00Z|The winner is announced'
    });
  });

  it('is nothing once the story ended, before its first update, or before it was read', () => {
    expect(liveStoryTextSequence(feed({ state: 'ended' }))).toBeNull();
    expect(liveStoryTextSequence(feed({ updates: [] }))).toBeNull();
    expect(liveStoryTextSequence(undefined)).toBeNull();
  });

  it("replaces the operator's text only while there is a headline, and only for the component that follows", () => {
    const metadata = { chyron: { liveStoryUrl: `${URL_A}/`, textSequence: operatorText, ctaSequence: 'cta' }, clock: { a: 1 } };
    const live = withLiveStoryText(metadata, { [URL_A]: feed() });
    expect(live.chyron.textSequence.items[0].text).toBe('The winner is announced');
    expect(live.chyron.ctaSequence).toBe('cta');
    expect(live.clock).toBe(metadata.clock);
    expect(metadata.chyron.textSequence).toBe(operatorText);
    expect(withLiveStoryText(metadata, { [URL_A]: feed({ state: 'ended' }) })).toBe(metadata);
    expect(withLiveStoryText(metadata, {})).toBe(metadata);
    expect(withLiveStoryText(null as unknown as Record<string, unknown>, { [URL_A]: feed() })).toBeNull();
    const unlinked = { chyron: { textSequence: operatorText } };
    expect(withLiveStoryText(unlinked, { [URL_A]: feed() })).toBe(unlinked);
  });
});

describe('loadProgramLiveStories', () => {
  it("asks the backend for the program's stories", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ feeds: [feed()] }) });
    await expect(loadProgramLiveStories('main show', fetchImpl as unknown as typeof fetch)).resolves.toEqual([feed()]);
    expect(String(fetchImpl.mock.calls[0][0])).toMatch(/\/program\/main%20show\/live-stories$/);
  });

  it('fails on an error status or an answer without feeds', async () => {
    await expect(loadProgramLiveStories('main', vi.fn().mockResolvedValue({ ok: false, status: 500 }) as unknown as typeof fetch)).rejects.toThrow('HTTP 500');
    await expect(
      loadProgramLiveStories('main', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) }) as unknown as typeof fetch)
    ).rejects.toThrow('did not list feeds');
  });
});
