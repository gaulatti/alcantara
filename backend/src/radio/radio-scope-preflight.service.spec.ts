import { ManagedMetricsService } from '../observability/managed-metrics.service';
import {
  RADIO_SCOPE_PREFLIGHT_INTERVAL_MS,
  RadioScopePreflightService,
} from './radio-scope-preflight.service';

const PROGRAMS = 'alcantara_radio_programs_without_team';
const SONGS = 'alcantara_library_songs_without_team';

const scraped = async (metrics: ManagedMetricsService, name: string) => {
  const line = (await metrics.render(''))
    .split('\n')
    .find((row) => row.startsWith(`${name} `));
  return line === undefined ? undefined : Number(line.split(' ')[1]);
};

function build(radio = 3, owned = 1, songs = 4) {
  const prisma = {
    programState: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          Array.from({ length: radio }, (_, i) => ({ programId: `p${i}` })),
        ),
    },
    program: { count: jest.fn().mockResolvedValue(owned) },
    song: { count: jest.fn().mockResolvedValue(songs) },
  };
  const metrics = new ManagedMetricsService();
  const service = new RadioScopePreflightService(prisma as never, metrics);
  return { prisma, metrics, service };
}

describe('radio scope preflight', () => {
  afterEach(() => {
    jest.useRealTimers();
    delete process.env.ALCANTARA_DEPLOY_CANDIDATE;
  });

  it('publishes nothing before the first read', async () => {
    const { metrics } = build();
    await expect(scraped(metrics, PROGRAMS)).resolves.toBeUndefined();
    await expect(scraped(metrics, SONGS)).resolves.toBeUndefined();
  });

  it('publishes both counts at start and again on each interval', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const { prisma, metrics, service } = build();
    service.onApplicationBootstrap();
    await service.whenStarted();
    await expect(scraped(metrics, PROGRAMS)).resolves.toBe(2);
    await expect(scraped(metrics, SONGS)).resolves.toBe(4);

    prisma.song.count.mockResolvedValue(0);
    prisma.program.count.mockResolvedValue(3);
    await jest.advanceTimersByTimeAsync(RADIO_SCOPE_PREFLIGHT_INTERVAL_MS);
    await expect(scraped(metrics, PROGRAMS)).resolves.toBe(0);
    await expect(scraped(metrics, SONGS)).resolves.toBe(0);

    service.onModuleDestroy();
    service.onModuleDestroy();
    prisma.song.count.mockClear();
    await jest.advanceTimersByTimeAsync(RADIO_SCOPE_PREFLIGHT_INTERVAL_MS);
    expect(prisma.song.count).not.toHaveBeenCalled();
  });

  it('withdraws the counts when a read fails, and publishes them again after', async () => {
    const { prisma, metrics, service } = build();
    await service.refresh();
    prisma.song.count.mockRejectedValueOnce(new Error('secret host'));
    await service.refresh();
    await expect(scraped(metrics, PROGRAMS)).resolves.toBeUndefined();
    await expect(scraped(metrics, SONGS)).resolves.toBeUndefined();
    await service.refresh();
    await expect(scraped(metrics, SONGS)).resolves.toBe(4);
  });

  it('counts radio programs a team owns and songs with no team, among radio and both programs only', async () => {
    const { prisma, service } = build(2);
    await service.refresh();
    expect(prisma.programState.findMany).toHaveBeenCalledWith({
      where: { type: { in: ['radio', 'both'] } },
      select: { programId: true },
    });
    expect(prisma.program.count).toHaveBeenCalledWith({
      where: { programId: { in: ['p0', 'p1'] }, teamId: { gt: 0 } },
    });
    expect(prisma.song.count).toHaveBeenCalledWith({
      where: { OR: [{ teamId: null }, { teamId: { lte: 0 } }] },
    });
  });

  it('reads nothing on a deploy candidate', async () => {
    process.env.ALCANTARA_DEPLOY_CANDIDATE = '1';
    const { prisma, service } = build();
    service.onApplicationBootstrap();
    await service.whenStarted();
    service.onModuleDestroy();
    expect(prisma.programState.findMany).not.toHaveBeenCalled();
  });
});
