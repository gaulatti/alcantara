import { Client } from 'pg';

type Column = { column_name: string; column_default: string | null };
type PgClient = {
  connect(): Promise<void>;
  query<Row>(sql: string): Promise<{ rows: Row[] }>;
  end(): Promise<void>;
};
type PgClientClass = new (config: { connectionString?: string }) => PgClient;

// gaulatti/alcantara#164 against a migrated database: the column defaults the migration sets. The schema and the
// migration's text are checked in radio-settings-new-row-defaults.spec.ts.
describe('RadioSettings defaults for new rows (#164)', () => {
  const url = process.env.DATABASE_URL;
  const describeDb = url ? describe : describe.skip;
  describeDb('against a migrated database', () => {
    it('reports the new column defaults', async () => {
      const client = new (Client as PgClientClass)({ connectionString: url });
      await client.connect();
      try {
        const rows = await client.query<Column>(
          `SELECT column_name, column_default FROM information_schema.columns
           WHERE table_name = 'RadioSettings' AND column_name IN ('bumperEnabled', 'similarityMode')`,
        );
        const byName = Object.fromEntries(
          rows.rows.map((r) => [r.column_name, r.column_default]),
        );
        expect(byName.bumperEnabled).toBe('true');
        expect(byName.similarityMode).toBe("'on'::text");
      } finally {
        await client.end();
      }
    });
  });
});
