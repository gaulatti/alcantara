import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachShadowMeter, createMeteredAudio, SHADOW_DRIFT_SECONDS } from './meteredAudio';
import { canRouteMediaThroughWebAudio } from './mediaWebAudioAccess';

const URL_ = 'https://macondostack-alcantara-assets.s3.amazonaws.com/song/a.mp3';

const node = () => ({ connected: [] as unknown[], fftSize: 0, smoothingTimeConstant: 0, connect(t: unknown) { this.connected.push(t); }, disconnect: vi.fn() });
const fakeContext = () => {
  const made: { element?: HTMLMediaElement; source?: ReturnType<typeof node>; analyser?: ReturnType<typeof node> } = {};
  const context = {
    destination: {},
    createMediaElementSource(element: HTMLMediaElement) { made.element = element; made.source = node(); return made.source; },
    createAnalyser() { made.analyser = node(); return made.analyser; }
  };
  return { context: context as unknown as AudioContext, made };
};

/** A playing element, as the program holds it. */
const player = (src = URL_) => {
  const el = document.createElement('audio');
  el.src = src;
  let paused = true;
  let time = 0;
  Object.defineProperty(el, 'paused', { get: () => paused });
  Object.defineProperty(el, 'currentTime', { get: () => time, set: (v: number) => { time = v; } });
  return { el, start: () => { paused = false; el.dispatchEvent(new Event('play')); }, stop: () => { paused = true; el.dispatchEvent(new Event('pause')); }, at: (t: number) => { time = t; el.dispatchEvent(new Event('timeupdate')); } };
};

afterEach(() => vi.restoreAllMocks());

describe('createMeteredAudio', () => {
  it('loads the file in CORS mode, so Web Audio may read it', () => {
    const audio = createMeteredAudio(URL_);
    expect(audio.crossOrigin).toBe('anonymous');
    expect(audio.src).toBe(URL_);
    expect(canRouteMediaThroughWebAudio(audio, 'https://alcantara.gaulatti.com/program/x')).toBe(true);
  });
});

describe('attachShadowMeter', () => {
  it('feeds a CORS copy of the file to the analyser only, never the speakers', () => {
    const { el } = player();
    const { context, made } = fakeContext();
    const meter = attachShadowMeter(el, context);
    expect(meter).not.toBeNull();
    expect(made.element).not.toBe(el);
    expect(made.element?.crossOrigin).toBe('anonymous');
    expect(made.element?.src).toBe(URL_);
    expect(made.source?.connected).toEqual([made.analyser]);
    expect(el.crossOrigin).toBeNull();
  });

  it('follows the playing element: play, drift, volume, pause, and lets go when stopped', () => {
    const p = player();
    const { context, made } = fakeContext();
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    let shadowPaused = true;
    const meter = attachShadowMeter(p.el, context)!;
    const shadow = made.element!;
    Object.defineProperty(shadow, 'paused', { get: () => shadowPaused });
    let shadowTime = 0;
    Object.defineProperty(shadow, 'currentTime', { get: () => shadowTime, set: (v: number) => { shadowTime = v; } });
    playSpy.mockImplementation(function (this: HTMLMediaElement) { if (this === shadow) shadowPaused = false; return Promise.resolve(); });
    pauseSpy.mockImplementation(function (this: HTMLMediaElement) { if (this === shadow) shadowPaused = true; });

    p.start();
    expect(shadowPaused).toBe(false);
    p.at(10 + SHADOW_DRIFT_SECONDS * 4);
    expect(shadowTime).toBe(10 + SHADOW_DRIFT_SECONDS * 4);
    p.el.volume = 0.4;
    p.el.dispatchEvent(new Event('volumechange'));
    expect(shadow.volume).toBeCloseTo(0.4);
    p.stop();
    expect(shadowPaused).toBe(true);

    meter.stop();
    meter.stop();
    expect(shadow.hasAttribute('src')).toBe(false);
    expect(made.source?.disconnect).toHaveBeenCalledTimes(1);
    p.start();
    expect(shadowPaused).toBe(true);
  });

  it('meters nothing for an element with no file', () => {
    const el = document.createElement('audio');
    expect(attachShadowMeter(el, fakeContext().context)).toBeNull();
  });
});
