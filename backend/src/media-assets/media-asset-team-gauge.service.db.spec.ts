import { randomUUID } from 'node:crypto';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { PrismaService } from '../prisma.service';
import { MediaAssetTeamGaugeService } from './media-asset-team-gauge.service';

// The gauge's query against PostgreSQL; its logic, on a mocked client, is in media-asset-team-gauge.service.spec.ts.
const GAUGE = 'alcantara_media_assets_without_team';

const scraped = async (metrics: ManagedMetricsService) => {
  const line = (await metrics.render(''))
    .split('\n')
    .find((row) => row.startsWith(`${GAUGE} `));
  return line === undefined ? undefined : Number(line.split(' ')[1]);
};

// CI's coverage step runs without DATABASE_URL and starts this database; a local run sets DATABASE_URL to its own
// disposable one. Without a database the suite fails rather than passing unrun.
const CI_DATABASE_URL =
  'postgresql://alcantara:alcantara-ci-password@127.0.0.1:5432/alcantara_ci?schema=public';

describe('media assets without a team, against Postgres', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    process.env.DATABASE_URL ||= CI_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  // The database is shared with other specs, so this counts what its own rows add inside one transaction
  // that no other session sees and that is rolled back.
  it('counts assets with no team or team 0, and no other', async () => {
    const read = async (db: PrismaService) => {
      const metrics = new ManagedMetricsService();
      await new MediaAssetTeamGaugeService(db, metrics).refresh();
      return (await scraped(metrics))!;
    };
    const rollback = new Error('rollback');
    await expect(
      prisma.$transaction(
        async (tx) => {
          const before = await read(tx as unknown as PrismaService);
          for (const teamId of [null, 0, 7]) {
            await tx.mediaAsset.create({
              data: {
                id: `media:${randomUUID()}`,
                mediaType: 'AUDIO',
                name: 'gauge',
                sourceUrl: 'https://media.test/gauge.mp3',
                teamId,
              },
            });
          }
          const after = await read(tx as unknown as PrismaService);
          expect(after - before).toBe(2);
          throw rollback;
        },
        { isolationLevel: 'RepeatableRead' },
      ),
    ).rejects.toBe(rollback);
  });
});
