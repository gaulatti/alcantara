import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

import {
  checkMigrationContracts,
  classifyMigration,
} from '../scripts/check-migration-contract.mjs';

const earlierMigration = '20260101000000_expand';
const currentMigration = '20260102000000_contract';
const baseFolders = [earlierMigration, '20260101500000_other'];
const destructiveOperations = [
  'DROP TABLE "Old";',
  'ALTER TABLE "Old" DROP COLUMN "value";',
  'DROP TYPE "OldType";',
  'ALTER TABLE "Old" RENAME TO "New";',
  'ALTER TABLE "Old"\n  RENAME TO "New";',
  'ALTER TABLE old\n RENAME COLUMN x TO y;',
  'ALTER INDEX old_name RENAME TO new_name;',
  'ALTER TABLE "Old" ALTER COLUMN "value" SET NOT NULL;',
  'ALTER TABLE "Old" ALTER COLUMN "value" TYPE TEXT;',
  'ALTER TABLE "Old" ALTER COLUMN "value" SET DATA TYPE TEXT;',
  'ALTER TABLE "Old" ADD COLUMN "value" TEXT NOT NULL;',
];

test('rejects every destructive operation without a contract marker', () => {
  for (const sql of destructiveOperations) {
    assert.notDeepEqual(
      classifyMigration(sql, currentMigration, baseFolders),
      [],
    );
  }
});

test('accepts destructive operations covered by an earlier shipped migration', () => {
  const sql = `-- contract: ${earlierMigration}\n${destructiveOperations.join('\n')}`;
  assert.deepEqual(classifyMigration(sql, currentMigration, baseFolders), []);
});

test('rejects missing, later, unknown, and malformed first markers', () => {
  assert.notDeepEqual(
    classifyMigration('DROP TABLE old;', currentMigration, baseFolders),
    [],
  );
  assert.notDeepEqual(
    classifyMigration(
      '-- contract: 20260103000000_later\nDROP TABLE old;',
      currentMigration,
      baseFolders,
    ),
    [],
  );
  assert.notDeepEqual(
    classifyMigration(
      '-- contract: absent\nDROP TABLE old;',
      currentMigration,
      baseFolders,
    ),
    [],
  );
  assert.notDeepEqual(
    classifyMigration(
      '-- contract: \n-- contract: 20260101000000_expand\nDROP TABLE old;',
      currentMigration,
      baseFolders,
    ),
    [],
  );
});

test('ignores destructive words in comments and quoted literals or identifiers', () => {
  const sql = `-- DROP TABLE old;\n/* ALTER TABLE x SET NOT NULL; */\nSELECT 'DROP TYPE old';\nSELECT "RENAME";`;
  assert.deepEqual(classifyMigration(sql, currentMigration, baseFolders), []);
});

test('the git wrapper checks added migration files only', (context) => {
  const repository = mkdtempSync(join(tmpdir(), 'migration-contract-'));
  const runGit = (args) => {
    const result = spawnSync('git', args, {
      cwd: repository,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };

  try {
    runGit(['init', '-q']);
    const baseDirectory = join(
      repository,
      'backend/prisma/migrations',
      earlierMigration,
    );
    mkdirSync(baseDirectory, { recursive: true });
    writeFileSync(
      join(baseDirectory, 'migration.sql'),
      'CREATE TABLE old (id INT);',
    );
    runGit([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'add',
      '.',
    ]);
    runGit([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'base',
    ]);
    const baseSha = runGit(['rev-parse', 'HEAD']);

    const addedDirectory = join(
      repository,
      'backend/prisma/migrations',
      currentMigration,
    );
    mkdirSync(addedDirectory, { recursive: true });
    writeFileSync(
      join(addedDirectory, 'migration.sql'),
      'CREATE TABLE fresh (id INT);',
    );
    const modifiedBaseFile = readFileSync(
      join(baseDirectory, 'migration.sql'),
      'utf8',
    );
    writeFileSync(
      join(baseDirectory, 'migration.sql'),
      `${modifiedBaseFile}\nDROP TABLE old;`,
    );
    runGit([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'add',
      '.',
    ]);
    runGit([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'candidate',
    ]);

    const previousDirectory = process.cwd();
    const messages = [];
    const originalError = console.error;
    const originalLog = console.log;
    let status;
    try {
      process.chdir(repository);
      console.error = (message) => messages.push(message);
      status = checkMigrationContracts(baseSha);
    } finally {
      console.error = originalError;
      process.chdir(previousDirectory);
    }
    if (status === 2 && messages.some((message) => message.includes('EPERM'))) {
      context.skip('sandbox prevents the checker from spawning git');
      return;
    }
    assert.equal(status, 0, messages.join('\n'));

    writeFileSync(join(addedDirectory, 'migration.sql'), 'DROP TABLE fresh;');
    runGit([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'add',
      '.',
    ]);
    runGit([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'unsafe added migration',
    ]);
    process.chdir(repository);
    try {
      console.log = (message) => messages.push(message);
      status = checkMigrationContracts(baseSha);
    } finally {
      console.log = originalLog;
      process.chdir(previousDirectory);
    }
    assert.equal(status, 1);
    assert.match(messages.join('\n'), /DROP TABLE\/COLUMN\/TYPE/);
    assert.match(
      messages.join('\n'),
      /20260102000000_contract\/migration\.sql/,
    );
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test('diffs the fetched base directly when it is not an ancestor of HEAD', () => {
  const repository = mkdtempSync(join(tmpdir(), 'migration-contract-fallback-'));
  const shallowRepository = mkdtempSync(
    join(tmpdir(), 'migration-contract-shallow-'),
  );
  const identity = [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
  ];
  const runGit = (args, cwd = repository) => {
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commitAll = (message) => {
    runGit([...identity, 'add', '.']);
    runGit([...identity, 'commit', '-qm', message]);
  };
  const writeMigration = (folder, sql) => {
    const directory = join(repository, 'backend/prisma/migrations', folder);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'migration.sql'), sql);
  };
  const runChecker = (base, cwd = repository) => {
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL('../scripts/check-migration-contract.mjs', import.meta.url),
        ),
        base,
      ],
      { cwd, encoding: 'utf8' },
    );
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  };

  try {
    runGit(['init', '-q']);
    writeMigration(earlierMigration, 'CREATE TABLE old (id INT);');
    commitAll('base');
    const baseSha = runGit(['rev-parse', 'HEAD']);

    // Replace the history so the base is no longer an ancestor of HEAD,
    // as after a force-with-lease landing.
    runGit(['checkout', '-q', '--orphan', 'candidate']);
    runGit(['rm', '-rqf', '.']);
    writeMigration(currentMigration, 'CREATE TABLE fresh (id INT);');
    commitAll('candidate');

    const safe = runChecker(baseSha);
    assert.equal(safe.status, 0, safe.output);
    assert.match(
      safe.output,
      new RegExp(
        `${baseSha} is not an ancestor of HEAD; diffing ${baseSha} directly against HEAD`,
      ),
    );

    writeMigration(currentMigration, 'DROP TABLE fresh;');
    commitAll('unsafe added migration');

    const unsafe = runChecker(baseSha);
    assert.equal(unsafe.status, 1, unsafe.output);
    assert.match(unsafe.output, /DROP TABLE\/COLUMN\/TYPE/);
    assert.match(unsafe.output, /20260102000000_contract\/migration\.sql/);
    assert.match(unsafe.output, /is not an ancestor of HEAD/);

    // Reproduce CI's depth-one checkout and separately fetched base, using
    // only a local file remote. The unsafe migration must still be rejected.
    runGit([
      'clone',
      '--quiet',
      '--depth=1',
      pathToFileURL(repository).href,
      shallowRepository,
    ]);
    runGit(
      ['fetch', '--quiet', '--depth=1', 'origin', baseSha],
      shallowRepository,
    );
    assert.equal(
      runGit(['rev-parse', '--is-shallow-repository'], shallowRepository),
      'true',
    );
    const shallow = runChecker(baseSha, shallowRepository);
    assert.equal(shallow.status, 1, shallow.output);
    assert.match(shallow.output, /DROP TABLE\/COLUMN\/TYPE/);
    assert.match(shallow.output, /is not an ancestor of HEAD/);

    // Contract markers still resolve against the fetched base's folders.
    writeMigration(
      currentMigration,
      `-- contract: ${earlierMigration}\nDROP TABLE fresh;`,
    );
    commitAll('marked contract migration');
    const marked = runChecker(baseSha);
    assert.equal(marked.status, 0, marked.output);
    assert.match(marked.output, /is not an ancestor of HEAD/);

    const invalid = runChecker('missing-base');
    assert.equal(invalid.status, 2, invalid.output);
    assert.match(invalid.output, /migration contract check:/);
    assert.doesNotMatch(invalid.output, /diffing .* directly against HEAD/);

    const missingGit = spawnSync(
      process.execPath,
      [
        fileURLToPath(
          new URL('../scripts/check-migration-contract.mjs', import.meta.url),
        ),
        baseSha,
      ],
      { cwd: repository, encoding: 'utf8', env: { ...process.env, PATH: '' } },
    );
    assert.ifError(missingGit.error);
    assert.equal(missingGit.status, 2, missingGit.stderr);
    assert.match(missingGit.stderr, /migration contract check:.*ENOENT/);
    assert.doesNotMatch(missingGit.stdout, /diffing .* directly against HEAD/);
  } finally {
    rmSync(shallowRepository, { recursive: true, force: true });
    rmSync(repository, { recursive: true, force: true });
  }
});
