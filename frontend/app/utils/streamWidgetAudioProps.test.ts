import { describe, expect, it } from 'vitest';
import type { ProgramAudioOutput } from './programAudioOutput';
import { streamWidgetAudioProps } from './streamWidgetAudioProps';

const output = { getLevels: () => ({}), attachElement: () => null, attachTrack: () => null } as unknown as ProgramAudioOutput;

describe('streamWidgetAudioProps', () => {
  it('routes through the bus with source gain 1 when bus and marker are present', () => {
    expect(streamWidgetAudioProps({ audioOutput: output, packageMarker: 1, muted: false, channelGain: 0.4 })).toEqual({ audioOutput: output, sourceGain: 1 });
  });
  it('forces source gain 0 when muted', () => {
    expect(streamWidgetAudioProps({ audioOutput: output, packageMarker: 1, muted: true, channelGain: 0.4 })).toEqual({ audioOutput: output, sourceGain: 0 });
  });
  it('keeps channelGain when the bus is missing', () => {
    expect(streamWidgetAudioProps({ audioOutput: null, packageMarker: 1, muted: false, channelGain: 0.4 })).toEqual({ channelGain: 0.4 });
  });
  it('keeps channelGain when the marker is not 1', () => {
    expect(streamWidgetAudioProps({ audioOutput: output, packageMarker: undefined, muted: false, channelGain: 0.4 })).toEqual({ channelGain: 0.4 });
    expect(streamWidgetAudioProps({ audioOutput: output, packageMarker: true, muted: true, channelGain: 0.4 })).toEqual({ channelGain: 0 });
  });
  it('route-hidden guest gets source gain 0 with the bus but keeps channelGain without it', () => {
    expect(streamWidgetAudioProps({ audioOutput: output, packageMarker: 1, muted: false, busMuted: true, channelGain: 0.4 })).toEqual({ audioOutput: output, sourceGain: 0 });
    expect(streamWidgetAudioProps({ audioOutput: null, packageMarker: 1, muted: false, busMuted: true, channelGain: 0.4 })).toEqual({ channelGain: 0.4 });
  });
});
