import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useProgramSimulcast, useSimulcastAudio } from './useProgramSimulcast';

const services = vi.hoisted(() => ({ live: vi.fn(), audio: vi.fn(), attach: vi.fn() }));
vi.mock('../services/simulcast', () => ({
  SIMULCAST_OFF: { radioProgramId: null, track: null },
  fetchSimulcastLive: services.live,
  requestSimulcastAudio: services.audio,
}));
vi.mock('../utils/programAudioOutput', () => ({ getProgramAudioOutput: () => ({ attachElement: services.attach }) }));

const LIVE = { radioProgramId: 'station.fm', track: { title: 'Brava', artist: 'Mina', coverUrl: '' } };

class FakeAudio {
  static made: FakeAudio[] = [];
  src = '';
  crossOrigin: string | null = null;
  volume = 1;
  currentTime = 0;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn(() => Promise.resolve());
  pause = vi.fn();
  load = vi.fn();
  removeAttribute = vi.fn();
  constructor() {
    FakeAudio.made.push(this);
  }
}

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('Audio', FakeAudio);
  FakeAudio.made = [];
  services.live.mockReset().mockResolvedValue(LIVE);
  services.audio.mockReset().mockResolvedValue('https://api/radio/station.fm/monitor-audio?ticket=1');
  services.attach.mockReset().mockReturnValue({ detach: vi.fn() });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useProgramSimulcast', () => {
  it('reads the radio and its song, takes pushes, and keeps the last answer when a poll fails', async () => {
    const { result } = renderHook(() => useProgramSimulcast('station.tv'));
    await advance(0);
    expect(result.current.live).toEqual(LIVE);
    services.live.mockRejectedValue(new Error('restarting'));
    await advance(5000);
    expect(result.current.live).toEqual(LIVE);
    act(() => result.current.apply({ radioProgramId: 'station.fm', track: null }));
    expect(result.current.live.track).toBeNull();
    act(() => result.current.apply('nonsense'));
    expect(result.current.live.radioProgramId).toBe('station.fm');
    act(() => result.current.apply({ radioProgramId: null, track: null }));
    expect(result.current.live.radioProgramId).toBeNull();
  });
});

describe('useSimulcastAudio', () => {
  it('plays nothing without a radio', async () => {
    renderHook(() => useSimulcastAudio('station.tv', null, 1));
    await advance(3000);
    expect(services.audio).not.toHaveBeenCalled();
  });

  it('plays the radio on the song channel and stops when the simulcast ends', async () => {
    const { rerender } = renderHook(({ radio }: { radio: string | null }) => useSimulcastAudio('station.tv', radio, 1), {
      initialProps: { radio: 'station.fm' as string | null },
    });
    await advance(0);
    const [audio] = FakeAudio.made;
    expect(audio.crossOrigin).toBe('anonymous');
    expect(services.attach).toHaveBeenCalledWith('song', audio);
    expect(audio.play).toHaveBeenCalled();
    rerender({ radio: null });
    expect(audio.pause).toHaveBeenCalled();
    await advance(20_000);
    expect(FakeAudio.made).toHaveLength(1);
  });

  it('opens the feed again, with a new grant, when it ends, fails or stands still', async () => {
    renderHook(() => useSimulcastAudio('station.tv', 'station.fm', 1));
    await advance(0);
    FakeAudio.made[0].onended?.();
    await advance(2000);
    expect(FakeAudio.made).toHaveLength(2);
    FakeAudio.made[1].onerror?.();
    services.audio.mockRejectedValueOnce(new Error('503'));
    await advance(4000);
    expect(FakeAudio.made).toHaveLength(3);
    await advance(10_000);
    expect(FakeAudio.made).toHaveLength(4);
    for (let second = 0; second < 12; second += 1) {
      FakeAudio.made[3].currentTime += 1;
      await advance(1000);
    }
    expect(FakeAudio.made).toHaveLength(4);
  });

  it('plays at the mixer level itself until the output bus takes it', async () => {
    services.attach.mockReturnValue(null);
    renderHook(() => useSimulcastAudio('station.tv', 'station.fm', 0.4));
    await advance(0);
    expect(FakeAudio.made[0].volume).toBe(0.4);
  });
});
