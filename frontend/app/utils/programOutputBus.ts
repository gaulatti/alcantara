import { canRouteMediaThroughWebAudio } from './mediaWebAudioAccess';
import {
  PROGRAM_AUDIO_CHANNEL_IDS,
  type ProgramAudioAttachment,
  type ProgramAudioChannelId,
  type ProgramAudioLevel,
  type ProgramAudioOutput,
  type ProgramAudioOutputLevels
} from './programAudioOutput';

/** Every gain change ramps with this time constant (seconds), never a jump. */
export const PROGRAM_OUTPUT_GAIN_TIME_CONSTANT = 0.02;

export interface ProgramOutputBus extends ProgramAudioOutput {
  /** The channel fader: the mixer's fader, mute and solo for that channel. */
  setChannel(channel: ProgramAudioChannelId, settings: { gain: number }): void;
  /** The master fader: main master x fade-to-black. */
  setMaster(settings: { gain: number }): void;
  /** The confidence mute, after the master tap, so a muted page still reads its master level. */
  setOutputMuted(muted: boolean): void;
  /** The master's spectrum into `into` (0-255 per band), and whether anything sounds. */
  getFrequencies(into: Uint8Array): boolean;
  dispose(): void;
}

export interface ProgramOutputBusOptions {
  createContext?: () => AudioContext | null;
}

interface Graph {
  context: AudioContext;
  channels: Record<ProgramAudioChannelId, { input: GainNode; fader: GainNode; tap: AnalyserNode }>;
  masterFader: GainNode;
  masterTap: AnalyserNode;
  spectrum: AnalyserNode;
  output: GainNode;
  buffers: Map<AnalyserNode, Float32Array<ArrayBuffer>>;
}

const SILENT: ProgramAudioLevel = { rms: 0, peak: 0 };

function defaultCreateContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
}

function clampGain(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : fallback;
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function ramp(param: AudioParam, value: number, context: AudioContext): void {
  param.setTargetAtTime(value, context.currentTime, PROGRAM_OUTPUT_GAIN_TIME_CONSTANT);
}

/**
 * One Web Audio graph per program page: every source joins a channel (fader, then tap), the channels sum
 * into the master (fader, then tap), and the confidence mute sits after the master tap. The bus never
 * captures from a video element and never calls captureStream.
 */
export function createProgramOutputBus(options: ProgramOutputBusOptions = {}): ProgramOutputBus {
  const createContext = options.createContext ?? defaultCreateContext;
  const channelGains = { song: 1, instants: 1, sceneInstant: 1, stream: 1 } as Record<ProgramAudioChannelId, number>;
  let masterGain = 1;
  let outputMuted = false;
  let graph: Graph | null = null;
  let disposed = false;
  const elementSources = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>();
  const attachments = new Set<ProgramAudioAttachment>();

  const ensureGraph = (): Graph | null => {
    if (disposed) return null;
    if (graph) return graph.context.state === 'closed' ? null : graph;
    const context = createContext();
    if (!context) return null;
    const tap = () => {
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.78;
      return analyser;
    };
    const masterFader = context.createGain();
    masterFader.gain.value = masterGain;
    const masterTap = tap();
    const spectrum = context.createAnalyser();
    spectrum.fftSize = 256;
    spectrum.smoothingTimeConstant = 0.85;
    const output = context.createGain();
    output.gain.value = outputMuted ? 0 : 1;
    masterFader.connect(masterTap);
    masterTap.connect(spectrum);
    masterTap.connect(output);
    output.connect(context.destination);
    const channels = {} as Graph['channels'];
    for (const id of PROGRAM_AUDIO_CHANNEL_IDS) {
      const input = context.createGain();
      const fader = context.createGain();
      fader.gain.value = channelGains[id];
      const channelTap = tap();
      input.connect(fader);
      fader.connect(channelTap);
      channelTap.connect(masterFader);
      channels[id] = { input, fader, tap: channelTap };
    }
    graph = { context, channels, masterFader, masterTap, spectrum, output, buffers: new Map() };
    context.addEventListener?.('statechange', () => {
      if (context.state === 'suspended') void context.resume().catch(() => undefined);
    });
    return graph;
  };

  const running = (): Graph | null => {
    const current = ensureGraph();
    if (!current) return null;
    if (current.context.state === 'running') return current;
    void current.context.resume?.().catch(() => undefined);
    return null;
  };

  const readTap = (current: Graph, analyser: AnalyserNode): ProgramAudioLevel => {
    let buffer = current.buffers.get(analyser);
    if (!buffer) {
      buffer = new Float32Array(analyser.fftSize);
      current.buffers.set(analyser, buffer);
    }
    analyser.getFloatTimeDomainData(buffer);
    let squares = 0;
    let peak = 0;
    for (const sample of buffer) {
      squares += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
    }
    return { rms: clamp01(Math.sqrt(squares / buffer.length)), peak: clamp01(peak) };
  };

  const build = (
    current: Graph,
    channel: ProgramAudioChannelId,
    source: AudioNode,
    options: { gain?: number; pan?: number; mono?: boolean } | undefined,
    sourceOwned: boolean
  ): ProgramAudioAttachment => {
    const { context } = current;
    const gain = context.createGain();
    gain.gain.value = clampGain(options?.gain, 1);
    const panner = context.createStereoPanner?.() ?? null;
    if (panner) {
      if (options?.mono) {
        panner.channelCount = 1;
        panner.channelCountMode = 'explicit';
      }
      panner.pan.value = typeof options?.pan === 'number' && Number.isFinite(options.pan) ? Math.max(-1, Math.min(1, options.pan)) : 0;
    }
    source.connect(gain);
    if (panner) {
      gain.connect(panner);
      panner.connect(current.channels[channel].input);
    } else {
      gain.connect(current.channels[channel].input);
    }
    let detached = false;
    const attachment: ProgramAudioAttachment = {
      setGain(value) {
        if (!detached) ramp(gain.gain, clampGain(value, 1), context);
      },
      setPan(value) {
        if (!detached && panner && Number.isFinite(value)) ramp(panner.pan, Math.max(-1, Math.min(1, value)), context);
      },
      detach() {
        if (detached) return;
        detached = true;
        attachments.delete(attachment);
        try {
          // An element's source is shared across attachments: only this attachment's branch is cut.
          if (sourceOwned) source.disconnect();
          else source.disconnect(gain);
        } catch {
          // already disconnected
        }
        try {
          gain.disconnect();
          panner?.disconnect();
        } catch {
          // already disconnected
        }
      }
    };
    attachments.add(attachment);
    return attachment;
  };

  return {
    getLevels(): ProgramAudioOutputLevels {
      const channels = {} as Record<ProgramAudioChannelId, ProgramAudioLevel>;
      if (!graph || graph.context.state !== 'running') {
        for (const id of PROGRAM_AUDIO_CHANNEL_IDS) channels[id] = { ...SILENT };
        return { channels, master: { ...SILENT } };
      }
      for (const id of PROGRAM_AUDIO_CHANNEL_IDS) channels[id] = readTap(graph, graph.channels[id].tap);
      return { channels, master: readTap(graph, graph.masterTap) };
    },

    attachElement(channel, element, attachOptions) {
      // A video is never tapped: only an audio element the program owns.
      if (typeof HTMLAudioElement === 'undefined' || !(element instanceof HTMLAudioElement)) return null;
      if (!PROGRAM_AUDIO_CHANNEL_IDS.includes(channel)) return null;
      if (!canRouteMediaThroughWebAudio(element)) return null;
      const current = running();
      if (!current) return null;
      let source = elementSources.get(element);
      if (!source) {
        try {
          source = current.context.createMediaElementSource(element);
        } catch {
          return null;
        }
        elementSources.set(element, source);
      }
      // The attachment gain carries the level: the element itself plays at full volume, unmuted.
      element.muted = false;
      element.volume = 1;
      return build(current, channel, source, attachOptions, false);
    },

    attachTrack(channel, track, attachOptions) {
      if (!PROGRAM_AUDIO_CHANNEL_IDS.includes(channel)) return null;
      const current = running();
      if (!current) return null;
      let source: MediaStreamAudioSourceNode;
      try {
        source = current.context.createMediaStreamSource(new MediaStream([track]));
      } catch {
        return null;
      }
      return build(current, channel, source, attachOptions, true);
    },

    setChannel(channel, settings) {
      const value = clampGain(settings?.gain, 1);
      channelGains[channel] = value;
      if (graph) ramp(graph.channels[channel].fader.gain, value, graph.context);
    },

    setMaster(settings) {
      masterGain = clampGain(settings?.gain, 1);
      if (graph) ramp(graph.masterFader.gain, masterGain, graph.context);
    },

    setOutputMuted(muted) {
      outputMuted = muted;
      if (graph) ramp(graph.output.gain, muted ? 0 : 1, graph.context);
    },

    getFrequencies(into) {
      into.fill(0);
      if (!graph || graph.context.state !== 'running') return false;
      const scratch = new Uint8Array(graph.spectrum.frequencyBinCount);
      graph.spectrum.getByteFrequencyData(scratch);
      for (let index = 0; index < into.length && index < scratch.length; index += 1) into[index] = scratch[index];
      return into.some((value) => value > 0);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const attachment of [...attachments]) attachment.detach();
      const closing = graph?.context;
      graph = null;
      if (closing && closing.state !== 'closed') void closing.close().catch(() => undefined);
    }
  };
}
