import { BadRequestException, Logger } from '@nestjs/common';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import {
  OutboundRefusal,
  safeFetch,
  type SafeFetchDeps,
} from '../outbound/safe-fetch';
import { Counter } from 'prom-client';
import { isIP } from 'node:net';
import { unsafeAddress } from '../outbound/address-policy';

const FRESH_MS = 10_000;
const MAX_GALLERIES = 50;
const MAX_PHOTOS = 100;
const ID = /^[A-Za-z0-9_-]{1,160}$/;

export interface GalleryPhoto {
  id: string | number;
  url: string;
  width?: number;
  height?: number;
  alt?: string;
  caption?: string;
  photographer?: string;
  capturedAt?: string | null;
}
export interface GalleryFeed {
  url: string;
  galleryId: string;
  name: string;
  state: 'open' | 'closed';
  photos: GalleryPhoto[];
  photoCount: number;
  fetchedAt: string;
}
type Entry = {
  feed: GalleryFeed | null;
  at: number;
  pending: Promise<GalleryFeed> | null;
};

export function normalizeGalleryUrl(value: unknown): {
  url: string;
  jsonUrl: string;
  galleryId: string;
} {
  if (typeof value !== 'string' || !value.trim())
    throw new BadRequestException('galleryUrl is required');
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new BadRequestException(
      'galleryUrl must be an https gallery page address',
    );
  }
  const match = parsed.pathname.match(/^\/mediathek\/([^/]+)\/?$/i);
  const galleryId = match?.[1] ?? '';
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    !ID.test(galleryId) ||
    (isIP(parsed.hostname) !== 0 && unsafeAddress(parsed.hostname))
  )
    throw new BadRequestException(
      'galleryUrl must be an https gallery page address',
    );
  const origin = `https://${parsed.host.toLowerCase()}`;
  return {
    url: `${origin}/mediathek/${galleryId}`,
    jsonUrl: `${origin}/content/json/galleries/${galleryId}.json`,
    galleryId,
  };
}

export function galleryUrlsOfScenes(...scenes: unknown[]): string[] {
  const urls = new Set<string>();
  for (const scene of scenes) {
    const raw =
      scene && typeof scene === 'object'
        ? (scene as { metadata?: unknown }).metadata
        : undefined;
    let metadata = raw;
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
          ? (props as Record<string, unknown>).galleryUrl
          : undefined;
      if (typeof value !== 'string' || !value.trim()) continue;
      try {
        urls.add(normalizeGalleryUrl(value).url);
      } catch {
        /* Ignore incomplete editor values. */
      }
    }
  }
  return [...urls].slice(0, 4);
}

function parseFeed(
  payload: unknown,
  galleryId: string,
): Pick<GalleryFeed, 'name' | 'state' | 'photos' | 'photoCount'> {
  const record =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>)
      : {};
  if (
    record.version !== 1 ||
    record.galleryId !== galleryId ||
    (record.state !== 'open' && record.state !== 'closed')
  )
    throw new Error('invalid gallery feed');
  const sourcePhotos = Array.isArray(record.photos) ? record.photos : [];
  const photos: GalleryPhoto[] = sourcePhotos
    .flatMap((photo) => {
      if (!photo || typeof photo !== 'object') return [];
      const item = photo as Record<string, unknown>;
      if (
        (typeof item.id !== 'string' && typeof item.id !== 'number') ||
        typeof item.url !== 'string' ||
        !item.url.trim()
      )
        return [];
      return [
        {
          id: item.id,
          url: item.url,
          ...(typeof item.width === 'number' ? { width: item.width } : {}),
          ...(typeof item.height === 'number' ? { height: item.height } : {}),
          ...(typeof item.alt === 'string' ? { alt: item.alt } : {}),
          ...(typeof item.caption === 'string'
            ? { caption: item.caption }
            : {}),
          ...(typeof item.photographer === 'string'
            ? { photographer: item.photographer }
            : {}),
          ...(typeof item.capturedAt === 'string' || item.capturedAt === null
            ? { capturedAt: item.capturedAt }
            : {}),
        },
      ];
    })
    .slice(0, MAX_PHOTOS);
  return {
    name: typeof record.name === 'string' ? record.name : '',
    state: record.state,
    photos,
    photoCount: sourcePhotos.length,
  };
}

export class GalleriesService {
  private readonly logger = new Logger(GalleriesService.name);
  private readonly entries = new Map<string, Entry>();
  private readonly reads?: Counter<'result'>;
  constructor(
    private readonly metrics?: ManagedMetricsService,
    private readonly outboundDeps: SafeFetchDeps = {},
    private readonly now: () => number = Date.now,
  ) {
    if (metrics?.registry)
      this.reads = new Counter({
        name: 'alcantara_gallery_reads_total',
        help: 'Gallery feed reads including payload validation.',
        labelNames: ['result'],
        registers: [metrics.registry],
      });
  }

  async getFeed(rawUrl: unknown, limit = MAX_PHOTOS): Promise<GalleryFeed> {
    const { url, jsonUrl, galleryId } = normalizeGalleryUrl(rawUrl);
    const count = Number.isInteger(limit)
      ? Math.max(1, Math.min(MAX_PHOTOS, limit))
      : 20;
    const cached = this.entries.get(url);
    if (cached?.feed && this.now() - cached.at < FRESH_MS)
      return { ...cached.feed, photos: cached.feed.photos.slice(0, count) };
    if (cached?.pending)
      return cached.pending.then((feed) => ({
        ...feed,
        photos: feed.photos.slice(0, count),
      }));
    const entry: Entry = cached ?? { feed: null, at: 0, pending: null };
    const pending = this.refresh(url, jsonUrl, galleryId, entry).finally(() => {
      entry.pending = null;
    });
    entry.pending = pending;
    this.entries.delete(url);
    this.entries.set(url, entry);
    if (this.entries.size > MAX_GALLERIES) {
      for (const [key, value] of this.entries) {
        if (!value.pending && this.now() - value.at >= FRESH_MS)
          this.entries.delete(key);
        if (this.entries.size <= MAX_GALLERIES) break;
      }
    }
    const feed = await pending;
    return { ...feed, photos: feed.photos.slice(0, count) };
  }

  private async refresh(
    url: string,
    jsonUrl: string,
    galleryId: string,
    entry: Entry,
  ): Promise<GalleryFeed> {
    try {
      const response = await safeFetch(
        jsonUrl,
        {
          path: 'gallery',
          headers: { Accept: 'application/json' },
          maxBytes: 2 * 1024 * 1024,
          timeoutMs: 5_000,
          maxRedirects: 2,
          allowContentType: (type) => type === 'application/json',
        },
        {
          ...this.outboundDeps,
          record: (path, result) =>
            this.metrics?.recordOutboundFetch(path, result),
        },
      );
      const parsed = parseFeed(
        JSON.parse(response.body.toString('utf8')) as unknown,
        galleryId,
      );
      const photos =
        parsed.state === 'closed' && entry.feed
          ? entry.feed.photos
          : parsed.photos;
      const photoCount =
        parsed.state === 'closed' && entry.feed
          ? entry.feed.photoCount
          : parsed.photoCount;
      const feed: GalleryFeed = {
        url,
        galleryId,
        name: parsed.name,
        state: parsed.state,
        photos,
        photoCount,
        fetchedAt: new Date(this.now()).toISOString(),
      };
      this.reads?.inc({ result: 'ok' });
      entry.feed = feed;
      entry.at = this.now();
      return feed;
    } catch (error) {
      this.reads?.inc({ result: 'error' });
      // Failed reads are also rate limited. The feed itself remains the last good value.
      entry.at = this.now();
      if (error instanceof OutboundRefusal && error.upstreamStatus === 404) {
        const feed = entry.feed ?? {
          url,
          galleryId,
          name: '',
          state: 'open' as const,
          photos: [],
          photoCount: 0,
          fetchedAt: new Date(this.now()).toISOString(),
        };
        entry.feed = feed;
        entry.at = this.now();
        return feed;
      }
      this.logger.warn(
        `Gallery feed could not be read: ${error instanceof OutboundRefusal ? error.reason : 'unavailable'}`,
      );
      if (entry.feed) return entry.feed;
      const feed: GalleryFeed = {
        url,
        galleryId,
        name: '',
        state: 'open',
        photos: [],
        photoCount: 0,
        fetchedAt: new Date(this.now()).toISOString(),
      };
      entry.feed = feed;
      return feed;
    }
  }
}
