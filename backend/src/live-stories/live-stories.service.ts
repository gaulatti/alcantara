import { BadRequestException, Logger } from '@nestjs/common';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import {
  OutboundRefusal,
  safeFetch,
  type SafeFetchDeps,
} from '../outbound/safe-fetch';

/**
 * Where a story page publishes its JSON, beside the page: `https://site/news/the-final` is read from
 * `https://site/content/json/articles/news/the-final.json` (the static article JSON the site's CMS writes).
 */
const ARTICLE_JSON_PREFIX = '/content/json/articles/';
/** A story is read again only after this long, however many program pages ask. */
const FRESH_MS = 10_000;
const FETCH_TIMEOUT_MS = 5_000;
const FETCH_MAX_BYTES = 2 * 1024 * 1024;
const FETCH_MAX_REDIRECTS = 2;
/** Updates the feed carries, newest first. */
const MAX_UPDATES = 5;
/** Stories remembered at once; the least recently asked is forgotten first. */
const MAX_STORIES = 50;
const STORY_PATH = /^[a-z0-9](?:[a-z0-9_-]|\/(?!\/))*$/;

export interface LiveStoryUpdate {
  /** Stable for one update: its time and headline. */
  id: string;
  headline: string;
  timestamp: string;
}

/** `GET /live-stories/feed?url=…`: the newest updates of a live story page. */
export interface LiveStoryFeed {
  /** The story page, as normalized: `https://site/news/the-final`. */
  url: string;
  /** `live` while the story is open, `ended` once the newsroom closed it, `null` when the page is not a live story. */
  state: 'live' | 'ended' | null;
  updates: LiveStoryUpdate[];
  /**
   * When this server first saw the newest update (ISO): the moment it went on air, the same for every program page.
   */
  newestSeenAt: string | null;
  fetchedAt: string;
}

interface CachedStory {
  feed: LiveStoryFeed | null;
  fetchedAtMs: number;
  pending: Promise<LiveStoryFeed> | null;
}

/** A story page as an operator pastes it, reduced to `https://host/path`, with the JSON beside it. */
export function normalizeLiveStoryUrl(value: unknown): {
  url: string;
  jsonUrl: string;
} {
  if (typeof value !== 'string' || !value.trim())
    throw new BadRequestException('url is required');
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new BadRequestException(
      'url must be the address of a live story page',
    );
  }
  const path = parsed.pathname
    .toLowerCase()
    .replace(/\.json$/, '')
    .replace(/^\/+|\/+$/g, '');
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    !path ||
    path.length > 300 ||
    !STORY_PATH.test(path)
  ) {
    throw new BadRequestException(
      'url must be the https address of a live story page',
    );
  }
  const origin = `https://${parsed.host.toLowerCase()}`;
  return {
    url: `${origin}/${path}`,
    jsonUrl: `${origin}${ARTICLE_JSON_PREFIX}${path}.json`,
  };
}

/** Stories followed at once by one program; a scene listing more is cut to the first ones. */
const MAX_PROGRAM_STORIES = 4;

/** Every story the given scenes follow (any component's `liveStoryUrl`), normalized, without repeats. */
export function liveStoryUrlsOfScenes(...scenes: unknown[]): string[] {
  const urls = new Set<string>();
  for (const scene of scenes) {
    const raw =
      scene && typeof scene === 'object'
        ? (scene as { metadata?: unknown }).metadata
        : undefined;
    let metadata: unknown = raw;
    if (typeof raw === 'string') {
      try {
        metadata = JSON.parse(raw);
      } catch {
        continue;
      }
    }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
      continue;
    for (const props of Object.values(metadata as Record<string, unknown>)) {
      const value =
        props && typeof props === 'object'
          ? (props as Record<string, unknown>).liveStoryUrl
          : undefined;
      if (typeof value !== 'string' || !value.trim()) continue;
      try {
        urls.add(normalizeLiveStoryUrl(value).url);
      } catch {
        // A half-typed or foreign address follows nothing.
      }
    }
  }
  return [...urls].sort().slice(0, MAX_PROGRAM_STORIES);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/** The story's updates and state, from the published page JSON (the `live-story` layout's `liveUpdate` blocks). */
export function parseLiveStory(
  payload: unknown,
): Pick<LiveStoryFeed, 'state' | 'updates'> {
  const page =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>)
      : {};
  if (page.layout !== 'live-story') return { state: null, updates: [] };
  const state = page.statusVariant === 'offline' ? 'ended' : 'live';
  const blocks: unknown[] = Array.isArray(page.body) ? page.body : [];
  const updates: LiveStoryUpdate[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const record = block as Record<string, unknown>;
    if (record.type !== 'liveUpdate') continue;
    const headline = text(record.headline);
    const timestamp = text(record.timestamp);
    if (!headline) continue;
    updates.push({ id: `${timestamp}|${headline}`, headline, timestamp });
  }
  updates.sort(
    (a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0),
  );
  return { state, updates: updates.slice(0, MAX_UPDATES) };
}

/** Built by LiveStoriesModule's factory, so it carries no injection metadata. */
export class LiveStoriesService {
  private readonly logger = new Logger(LiveStoriesService.name);
  private readonly stories = new Map<string, CachedStory>();

  constructor(
    private readonly metrics?: ManagedMetricsService,
    private readonly outboundDeps: SafeFetchDeps = {},
    private readonly now: () => number = Date.now,
  ) {}

  async getFeed(rawUrl: unknown): Promise<LiveStoryFeed> {
    const { url, jsonUrl } = normalizeLiveStoryUrl(rawUrl);
    const cached = this.stories.get(url);
    if (cached) {
      this.stories.delete(url);
      this.stories.set(url, cached);
      if (cached.feed && this.now() - cached.fetchedAtMs < FRESH_MS)
        return cached.feed;
      if (cached.pending) return cached.pending;
    }
    const entry: CachedStory = cached ?? {
      feed: null,
      fetchedAtMs: 0,
      pending: null,
    };
    entry.pending = this.refresh(url, jsonUrl, entry).finally(() => {
      entry.pending = null;
    });
    this.stories.set(url, entry);
    while (this.stories.size > MAX_STORIES) {
      const oldest = this.stories.keys().next().value as string;
      this.stories.delete(oldest);
    }
    return entry.pending;
  }

  private async refresh(
    url: string,
    jsonUrl: string,
    entry: CachedStory,
  ): Promise<LiveStoryFeed> {
    try {
      return this.store(
        entry,
        url,
        parseLiveStory(await this.fetchJson(jsonUrl)),
      );
    } catch (err) {
      if (err instanceof OutboundRefusal && err.upstreamStatus === 404)
        return this.store(entry, url, { state: null, updates: [] });
      const reason =
        err instanceof OutboundRefusal
          ? err.reason
          : err instanceof Error
            ? err.message
            : String(err);
      this.logger.warn(`Live story ${url} could not be read: ${reason}`);
      // The last good read stays on air; a story never read yet shows nothing.
      if (entry.feed) return entry.feed;
      return {
        url,
        state: null,
        updates: [],
        newestSeenAt: null,
        fetchedAt: new Date(this.now()).toISOString(),
      };
    }
  }

  /** The story JSON, under the outbound policy (https, public addresses, a deadline, a byte cap, JSON only). */
  private async fetchJson(jsonUrl: string): Promise<unknown> {
    const response = await safeFetch(
      jsonUrl,
      {
        path: 'live_story',
        headers: { Accept: 'application/json' },
        maxBytes: FETCH_MAX_BYTES,
        timeoutMs: FETCH_TIMEOUT_MS,
        maxRedirects: FETCH_MAX_REDIRECTS,
        allowContentType: (mediaType) => mediaType === 'application/json',
      },
      {
        ...this.outboundDeps,
        record: (path, result) =>
          this.metrics?.recordOutboundFetch(path, result),
      },
    );
    return JSON.parse(response.body.toString('utf8')) as unknown;
  }

  private store(
    entry: CachedStory,
    url: string,
    parsed: Pick<LiveStoryFeed, 'state' | 'updates'>,
  ): LiveStoryFeed {
    const nowMs = this.now();
    const newest = parsed.updates[0]?.id ?? null;
    const previous = entry.feed;
    const newestSeenAt =
      newest === null
        ? null
        : previous?.updates[0]?.id === newest && previous.newestSeenAt
          ? previous.newestSeenAt
          : new Date(nowMs).toISOString();
    const feed: LiveStoryFeed = {
      url,
      ...parsed,
      newestSeenAt,
      fetchedAt: new Date(nowMs).toISOString(),
    };
    entry.feed = feed;
    entry.fetchedAtMs = nowMs;
    return feed;
  }
}
