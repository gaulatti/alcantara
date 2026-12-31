import { apiUrl } from './apiBaseUrl';

export const GALLERY_POLL_MS = 15_000;
export const DEFAULT_GALLERY_PHOTO_LIMIT = 20;
export const MAX_GALLERY_PHOTO_LIMIT = 100;

export function normalizeGalleryPhotoLimit(value: unknown): number {
  return Number.isInteger(value as number)
    ? Math.max(1, Math.min(MAX_GALLERY_PHOTO_LIMIT, value as number))
    : DEFAULT_GALLERY_PHOTO_LIMIT;
}

export interface GalleryPhoto { id: string | number; url: string; alt?: string; caption?: string; photographer?: string }
export interface GalleryFeed { url: string; galleryId: string; name: string; state: 'open' | 'closed'; photos: GalleryPhoto[]; photoCount: number; fetchedAt: string }

export function normalizeGalleryUrl(value: string): string {
  const trimmed = value.trim();
  try {
    const parsed = new URL(trimmed);
    const match = parsed.pathname.match(/^\/mediathek\/([^/]+)\/?$/i);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !match) return trimmed;
    return `https://${parsed.host.toLowerCase()}/mediathek/${match[1]}`;
  } catch { return trimmed; }
}

export function galleryUrlOf(props: unknown): string | null {
  if (!props || typeof props !== 'object') return null;
  const value = (props as Record<string, unknown>).galleryUrl;
  return typeof value === 'string' && value.trim() ? normalizeGalleryUrl(value) : null;
}

export function galleryUrlsOfScenes(...scenes: Array<{ metadata?: unknown } | null | undefined>): string[] {
  const urls = new Set<string>();
  for (const scene of scenes) {
    let metadata = scene?.metadata;
    if (typeof metadata === 'string') { try { metadata = JSON.parse(metadata); } catch { continue; } }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) continue;
    for (const props of Object.values(metadata as Record<string, unknown>)) {
      const url = galleryUrlOf(props);
      if (url) urls.add(url);
    }
  }
  return [...urls].sort().slice(0, 4);
}

export async function preloadGalleryPhotos(photos: readonly GalleryPhoto[]): Promise<GalleryPhoto[]> {
  return Promise.all(photos.map(photo => new Promise<GalleryPhoto | null>(resolve => {
    const image = new Image();
    const timer = setTimeout(() => finish(null), 5_000);
    const finish = (result: GalleryPhoto | null) => { clearTimeout(timer); image.onload = null; image.onerror = null; resolve(result); };
    image.onload = () => finish(photo);
    image.onerror = () => finish(null);
    image.src = photo.url;
  }))).then(loaded => loaded.filter((photo): photo is GalleryPhoto => photo !== null));
}

export function mergeGalleryPhotos(current: readonly GalleryPhoto[], incoming: readonly GalleryPhoto[], currentUrl: string | null): GalleryPhoto[] {
  const incomingByUrl = new Map(incoming.map(photo => [photo.url, photo]));
  const currentPhoto = currentUrl ? incomingByUrl.get(currentUrl) ?? current.find(photo => photo.url === currentUrl) : undefined;
  const retained = current
    .filter(photo => incomingByUrl.has(photo.url) || photo.url === currentUrl)
    .map(photo => incomingByUrl.get(photo.url) ?? photo)
    .filter(photo => photo.url !== currentUrl);
  const known = new Set(retained.map(photo => photo.url));
  const additions = incoming.filter(photo => photo.url !== currentUrl && !known.has(photo.url));
  return currentPhoto ? [currentPhoto, ...retained, ...additions] : [...retained, ...additions];
}

export async function loadProgramGalleries(programId: string, fetchImpl: typeof fetch = fetch): Promise<GalleryFeed[]> {
  const response = await fetchImpl(apiUrl(`/program/${encodeURIComponent(programId)}/galleries`));
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json() as { feeds?: unknown };
  if (!body || !Array.isArray(body.feeds)) throw new Error('The galleries answer did not list feeds');
  return body.feeds as GalleryFeed[];
}

// The endpoint owns closed-gallery membership; every poll retries image preloads,
// including photos that failed to load during an earlier closed-feed read.
export async function loadPreloadedProgramGalleries(programId: string, fetchImpl: typeof fetch = fetch): Promise<GalleryFeed[]> {
  const feeds = await loadProgramGalleries(programId, fetchImpl);
  return Promise.all(feeds.map(async feed => ({ ...feed, photos: await preloadGalleryPhotos(feed.photos) })));
}

/** Feed updates change future rotation only; the displayed frame belongs to the playback clock. */
export class GalleryRotation {
  current: string | null = null;
  private urls: string[] = [];
  private arrivals: string[] = [];
  update(urls: readonly string[]) {
    const unique = [...new Set(urls)];
    const known = new Set(this.urls);
    this.arrivals = [...unique.filter(url => !known.has(url) && url !== this.current), ...this.arrivals.filter(url => unique.includes(url))];
    this.urls = unique;
    if (!this.current) this.current = this.arrivals.shift() ?? unique[0] ?? null;
    return this.current;
  }
  advance(shuffle = false, random = Math.random) {
    const arrival = this.arrivals.shift();
    const alternatives = this.urls.filter(url => url !== this.current);
    this.current = arrival ?? (shuffle && alternatives.length
      ? alternatives[Math.floor(random() * alternatives.length)]
      : this.urls[(this.urls.indexOf(this.current ?? '') + 1) % this.urls.length]) ?? null;
    return this.current;
  }
}
