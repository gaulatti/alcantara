import { apiUrl } from './apiBaseUrl';

/**
 * A chyron that follows a live story (`liveStoryUrl` in its props) shows the story's newest update as its headline,
 * straight to air. The backend reads the stories the program's on-air and staged scenes follow, at most every ten
 * seconds, and the program page asks it every fifteen. The operator's own text comes back when the story ends, has no
 * update yet, or the address is cleared.
 */
export const LIVE_STORY_POLL_MS = 15_000;

export interface LiveStoryFeedUpdate {
  id: string;
  headline: string;
  timestamp: string;
}

/** One story of `GET /program/:programId/live-stories`. */
export interface LiveStoryFeed {
  url: string;
  state: 'live' | 'ended' | null;
  updates: LiveStoryFeedUpdate[];
  newestSeenAt: string | null;
  fetchedAt: string;
}

/**
 * A story page address as the backend keys it: `https://host/path`, lower case, without query, fragment, trailing
 * slash or `.json`. Anything that is not an https page address is returned trimmed, and follows nothing.
 */
export function normalizeLiveStoryUrl(value: string): string {
  const trimmed = value.trim();
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.toLowerCase().replace(/\.json$/, '').replace(/^\/+|\/+$/g, '');
    if (parsed.protocol !== 'https:' || !path) return trimmed;
    return `https://${parsed.host.toLowerCase()}/${path}`;
  } catch {
    return trimmed;
  }
}

/** The story a component follows, normalized, or null. */
export function liveStoryUrlOf(props: unknown): string | null {
  if (!props || typeof props !== 'object') return null;
  const value = (props as Record<string, unknown>).liveStoryUrl;
  return typeof value === 'string' && value.trim() ? normalizeLiveStoryUrl(value) : null;
}

function parseMetadata(metadata: unknown): Record<string, unknown> | null {
  if (typeof metadata === 'string') {
    try {
      const parsed: unknown = JSON.parse(metadata);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : null;
}

/** Every story the given scenes follow, sorted and without repeats: the key the page polls on. */
export function liveStoryUrlsOfScenes(...scenes: Array<{ metadata?: unknown } | null | undefined>): string[] {
  const urls = new Set<string>();
  for (const scene of scenes) {
    const metadata = parseMetadata(scene?.metadata);
    if (!metadata) continue;
    for (const props of Object.values(metadata)) {
      const url = liveStoryUrlOf(props);
      if (url) urls.add(url);
    }
  }
  return [...urls].sort();
}

export async function loadProgramLiveStories(programId: string, fetchImpl: typeof fetch = fetch): Promise<LiveStoryFeed[]> {
  const res = await fetchImpl(apiUrl(`/program/${encodeURIComponent(programId)}/live-stories`));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { feeds?: unknown };
  if (!body || !Array.isArray(body.feeds)) throw new Error('The live stories answer did not list feeds');
  return body.feeds as LiveStoryFeed[];
}

/** The chyron text for a live story: its newest headline, or null while there is nothing to put on air. */
export function liveStoryTextSequence(feed: LiveStoryFeed | null | undefined) {
  const newest = feed?.state === 'live' ? feed.updates[0] : undefined;
  if (!newest?.headline.trim()) return null;
  const id = `live-story:${newest.id}`;
  return { mode: 'manual' as const, items: [{ id, kind: 'preset' as const, text: newest.headline, useMarquee: false }], activeItemId: id };
}

/** Scene metadata with every live-story component's text taken from its story; anything else is returned as it was. */
export function withLiveStoryText<T extends Record<string, any>>(metadata: T, feeds: Record<string, LiveStoryFeed | undefined>): T {
  let next: T = metadata;
  for (const [componentType, props] of Object.entries(metadata ?? {})) {
    const url = liveStoryUrlOf(props);
    if (!url) continue;
    const textSequence = liveStoryTextSequence(feeds[url]);
    if (!textSequence) continue;
    next = { ...next, [componentType]: { ...props, textSequence } };
  }
  return next;
}
