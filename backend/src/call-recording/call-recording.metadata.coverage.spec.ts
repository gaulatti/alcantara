/* eslint-disable @typescript-eslint/no-require-imports */
describe('call recording decorator metadata', () => {
  afterEach(() => jest.resetModules());

  it('falls back to Object when a dependency class is not yet defined', () => {
    jest.isolateModules(() => {
      jest.doMock('./call-recording.service', () => ({
        CallRecordingService: undefined,
      }));
      const { CallRecordingController } =
        require('./call-recording.controller') as {
          CallRecordingController: new (...args: never[]) => unknown;
        };
      expect(
        Reflect.getMetadata('design:paramtypes', CallRecordingController),
      ).toEqual([Object]);
    });
    // The registered mock outlives resetModules, and the service itself is read next.
    jest.dontMock('./call-recording.service');
    jest.resetModules();
    jest.isolateModules(() => {
      jest.doMock('@nestjs/config', () => ({ ConfigService: undefined }));
      jest.doMock('../prisma.service', () => ({ PrismaService: undefined }));
      jest.doMock('../observability/managed-metrics.service', () => ({
        ManagedMetricsService: undefined,
      }));
      jest.doMock('../playout/playout-lease.service', () => ({
        PlayoutLease: undefined,
        startWhenActive: jest.fn(),
      }));
      jest.doMock('../webrtc/webrtc.service', () => ({
        hostMicIdentity: jest.fn(),
      }));
      const { CallRecordingService } = require('./call-recording.service') as {
        CallRecordingService: new (...args: never[]) => unknown;
      };
      expect(
        Reflect.getMetadata('design:paramtypes', CallRecordingService),
      ).toEqual([Object, Object, Object, Object]);
    });
  });
});
