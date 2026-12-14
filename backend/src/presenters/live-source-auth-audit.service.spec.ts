import { ServiceUnavailableException } from '@nestjs/common';
import { LiveSourceAuthAuditService } from './live-source-auth-audit.service';

describe('LiveSourceAuthAuditService', () => {
  it('writes only the decision and presenter identifier', async () => {
    const create = jest.fn().mockResolvedValue({});
    const service = new LiveSourceAuthAuditService({
      liveSourceAuthAudit: { create },
    } as never);
    await service.record('unknown_user', null);
    expect(create).toHaveBeenCalledWith({
      data: { outcome: 'unknown_user', presenterId: null },
    });
  });

  it('fails closed and redacts database errors', async () => {
    const service = new LiveSourceAuthAuditService({
      liveSourceAuthAudit: {
        create: jest
          .fn()
          .mockRejectedValue(new Error('private database detail')),
      },
    } as never);
    await expect(service.record('allowed', 4)).rejects.toThrow(
      new ServiceUnavailableException(
        'Live-source authorization is unavailable.',
      ),
    );
  });

  it('records Object when the constructor dependency is unresolved', () => {
    try {
      jest.isolateModules(() => {
        jest.doMock('../prisma.service', () => ({}));
        const isolated = jest.requireActual<{
          LiveSourceAuthAuditService: typeof LiveSourceAuthAuditService;
        }>('./live-source-auth-audit.service');
        expect(
          Reflect.getMetadata(
            'design:paramtypes',
            isolated.LiveSourceAuthAuditService,
          ),
        ).toEqual([Object]);
      });
    } finally {
      jest.dontMock('../prisma.service');
      jest.resetModules();
    }
  });
});
