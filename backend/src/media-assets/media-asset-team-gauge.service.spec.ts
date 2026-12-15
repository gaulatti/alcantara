import { ManagedMetricsService } from '../observability/managed-metrics.service';
import {
  MEDIA_ASSET_TEAM_GAUGE_INTERVAL_MS,
  MediaAssetTeamGaugeService,
} from './media-asset-team-gauge.service';

const GAUGE = 'alcantara_media_assets_without_team';

const scraped = async (metrics: ManagedMetricsService) => {
  const line = (await metrics.render(''))
    .split('\n')
    .find((row) => row.startsWith(`${GAUGE} `));
  return line === undefined ? undefined : Number(line.split(' ')[1]);
};

function build(count = 3) {
  const prisma = { mediaAsset: { count: jest.fn().mockResolvedValue(count) } };
  const metrics = new ManagedMetricsService();
  const service = new MediaAssetTeamGaugeService(prisma as never, metrics);
  return { prisma, metrics, service };
}

describe('media assets without a team', () => {
  afterEach(() => {
    jest.useRealTimers();
    delete process.env.ALCANTARA_DEPLOY_CANDIDATE;
  });

  it('publishes nothing before the first read, then at start and on each interval', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const { prisma, metrics, service } = build();
    await expect(scraped(metrics)).resolves.toBeUndefined();
    service.onApplicationBootstrap();
    await service.whenStarted();
    await expect(scraped(metrics)).resolves.toBe(3);

    prisma.mediaAsset.count.mockResolvedValue(0);
    await jest.advanceTimersByTimeAsync(MEDIA_ASSET_TEAM_GAUGE_INTERVAL_MS);
    await expect(scraped(metrics)).resolves.toBe(0);

    service.onModuleDestroy();
    service.onModuleDestroy();
    prisma.mediaAsset.count.mockClear();
    await jest.advanceTimersByTimeAsync(MEDIA_ASSET_TEAM_GAUGE_INTERVAL_MS);
    expect(prisma.mediaAsset.count).not.toHaveBeenCalled();
  });

  it('withdraws the count when a read fails', async () => {
    const { prisma, metrics, service } = build();
    await service.refresh();
    prisma.mediaAsset.count.mockRejectedValueOnce(new Error('secret host'));
    await service.refresh();
    await expect(scraped(metrics)).resolves.toBeUndefined();
    await service.refresh();
    await expect(scraped(metrics)).resolves.toBe(3);
  });

  it('counts assets with no team or a team of 0 or less', async () => {
    const { prisma, service } = build();
    await service.refresh();
    expect(prisma.mediaAsset.count).toHaveBeenCalledWith({
      where: { OR: [{ teamId: null }, { teamId: { lte: 0 } }] },
    });
  });

  it('reads nothing on a deploy candidate', async () => {
    process.env.ALCANTARA_DEPLOY_CANDIDATE = '1';
    const { prisma, service } = build();
    service.onApplicationBootstrap();
    await service.whenStarted();
    expect(prisma.mediaAsset.count).not.toHaveBeenCalled();
  });

  it('records Object for constructor types whose tokens are unresolved', () => {
    jest.isolateModules(() => {
      jest.doMock('../prisma.service', () => ({}));
      jest.doMock('../playout/playout-lease.service', () => ({
        ...jest.requireActual('../playout/playout-lease.service'),
        PlayoutLease: undefined,
      }));
      jest.doMock('../observability/managed-metrics.service', () => ({}));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const loaded = require('./media-asset-team-gauge.service') as {
        MediaAssetTeamGaugeService: object;
      };
      expect(
        Reflect.getMetadata(
          'design:paramtypes',
          loaded.MediaAssetTeamGaugeService,
        ),
      ).toEqual([Object, Object, Object]);
    });
    jest.dontMock('../prisma.service');
    jest.dontMock('../observability/managed-metrics.service');
  });
});
