/**
 * Pinned contract of the per-program audio bus (gaulatti/alcantara#942, #943, #944).
 * One bus per program. Sources hydrate into a channel; each channel has its own fader, mute and meter;
 * the channels sum into one master that any reader can read. Do not edit in a feature PR.
 */
export type ProgramAudioChannelId = 'song' | 'instants' | 'sceneInstant' | 'stream';

export const PROGRAM_AUDIO_CHANNEL_IDS: readonly ProgramAudioChannelId[] = ['song', 'instants', 'sceneInstant', 'stream'];

/** A level from 0 to 1. A channel's is read after its fader and mute; the master's after the main fader and fade-to-black. */
export interface ProgramAudioLevel {
  rms: number;
  peak: number;
}

export interface ProgramAudioOutputLevels {
  channels: Record<ProgramAudioChannelId, ProgramAudioLevel>;
  master: ProgramAudioLevel;
}

/** One source in a channel. Its gain is the source's own (an instant's base volume, a guest's route), before the channel fader. */
export interface ProgramAudioAttachment {
  setGain(gain: number): void;
  setPan(pan: number): void;
  detach(): void;
}

export interface ProgramAudioOutput {
  getLevels(): ProgramAudioOutputLevels;
  /**
   * Routes an audio element the program owns (a song, an instant, the scene instant) into a channel. Never a video
   * element: capturing from video is forbidden, so the bus returns null for one. Also null when the bus cannot take it
   * (no running AudioContext, a cross-origin source loaded without CORS): the caller then plays the element itself,
   * exactly as before the bus.
   */
  attachElement(channel: ProgramAudioChannelId, element: HTMLAudioElement, options?: { gain?: number; pan?: number }): ProgramAudioAttachment | null;
  /** Routes a received WebRTC track (a guest, an external source) into a channel. Null as above. */
  attachTrack(
    channel: ProgramAudioChannelId,
    track: MediaStreamTrack,
    options?: { gain?: number; pan?: number; mono?: boolean }
  ): ProgramAudioAttachment | null;
}

const outputs = new Map<string, ProgramAudioOutput>();

/** The program page registers its bus; the returned function unregisters it. */
export function registerProgramAudioOutput(programId: string, output: ProgramAudioOutput): () => void {
  const id = programId.trim();
  outputs.set(id, output);
  return () => {
    if (outputs.get(id) === output) outputs.delete(id);
  };
}

/** The program's bus, or undefined when none is registered: readers then use the source they used before the bus. */
export function getProgramAudioOutput(programId: string): ProgramAudioOutput | undefined {
  return outputs.get(typeof programId === 'string' ? programId.trim() : '');
}
