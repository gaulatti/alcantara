import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProgramOutputBus, PROGRAM_OUTPUT_GAIN_TIME_CONSTANT } from './programOutputBus';

// A fake AudioContext that records the graph: every node knows what it was connected to, and an analyser
// reads a constant sample set by the test (what flows into it, as the sum of its sources).

class FakeParam {
  value = 1;
  setTargetAtTime = vi.fn((value: number) => {
    this.value = value;
  });
}

class FakeNode {
  static all: FakeNode[] = [];
  connected: FakeNode[] = [];
  disconnects: Array<FakeNode | undefined> = [];
  gain = new FakeParam();
  pan = new FakeParam();
  fftSize = 2048;
  smoothingTimeConstant = 0;
  frequencyBinCount = 128;
  channelCount = 2;
  channelCountMode = 'max';
  sample = 0;
  constructor(public kind: string) {
    FakeNode.all.push(this);
  }
  connect(node: FakeNode) {
    this.connected.push(node);
    return node;
  }
  disconnect(node?: FakeNode) {
    this.disconnects.push(node);
    this.connected = node ? this.connected.filter((entry) => entry !== node) : [];
  }
  /** What reaches this node: its own sample, plus the gain-scaled sum of everything connected into it. */
  level(): number {
    const inputs = FakeNode.all.filter((node) => node.connected.includes(this));
    const fed = inputs.reduce((sum, node) => sum + node.output(), 0);
    return fed;
  }
  output(): number {
    if (this.kind === 'source') return this.sample;
    const gain = this.kind === 'gain' ? this.gain.value : 1;
    return this.level() * gain;
  }
  getFloatTimeDomainData(into: Float32Array) {
    into.fill(this.level());
  }
  getByteFrequencyData(into: Uint8Array) {
    into.fill(this.level() > 0 ? 200 : 0);
  }
}

class FakeContext {
  static last: FakeContext | null = null;
  state: 'running' | 'suspended' | 'closed' = 'running';
  currentTime = 5;
  destination = new FakeNode('destination');
  listeners: Array<() => void> = [];
  resume = vi.fn(() => Promise.resolve());
  close = vi.fn(() => {
    this.state = 'closed';
    return Promise.resolve();
  });
  elementSources = 0;
  constructor() {
    FakeContext.last = this;
  }
  addEventListener(_name: string, listener: () => void) {
    this.listeners.push(listener);
  }
  createGain = () => new FakeNode('gain');
  createAnalyser = () => new FakeNode('analyser');
  createStereoPanner = () => new FakeNode('panner');
  createMediaElementSource = vi.fn(() => {
    this.elementSources += 1;
    return new FakeNode('source');
  });
  createMediaStreamSource = vi.fn(() => new FakeNode('source'));
}

const make = () => {
  const context = new FakeContext();
  const bus = createProgramOutputBus({ createContext: () => context as unknown as AudioContext });
  return { context, bus };
};

const audio = (src = '/instant.mp3') => {
  const element = document.createElement('audio');
  element.src = src;
  return element;
};

/** The source node the bus created for the last attachment. */
const lastSource = (context: FakeContext) => {
  const results = (context.createMediaElementSource as ReturnType<typeof vi.fn>).mock.results;
  return results[results.length - 1].value as FakeNode;
};

const sourceOf = (sample: number, node: FakeNode) => {
  node.sample = sample;
};

afterEach(() => {
  FakeNode.all = [];
  FakeContext.last = null;
  vi.stubGlobal('MediaStream', undefined);
  vi.unstubAllGlobals();
});

describe('program output bus: graph', () => {
  it('creates no context until something attaches, and reads zero before then', () => {
    const create = vi.fn(() => null);
    const bus = createProgramOutputBus({ createContext: create });
    expect(create).not.toHaveBeenCalled();
    const levels = bus.getLevels();
    expect(levels.master).toEqual({ rms: 0, peak: 0 });
    expect(levels.channels.song).toEqual({ rms: 0, peak: 0 });
    expect(bus.attachElement('song', audio())).toBeNull();
  });

  it('wires source, attachment gain, channel fader, channel tap, master fader, master tap, output and destination', () => {
    const { context, bus } = make();
    const element = audio();
    bus.attachElement('instants', element, { gain: 0.6 });
    expect(context.elementSources).toBe(1);
    const source = lastSource(context);
    const attachGain = source.connected[0];
    expect(attachGain.kind).toBe('gain');
    expect(attachGain.gain.value).toBe(0.6);
    const panner = attachGain.connected[0];
    expect(panner.kind).toBe('panner');
    const channelInput = panner.connected[0];
    const fader = channelInput.connected[0];
    const channelTap = fader.connected[0];
    expect(channelTap.kind).toBe('analyser');
    expect(channelTap.fftSize).toBe(1024);
    expect(channelTap.smoothingTimeConstant).toBe(0.78);
    const masterFader = channelTap.connected[0];
    const masterTap = masterFader.connected[0];
    expect(masterTap.kind).toBe('analyser');
    expect(masterTap.fftSize).toBe(1024);
    // The master tap sits before the confidence mute.
    const output = masterTap.connected.find((node) => node.kind === 'gain')!;
    expect(output.connected).toEqual([context.destination]);
  });

  it('forces an attached element to full volume, unmuted, so its gain is applied once', () => {
    const { bus } = make();
    const element = audio();
    element.volume = 0.3;
    element.muted = true;
    bus.attachElement('song', element, { gain: 1 });
    expect(element.volume).toBe(1);
    expect(element.muted).toBe(false);
  });

  it('keeps one source node per element across detach and attach', () => {
    const { context, bus } = make();
    const element = audio();
    bus.attachElement('song', element)!.detach();
    bus.attachElement('song', element);
    expect(context.createMediaElementSource).toHaveBeenCalledTimes(1);
  });

  it('ramps every gain with setTargetAtTime and a 0.02 time constant', () => {
    const { context, bus } = make();
    const attachment = bus.attachElement('song', audio(), { gain: 1 })!;
    const source = lastSource(context);
    const attachGain = source.connected[0];
    attachment.setGain(0.4);
    const channelFader = attachGain.connected[0].connected[0].connected[0];
    const channelFaderNode = channelFader;
    const masterFader = channelFaderNode.connected[0].connected[0];
    const output = masterFader.connected[0].connected.find((node) => node.kind === 'gain')!;
    bus.setChannel('song', { gain: 0.5 });
    bus.setMaster({ gain: 0.25 });
    bus.setOutputMuted(true);
    expect(PROGRAM_OUTPUT_GAIN_TIME_CONSTANT).toBe(0.02);
    expect(attachGain.gain.setTargetAtTime).toHaveBeenCalledWith(0.4, 5, 0.02);
    expect(channelFaderNode.gain.setTargetAtTime).toHaveBeenCalledWith(0.5, 5, 0.02);
    expect(masterFader.gain.setTargetAtTime).toHaveBeenCalledWith(0.25, 5, 0.02);
    expect(output.gain.setTargetAtTime).toHaveBeenCalledWith(0, 5, 0.02);
    bus.setOutputMuted(false);
    expect(output.gain.setTargetAtTime).toHaveBeenLastCalledWith(1, 5, 0.02);
  });

  it('applies gains set before the graph exists when it is built', () => {
    const { context, bus } = make();
    bus.setChannel('instants', { gain: 0.3 });
    bus.setMaster({ gain: 0.5 });
    bus.setOutputMuted(true);
    bus.attachElement('instants', audio());
    const source = lastSource(context);
    const fader = source.connected[0].connected[0].connected[0].connected[0];
    expect(fader.gain.value).toBe(0.3);
    const masterFader = fader.connected[0].connected[0];
    expect(masterFader.gain.value).toBe(0.5);
    const output = masterFader.connected[0].connected.find((node) => node.kind === 'gain')!;
    expect(output.gain.value).toBe(0);
  });
});

describe('program output bus: attach rules', () => {
  it('returns null for a video element and never captures from it', () => {
    const { context, bus } = make();
    const video = document.createElement('video');
    video.src = '/video.mp4';
    const capture = vi.fn();
    (video as unknown as { captureStream: () => void }).captureStream = capture;
    expect(bus.attachElement('stream', video as unknown as HTMLAudioElement)).toBeNull();
    expect(context.createMediaElementSource).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it('returns null for a cross-origin element without CORS, and takes it once loaded in CORS mode', () => {
    const { bus } = make();
    const foreign = audio('https://media.example.test/instant.mp3');
    expect(bus.attachElement('instants', foreign)).toBeNull();
    foreign.crossOrigin = 'anonymous';
    expect(bus.attachElement('instants', foreign)).not.toBeNull();
  });

  it('returns null while the context is suspended, and asks it to resume', () => {
    const { context, bus } = make();
    context.state = 'suspended';
    expect(bus.attachElement('song', audio())).toBeNull();
    expect(context.resume).toHaveBeenCalled();
    context.state = 'running';
    expect(bus.attachElement('song', audio())).not.toBeNull();
  });

  it('returns null for an unknown channel and when the source cannot be made', () => {
    const { context, bus } = make();
    expect(bus.attachElement('nope' as never, audio())).toBeNull();
    context.createMediaElementSource.mockImplementationOnce(() => {
      throw new Error('already taken');
    });
    expect(bus.attachElement('song', audio())).toBeNull();
    expect(bus.attachTrack('nope' as never, {} as MediaStreamTrack)).toBeNull();
  });

  it('resumes a suspended context on statechange', () => {
    const { context, bus } = make();
    bus.attachElement('song', audio());
    context.state = 'suspended';
    context.listeners.forEach((listener) => listener());
    expect(context.resume).toHaveBeenCalled();
  });

  it('attaches a track with an explicit mono panner, and returns null when no stream can be made', () => {
    const { context, bus } = make();
    class FakeStream {
      constructor(public tracks: unknown[]) {}
    }
    vi.stubGlobal('MediaStream', FakeStream);
    const track = {} as MediaStreamTrack;
    const attachment = bus.attachTrack('stream', track, { gain: 0.7, pan: -0.5, mono: true })!;
    expect(attachment).not.toBeNull();
    const source = (context.createMediaStreamSource as ReturnType<typeof vi.fn>).mock.results[0].value as FakeNode;
    const gain = source.connected[0];
    const panner = gain.connected[0];
    expect(gain.gain.value).toBe(0.7);
    expect(panner.channelCount).toBe(1);
    expect(panner.channelCountMode).toBe('explicit');
    expect(panner.pan.value).toBe(-0.5);
    attachment.setPan(0.25);
    expect(panner.pan.setTargetAtTime).toHaveBeenCalledWith(0.25, 5, 0.02);

    context.createMediaStreamSource.mockImplementationOnce(() => {
      throw new Error('bad track');
    });
    expect(bus.attachTrack('stream', track)).toBeNull();
  });

  it('leaves a stereo panner alone without mono', () => {
    const { context, bus } = make();
    vi.stubGlobal('MediaStream', class {});
    bus.attachTrack('stream', {} as MediaStreamTrack);
    const source = (context.createMediaStreamSource as ReturnType<typeof vi.fn>).mock.results[0].value as FakeNode;
    expect(source.connected[0].connected[0].channelCount).toBe(2);
  });

  it('detaches an attachment: its nodes are disconnected and it stops taking gain', () => {
    const { context, bus } = make();
    const attachment = bus.attachElement('song', audio())!;
    const source = lastSource(context);
    const gain = source.connected[0];
    attachment.detach();
    attachment.detach();
    expect(source.connected).toEqual([]);
    expect(gain.connected).toEqual([]);
    attachment.setGain(0.1);
    attachment.setPan(0.1);
    expect(gain.gain.setTargetAtTime).not.toHaveBeenCalled();
  });
});

describe('program output bus: levels', () => {
  const setup = () => {
    const { context, bus } = make();
    const a = bus.attachElement('song', audio('/a.mp3'))!;
    const sourceA = lastSource(context);
    const b = bus.attachElement('instants', audio('/b.mp3'))!;
    const sourceB = lastSource(context);
    return { context, bus, a, b, sourceA, sourceB };
  };

  it('reads each channel after its fader, and the master as the sum of the channels', () => {
    const { bus, sourceA, sourceB } = setup();
    sourceOf(0.2, sourceA);
    sourceOf(0.3, sourceB);
    const levels = bus.getLevels();
    expect(levels.channels.song.peak).toBeCloseTo(0.2, 5);
    expect(levels.channels.instants.peak).toBeCloseTo(0.3, 5);
    expect(levels.channels.sceneInstant).toEqual({ rms: 0, peak: 0 });
    expect(levels.master.peak).toBeCloseTo(0.5, 5);
    expect(levels.master.rms).toBeCloseTo(0.5, 5);
  });

  it('muting one channel changes only that channel and the master', () => {
    const { bus, sourceA, sourceB } = setup();
    sourceOf(0.2, sourceA);
    sourceOf(0.3, sourceB);
    bus.setChannel('instants', { gain: 0 });
    const levels = bus.getLevels();
    expect(levels.channels.instants.peak).toBe(0);
    expect(levels.channels.song.peak).toBeCloseTo(0.2, 5);
    expect(levels.master.peak).toBeCloseTo(0.2, 5);
  });

  it('reads the master before the confidence mute, so a muted page still has a level', () => {
    const { bus, sourceA } = setup();
    sourceOf(0.4, sourceA);
    bus.setOutputMuted(true);
    expect(bus.getLevels().master.peak).toBeCloseTo(0.4, 5);
  });

  it('applies the master fader to the master tap only', () => {
    const { bus, sourceA } = setup();
    sourceOf(0.4, sourceA);
    bus.setMaster({ gain: 0.5 });
    const levels = bus.getLevels();
    expect(levels.channels.song.peak).toBeCloseTo(0.4, 5);
    expect(levels.master.peak).toBeCloseTo(0.2, 5);
  });

  it('clamps a level to 0..1', () => {
    const { bus, sourceA, sourceB } = setup();
    sourceOf(0.9, sourceA);
    sourceOf(0.9, sourceB);
    expect(bus.getLevels().master).toEqual({ rms: 1, peak: 1 });
  });

  it('reads zero when the context is not running', () => {
    const { context, bus, sourceA } = setup();
    sourceOf(0.5, sourceA);
    context.state = 'suspended';
    const levels = bus.getLevels();
    expect(levels.master).toEqual({ rms: 0, peak: 0 });
    expect(levels.channels.song).toEqual({ rms: 0, peak: 0 });
  });

  it('reads the master spectrum, and none without a running context', () => {
    const { context, bus, sourceA } = setup();
    const into = new Uint8Array(16);
    expect(bus.getFrequencies(into)).toBe(false);
    sourceOf(0.5, sourceA);
    expect(bus.getFrequencies(into)).toBe(true);
    expect(into[0]).toBe(200);
    context.state = 'suspended';
    expect(bus.getFrequencies(into)).toBe(false);
    expect(into.every((value) => value === 0)).toBe(true);
    expect(createProgramOutputBus().getFrequencies(into)).toBe(false);
  });
});

describe('program output bus: disposal', () => {
  it('detaches every attachment, closes the context and takes nothing more', () => {
    const { context, bus } = make();
    bus.attachElement('song', audio());
    const source = lastSource(context);
    bus.dispose();
    bus.dispose();
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(source.connected).toEqual([]);
    expect(bus.attachElement('song', audio())).toBeNull();
    expect(bus.getLevels().master).toEqual({ rms: 0, peak: 0 });
  });

  it('does nothing on disposal when no graph was ever built', () => {
    const create = vi.fn(() => null);
    const bus = createProgramOutputBus({ createContext: create });
    expect(() => bus.dispose()).not.toThrow();
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses to attach when the context is already closed', () => {
    const { context, bus } = make();
    bus.attachElement('song', audio());
    context.state = 'closed';
    expect(bus.attachElement('song', audio())).toBeNull();
  });
});
