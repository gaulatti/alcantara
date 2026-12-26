import { afterEach, expect, it, vi } from 'vitest';
import { loadedLabelImageUrls, preloadLabelImages } from './labelImages';
import { sceneLabelIds } from './programSlideshow';

afterEach(() => vi.unstubAllGlobals());

const answer = (urls: string[]) => Response.json({ images: urls.map((imageUrl, index) => ({ imageUrl, position: urls.length - index })) });

it('keeps a label loaded ahead, in saved order', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => answer(['https://a/2.jpg', 'https://a/1.jpg'])));
  expect(loadedLabelImageUrls('next')).toBeNull();
  await preloadLabelImages('next');
  expect(loadedLabelImageUrls('next')).toEqual(['https://a/1.jpg', 'https://a/2.jpg']);
});

it('leaves a label that cannot be loaded to the scene', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 500 })));
  await preloadLabelImages('broken');
  expect(loadedLabelImageUrls('broken')).toBeNull();
});

it('forgets the oldest labels', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => answer(['https://a/1.jpg'])));
  for (let index = 0; index < 13; index += 1) await preloadLabelImages(`label-${index}`);
  expect(loadedLabelImageUrls('label-0')).toBeNull();
  expect(loadedLabelImageUrls('label-12')).toEqual(['https://a/1.jpg']);
});

it('names every label of a scene, whatever its component', () => {
  const metadata = JSON.stringify({
    'modoitaliano-giorgia-artist-bumper': { labelId: 'mina', labelIds: ['mina', 'celentano'] },
    slideshow: { labelId: 'mina' },
    clock: { show: true }
  });
  expect(sceneLabelIds({ metadata })).toEqual(['mina', 'celentano']);
  expect(sceneLabelIds({ metadata: '{' })).toEqual([]);
  expect(sceneLabelIds(null)).toEqual([]);
});
