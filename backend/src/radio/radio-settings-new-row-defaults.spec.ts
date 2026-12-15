import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// gaulatti/alcantara#164: the defaults for NEW RadioSettings rows match production
// (similarityMode 'on', bumperEnabled true). No existing row is changed by the migration.

const schema = readFileSync(
  join(process.cwd(), 'prisma/schema.prisma'),
  'utf8',
);
const migration = readFileSync(
  join(
    process.cwd(),
    'prisma/migrations/20261123000000_radio_settings_new_row_defaults/migration.sql',
  ),
  'utf8',
);

describe('RadioSettings defaults for new rows (#164)', () => {
  it('declares the new defaults in schema.prisma', () => {
    const model = schema.slice(
      schema.indexOf('model RadioSettings {'),
      schema.indexOf('\n}', schema.indexOf('model RadioSettings {')),
    );
    expect(model).toMatch(/bumperEnabled\s+Boolean\s+@default\(true\)/);
    expect(model).toMatch(/similarityMode\s+String\s+@default\("on"\)/);
  });

  it('sets the same defaults in the migration and updates no existing row', () => {
    expect(migration).toContain(
      'ALTER TABLE "RadioSettings" ALTER COLUMN "bumperEnabled" SET DEFAULT true;',
    );
    expect(migration).toContain(
      `ALTER TABLE "RadioSettings" ALTER COLUMN "similarityMode" SET DEFAULT 'on';`,
    );
    expect(migration).not.toMatch(/\bUPDATE\b/i);
    expect(migration).not.toMatch(/\bINSERT\b/i);
  });
});
