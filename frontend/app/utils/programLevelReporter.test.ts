import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgramLevelReporter, createProgramStreamTelemetry, PROGRAM_LEVEL_READ_INTERVAL_MS } from './programLevelReporter';

import { getProgramAudioBusSignalSnapshot } from './programAudioBus';
import { attachShadowMeter } from './meteredAudio';
import { createProgramSongOutput, PROGRAM_SONG_AUDIO_SELECTOR } from './programAudioOutput';

const zero = { vu: 0, peak: 0, peakHold: 0 };
const levels = (vu: number) => ({ song: { ...zero, vu, peak: vu, peakHold: vu }, instants: zero, sceneInstant: zero, stream: zero, main: zero });

describe('program level reporter', () => {
  it('reads every 60 ms, caps active sends at 10 Hz and promptly collapses silence', () => {
    let callback = () => {};
    let time = 0;
    let current = levels(0.5);
    const send = vi.fn<(value: ReturnType<typeof levels>) => void>();
    const reporter = createProgramLevelReporter({
      read: () => current,
      send,
      now: () => time,
      setInterval: (fn, delay) => { expect(delay).toBe(PROGRAM_LEVEL_READ_INTERVAL_MS); callback = fn; return 1 as unknown as ReturnType<typeof setInterval>; },
      clearInterval: vi.fn(),
    });
    callback();
    expect(send).toHaveBeenCalledTimes(1);
    time = 60;
    callback();
    expect(send).toHaveBeenCalledTimes(1);
    time = 120;
    callback();
    expect(send).toHaveBeenCalledTimes(2);
    current = levels(0);
    time = 180;
    callback();
    expect(send).toHaveBeenCalledTimes(2);
    time = 240; callback();
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.lastCall?.[0].song.vu).toBe(0);
    reporter.stop();
  });

  it('sends silent heartbeat no more often than five seconds', () => {
    let callback = () => {};
    let time = 0;
    const send = vi.fn<(value: ReturnType<typeof levels>) => void>();
    createProgramLevelReporter({
      read: () => levels(0), send, now: () => time,
      setInterval: (fn) => { callback = fn; return 1 as unknown as ReturnType<typeof setInterval>; }, clearInterval: vi.fn(),
    });
    callback();
    time = 4999; callback();
    expect(send).toHaveBeenCalledTimes(1);
    time = 5000; callback();
    expect(send).toHaveBeenCalledTimes(2);
  });
});

// Every audio dependency is mocked: no media playback, network or AudioContext is constructed.
vi.mock('./programAudioBus', () => ({
  getProgramAudioBusSignalSnapshot: vi.fn(),
  getProgramAudioBusSnapshot: vi.fn(() => null),
  ensureProgramAudioBusTrack: vi.fn(),
  setProgramAudioBusMasterVolume: vi.fn(),
  stopProgramAudioBus: vi.fn(),
  subscribeProgramAudioBus: vi.fn(() => vi.fn()),
}));
vi.mock('./meteredAudio', () => ({ attachShadowMeter: vi.fn() }));

describe('renderer song fallback', () => {
  beforeEach(() => {
    vi.mocked(getProgramAudioBusSignalSnapshot).mockReset().mockReturnValue({ rms: 0, peak: 0 });
    vi.mocked(attachShadowMeter).mockReset();
  });

  function fixture() {
    const audio = { paused: false, ended: false, muted: false, volume: 0.6, currentSrc: 'https://audio.test/song.mp3' } as HTMLAudioElement;
    const querySelectorAll = vi.fn().mockReturnValue([audio]);
    const root = { querySelectorAll } as unknown as ParentNode;
    const close = vi.fn().mockResolvedValue(undefined);
    const context = { close } as unknown as AudioContext;
    const createContext = vi.fn(() => context);
    const stop = vi.fn();
    const disconnect = vi.fn();
    const getFloatTimeDomainData = vi.fn((buffer: Float32Array) => buffer.set([0.5, -0.5]));
    vi.mocked(attachShadowMeter).mockReturnValue({
      source: {} as MediaElementAudioSourceNode,
      analyser: { fftSize: 2, getFloatTimeDomainData, disconnect } as unknown as AnalyserNode,
      stop,
    });
    return { audio, querySelectorAll, root, close, createContext, stop, disconnect, getFloatTimeDomainData };
  }

  it('sends a measured song fallback when the bus is silent and keeps a live bus preferred', () => {
    const f = fixture();
    const output = createProgramSongOutput(f.root, f.createContext);
    const send = vi.fn();
    let tick = () => {};
    let now = 0;
    const reporter = createProgramLevelReporter({
      read: () => {
        const signal = output.read('station');
        return { ...levels(signal.rms), main: { vu: signal.rms, peak: signal.peak, peakHold: signal.peak } };
      },
      send, now: () => now,
      setInterval: (callback) => { tick = callback; return 1 as unknown as ReturnType<typeof setInterval>; },
      clearInterval: vi.fn(),
    });
    tick();
    expect(send.mock.lastCall?.[0].song.vu).toBe(0.5);
    expect(send.mock.lastCall?.[0].main.vu).toBe(0.5);
    expect(f.querySelectorAll).toHaveBeenCalledWith(PROGRAM_SONG_AUDIO_SELECTOR);
    expect(PROGRAM_SONG_AUDIO_SELECTOR).toBe('[data-scene-layer="on-air"] [data-program-song-output] audio');
    expect(attachShadowMeter).toHaveBeenCalledWith(f.audio, f.createContext.mock.results[0].value);
    vi.mocked(getProgramAudioBusSignalSnapshot).mockReturnValue({ rms: 0.8, peak: 0.9 });
    now = 120; tick();
    expect(send.mock.lastCall?.[0].song.vu).toBe(0.8);
    expect(f.getFloatTimeDomainData).toHaveBeenCalledTimes(1);
    reporter.stop(); output.stop();
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.disconnect).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
  });

  it.each(['paused', 'ended', 'muted'] as const)('does not report a %s song as audible', (property) => {
    const f = fixture();
    Object.assign(f.audio, { [property]: true });
    const output = createProgramSongOutput(f.root, f.createContext);
    expect(output.read('station')).toEqual({ rms: 0, peak: 0 });
    expect(f.createContext).not.toHaveBeenCalled();
    output.stop();
  });

  it('queries only on-air song audio and never meters a staged song, guest or video', () => {
    const f = fixture();
    const root = document.createElement('div');
    root.innerHTML = `
      <div data-scene-layer="staged"><div data-program-song-output><audio></audio></div></div>
      <div data-scene-layer="on-air">
        <audio data-guest></audio>
        <div data-program-song-output><video></video><audio data-song></audio></div>
      </div>`;
    const song = root.querySelector<HTMLAudioElement>('[data-song]')!;
    Object.defineProperties(song, {
      paused: { value: false }, ended: { value: false }, currentSrc: { value: 'https://audio.test/song.mp3' },
    });
    const output = createProgramSongOutput(root, f.createContext);
    expect(output.read('station')).toEqual({ rms: 0.5, peak: 0.5 });
    expect(attachShadowMeter).toHaveBeenCalledOnce();
    expect(vi.mocked(attachShadowMeter).mock.calls[0][0]).toBe(song);
    output.stop();
  });

  it('preserves measured silence and releases a meter when the playing song pauses', () => {
    const f = fixture();
    f.getFloatTimeDomainData.mockImplementation((buffer: Float32Array) => { buffer.fill(0); });
    const output = createProgramSongOutput(f.root, f.createContext);
    expect(output.read('station')).toEqual({ rms: 0, peak: 0 });
    Object.assign(f.audio, { paused: true });
    expect(output.read('station')).toEqual({ rms: 0, peak: 0 });
    expect(f.stop).toHaveBeenCalledOnce();
    output.stop();
  });

  it('uses playing element volume without Web Audio, and respects zero volume', () => {
    const f = fixture();
    const output = createProgramSongOutput(f.root, () => null);
    expect(output.read('station')).toEqual({ rms: 0.6, peak: 0.6 });
    f.audio.volume = 0;
    expect(output.read('station')).toEqual({ rms: 0, peak: 0 });
    expect(attachShadowMeter).not.toHaveBeenCalled();
    output.stop();
  });

  it('releases shadow meters when a song leaves the on-air layer or changes URL', () => {
    const f = fixture();
    const output = createProgramSongOutput(f.root, f.createContext);
    output.read('station');
    Object.assign(f.audio, { currentSrc: 'https://audio.test/next.mp3' });
    output.read('station');
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(attachShadowMeter).toHaveBeenCalledTimes(2);
    f.querySelectorAll.mockReturnValue([]);
    expect(output.read('station')).toEqual({ rms: 0, peak: 0 });
    expect(f.stop).toHaveBeenCalledTimes(2);
    output.stop();
  });

  it('keeps the playing element audible when shadow metering throws or cannot attach', () => {
    const f = fixture();
    const output = createProgramSongOutput(f.root, f.createContext);
    vi.mocked(attachShadowMeter).mockImplementationOnce(() => { throw new Error('unavailable'); }).mockReturnValue(null);
    expect(output.read('station')).toEqual({ rms: 0.6, peak: 0.6 });
    expect(output.read('station')).toEqual({ rms: 0.6, peak: 0.6 });
    output.stop();
  });
});


const telemetry = vi.hoisted(() => ({ rooms: [] as any[], onMessage: null as null | ((data: unknown) => void) }));
vi.mock('livekit-client', () => ({
  ConnectionState: { Connected: 'connected' },
  Room: class {
    state = 'connected';
    remoteParticipants = new Map();
    connect = vi.fn().mockResolvedValue(undefined);
    disconnect = vi.fn();
    constructor() { telemetry.rooms.push(this); }
  },
}));
vi.mock('../hooks/useSSE', () => ({ useSSE: ({ onMessage }: { onMessage: (data: unknown) => void }) => {
  telemetry.onMessage = onMessage;
  return { isConnected: false };
} }));
vi.mock('../components', async (importOriginal) => ({
  ...await importOriginal<typeof import('../components')>(),
  WebrtcGuestSource: ({ participantIdentity }: { participantIdentity: string }) =>
    createElement('div', { 'data-source-identity': participantIdentity }),
}));

import { createElement } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { controlServer, FakeSocket, stubConsoleBrowser } from '../../test/controlKit';
import ProgramRoute from '../routes/program';

describe('program renderer stream telemetry boundary', () => {
  beforeEach(() => {
    telemetry.rooms.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(0);
    stubConsoleBrowser();
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.mocked(getProgramAudioBusSignalSnapshot).mockReturnValue({ rms: 0, peak: 0 });
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/#key=renderer-key');
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('reports the rendered source identity without a Sources provider, then reports silence when it stops', async () => {
    const scene = {
      id: 7, externalSourceId: 'camera-1', metadata: '{}',
      layout: { id: 1, name: 'Stream', componentType: 'video-stream' },
    };
    const server = controlServer({
      'GET /program/main/state': Response.json({ programId: 'main', activeSceneId: 7, activeScene: scene, scenes: [scene], mediaGroups: [] }),
      'GET /program/main/audio-bus': Response.json({}),
      'GET /program/broadcast-settings': Response.json({}),
      'GET /program/main/scene-instant': Response.json({ isPlaying: false }),
      'GET /program/main/stingers': Response.json([]),
      'POST /webrtc/renderer-state': Response.json({}),
      'POST /webrtc/renderer-source-token': Response.json({ serverUrl: 'wss://room.test', token: 'fictional-token' }),
      'POST /program/main/audio-meter': Response.json({ ok: true }),
    });
    const view = render(createElement(MemoryRouter, { initialEntries: ['/program/main'] },
      createElement(Routes, null, createElement(Route, { path: '/program/:id', element: createElement(ProgramRoute) }))));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(view.container.querySelector('[data-source-identity="source-camera-1"]')).not.toBeNull();
    const room = telemetry.rooms.at(-1);
    expect(room.connect).toHaveBeenCalledWith('wss://room.test', 'fictional-token', { autoSubscribe: false });
    // Raw external ID is deliberately different: only the rendered identity supplies the meter.
    room.remoteParticipants.set('camera-1', { audioLevel: 0.1 });
    room.remoteParticipants.set('source-camera-1', { audioLevel: 0.8 });
    await act(async () => { await vi.advanceTimersByTimeAsync(1800); });
    const reports = () => server.requests('POST /program/main/audio-meter') as Array<{ stream: { vu: number } }>;
    expect(reports().at(-1)?.stream.vu).toBeCloseTo(0.8);
    act(() => telemetry.onMessage?.({
      type: 'audio_bus_update', programId: 'main', settings: { mixerSettings: { streamMuted: true } },
    }));
    const mutedRoom = telemetry.rooms.at(-1);
    mutedRoom.remoteParticipants.set('source-camera-1', { audioLevel: 0.8 });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(reports().at(-1)?.stream.vu).toBe(0);
    act(() => telemetry.onMessage?.({
      type: 'audio_bus_update', programId: 'main', settings: { mixerSettings: { streamMuted: false } },
    }));
    const liveRoom = telemetry.rooms.at(-1);
    liveRoom.remoteParticipants.set('source-camera-1', { audioLevel: 0.8 });
    await act(async () => { await vi.advanceTimersByTimeAsync(1800); });
    expect(reports().at(-1)?.stream.vu).toBeCloseTo(0.8);
    liveRoom.remoteParticipants.delete('source-camera-1');
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(reports().at(-1)?.stream.vu).toBeLessThan(0.001);
    const count = reports().length;
    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(reports()).toHaveLength(count);
    expect(liveRoom.disconnect).toHaveBeenCalled();
  });

  it('does not connect after cleanup while credentials are pending and clamps unavailable telemetry', async () => {
    let resolve!: (value: { serverUrl: string; token: string }) => void;
    const output = createProgramStreamTelemetry(() => new Promise((done) => { resolve = done; }));
    const room = telemetry.rooms.at(-1);
    room.remoteParticipants.set('source-camera-1', { audioLevel: NaN });
    expect(output.read('camera-1')).toBe(0);
    room.remoteParticipants.set('source-camera-1', { audioLevel: 2 });
    expect(output.read('camera-1')).toBe(1);
    room.state = 'disconnected';
    expect(output.read('camera-1')).toBe(0);
    output.stop();
    resolve({ serverUrl: 'wss://room.test', token: 'fictional-token' });
    await Promise.resolve();
    expect(room.connect).not.toHaveBeenCalled();
    expect(output.read('camera-1')).toBe(0);
  });
});
