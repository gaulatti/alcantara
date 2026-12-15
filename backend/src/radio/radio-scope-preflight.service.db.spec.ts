import { randomUUID } from 'node:crypto';
import { ManagedMetricsService } from '../observability/managed-metrics.service';
import { PrismaService } from '../prisma.service';
import { RadioScopePreflightService } from './radio-scope-preflight.service';

// The preflight's queries against PostgreSQL; its logic, on a mocked client, is in radio-scope-preflight.service.spec.ts.
const PROGRAMS = 'alcantara_radio_programs_without_team';
const SONGS = 'alcantara_library_songs_without_team';

const scraped = async (metrics: ManagedMetricsService, name: string) => {
  const line = (await metrics.render(''))
    .split('\n')
    .find((row) => row.startsWith(`${name} `));
  return line === undefined ? undefined : Number(line.split(' ')[1]);
};

// CI's coverage step runs without DATABASE_URL and starts this database; a local run sets DATABASE_URL to its own
// disposable one. Without a database the suite fails rather than passing unrun.
const CI_DATABASE_URL =
  'postgresql://alcantara:alcantara-ci-password@127.0.0.1:5432/alcantara_ci?schema=public';

describe('radio scope preflight, against Postgres', () => {
  const prefix = `preflight-${randomUUID()}`;
  const programs = ['no-row', 'no-team', 'owned', 'television'].map(
    (name) => `${prefix}-${name}`,
  );
  let prisma: PrismaService;

  beforeAll(async () => {
    process.env.DATABASE_URL ||= CI_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma?.programState.deleteMany({
      where: { programId: { in: programs } },
    });
    await prisma?.program.deleteMany({
      where: { programId: { in: programs } },
    });
    await prisma?.song.deleteMany({ where: { artist: prefix } });
    await prisma?.$disconnect();
  });

  // The database is shared with other specs, so this counts what its own rows add inside one transaction
  // that no other session sees and that is rolled back.
  it('counts radio programs and songs that a team-scoped read would miss', async () => {
    const read = async (db: PrismaService) => {
      const metrics = new ManagedMetricsService();
      await new RadioScopePreflightService(db, metrics).refresh();
      return [
        (await scraped(metrics, PROGRAMS))!,
        (await scraped(metrics, SONGS))!,
      ];
    };
    const rollback = new Error('rollback');
    await expect(
      prisma.$transaction(
        async (tx) => {
          const before = await read(tx as unknown as PrismaService);
          const [noRow, noTeam, owned, television] = programs;
          for (const [programId, type] of [
            [noRow, 'radio'],
            [noTeam, 'both'],
            [owned, 'radio'],
            [television, 'tv'],
          ]) {
            await tx.programState.create({ data: { programId, type } });
          }
          await tx.program.create({ data: { programId: noTeam } });
          await tx.program.create({ data: { programId: owned, teamId: 7 } });
          for (const [title, teamId] of [
            ['none', null],
            ['zero', 0],
            ['owned', 7],
          ] as const) {
            await tx.song.create({
              data: {
                artist: prefix,
                title,
                audioUrl: `https://media.test/${prefix}/${title}.mp3`,
                teamId,
              },
            });
          }
          const after = await read(tx as unknown as PrismaService);
          expect([after[0] - before[0], after[1] - before[1]]).toEqual([2, 2]);
          throw rollback;
        },
        { isolationLevel: 'RepeatableRead' },
      ),
    ).rejects.toBe(rollback);
  });
});
