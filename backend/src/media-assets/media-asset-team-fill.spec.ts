import type { Prisma } from '@prisma/client';
import {
  syncAudioClipAsset,
  syncImageAsset,
  syncSongAsset,
  syncTransitionAsset,
} from './media-asset-sync';
import { fillMediaAssetTeams } from './media-asset-team-fill';

// gaulatti/alcantara#122 on a stand-in client: each writer of a mirrored asset stamps a new row with the team of the
// row it mirrors, and the fill asks in bounded batches. The SQL itself, against PostgreSQL, is in
// media-asset-sync.team.db.spec.ts.
describe('media assets take the team of the row they mirror', () => {
  const tx = () => ({
    mediaAsset: { upsert: jest.fn() },
    media: { update: jest.fn() },
    instant: { update: jest.fn() },
    song: { update: jest.fn() },
    stinger: { update: jest.fn() },
  });
  type Tx = ReturnType<typeof tx>;
  const url = 'https://media.test/asset';
  const writers: Array<[string, (db: Tx, teamId: number | null) => unknown]> = [
    [
      'an image',
      (db, teamId) =>
        syncImageAsset(db as never, {
          id: 1,
          name: 'i',
          imageUrl: url,
          teamId,
        }),
    ],
    [
      'an audio clip',
      (db, teamId) =>
        syncAudioClipAsset(db as never, {
          id: 2,
          name: 'a',
          audioUrl: url,
          enabled: true,
          teamId,
        }),
    ],
    [
      'a song and its cover',
      (db, teamId) =>
        syncSongAsset(db as never, {
          id: 3,
          artist: 'artist',
          title: 'song',
          audioUrl: url,
          coverUrl: url,
          enabled: true,
          teamId,
        }),
    ],
    [
      'a transition',
      (db, teamId) =>
        syncTransitionAsset(db as never, {
          id: 4,
          name: 't',
          videoUrl: url,
          enabled: true,
          teamId,
        }),
    ],
  ];
  type Upsert = {
    create: { teamId?: number };
    update: { teamId?: number };
  };
  const upserts = (db: Tx) =>
    db.mediaAsset.upsert.mock.calls.map(([call]) => call as Upsert);

  it.each(writers)(
    'stamps the team on a new row for %s, and never on an update',
    async (_what, write) => {
      const owned = tx();
      await write(owned, 7);
      expect(upserts(owned).length).toBeGreaterThan(0);
      for (const call of upserts(owned)) {
        expect(call.create.teamId).toBe(7);
        expect(call.update).not.toHaveProperty('teamId');
      }
      for (const teamId of [null, 0]) {
        const unowned = tx();
        await write(unowned, teamId);
        for (const call of upserts(unowned))
          expect(call.create).not.toHaveProperty('teamId');
      }
    },
  );

  it('asks again until a statement fills nothing, with the batch of 500 by default', async () => {
    const statements: Prisma.Sql[] = [];
    const counts = [500, 12, 0];
    const total = await fillMediaAssetTeams({
      $executeRaw: ((sql: Prisma.Sql) => {
        statements.push(sql);
        return Promise.resolve(counts.shift() ?? 0);
      }) as never,
    });
    expect(total).toBe(512);
    // Three statements for the first table, then one for each of the other four.
    expect(statements).toHaveLength(7);
    for (const statement of statements) {
      expect(statement.sql).toContain('LIMIT ?');
      expect(statement.sql).toContain('"teamId" IS NULL');
      expect(statement.values).toEqual([500]);
    }
  });

  it('fills from every kind of owning row, and only from a team above 0', async () => {
    const statements: Prisma.Sql[] = [];
    await fillMediaAssetTeams(
      {
        $executeRaw: ((sql: Prisma.Sql) => {
          statements.push(sql);
          return Promise.resolve(0);
        }) as never,
      },
      1,
    );
    expect(
      statements.map((statement) =>
        /JOIN (\S+) r ON r\.(\S+) =/.exec(statement.sql)!.slice(1),
      ),
    ).toEqual([
      ['"Media"', '"assetId"'],
      ['"Instant"', '"assetId"'],
      ['"Song"', '"assetId"'],
      ['"Song"', '"coverAssetId"'],
      ['"Stinger"', '"assetId"'],
    ]);
    for (const statement of statements) {
      expect(statement.sql).toContain('r."teamId" > 0');
      expect(statement.values).toEqual([1]);
    }
  });
});
