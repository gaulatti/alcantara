import { RadioMetricsService } from './radio-metrics.service';
import { RadioOutputConfidenceService } from './radio-output-confidence.service';

// alcantara_radio_output_rms: the radio's real output level, so a post-deploy check can read it.

const line = (metrics: RadioMetricsService) =>
  metrics
    .render()
    .split('\n')
    .find((entry) => entry.startsWith('alcantara_radio_output_rms '));

function program(
  service: RadioOutputConfidenceService,
  programId: string,
  playing: boolean,
  rms: number,
) {
  service.observe({
    type: 'radio_leg_status',
    programId,
    status: { connection: 'connected' },
  } as never);
  service.observe({
    type: 'song_playback_active',
    programId,
    playback: { isPlaying: playing },
  } as never);
  service.observe({
    type: 'audio_levels',
    programId,
    sampledAt: new Date().toISOString(),
    levels: { output: { rms, peak: rms } },
  } as never);
}

describe('alcantara_radio_output_rms', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-30T03:00:00.000Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('has no series before any sample', () => {
    const metrics = new RadioMetricsService();
    new RadioOutputConfidenceService(metrics);
    expect(line(metrics)).toBeUndefined();
    expect(metrics.snapshot().outputRms).toBeNull();
  });

  it('reports the output RMS of the playing program, as a gauge', () => {
    const metrics = new RadioMetricsService();
    const service = new RadioOutputConfidenceService(metrics);
    program(service, 'modoitaliano.fm', true, 0.178);
    expect(line(metrics)).toBe('alcantara_radio_output_rms 0.178');
    expect(metrics.render()).toContain(
      '# TYPE alcantara_radio_output_rms gauge',
    );
  });

  it('shows the quietest program expecting audio, not a louder one or an idle one', () => {
    const metrics = new RadioMetricsService();
    const service = new RadioOutputConfidenceService(metrics);
    program(service, 'loud', true, 0.3);
    program(service, 'quiet', true, 0.002);
    program(service, 'idle', false, 0);
    expect(line(metrics)).toBe('alcantara_radio_output_rms 0.002');
  });

  it('drops the series when every sample is stale, through the refresh timer', () => {
    const metrics = new RadioMetricsService();
    const service = new RadioOutputConfidenceService(metrics);
    service.onModuleInit();
    try {
      program(service, 'modoitaliano.fm', true, 0.2);
      jest.advanceTimersByTime(20_000);
      expect(line(metrics)).toBeUndefined();
    } finally {
      service.onModuleDestroy();
    }
  });

  it('clamps to 0..1 and ignores a non-finite level', () => {
    const metrics = new RadioMetricsService();
    metrics.recordOutputRms(4);
    expect(line(metrics)).toBe('alcantara_radio_output_rms 1');
    metrics.recordOutputRms(Number.NaN);
    expect(line(metrics)).toBeUndefined();
  });
});
