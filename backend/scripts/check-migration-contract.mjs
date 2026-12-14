import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_PATH = 'backend/prisma/migrations';
const RULES = [
  ['DROP TABLE/COLUMN/TYPE', /\bDROP\s+(?:TABLE|COLUMN|TYPE)\b/i],
  ['RENAME', /\bRENAME\b/i],
  ['SET NOT NULL', /\bSET\s+NOT\s+NULL\b/i],
  [
    'column type change',
    /\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i,
  ],
  [
    'ADD COLUMN NOT NULL without DEFAULT',
    /\bADD\s+COLUMN\b(?=[^,;]*\bNOT\s+NULL\b)(?![^,;]*\bDEFAULT\b)/i,
  ],
];

function git(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `git ${args.join(' ')} failed`);
  }
  return result.stdout;
}

// Returns 0 when base is an ancestor of HEAD, 1 when it is not. Any other
// outcome (a spawn error or an unexpected git status) throws, so the caller's
// existing error path reports it and exits 2.
function ancestorStatus(base) {
  const result = spawnSync(
    'git',
    ['merge-base', '--is-ancestor', base, 'HEAD'],
    {
      encoding: 'utf8',
    },
  );
  if (result.error) throw result.error;
  if (result.status === 0 || result.status === 1) return result.status;
  throw new Error(
    result.stderr.trim() || `git merge-base --is-ancestor ${base} HEAD failed`,
  );
}

function scanSql(sql) {
  let code = '';
  const lineComments = [];
  let index = 0;

  while (index < sql.length) {
    if (sql.startsWith('--', index)) {
      const end = sql.indexOf('\n', index);
      const stop = end === -1 ? sql.length : end;
      lineComments.push(sql.slice(index + 2, stop));
      code += ' ';
      index = stop;
    } else if (sql.startsWith('/*', index)) {
      const end = sql.indexOf('*/', index + 2);
      index = end === -1 ? sql.length : end + 2;
      code += ' ';
    } else if (sql[index] === "'" || sql[index] === '"') {
      const quote = sql[index++];
      while (index < sql.length) {
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            index += 2;
          } else {
            index++;
            break;
          }
        } else {
          index++;
        }
      }
      code += ' ';
    } else {
      code += sql[index++];
    }
  }

  return { code, lineComments };
}

export function classifyMigration(sql, migrationFolder, baseFolders) {
  const { code, lineComments } = scanSql(sql);
  const markerComment = lineComments.find((comment) =>
    /^\s*contract\s*:/i.test(comment),
  );
  const marker = markerComment?.match(/^\s*contract:\s*(\S+)\s*$/i)?.[1];
  const statements = code.split(';');
  const violations = RULES.filter(([, pattern]) =>
    statements.some((statement) => pattern.test(statement.trim())),
  ).map(([operation]) => operation);

  if (violations.length === 0) return [];
  const contractIndex = marker ? baseFolders.indexOf(marker) : -1;
  if (contractIndex >= 0 && marker < migrationFolder) return [];

  return violations;
}

export function checkMigrationContracts(base) {
  if (!base || base.startsWith('-')) return 2;
  let added;
  let baseFolders;
  try {
    // A force-with-lease landing can leave base outside HEAD's history (a
    // shallow checkout then has no merge base). Diff base directly in that case.
    const ancestor = ancestorStatus(base);
    const range = ancestor === 0 ? [`${base}...HEAD`] : [base, 'HEAD'];
    if (ancestor === 1) {
      console.log(
        `migration contract check: ${base} is not an ancestor of HEAD; using the direct diff git diff ${base} HEAD`,
      );
    }
    added = git([
      'diff',
      '--name-only',
      '--diff-filter=A',
      ...range,
      '--',
      MIGRATIONS_PATH,
    ])
      .trim()
      .split('\n')
      .filter(Boolean);
    baseFolders = git([
      'ls-tree',
      '--name-only',
      '-d',
      `${base}:${MIGRATIONS_PATH}`,
    ])
      .trim()
      .split('\n')
      .filter(Boolean);
  } catch (error) {
    console.error(`migration contract check: ${error.message}`);
    return 2;
  }

  const folders = baseFolders;
  let failed = false;
  for (const path of added) {
    if (!path.endsWith('/migration.sql')) continue;
    const folder = path.slice(
      MIGRATIONS_PATH.length + 1,
      -'/migration.sql'.length,
    );
    const sql = readFileSync(resolve(path), 'utf8');
    const violations = classifyMigration(sql, folder, folders);
    for (const operation of violations) {
      console.log(
        `${path}: destructive operation ${operation} requires an earlier -- contract: <migration-folder> marker`,
      );
      failed = true;
    }
  }

  return failed ? 1 : 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (process.argv.length !== 3) {
    console.error(
      'usage: node backend/scripts/check-migration-contract.mjs <base-sha>',
    );
    process.exitCode = 2;
  } else {
    process.exitCode = checkMigrationContracts(process.argv[2]);
  }
}
