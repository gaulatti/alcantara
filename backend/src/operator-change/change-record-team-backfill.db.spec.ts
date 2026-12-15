import { randomUUID } from 'node:crypto';
import { Client as UntypedPgClient } from 'pg';

// pg ships without types in this package set. These specs use only the calls below, so this is the typed view of
// the client they get; it is a cast, not a new behaviour.
interface PgClient {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}
const Client = UntypedPgClient as unknown as new (config: {
  connectionString: string | undefined;
}) => PgClient;

// gaulatti/alcantara#122: the one-off backfill that gives operator change records written with no team their
// program's team: the SQL itself, against PostgreSQL, when DATABASE_URL names one. The unit cases, on a stand-in
// client, are in change-record-team-backfill.spec.ts.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const script = require('../../scripts/backfill-change-record-teams.cjs') as {
  backfill(options: {
    db: { query: (text: string) => Promise<any> };
    apply: boolean;
    say: (line: string) => void;
  }): Promise<{
    settable: number;
    no_program: number;
    program_without_team: number;
    updated: number;
  }>;
  backfillStation(options: {
    db: { query: (text: string, values?: unknown[]) => Promise<any> };
    apply: boolean;
    team: number;
    say: (line: string) => void;
  }): Promise<{ settable: number; updated: number }>;
  stationTeamOf(
    argv: string[],
    environment?: Record<string, string | undefined>,
  ): number | null;
  hostAllowed(url: string, allowRemote: boolean): boolean;
  COUNT_SQL: string;
  UPDATE_SQL: string;
  STATION_COUNT_SQL: string;
  STATION_UPDATE_SQL: string;
  TEAM_HAS_PROGRAM_SQL: string;
};

const databaseUrl = process.env.DATABASE_URL;
(databaseUrl ? describe : describe.skip)(
  'backfill-change-record-teams against PostgreSQL',
  () => {
    const tag = `backfill-122-${process.pid}-${Date.now()}`;
    const owned = `${tag}-owned`;
    const unowned = `${tag}-unowned`;
    let db: PgClient;

    beforeAll(async () => {
      db = new Client({ connectionString: databaseUrl });
      await db.connect();
      await db.query(
        'INSERT INTO "Program" ("programId", "teamId", "updatedAt") VALUES ($1, 41, now()), ($2, NULL, now())',
        [owned, unowned],
      );
      const insert = (programId: string | null, teamId: number | null) =>
        db.query(
          'INSERT INTO "OperatorChangeRecord" ("id", "teamId", "programId", "principal", "via", "client", "capability", "summary") VALUES ($1, $2, $3, NULL, $4, NULL, $5, $6)',
          [
            randomUUID(),
            teamId,
            programId,
            'console',
            `${tag}.change`,
            JSON.stringify({ changed: [] }),
          ],
        );
      await insert(owned, null);
      await insert(owned, null);
      await insert(owned, 99);
      await insert(unowned, null);
      await insert(null, null);
    });

    afterAll(async () => {
      await db.query(
        'DELETE FROM "OperatorChangeRecord" WHERE "capability" = $1',
        [`${tag}.change`],
      );
      await db.query('DELETE FROM "Program" WHERE "programId" = ANY($1)', [
        [owned, unowned],
      ]);
      await db.end();
    });

    const teams = async () =>
      (
        await db.query(
          'SELECT "programId", "teamId" FROM "OperatorChangeRecord" WHERE "capability" = $1 ORDER BY "programId", "teamId"',
          [`${tag}.change`],
        )
      ).rows.map((row: { programId: string | null; teamId: number | null }) => [
        row.programId?.replace(tag, '') ?? null,
        row.teamId,
      ]);

    it("gives each record with no team its program's team, keeps every other record, and does nothing a second time", async () => {
      const run = (apply: boolean) =>
        script.backfill({ db, apply, say: () => undefined });
      await run(false);
      expect(await teams()).toEqual([
        ['-owned', 99],
        ['-owned', null],
        ['-owned', null],
        ['-unowned', null],
        [null, null],
      ]);
      await run(true);
      expect(await teams()).toEqual([
        ['-owned', 41],
        ['-owned', 41],
        ['-owned', 99],
        ['-unowned', null],
        [null, null],
      ]);
      const again = await run(false);
      expect(again.updated).toBe(0);
      expect(await teams()).toContainEqual(['-owned', 41]);
    });

    // The station mode's apply touches every record that names no program, other suites' included, so on the shared
    // database only its read-only paths run: the refusal and the dry run.
    it('refuses a station team no program belongs to, and counts on a dry run without writing', async () => {
      await expect(
        script.backfillStation({
          db,
          apply: true,
          team: 999_001,
          say: () => undefined,
        }),
      ).rejects.toThrow('no program belongs to the station team');
      const dry = await script.backfillStation({
        db,
        apply: false,
        team: 41,
        say: () => undefined,
      });
      expect(dry.settable).toBeGreaterThanOrEqual(1);
      expect(dry.updated).toBe(0);
      expect(await teams()).toContainEqual([null, null]);
    });
  },
);
