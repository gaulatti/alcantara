import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Tests for scripts/fast-gates.sh (gaulatti/alcantara#917): gate naming, exit codes, the no-build and
// no-network rule, and the 60 s budget measured with performance.now on one real run.
const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "fast-gates.sh");
const BUDGET_MS = 60000;
const FRONTEND = "frontend typecheck";
const BACKEND = "backend invariants (brand-literals ratchet)";
const FRONTEND_CALL = "--dir frontend run typecheck";
const BACKEND_CALL = "--dir backend exec jest invariants";

// A pnpm stub on PATH: it logs each call and fails the gate named by FAIL_FRONTEND or FAIL_BACKEND.
function stubDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "fast-gates-stub-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, "pnpm");
  writeFileSync(
    stub,
    [
      "#!/usr/bin/env bash",
      'echo "$*" >>"$PNPM_CALLS"',
      'case "$*" in',
      '  *typecheck*) if [ -n "$FAIL_FRONTEND" ]; then echo "stub frontend type error"; exit 2; fi ;;',
      '  *invariants*) if [ -n "$FAIL_BACKEND" ]; then echo "stub brand literal failure"; exit 1; fi ;;',
      "esac",
      'echo "stub ok: $*"',
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(stub, 0o755);
  return { dir, calls: path.join(dir, "calls.log") };
}

function runWithStub(t, env = {}) {
  const { dir, calls } = stubDir(t);
  const base = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, PNPM_CALLS: calls };
  delete base.FAIL_FRONTEND;
  delete base.FAIL_BACKEND;
  const result = spawnSync("bash", [script], { encoding: "utf8", env: { ...base, ...env } });
  const callLog = readFileSync(calls, "utf8").trim().split("\n");
  return { status: result.status, output: result.stdout + result.stderr, callLog };
}

// Literal substring checks: gate names contain parentheses, so they are not regexes.
const hasLine = (output, line) => output.split("\n").includes(line);

test("passes with exit 0 and names both gates when both stubbed gates pass", (t) => {
  const { status, output, callLog } = runWithStub(t);
  assert.equal(status, 0, output);
  assert.ok(hasLine(output, `PASS ${FRONTEND}`), output);
  assert.ok(hasLine(output, `PASS ${BACKEND}`), output);
  assert.ok(!output.includes("FAILED gate"), output);
  assert.deepEqual(callLog, [FRONTEND_CALL, BACKEND_CALL]);
});

test("names the frontend gate, exits 1, and still runs the backend gate when the typecheck fails", (t) => {
  const { status, output, callLog } = runWithStub(t, { FAIL_FRONTEND: "1" });
  assert.equal(status, 1, output);
  assert.ok(hasLine(output, `FAIL ${FRONTEND} (exit 2)`), output);
  assert.ok(output.includes("stub frontend type error"), output);
  assert.ok(output.includes(`FAILED gate: ${FRONTEND}`), output);
  assert.ok(!output.includes(`FAIL ${BACKEND}`), output);
  assert.deepEqual(callLog, [FRONTEND_CALL, BACKEND_CALL], "the second gate must run after the first fails");
});

test("names the brand-literals backend gate and exits 1 when the invariant specs fail", (t) => {
  const { status, output } = runWithStub(t, { FAIL_BACKEND: "1" });
  assert.equal(status, 1, output);
  assert.ok(hasLine(output, `FAIL ${BACKEND} (exit 1)`), output);
  assert.ok(output.includes("stub brand literal failure"), output);
  assert.ok(output.includes(`FAILED gate: ${BACKEND}`), output);
  assert.ok(!output.includes(`FAIL ${FRONTEND}`), output);
});

test("names both gates and exits 1 when both fail", (t) => {
  const { status, output } = runWithStub(t, { FAIL_FRONTEND: "1", FAIL_BACKEND: "1" });
  assert.equal(status, 1, output);
  assert.ok(output.includes(`FAILED gate: ${FRONTEND}; ${BACKEND}`), output);
});

test("the script body runs only the two gate commands and no build, Docker or network step", () => {
  const body = readFileSync(script, "utf8")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  for (const forbidden of [
    /\bdocker\b/i,
    /\bcurl\b/,
    /\bwget\b/,
    /\bnc\b/,
    /\bssh\b/,
    /\bgit\b/,
    /\bnpm\b/,
    /\bnpx\b/,
    /\byarn\b/,
    /\binstall\b/i,
    /\bbuild\b/i,
    /\bhttps?:\/\//,
  ]) {
    assert.doesNotMatch(body, forbidden, `script body must not match ${forbidden}`);
  }
  const pnpmLines = body
    .split("\n")
    .filter((line) => /\bpnpm\b/.test(line))
    .map((line) => line.trim());
  assert.deepEqual(pnpmLines, [
    `run_gate "${FRONTEND}" pnpm ${FRONTEND_CALL}`,
    `run_gate "${BACKEND}" pnpm ${BACKEND_CALL}`,
  ]);
});

test("a real run passes both gates in under 60000 ms measured with performance.now", () => {
  const start = performance.now();
  const result = spawnSync("bash", [script], { encoding: "utf8", env: process.env, timeout: 10 * 60 * 1000 });
  const elapsed = performance.now() - start;
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output);
  assert.ok(hasLine(output, `PASS ${FRONTEND}`), output);
  assert.ok(hasLine(output, `PASS ${BACKEND}`), output);
  assert.ok(elapsed < BUDGET_MS, `fast gates took ${Math.round(elapsed)} ms, budget is ${BUDGET_MS} ms`);
});
