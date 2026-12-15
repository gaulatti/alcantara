// Restore drill for the logical production backup (docs/production-database-backups.md).
//
// Usage: node scripts/database-restore-drill.mjs --dump <path.sql.gz> --status <path.json>
//
// DATABASE_URL must target a throwaway PostgreSQL on a loopback host. The drill
// refuses anything else before any child process starts or the dump is read.
// Credentials reach psql and prisma only through child environment variables.
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

const JOB = 'database-restore-drill';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const BACKEND_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const PRISMA_BIN = path.join(BACKEND_ROOT, 'node_modules', '.bin', 'prisma');
const PRISMA_ARGS = ['migrate', 'status', '--schema', 'prisma/schema.prisma'];
const PSQL_ARGS = ['--no-psqlrc', '--set', 'ON_ERROR_STOP=1', '--quiet'];
const DRILL_TABLES = ['Program', 'Song', 'AsRunRecord'];
const COUNT_SQL = `SELECT
  (SELECT count(*)::int FROM "Program") AS "Program",
  (SELECT count(*)::int FROM "Song") AS "Song",
  (SELECT count(*)::int FROM "AsRunRecord"
    WHERE "at" >= now() - interval '24 hours') AS "AsRunRecord"`;

function flagValue(argv, flag) {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
}

export function parseArgs(argv) {
  const values = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag !== '--dump' && flag !== '--status') {
      throw new Error(`unknown argument ${flag}`);
    }
    if (values[flag] !== undefined) throw new Error(`${flag} given twice`);
    if (!value || value.startsWith('--'))
      throw new Error(`${flag} needs a path`);
    values[flag] = value;
  }
  if (values['--dump'] === undefined || values['--status'] === undefined) {
    throw new Error('usage: --dump <path> --status <path>');
  }
  return { dump: values['--dump'], status: values['--status'] };
}

// Fail-closed loopback guard. Returns the libpq variables for psql, parsed from
// DATABASE_URL, so the URL itself never appears in argv.
export function guardDatabaseUrl(databaseUrl) {
  if (!databaseUrl) throw new Error('DATABASE_URL is not set');
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid URL');
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new Error('DATABASE_URL is not a PostgreSQL URL');
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error('DATABASE_URL host is not loopback; refusing to restore');
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!database) throw new Error('DATABASE_URL names no database');
  return {
    PGHOST: host,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: database,
    PGSSLMODE: url.searchParams.get('sslmode') ?? 'disable',
  };
}

async function defaultReadDumpHead(dumpPath) {
  const handle = await open(dumpPath, 'r');
  try {
    const head = Buffer.alloc(2);
    const { bytesRead } = await handle.read(head, 0, 2, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function defaultOpenGunzip(dumpPath) {
  const gunzip = createGunzip();
  pipeline(createReadStream(dumpPath), gunzip, () => {}).catch(() => {});
  return gunzip;
}

// Runs a child process. Resolves with its exit code; rejects on spawn failure
// or when stdin feeding fails. stdout and stderr are inherited for operators.
function defaultRunChild({ command, args, cwd, env, stdin }) {
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: [stdin ? 'pipe' : 'ignore', 'inherit', 'inherit'],
  });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const fed = stdin
    ? pipeline(stdin, child.stdin).catch((error) => {
        child.kill('SIGKILL');
        throw error;
      })
    : Promise.resolve();
  return Promise.all([exited, fed]).then(([code]) => code);
}

async function defaultCountRows(databaseUrl) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const result = await client.query(COUNT_SQL);
    return result.rows[0];
  } finally {
    await client.end();
  }
}

async function defaultWriteStatus(statusPath, status) {
  await writeFile(statusPath, `${JSON.stringify(status)}\n`);
}

const defaultDeps = {
  readDumpHead: defaultReadDumpHead,
  openGunzip: defaultOpenGunzip,
  runChild: defaultRunChild,
  countRows: defaultCountRows,
  writeStatus: defaultWriteStatus,
  now: () => Date.now(),
  log: (message) => process.stderr.write(`${message}\n`),
};

// Returns 0 on success and 1 on any failure. Every outcome is written to the
// --status file, with the stage that was running when it failed.
export async function runDatabaseRestoreDrill(
  argv,
  env = process.env,
  deps = {},
) {
  const io = { ...defaultDeps, ...deps };
  const statusPath = flagValue(argv, '--status');
  let stage = 'args';
  try {
    const { dump } = parseArgs(argv);

    stage = 'guard';
    const databaseUrl = env.DATABASE_URL;
    const pgEnv = guardDatabaseUrl(databaseUrl);

    stage = 'restore';
    const head = await io.readDumpHead(dump);
    if (head.length < 2 || head[0] !== 0x1f || head[1] !== 0x8b) {
      throw new Error('dump is not gzip (magic 1f 8b missing)');
    }
    const psqlCode = await io.runChild({
      command: 'psql',
      args: PSQL_ARGS,
      env: { ...env, ...pgEnv },
      stdin: io.openGunzip(dump),
    });
    if (psqlCode !== 0) throw new Error(`psql exited with ${psqlCode}`);

    stage = 'migrate';
    const migrateCode = await io.runChild({
      command: PRISMA_BIN,
      args: PRISMA_ARGS,
      cwd: BACKEND_ROOT,
      env: { ...env, DATABASE_URL: databaseUrl },
    });
    if (migrateCode !== 0) {
      throw new Error(`prisma migrate status exited with ${migrateCode}`);
    }

    stage = 'verify';
    const counts = await io.countRows(databaseUrl);
    for (const table of DRILL_TABLES) {
      const count = counts?.[table];
      if (!Number.isInteger(count) || count < 1) {
        throw new Error(`${table} count is below 1`);
      }
    }

    stage = 'status';
    await io.writeStatus(statusPath, {
      job: JOB,
      result: 'success',
      stage: 'complete',
      last_success_timestamp_seconds: Math.floor(io.now() / 1000),
    });
    return 0;
  } catch (error) {
    io.log(`${JOB} failed at stage ${stage}: ${error.message}`);
    if (statusPath) {
      try {
        await io.writeStatus(statusPath, {
          job: JOB,
          result: 'failure',
          stage,
        });
      } catch (statusError) {
        io.log(`${JOB} could not write status: ${statusError.message}`);
      }
    }
    return 1;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runDatabaseRestoreDrill(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}
