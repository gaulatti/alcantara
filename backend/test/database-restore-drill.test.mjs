import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { runDatabaseRestoreDrill } from '../scripts/database-restore-drill.mjs';

const PASSWORD = 's3cret-pass';
const ENV = {
  DATABASE_URL: `postgresql://drill:${PASSWORD}@127.0.0.1:55432/alcantara_drill?sslmode=disable`,
};
const ARGV = [
  '--dump',
  '/drill/backup.sql.gz',
  '--status',
  '/drill/status.json',
];

function fakeDeps(overrides = {}) {
  const calls = {
    heads: [],
    opened: [],
    spawns: [],
    counted: [],
    statuses: [],
    logs: [],
  };
  const deps = {
    readDumpHead: async (dumpPath) => {
      calls.heads.push(dumpPath);
      return Buffer.from([0x1f, 0x8b]);
    },
    openGunzip: (dumpPath) => {
      calls.opened.push(dumpPath);
      return Readable.from([]);
    },
    runChild: async (options) => {
      calls.spawns.push(options);
      return 0;
    },
    countRows: async (databaseUrl) => {
      calls.counted.push(databaseUrl);
      return { Program: 3, Song: 120, AsRunRecord: 40 };
    },
    writeStatus: async (statusPath, status) => {
      calls.statuses.push({ statusPath, status });
    },
    now: () => 1_765_800_000_123,
    log: (message) => calls.logs.push(message),
    ...overrides,
  };
  return { deps, calls };
}

test('success exits 0 and records last_success_timestamp_seconds', async () => {
  const { deps, calls } = fakeDeps();
  const code = await runDatabaseRestoreDrill(ARGV, ENV, deps);
  assert.equal(code, 0);
  assert.deepEqual(calls.statuses, [
    {
      statusPath: '/drill/status.json',
      status: {
        job: 'database-restore-drill',
        result: 'success',
        stage: 'complete',
        last_success_timestamp_seconds: 1_765_800_000,
      },
    },
  ]);
  assert.equal(calls.spawns.length, 2);
  assert.equal(calls.spawns[0].command, 'psql');
  assert.match(
    calls.spawns[1].command,
    /backend\/node_modules\/\.bin\/prisma$/,
  );
  assert.equal(calls.counted.length, 1);
});

test('migrate-pending exits 1 at stage migrate with no success timestamp', async () => {
  const { deps, calls } = fakeDeps({
    runChild: async ({ command }) => (command === 'psql' ? 0 : 1),
  });
  const code = await runDatabaseRestoreDrill(ARGV, ENV, deps);
  assert.equal(code, 1);
  assert.deepEqual(calls.statuses.at(-1).status, {
    job: 'database-restore-drill',
    result: 'failure',
    stage: 'migrate',
  });
  assert.equal(calls.counted.length, 0);
});

test('a zero row count exits 1 at stage verify with no success timestamp', async () => {
  const { deps, calls } = fakeDeps({
    countRows: async () => ({ Program: 3, Song: 120, AsRunRecord: 0 }),
  });
  const code = await runDatabaseRestoreDrill(ARGV, ENV, deps);
  assert.equal(code, 1);
  assert.deepEqual(calls.statuses.at(-1).status, {
    job: 'database-restore-drill',
    result: 'failure',
    stage: 'verify',
  });
  assert.match(calls.logs.at(-1), /AsRunRecord count is below 1/);
});

test('a non-loopback DATABASE_URL is refused at stage guard before any child or dump read', async () => {
  const { deps, calls } = fakeDeps();
  const env = {
    DATABASE_URL: `postgresql://drill:${PASSWORD}@db.internal.example:5432/alcantara`,
  };
  const code = await runDatabaseRestoreDrill(ARGV, env, deps);
  assert.equal(code, 1);
  assert.equal(calls.heads.length, 0);
  assert.equal(calls.opened.length, 0);
  assert.equal(calls.spawns.length, 0);
  assert.equal(calls.counted.length, 0);
  assert.deepEqual(calls.statuses.at(-1).status, {
    job: 'database-restore-drill',
    result: 'failure',
    stage: 'guard',
  });
  assert.ok(!JSON.stringify(calls.statuses).includes(PASSWORD));
});

test('an IPv6 loopback URL passes the guard', async () => {
  const { deps, calls } = fakeDeps();
  const env = {
    DATABASE_URL: `postgresql://drill:${PASSWORD}@[::1]:5432/drill`,
  };
  assert.equal(await runDatabaseRestoreDrill(ARGV, env, deps), 0);
  assert.equal(calls.spawns[0].env.PGHOST, '::1');
});

test('a missing DATABASE_URL is refused at stage guard', async () => {
  const { deps, calls } = fakeDeps();
  const code = await runDatabaseRestoreDrill(ARGV, {}, deps);
  assert.equal(code, 1);
  assert.equal(calls.heads.length, 0);
  assert.equal(calls.spawns.length, 0);
  assert.equal(calls.statuses.at(-1).status.stage, 'guard');
});

test('a corrupted gzip magic fails at stage restore before psql starts', async () => {
  const { deps, calls } = fakeDeps({
    readDumpHead: async () => Buffer.from([0x00, 0x01]),
  });
  const code = await runDatabaseRestoreDrill(ARGV, ENV, deps);
  assert.equal(code, 1);
  assert.equal(calls.opened.length, 0);
  assert.equal(calls.spawns.length, 0);
  assert.deepEqual(calls.statuses.at(-1).status, {
    job: 'database-restore-drill',
    result: 'failure',
    stage: 'restore',
  });
});

test('a missing psql (spawn failure) fails at stage restore', async () => {
  const { deps, calls } = fakeDeps({
    runChild: async () => {
      throw Object.assign(new Error('spawn psql ENOENT'), { code: 'ENOENT' });
    },
  });
  const code = await runDatabaseRestoreDrill(ARGV, ENV, deps);
  assert.equal(code, 1);
  assert.equal(calls.statuses.at(-1).status.stage, 'restore');
  assert.equal(calls.counted.length, 0);
});

test('argv and child argv carry no credentials; they travel in child env', async () => {
  const { deps, calls } = fakeDeps();
  assert.equal(await runDatabaseRestoreDrill(ARGV, ENV, deps), 0);

  const [psql, prisma] = calls.spawns;
  assert.deepEqual(psql.args, [
    '--no-psqlrc',
    '--set',
    'ON_ERROR_STOP=1',
    '--quiet',
  ]);
  assert.deepEqual(prisma.args, [
    'migrate',
    'status',
    '--schema',
    'prisma/schema.prisma',
  ]);
  for (const spawn of calls.spawns) {
    const argv = spawn.args.join(' ');
    assert.ok(!argv.includes(PASSWORD));
    assert.ok(!argv.includes('postgresql://'));
    assert.ok(!argv.includes('drill'));
  }
  assert.deepEqual(
    {
      PGHOST: psql.env.PGHOST,
      PGPORT: psql.env.PGPORT,
      PGUSER: psql.env.PGUSER,
      PGPASSWORD: psql.env.PGPASSWORD,
      PGDATABASE: psql.env.PGDATABASE,
      PGSSLMODE: psql.env.PGSSLMODE,
    },
    {
      PGHOST: '127.0.0.1',
      PGPORT: '55432',
      PGUSER: 'drill',
      PGPASSWORD: PASSWORD,
      PGDATABASE: 'alcantara_drill',
      PGSSLMODE: 'disable',
    },
  );
  assert.equal(prisma.env.DATABASE_URL, ENV.DATABASE_URL);
  assert.match(prisma.cwd, /backend$/);
});

test('missing or unknown arguments fail at stage args', async () => {
  const { deps, calls } = fakeDeps();
  const code = await runDatabaseRestoreDrill(
    ['--dump', '/drill/backup.sql.gz'],
    ENV,
    deps,
  );
  assert.equal(code, 1);
  assert.equal(calls.heads.length, 0);
  assert.equal(calls.statuses.length, 0);
});

test('malformed argv fails at stage args before any dump read', async () => {
  const cases = [
    ['--dump', '/a.gz', '--dump', '/b.gz', '--status', '/s.json'],
    ['--dump', '--status', '/s.json'],
    ['--dump', '/a.gz', '--status', '/s.json', '--extra', 'x'],
  ];
  for (const argv of cases) {
    const { deps, calls } = fakeDeps();
    assert.equal(await runDatabaseRestoreDrill(argv, ENV, deps), 1);
    assert.equal(calls.heads.length, 0);
    assert.equal(calls.spawns.length, 0);
  }
});

test('an unusable DATABASE_URL fails at stage guard', async () => {
  const cases = [
    'not a url',
    'mysql://drill:pw@127.0.0.1:3306/alcantara',
    'postgresql://drill:pw@127.0.0.1:5432/',
  ];
  for (const databaseUrl of cases) {
    const { deps, calls } = fakeDeps();
    assert.equal(
      await runDatabaseRestoreDrill(ARGV, { DATABASE_URL: databaseUrl }, deps),
      1,
    );
    assert.equal(calls.heads.length, 0);
    assert.equal(calls.statuses.at(-1).status.stage, 'guard');
    assert.ok(!calls.logs.join('\n').includes('pw@'));
  }
});
