import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const scriptPath = join(
  dirname(fileURLToPath(import.meta.url)),
  'check-migration-contract.mjs',
);
const MIGRATIONS = 'backend/prisma/migrations';
const expand = '20260101000000_expand';
const other = '20260101500000_other';
const contract = '20260102000000_contract';

function childEnv() {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

function makeGit(repository) {
  return (args) => {
    const result = spawnSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: repository, encoding: 'utf8', env: childEnv() },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
}

function writeMigration(repository, folder, sql) {
  const directory = join(repository, MIGRATIONS, folder);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'migration.sql'), sql);
}

// Builds a repository where the pushed base is not an ancestor of HEAD: the
// base commit and the candidate are unrelated roots, as after a force-push.
// Returns the base sha and the repository path.
function buildForcePushedRepository(repository, candidateSql) {
  const git = makeGit(repository);
  git(['init', '-q']);

  writeMigration(repository, expand, 'CREATE TABLE old (id INT);');
  writeMigration(repository, other, 'CREATE TABLE other (id INT);');
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);

  git(['checkout', '-q', '--orphan', 'candidate']);
  git(['rm', '-rfq', '--ignore-unmatch', '.']);
  writeMigration(repository, expand, 'CREATE TABLE old (id INT);');
  writeMigration(repository, contract, candidateSql);
  git(['add', '.']);
  git(['commit', '-qm', 'candidate']);

  return baseSha;
}

function runChecker(repository, baseSha, env = childEnv()) {
  const result = spawnSync(process.execPath, [scriptPath, baseSha], {
    cwd: repository,
    encoding: 'utf8',
    env,
  });
  assert.ifError(result.error);
  return result;
}

test('falls back to a direct base diff when base is not an ancestor of HEAD', () => {
  const repository = mkdtempSync(
    join(tmpdir(), 'migration-contract-fallback-'),
  );
  try {
    const baseSha = buildForcePushedRepository(repository, 'DROP TABLE old;');
    const mergeBase = spawnSync('git', ['merge-base', baseSha, 'HEAD'], {
      cwd: repository,
      encoding: 'utf8',
      env: childEnv(),
    });
    assert.equal(mergeBase.status, 1, 'the fixture must have no merge base');

    const result = runChecker(repository, baseSha);

    assert.equal(result.stderr, '');
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stdout,
      new RegExp(
        `migration contract check: ${baseSha} is not an ancestor of HEAD; using the direct diff git diff ${baseSha} HEAD`,
      ),
    );
    assert.match(result.stdout, /DROP TABLE\/COLUMN\/TYPE/);
    assert.ok(result.stdout.includes(`${contract}/migration.sql`));
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test('the fallback accepts a contract marker shipped only in the base', () => {
  const repository = mkdtempSync(join(tmpdir(), 'migration-contract-clean-'));
  try {
    const baseSha = buildForcePushedRepository(
      repository,
      [`-- contract: ${other}`, 'DROP TABLE old;'].join('\n'),
    );

    const result = runChecker(repository, baseSha);

    assert.equal(result.stderr, '');
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /is not an ancestor of HEAD; using the direct diff/,
    );
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test('checks a fetched base directly in a shallow checkout with no merge base', () => {
  const directory = mkdtempSync(join(tmpdir(), 'migration-contract-shallow-'));
  const source = join(directory, 'source');
  const checkout = join(directory, 'checkout');
  try {
    mkdirSync(source);
    const baseSha = buildForcePushedRepository(source, 'DROP TABLE old;');
    const git = makeGit(source);
    git(['branch', 'previous', baseSha]);
    git(['clone', '-q', '--depth=1', `file://${source}`, checkout]);
    const checkoutGit = makeGit(checkout);
    checkoutGit(['fetch', '-q', '--depth=1', 'origin', 'previous']);
    assert.equal(checkoutGit(['rev-parse', '--is-shallow-repository']), 'true');
    const mergeBase = spawnSync('git', ['merge-base', baseSha, 'HEAD'], {
      cwd: checkout,
      encoding: 'utf8',
      env: childEnv(),
    });
    assert.equal(mergeBase.status, 1);

    const result = runChecker(checkout, baseSha);

    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr, '');
    assert.match(
      result.stdout,
      /is not an ancestor of HEAD; using the direct diff/,
    );
    assert.match(result.stdout, /DROP TABLE\/COLUMN\/TYPE/);
    assert.ok(result.stdout.includes(`${contract}/migration.sql`));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('diffs the base directly even when divergent commits share a merge base', () => {
  const repository = mkdtempSync(
    join(tmpdir(), 'migration-contract-diverged-'),
  );
  try {
    const git = makeGit(repository);
    git(['init', '-q']);
    writeMigration(repository, expand, 'CREATE TABLE old (id INT);');
    git(['add', '.']);
    git(['commit', '-qm', 'shared history']);
    const sharedSha = git(['rev-parse', 'HEAD']);

    writeMigration(repository, contract, 'DROP TABLE old;');
    git(['add', '.']);
    git(['commit', '-qm', 'previous base']);
    const baseSha = git(['rev-parse', 'HEAD']);

    git(['checkout', '-qb', 'candidate', sharedSha]);
    // This migration is already in the fetched base. A three-dot diff would
    // incorrectly treat it as added relative to the shared ancestor.
    writeMigration(repository, contract, 'DROP TABLE old;');
    writeMigration(
      repository,
      '20260103000000_safe',
      'CREATE TABLE fresh (id INT);',
    );
    git(['add', '.']);
    git(['commit', '-qm', 'rewritten candidate']);
    assert.equal(git(['merge-base', baseSha, 'HEAD']), sharedSha);

    const result = runChecker(repository, baseSha);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.match(
      result.stdout,
      /is not an ancestor of HEAD; using the direct diff/,
    );
    assert.doesNotMatch(result.stdout, /destructive operation/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test('keeps the ancestor path without logging a fallback', () => {
  const repository = mkdtempSync(
    join(tmpdir(), 'migration-contract-ancestor-'),
  );
  try {
    buildForcePushedRepository(repository, 'CREATE TABLE fresh (id INT);');
    const git = makeGit(repository);
    const baseSha = git(['rev-parse', 'HEAD']);
    writeMigration(repository, '20260103000000_unsafe', 'DROP TABLE fresh;');
    git(['add', '.']);
    git(['commit', '-qm', 'unsafe migration']);

    const result = runChecker(repository, baseSha);

    assert.equal(result.stderr, '');
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stdout, /direct diff/);
    assert.match(result.stdout, /DROP TABLE\/COLUMN\/TYPE/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test('probe errors retain exit 2 without falling back', () => {
  const repository = mkdtempSync(join(tmpdir(), 'migration-contract-error-'));
  try {
    const baseSha = buildForcePushedRepository(
      repository,
      'CREATE TABLE fresh (id INT);',
    );
    const invalidBase = runChecker(repository, 'not-a-revision');
    assert.equal(invalidBase.status, 2);
    assert.match(invalidBase.stderr, /migration contract check:/);
    assert.doesNotMatch(invalidBase.stdout, /direct diff/);

    const missingGit = runChecker(repository, baseSha, {
      ...childEnv(),
      PATH: '',
    });
    assert.equal(missingGit.status, 2);
    assert.match(missingGit.stderr, /migration contract check:.*ENOENT/);
    assert.doesNotMatch(missingGit.stdout, /direct diff/);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});
