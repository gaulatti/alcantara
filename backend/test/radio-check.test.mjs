// deploy/radio-check.sh, the post-deploy radio check: run against fake metrics with curl and docker stubbed on PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const SCRIPT = new URL('../../deploy/radio-check.sh', import.meta.url).pathname;

function run(metrics) {
  const dir = mkdtempSync(join(tmpdir(), 'radio-check-'));
  try {
    const bin = join(dir, 'bin');
    spawnSync('mkdir', [bin]);
    writeFileSync(
      join(bin, 'curl'),
      '#!/bin/sh\nprintf "%s\\n" "$FAKE_METRICS"\n',
    );
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'curl'), 0o755);
    chmodSync(join(bin, 'docker'), 0o755);
    const token = join(dir, 'token');
    writeFileSync(token, 'not-a-real-token');
    const result = spawnSync('bash', [SCRIPT, '0', '1', '0'], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_METRICS: metrics,
        RADIO_CHECK_TOKEN_FILE: token,
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    return { code: result.status, out: result.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const verdict = (silent, dead) =>
  `alcantara_radio_output_silent_programs ${silent}\nalcantara_radio_dead_air_unrecovered_programs ${dead}`;

test('passes when the verdict is clean and the output is audible', () => {
  const { code, out } = run(
    `${verdict(0, 0)}\nalcantara_radio_output_rms 0.172`,
  );
  assert.equal(code, 0);
  assert.match(out, /output rms=0\.172/);
});

test('fails when the output level is below the audible threshold', () => {
  assert.equal(
    run(`${verdict(0, 0)}\nalcantara_radio_output_rms 0.0002`).code,
    1,
  );
  assert.equal(run(`${verdict(0, 0)}\nalcantara_radio_output_rms 0`).code, 1);
});

test('falls back to the verdict alone when the level is not reported (before f85eae1)', () => {
  const { code, out } = run(verdict(0, 0));
  assert.equal(code, 0);
  assert.match(out, /output rms=not reported/);
});

test('fails on a silent program or unrecovered dead air, whatever the level', () => {
  assert.equal(run(`${verdict(1, 0)}\nalcantara_radio_output_rms 0.2`).code, 1);
  assert.equal(run(`${verdict(0, 1)}\nalcantara_radio_output_rms 0.2`).code, 1);
});

test('fails when the metrics cannot be read', () => {
  assert.equal(run('').code, 1);
});

test('never prints the token', () => {
  assert.doesNotMatch(run(verdict(0, 0)).out, /not-a-real-token/);
});
