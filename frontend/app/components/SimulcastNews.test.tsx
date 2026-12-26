import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SimulcastNews, simulcastPicture, useSimulcastNews } from './SimulcastNews';

const scene = (componentType: string) => ({ layout: { componentType } });
const SLIDESHOW = scene('modoitaliano-giorgia-clock,slideshow,modoitaliano-giorgia-chyron');
const BUMPER = scene('modoitaliano-giorgia-artist-bumper');
const HOUR = Date.parse('2026-12-26T05:00:00Z');
const fetchMock = vi.fn();

function Page({ programId = 'modoitaliano.tv', simulcasting = true, on = SLIDESHOW }: { programId?: string; simulcasting?: boolean; on?: ReturnType<typeof scene> | null }) {
  const news = useSimulcastNews(programId, simulcasting);
  return <SimulcastNews programId={programId} news={news} scene={on} song={{ title: 'Elettrochoc', artist: 'Matia Bazar', coverUrl: '' }} timeOverride={null} />;
}

const step = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const marquee = () => document.querySelector('[data-giorgia-marquee]')?.getAttribute('data-giorgia-marquee');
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

it('takes the marquee off for the headlines at the top of the hour and brings it back after the last', async () => {
  render(<Page />);
  await step(0);
  expect([marquee(), headline()]).toEqual(['on', undefined]);
  await step(10_000);
  expect([marquee(), headline()]).toEqual(['off', '0']);
  await step(8_000);
  expect([marquee(), headline()]).toEqual(['off', '1']);
  await step(8_000);
  await step(500);
  expect([marquee(), headline()]).toEqual(['on', undefined]);
});

it('keeps the headlines over a song change, and leaves the bumper and an operator scene without a marquee', async () => {
  const { rerender } = render(<Page on={BUMPER} />);
  await step(0);
  expect(marquee()).toBe('off');
  await step(10_000);
  expect(headline()).toBe('0');
  rerender(<Page on={SLIDESHOW} />);
  expect(headline()).toBe('0');
  rerender(<Page on={scene('video-stream')} />);
  await step(500);
  expect([marquee(), headline()]).toEqual(['off', undefined]);
});

it('shows nothing outside a simulcast or on FifthBell', async () => {
  render(<Page simulcasting={false} />);
  render(<Page programId='fifthbell' />);
  await step(0);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(marquee()).toBeUndefined();
});
