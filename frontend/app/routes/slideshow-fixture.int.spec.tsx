/** Retained rendering fixture; excluded from CI and deploy by its .int.spec.tsx suffix. */
import { createElement } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FollowedGalleryFixture } from './slideshow-fixture';

vi.mock('../program/sceneLibrary', () => {
  const widgets = { Slideshow: ({ images }: { images: string[] }) => createElement('img', { src: images[0], alt: 'Fixture frame' }) };
  return { useProgramWidgets: () => widgets };
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('renders empty fallback, growing arrivals and uninterrupted playback after an unreachable feed', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('Image', class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_url: string) { this.onload?.(); }
  });
  const view = render(<FollowedGalleryFixture state='empty' />);
  await act(async () => {});
  const fallback = view.getByRole('img');
  expect(decodeURIComponent(fallback.getAttribute('src')!)).toContain('ROMA I</text>');

  view.rerender(<FollowedGalleryFixture state='growing' />);
  await act(async () => {});
  const current = view.getByRole('img');
  expect(decodeURIComponent(current.getAttribute('src')!)).toContain('ROMA II</text>');
  fireEvent.load(current);
  act(() => vi.advanceTimersByTime(1500));

  view.rerender(<FollowedGalleryFixture state='unreachable' />);
  await act(async () => {});
  expect(view.getByRole('img')).toBe(current);
  act(() => vi.advanceTimersByTime(499));
  expect(view.getByRole('img')).toBe(current);
  act(() => vi.advanceTimersByTime(1));
  const arrival = view.getAllByRole('img').find(img => img !== current)!;
  expect(decodeURIComponent(arrival.getAttribute('src')!)).toContain('ROMA III</text>');
  // The outgoing node remains until the preloaded replacement is displayed and fades in.
  expect(view.getAllByRole('img')).toContain(current);
  fireEvent.load(arrival);
  act(() => vi.advanceTimersByTime(500));
  expect(view.getByRole('img')).toBe(arrival);
});

it('keeps manual fallback on a first unreachable read', async () => {
  const view = render(<FollowedGalleryFixture state='unreachable' />);
  await act(async () => {});
  expect(decodeURIComponent(view.getByRole('img').getAttribute('src')!)).toContain('ROMA I</text>');
});
