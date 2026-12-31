import { describe, expect, it, vi } from 'vitest';
import { galleryUrlOf, loadProgramGalleries, mergeGalleryPhotos, normalizeGalleryPhotoLimit, normalizeGalleryUrl } from './gallerySlideshow';

describe('gallery slideshow', () => {
  it('normalizes gallery page URLs without changing gallery ID case', () => {
    expect(normalizeGalleryUrl(' https://SITE/mediathek/AbC/?q=1 ')).toBe('https://site/mediathek/AbC');
    expect(galleryUrlOf({ galleryUrl: 'https://site/mediathek/X' })).toBe('https://site/mediathek/X');
  });
  it('defaults the latest-photo limit to 20 and clamps it to 1 through 100', () => {
    expect(normalizeGalleryPhotoLimit(undefined)).toBe(20);
    expect(normalizeGalleryPhotoLimit(0)).toBe(1);
    expect(normalizeGalleryPhotoLimit(101)).toBe(100);
    expect(normalizeGalleryPhotoLimit(37)).toBe(37);
  });
  it('keeps the current picture first when a feed grows or removes photos', () => {
    const current = [{ id: 1, url: 'current' }, { id: 2, url: 'removed' }];
    expect(mergeGalleryPhotos(current, [{ id: 3, url: 'new' }, { id: 1, url: 'current' }], 'current').map(photo => photo.url)).toEqual(['current', 'new']);
    expect(mergeGalleryPhotos(current, [{ id: 3, url: 'new' }], 'current').map(photo => photo.url)).toEqual(['current', 'new']);
  });
  it('appends arrivals without reordering the running rotation and drops photos removed from the feed', () => {
    const current = [{ id: 1, url: 'first' }, { id: 2, url: 'second' }];
    expect(mergeGalleryPhotos(current, [{ id: 3, url: 'newest' }, { id: 2, url: 'second' }, { id: 1, url: 'first' }], null).map(photo => photo.url))
      .toEqual(['first', 'second', 'newest']);
    expect(mergeGalleryPhotos(current, [{ id: 2, url: 'second' }], null).map(photo => photo.url))
      .toEqual(['second']);
  });
  it('loads only through the program endpoint', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify({ feeds: [] }), { status: 200 }));
    await expect(loadProgramGalleries('main', fetcher as never)).resolves.toEqual([]);
    expect(fetcher.mock.calls[0][0]).toContain('/program/main/galleries');
  });
});

import { createElement, useState } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { GalleryRotation, preloadGalleryPhotos } from './gallerySlideshow';
import { Slideshow } from '../components/Slideshow';
vi.mock('../program/sceneLibrary', () => {
  const widgets = { Slideshow: ({ images }: { images: string[] }) => createElement('img', { src: images[0], 'data-testid': images[0] }) };
  return { useProgramWidgets: () => widgets };
});

it('keeps the DOM frame and deadline when twenty photos arrive, then shows an arrival', () => {
  vi.useFakeTimers();
  try {
    const view = render(createElement(Slideshow, { galleryImages: ['current'], intervalMs: 5000 }));
    const frame = view.getByTestId('current');
    fireEvent.load(frame);
    act(() => vi.advanceTimersByTime(4000));
    view.rerender(createElement(Slideshow, { galleryImages: [...Array.from({ length: 20 }, (_, i) => `new-${i}`), 'current'], intervalMs: 5000 }));
    expect(view.getByTestId('current')).toBe(frame);
    act(() => vi.advanceTimersByTime(999));
    expect(view.queryByTestId('new-0')).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(view.getByTestId('new-0').parentElement).toHaveStyle({ opacity: '0' });
    fireEvent.load(view.getByTestId('new-0'));
    expect(view.getByTestId('new-0').parentElement).toHaveStyle({ opacity: '1' });
    expect(view.getByTestId('current')).toBe(frame);
  } finally { cleanup(); vi.useRealTimers(); }
});

it('removes absent photos from future rotation without replacing the current frame', () => {
  const rotation = new GalleryRotation();
  expect(rotation.update(['a', 'b'])).toBe('a');
  expect(rotation.update(['c'])).toBe('a');
  expect(rotation.advance()).toBe('c');
  expect(rotation.advance()).toBe('c');
  rotation.update([]);
  expect(rotation.advance()).toBeNull();
});

it('skips failed image loads and retries them on the next read', async () => {
  let attempt = 0;
  vi.stubGlobal('Image', class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_url: string) { queueMicrotask(() => { if (attempt++ === 0) this.onerror?.(); else this.onload?.(); }); }
  });
  try {
    const photos = [{ id: 1, url: 'photo' }];
    expect(await preloadGalleryPhotos(photos)).toEqual([]);
    expect(await preloadGalleryPhotos(photos)).toEqual(photos);
  } finally { vi.unstubAllGlobals(); }
});

it('passes label/manual images through the unchanged brand widget', () => {
  const view = render(createElement(Slideshow, { images: ['label-image'] }));
  expect(view.getByTestId('label-image')).toBeTruthy();
  cleanup();
});

import { fireEvent, waitFor } from '@testing-library/react';
import { SlideshowEditorFields } from '../components/editors/SlideshowEditorFields';
vi.mock('../services/uploads', () => ({ uploadFileToMediaBucket: vi.fn() }));

it('uses program context for gallery details and stores a normalized page link', async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ feeds: [{ url: 'https://site/mediathek/AbC', name: 'City marathon', photoCount: 42, photos: [] }] }), { status: 200 }));
  vi.stubGlobal('fetch', fetcher);
  const update = vi.fn();
  try {
    const view = render(createElement(SlideshowEditorFields, { componentType: 'slideshow', props: { galleryUrl: 'https://site/mediathek/AbC' }, updateProp: update, mediaLabels: [], isLoadingMediaLabels: false, programId: 'main' }));
    await waitFor(() => expect(view.getByText(/City marathon/)).toBeTruthy());
    expect(view.getByText(/42 photos/)).toBeTruthy();
    expect(view.getByText(/without an approval step/)).toBeTruthy();
    expect(view.getByRole('spinbutton', { name: 'Latest photos' })).toHaveValue(20);
    fireEvent.blur(view.getByLabelText('Gallery page link'), { target: { value: ' https://SITE/mediathek/AbC/?x=1 ' } });
    expect(update).toHaveBeenCalledWith('slideshow', 'galleryUrl', 'https://site/mediathek/AbC');
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally { cleanup(); vi.unstubAllGlobals(); }
});

it('prioritizes a new arrival even when the existing gallery fills the latest-photo limit', () => {
  const rotation = new GalleryRotation();
  const initial = Array.from({ length: 20 }, (_, i) => `old-${i}`);
  rotation.update(initial);
  rotation.update(['newest', ...initial.slice(0, 19)]);
  expect(rotation.current).toBe('old-0');
  expect(rotation.advance()).toBe('newest');
});


vi.mock('@gaulatti/bleecker', async importOriginal => {
  const actual = await importOriginal<typeof import('@gaulatti/bleecker')>();
  return { ...actual, Select: ({ options, value, onChange }: any) => createElement('select', {
    value, onChange: (event: any) => onChange(event.target.value),
  }, options.map((option: any) => createElement('option', { key: option.value, value: option.value }, option.label))) };
});

it('clears the last removed gallery picture after its remaining display time and transition', () => {
  vi.useFakeTimers();
  try {
    const view = render(createElement(Slideshow, { galleryImages: ['last'], intervalMs: 5000, transitionMs: 900 }));
    const frame = view.getByTestId('last');
    fireEvent.load(frame);
    act(() => vi.advanceTimersByTime(4000));
    view.rerender(createElement(Slideshow, { galleryImages: [], intervalMs: 5000, transitionMs: 900 }));
    act(() => vi.advanceTimersByTime(999));
    expect(view.getByTestId('last')).toBe(frame);
    act(() => vi.advanceTimersByTime(1));
    act(() => vi.advanceTimersByTime(900));
    expect(view.queryByTestId('last')).toBeNull();
    act(() => vi.advanceTimersByTime(15000));
    expect(view.container.querySelector('img')).toBeNull();
  } finally { cleanup(); vi.useRealTimers(); }
});

it('keeps an explicit Image label selection while clearing a saved gallery URL', () => {
  function Editor() {
    const [props, setProps] = useState<Record<string, unknown>>({ galleryUrl: 'https://site/mediathek/AbC' });
    return createElement(SlideshowEditorFields, {
      componentType: 'slideshow', props,
      updateProp: (_type, name, value) => setProps(previous => ({ ...previous, [name]: value })),
      mediaLabels: [{ id: 'photos', name: 'Photos', assets: [], assetCount: 0, description: null }],
      isLoadingMediaLabels: false,
    });
  }
  try {
    const view = render(createElement(Editor));
    fireEvent.change(view.getAllByRole('combobox')[1], { target: { value: 'label' } });
    expect(view.getByPlaceholderText('Search labels…')).toBeTruthy();
    expect(view.getAllByRole('combobox')[1]).toHaveValue('label');
    fireEvent.change(view.getAllByRole('combobox')[2], { target: { value: 'photos' } });
    expect(view.getByText('Using label "Photos"')).toBeTruthy();
    expect(view.queryByLabelText('Gallery page link')).toBeNull();
  } finally { cleanup(); }
});

import { loadPreloadedProgramGalleries, type GalleryFeed } from './gallerySlideshow';

it('accepts successful image retries from a closed gallery instead of freezing its first preloaded subset', async () => {
  const feed: GalleryFeed = {
    url: 'https://site/mediathek/AbC', galleryId: 'AbC', name: 'Closed gallery', state: 'closed',
    photos: [{ id: 1, url: 'good' }, { id: 2, url: 'retry' }], photoCount: 2, fetchedAt: '2027-01-01T00:00:00Z',
  };
  let fail = true;
  vi.useFakeTimers();
  vi.stubGlobal('Image', class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(url: string) { if (url === 'retry' && fail) this.onerror?.(); else this.onload?.(); }
  });
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ feeds: [feed] }), { status: 200 }));
  try {
    const first = await loadPreloadedProgramGalleries('main', fetcher);
    expect(first[0].photos.map(photo => photo.url)).toEqual(['good']);
    const view = render(createElement(Slideshow, { galleryImages: first[0].photos.map(photo => photo.url), intervalMs: 5000 }));
    const current = view.getByTestId('good');
    fireEvent.load(current);
    fail = false;
    const retry = await loadPreloadedProgramGalleries('main', fetcher);
    expect(retry[0].photos.map(photo => photo.url)).toEqual(['good', 'retry']);
    view.rerender(createElement(Slideshow, { galleryImages: retry[0].photos.map(photo => photo.url), intervalMs: 5000 }));
    expect(view.getByTestId('good')).toBe(current);
    act(() => vi.advanceTimersByTime(5000));
    expect(view.getByTestId('retry')).toBeTruthy();
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); }
});


it('renders fallback for an empty feed, arrivals for a growing feed and retained playback after an unreachable read', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('Image', class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_url: string) { this.onload?.(); }
  });
  const feed: GalleryFeed = {
    url: 'https://site/mediathek/fixture', galleryId: 'fixture', name: 'Fixture', state: 'open',
    photos: [], photoCount: 0, fetchedAt: '2027-01-01T00:00:00Z',
  };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ feeds: [feed] }), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ feeds: [{ ...feed, photos: [{ id: 1, url: 'arrival' }], photoCount: 1 }] }), { status: 200 }))
    .mockRejectedValueOnce(new Error('fixture unreachable'));
  try {
    let ready = await loadPreloadedProgramGalleries('main', fetcher);
    const props = () => ({ images: ['fallback'], galleryImages: ready[0].photos.length ? ready[0].photos.map(photo => photo.url) : undefined, intervalMs: 5000 });
    const view = render(createElement(Slideshow, props()));
    expect(view.getByTestId('fallback')).toBeTruthy();
    ready = await loadPreloadedProgramGalleries('main', fetcher);
    view.rerender(createElement(Slideshow, props()));
    const frame = view.getByTestId('arrival');
    fireEvent.load(frame);
    await expect(loadPreloadedProgramGalleries('main', fetcher)).rejects.toThrow('fixture unreachable');
    // The program commits only successful reads, so a rejected poll cannot replace playback state.
    view.rerender(createElement(Slideshow, props()));
    expect(view.getByTestId('arrival')).toBe(frame);
    act(() => vi.advanceTimersByTime(15000));
    expect(view.getByTestId('arrival')).toBe(frame);
  } finally { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); }
});

it('keeps a newly selected Gallery source editable and sends its limit and link changes to scene props', async () => {
  const update = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ feeds: [{
    url: 'https://site/mediathek/A', name: 'Gallery', photoCount: 1,
    photos: [{ id: 1, url: 'preview-photo', alt: 'Gallery preview' }],
  }] }))));
  try {
    const view = render(createElement(SlideshowEditorFields, {
      componentType: 'slideshow', props: {}, updateProp: update,
      mediaLabels: [], isLoadingMediaLabels: false, programId: 'main',
    }));
    fireEvent.change(view.getAllByRole('combobox')[1], { target: { value: 'gallery' } });
    expect(view.getByLabelText('Gallery page link')).toBeTruthy();
    expect(update).toHaveBeenCalledWith('slideshow', 'galleryUrl', '');
    expect(update).toHaveBeenCalledWith('slideshow', 'latestPhotos', 20);
    fireEvent.change(view.getByLabelText('Gallery page link'), { target: { value: 'https://site/mediathek/A' } });
    expect(update).toHaveBeenCalledWith('slideshow', 'galleryUrl', 'https://site/mediathek/A');
    fireEvent.change(view.getByLabelText('Latest photos'), { target: { value: '101' } });
    expect(update).toHaveBeenCalledWith('slideshow', 'latestPhotos', 100);
    view.rerender(createElement(SlideshowEditorFields, {
      componentType: 'slideshow', props: { galleryUrl: 'https://site/mediathek/A' }, updateProp: update,
      mediaLabels: [], isLoadingMediaLabels: false, programId: 'main',
    }));
    await waitFor(() => expect(view.getByAltText('Gallery preview')).toBeTruthy());
    expect(view.getByAltText('Gallery preview')).toHaveAttribute('src', 'preview-photo');
  } finally { cleanup(); vi.unstubAllGlobals(); }
});

import { galleryUrlsOfScenes } from './gallerySlideshow';

it('derives only four distinct gallery links from scene metadata and ignores incomplete scene values', () => {
  expect(galleryUrlOf(null)).toBeNull();
  expect(galleryUrlOf({ galleryUrl: '' })).toBeNull();
  expect(galleryUrlsOfScenes(null, { metadata: '{' }, { metadata: [] })).toEqual([]);
  const metadata = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`widget${i}`, { galleryUrl: `https://site/mediathek/G${i}` }]));
  expect(galleryUrlsOfScenes({ metadata: JSON.stringify(metadata) }, { metadata })).toEqual([
    'https://site/mediathek/G0', 'https://site/mediathek/G1', 'https://site/mediathek/G2', 'https://site/mediathek/G3',
  ]);
});

it('rejects failed or malformed program answers without issuing alternate requests', async () => {
  for (const body of [null, {}, { feeds: null }]) {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(body)));
    await expect(loadProgramGalleries('main', fetcher)).rejects.toThrow('did not list feeds');
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
  await expect(loadProgramGalleries('main', vi.fn(async () => new Response('', { status: 503 })))).rejects.toThrow('HTTP 503');
  for (const value of ['not a URL', 'http://site/mediathek/A', 'https://site/other/A']) {
    expect(normalizeGalleryUrl(value)).toBe(value);
  }
  expect(galleryUrlsOfScenes({ metadata: { slideshow: { galleryUrl: '' } } })).toEqual([]);
});

it('expires a stalled image load so later reads can retry it', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('Image', class { set src(_url: string) {} });
  try {
    const pending = preloadGalleryPhotos([{ id: 1, url: 'stalled' }]);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(pending).resolves.toEqual([]);
  } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
});

it('handles empty rotations and shuffles only among alternatives', () => {
  const rotation = new GalleryRotation();
  expect(rotation.update([])).toBeNull();
  expect(rotation.advance(true)).toBeNull();
  rotation.update(['a', 'b']);
  expect(rotation.advance()).toBe('b');
  expect(rotation.advance(true, () => 0)).toBe('a');
  rotation.update(['a']);
  expect(rotation.advance(true)).toBe('a');
});

it('keeps the outgoing loaded frame through slow replacements and ignores outgoing load events', () => {
  vi.useFakeTimers();
  try {
    const view = render(createElement(Slideshow, { galleryImages: [], intervalMs: 1000, transitionMs: 0 }));
    view.rerender(createElement(Slideshow, { galleryImages: ['a', 'b', 'c'], intervalMs: 1000, transitionMs: 0 }));
    const a = view.getByTestId('a');
    fireEvent.load(a);
    fireEvent.load(a);
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.load(a);
    act(() => vi.advanceTimersByTime(1000));
    expect(view.getByTestId('a')).toBe(a);
    expect(view.queryByTestId('b')).toBeNull();
    fireEvent.load(view.getByTestId('c'));
    act(() => vi.advanceTimersByTime(900));
    expect(view.queryByTestId('a')).toBeNull();
  } finally { cleanup(); vi.useRealTimers(); }
});

it('polls editor metadata, clears failed details and cancels late reads on unmount', async () => {
  vi.useFakeTimers();
  const photo = { id: 1, url: 'photo', caption: 'Caption' };
  const answer = (photos: any[]) => new Response(JSON.stringify({ feeds: [{ url: 'https://site/mediathek/A', photos, name: 'A', photoCount: photos.length }] }));
  let finish!: (value: Response) => void;
  const fetcher = vi.fn()
    .mockResolvedValueOnce(answer([photo, { ...photo, id: 2, caption: '' }]))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(new Response(JSON.stringify({ feeds: [] })))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error('late failure'));
  vi.stubGlobal('fetch', fetcher);
  const props = { componentType: 'slideshow', props: { galleryUrl: 'https://site/mediathek/A' }, updateProp: vi.fn(), mediaLabels: [], isLoadingMediaLabels: false, programId: 'main' };
  try {
    const view = render(createElement(SlideshowEditorFields, props));
    await act(async () => {});
    expect(view.getByAltText('Caption')).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(15000));
    expect(view.queryByAltText('Caption')).toBeNull();
    await act(async () => vi.advanceTimersByTime(15000));
    await act(async () => vi.advanceTimersByTime(15000));
    view.unmount();
    await act(async () => finish(answer([])));
    const second = render(createElement(SlideshowEditorFields, props));
    second.unmount();
    await act(async () => {});
  } finally { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); }
});

it('switches back to Manual and clears an empty gallery field on blur', () => {
  const update = vi.fn();
  try {
    const view = render(createElement(SlideshowEditorFields, { componentType: 'slideshow', props: { galleryUrl: '' }, updateProp: update, mediaLabels: [], isLoadingMediaLabels: false }));
    fireEvent.blur(view.getByLabelText('Gallery page link'), { target: { value: '' } });
    expect(update).toHaveBeenCalledWith('slideshow', 'galleryUrl', null);
    fireEvent.change(view.getAllByRole('combobox')[1], { target: { value: 'manual' } });
    expect(update).toHaveBeenCalledWith('slideshow', 'labelId', null);
    expect(view.container.querySelector('input[type="file"]')).toBeTruthy();
  } finally { cleanup(); }
});
