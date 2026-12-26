import { useSyncExternalStore } from 'react';

/**
 * Live audio levels, kept outside React state.
 *
 * Levels arrive about eight times a second per program and the stream meter moves every 60 ms. Held as state at the
 * top of the control route they redrew the whole console at that rate: the playlist, the scene editor and every
 * control on the page. Here each meter subscribes to its own channel, so a level change redraws that meter only.
 */
export type MeterChannelId = 'song' | 'instants' | 'sceneInstant' | 'stream' | 'main';

export interface MeterReading {
  vu: number;
  peak: number;
  peakHold: number;
}

const SILENT: MeterReading = Object.freeze({ vu: 0, peak: 0, peakHold: 0 });
/** A change smaller than this is not drawn: it cannot be seen, and a steady level then costs no redraw. */
const EPSILON = 0.000001;

const readings = new Map<MeterChannelId, MeterReading>();
const listeners = new Map<MeterChannelId, Set<() => void>>();

function same(a: MeterReading, b: MeterReading): boolean {
  return Math.abs(a.vu - b.vu) < EPSILON && Math.abs(a.peak - b.peak) < EPSILON && Math.abs(a.peakHold - b.peakHold) < EPSILON;
}

export function readMeter(channel: MeterChannelId): MeterReading {
  return readings.get(channel) ?? SILENT;
}

export function writeMeter(channel: MeterChannelId, next: MeterReading): void {
  if (same(readMeter(channel), next)) return;
  readings.set(channel, { vu: next.vu, peak: next.peak, peakHold: next.peakHold });
  listeners.get(channel)?.forEach((listener) => listener());
}

export function writeMeters(next: Partial<Record<MeterChannelId, MeterReading>>): void {
  for (const channel of Object.keys(next) as MeterChannelId[]) {
    const reading = next[channel];
    if (reading) writeMeter(channel, reading);
  }
}

/** Silence on every channel: a program change, or a program with no levels yet. */
export function resetMeters(): void {
  for (const channel of ['song', 'instants', 'sceneInstant', 'stream', 'main'] as const) writeMeter(channel, SILENT);
}

function subscribeTo(channel: MeterChannelId) {
  return (listener: () => void) => {
    let set = listeners.get(channel);
    if (!set) {
      set = new Set();
      listeners.set(channel, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };
}

const subscribers: Record<MeterChannelId, ReturnType<typeof subscribeTo>> = {
  song: subscribeTo('song'),
  instants: subscribeTo('instants'),
  sceneInstant: subscribeTo('sceneInstant'),
  stream: subscribeTo('stream'),
  main: subscribeTo('main')
};

/** The live reading of one channel. Only the component that calls this redraws when the level moves. */
export function useMeter(channel: MeterChannelId): MeterReading {
  return useSyncExternalStore(subscribers[channel], () => readMeter(channel), () => SILENT);
}
