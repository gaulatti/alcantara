import type { ProgramAudioOutput } from './programAudioOutput';

export interface StreamWidgetAudioInput {
  /** The registered program bus output, when there is one. */
  audioOutput: ProgramAudioOutput | null | undefined;
  /** The brand package's marker for bus support; only the value 1 enables routing. */
  packageMarker: unknown;
  /** The guest is force-muted, hidden from the program route, or silenced by it. */
  muted: boolean;
  /** Extra mute that applies only to the bus source gain (e.g. route-hidden); the fallback channelGain ignores it. */
  busMuted?: boolean;
  /** Today's per-widget gain, kept when the bus is not used. */
  channelGain: number;
}

export interface StreamWidgetAudioProps {
  channelGain?: number;
  audioOutput?: ProgramAudioOutput;
  sourceGain?: 0 | 1;
}

/**
 * Props that carry a guest widget's volume. With the bus and the package marker both present the
 * widget gets the bus output and a source-only gain (the bus faders and master apply the rest);
 * otherwise the existing channelGain behavior is unchanged.
 */
export function streamWidgetAudioProps(input: StreamWidgetAudioInput): StreamWidgetAudioProps {
  if (input.audioOutput && input.packageMarker === 1) {
    return { audioOutput: input.audioOutput, sourceGain: input.muted || input.busMuted ? 0 : 1 };
  }
  return { channelGain: input.muted ? 0 : input.channelGain };
}
