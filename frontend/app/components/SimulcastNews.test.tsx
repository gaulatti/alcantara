import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getSceneTransitionPreset } from '../utils/sceneTransitions';
import { SimulcastNews, simulcastPicture, useSimulcastNews } from './SimulcastNews';

const scene = (componentType: string) => ({ layout: { componentType } });
const SLIDESHOW = scene('modoitaliano-giorgia-clock,slideshow,modoitaliano-giorgia-chyron');
const BUMPER = scene('modoitaliano-giorgia-artist-bumper');
const HOUR = Date.parse('2026-12-26T05:00:00Z');
const fetchMock = vi.fn();
const covering = { current: false };

function Page({ programId = 'modoitaliano.tv', simulcasting = true, on = SLIDESHOW }: { programId?: string; simulcasting?: boolean; on?: ReturnType<typeof scene> | null }) {
  const news = useSimulcastNews(programId, simulcasting);
  return <SimulcastNews programId={programId} news={news} scene={on} song={{ title: 'Elettrochoc', artist: 'Matia Bazar', coverUrl: '' }} timeOverride={null} transition={getSceneTransitionPreset('hit-parade')} covering={covering} />;
}

const step = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const marquee = () => document.querySelector('[data-giorgia-marquee]')?.getAttribute('data-giorgia-marquee');
const wipe = () => document.querySelector('.giorgia-scene-transition-overlay--hit-parade') !== null;
const headline = () => document.querySelector('[data-giorgia-headlines]')?.getAttribute('data-giorgia-headlines');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(HOUR - 10_000);
  fetchMock.mockReset().mockResolvedValue({
    ok: true,
    json: async () => ({ articles: [1, 2].map((n) => ({ id: `${n}`, title: `Nota ${n}`, url: `/noticias/${n}`, featuredImage: { url: `https://cdn.test/${n}.jpg` } })) })
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('knows the simulcast pictures from the other scenes', () => {
  expect(simulcastPicture(SLIDESHOW)).toBe('slideshow');
  expect(simulcastPicture(BUMPER)).toBe('bumper');
  expect(simulcastPicture(scene('video-stream'))).toBeNull();
  expect(simulcastPicture(null)).toBeNull();
});

it('swaps the marquee and the headlines behind the transition, on the hour and after the last story', async () => {
  render(<Page />);
  await step(0);
  expect([marquee(), headline(), wipe()]).toEqual(['on', undefined, false]);
  await step(10_000);
  // On the hour the wipe starts over the marquee; the headlines are there once it covers the picture.
  expect([marquee(), headline(), wipe()]).toEqual(['on', undefined, true]);
  await step(710);
  expect([marquee(), headline(), wipe()]).toEqual(['off', '0', true]);
  await step(1_000);
  expect(wipe()).toBe(false);
  // One story follows another with no wipe.
  await step(6_290);
  await step(710);
  expect([marquee(), headline(), wipe()]).toEqual(['off', '1', false]);
  await step(7_290);
  expect([marquee(), headline(), wipe()]).toEqual(['off', '1', true]);
  await step(710);
  expect([marquee(), headline(), wipe()]).toEqual(['on', undefined, true]);
  await step(1_000);
  expect(wipe()).toBe(false);
});

it('keeps the headlines over a song change, and leaves the bumper and an operator scene without a marquee', async () => {
  const { rerender } = render(<Page on={BUMPER} />);
  await step(0);
  expect(marquee()).toBe('off');
  await step(10_000);
  await step(710);
  expect(headline()).toBe('0');
  rerender(<Page on={SLIDESHOW} />);
  expect(headline()).toBe('0');
  rerender(<Page on={scene('video-stream')} />);
  expect([marquee(), headline(), wipe()]).toEqual(['off', undefined, false]);
});

it('says when the headlines cover the picture', async () => {
  const { rerender } = render(<Page />);
  await step(10_000);
  expect(covering.current).toBe(false);
  await step(710);
  expect(covering.current).toBe(true);
  rerender(<Page on={scene('video-stream')} />);
  expect(covering.current).toBe(false);
});

it('holds the last headline over a new song until its slideshow is on, for one transition out', async () => {
  const { rerender } = render(<Page />);
  await step(0);
  await step(10_000);
  await step(8_710);
  rerender(<Page on={BUMPER} />);
  await step(12_000);
  expect([headline(), wipe()]).toEqual(['1', false]);
  rerender(<Page on={SLIDESHOW} />);
  await step(0);
  expect([headline(), wipe()]).toEqual(['1', true]);
  await step(710);
  expect([marquee(), headline(), wipe()]).toEqual(['on', undefined, true]);
  await step(1_000);
  expect(wipe()).toBe(false);
});

it('does not hold the last headline for a slideshow that never comes', async () => {
  render(<Page on={BUMPER} />);
  await step(0);
  await step(10_000);
  await step(8_000);
  await step(8_000);
  await step(710);
  expect(headline()).toBe('1');
  await step(20_000);
  await step(710);
  expect([marquee(), headline()]).toEqual(['off', undefined]);
});

it('shows nothing outside a simulcast or on FifthBell', async () => {
  render(<Page simulcasting={false} />);
  render(<Page programId='fifthbell' />);
  await step(0);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(marquee()).toBeUndefined();
});
