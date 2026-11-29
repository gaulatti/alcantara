/* eslint-disable @typescript-eslint/unbound-method, @typescript-eslint/no-unsafe-return */
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { REQUIRED_PERMISSION_KEY } from '../auth/require-permission.decorator';
import { CallRecordingMcpTools } from '../mcp/capabilities/call-recording';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { PrismaService } from '../prisma.service';
import { CallRecordingController } from './call-recording.controller';
import { CallRecordingModule } from './call-recording.module';
import { CallRecordingService } from './call-recording.service';

describe('CallRecordingController', () => {
  const recordings = { status: jest.fn(), start: jest.fn(), stop: jest.fn() };
  const controller = new CallRecordingController(recordings as any);
  const request = { user: { sub: 'operator-a' } };

  it('passes the program and the operator on', () => {
    controller.status('main');
    controller.start(request, 'main');
    controller.stop(request, 'main');
    expect(recordings.status).toHaveBeenCalledWith('main');
    expect(recordings.start).toHaveBeenCalledWith('main', 'operator-a');
    expect(recordings.stop).toHaveBeenCalledWith('main', 'operator-a');
  });

  it('reads with webrtc:read and records only with webrtc:operate', () => {
    const needs = (target: object) =>
      Reflect.getMetadata(REQUIRED_PERMISSION_KEY, target);
    expect(needs(CallRecordingController)).toEqual(
      ALCANTARA_PERMISSIONS.webrtc.read,
    );
    for (const handler of [
      CallRecordingController.prototype.start,
      CallRecordingController.prototype.stop,
    ])
      expect(needs(handler)).toEqual(ALCANTARA_PERMISSIONS.webrtc.operate);
  });

  it('is wired in its module', () => {
    expect(Reflect.getMetadata('controllers', CallRecordingModule)).toEqual([
      CallRecordingController,
    ]);
    expect(Reflect.getMetadata('providers', CallRecordingModule)).toEqual([
      CallRecordingService,
      CallRecordingMcpTools,
      PrismaService,
    ]);
  });
});

describe('call recording metrics', () => {
  it('renders commands, egress events and the open recordings', async () => {
    const metrics = new ManagedMetricsService();
    metrics.recordCallRecordingCommand('start', 'success');
    metrics.recordCallRecordingEgress('start_failed');
    metrics.setCallRecordingsActive(2);
    const text = await metrics.render('');
    expect(text).toContain(
      'alcantara_webrtc_recording_commands_total{action="start",result="success"} 1',
    );
    expect(text).toContain(
      'alcantara_webrtc_recording_egress_total{event="start_failed"} 1',
    );
    expect(text).toMatch(/^alcantara_webrtc_recordings_active 2$/m);
  });
});
