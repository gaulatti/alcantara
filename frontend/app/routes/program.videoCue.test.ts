import { describe, expect, it } from 'vitest';
import { isCuedVideo, isLiveStreamUrl, podcastProgress } from './program';

describe('program video cueing', () => {
  it('treats only an HLS address as a live stream', () => {
    expect(isLiveStreamUrl('https://cdn.example/live/index.M3U8 ')).toBe(true);
    expect(isLiveStreamUrl('https://cdn.example/video/clip.mp4')).toBe(false);
    expect(isLiveStreamUrl(undefined)).toBe(false);
    expect(isLiveStreamUrl(42)).toBe(false);
  });

  it('cues a staged file and nothing else', () => {
    expect(isCuedVideo(true, 'https://cdn.example/video/clip.mp4')).toBe(true);
    expect(isCuedVideo(true, 'https://cdn.example/live/index.m3u8')).toBe(false);
    expect(isCuedVideo(false, 'https://cdn.example/video/clip.mp4')).toBe(false);
    expect(isCuedVideo(undefined, 'https://cdn.example/video/clip.mp4')).toBe(false);
  });

  it('shows the meter alone only when the scene asks for it', () => {
    expect(podcastProgress('meter')).toBe('meter');
    expect(podcastProgress('bar')).toBe('bar');
    expect(podcastProgress(undefined)).toBe('bar');
  });
});
