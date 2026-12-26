import { apiUrl } from './apiBaseUrl';

interface LabelImagesPayload {
  images?: Array<{ imageUrl?: unknown; position?: unknown }>;
}

/** Labels kept: the song on and the one after it, with room for duets. */
const KEEP = 12;
const loaded = new Map<string, string[]>();
/** The pictures being kept in memory, so the browser does not drop them before they are shown. */
const pictures = new Map<string, HTMLImageElement[]>();

/** A label's image URLs as last loaded on this page, or null. */
export function loadedLabelImageUrls(labelId: string): string[] | null {
  return loaded.get(labelId) ?? null;
}

/** Reads a label's image URLs, in saved order. */
export async function loadLabelImageUrls(labelId: string): Promise<string[]> {
  const response = await fetch(apiUrl(`/media-labels/${encodeURIComponent(labelId)}/images`));
  if (!response.ok) throw new Error(`Media label ${labelId}: HTTP ${response.status}`);
  const payload = (await response.json()) as LabelImagesPayload;
  const images = Array.isArray(payload.images) ? [...payload.images] : [];
  images.sort((left, right) => Number(left.position) - Number(right.position));
  const urls = images.map((image) => (typeof image.imageUrl === 'string' ? image.imageUrl.trim() : '')).filter(Boolean);
  loaded.delete(labelId);
  loaded.set(labelId, urls);
  for (const id of loaded.keys()) {
    if (loaded.size <= KEEP) break;
    loaded.delete(id);
    pictures.delete(id);
  }
  return urls;
}

/** Loads a label and its first pictures ahead of the scene that shows them. A failure is left to that scene. */
export async function preloadLabelImages(labelId: string, count = 4): Promise<void> {
  try {
    const urls = await loadLabelImageUrls(labelId);
    pictures.set(
      labelId,
      urls.slice(0, count).map((url) => {
        const picture = new Image();
        picture.src = url;
        return picture;
      })
    );
  } catch {
    // The scene reads the label itself when it is shown.
  }
}

/** Forgets every label loaded on this page. */
export function forgetLabelImages(): void {
  loaded.clear();
  pictures.clear();
}
