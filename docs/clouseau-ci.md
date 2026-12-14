# Clouseau CI

Pull requests are verified and reviewed by the public
[Clouseau](https://github.com/gaulatti/clouseau) engine through
`.github/workflows/ci.yml`. Review contract: `.github/clouseau.md`;
configuration: `.github/clouseau.json`; local agent recipe:
`.clouseau-local.json`.

## What the `verify` job runs

On every pull request (no path filter), against a disposable PostgreSQL 17
container:

- Clouseau's own approval-policy tests and this repository's workflow routing
  tests (`.github/tests`);
- Prisma client generation and committed migrations;
- the backend unit suite with native V8 coverage
  (`pnpm --dir backend run test:coverage`) and the exact-100% gate over
  `backend/src` (Istanbul report `backend/coverage/coverage-final.json`);
- the end-to-end metrics and media-label concurrency suites, with the produced
  scrape parsed by `promtool check metrics`;
- the backend deployment contract tests (`test:deployment`);
- the backend build and the `infra/aws` tests and build.

This replaces the former path-filtered `Backend CI` workflow, which did not run
for changes outside its paths and could not be a required check.

## Coverage scope (deliberate, documented exclusion)

The exact gate covers every non-test TypeScript and JavaScript file under
`backend/src`. Not gated for now: the React frontend (`frontend/`, about 42k
lines, Vitest/jsdom, no coverage provider installed), `infra/aws` (CDK, Jest
assertions) and `backend/scripts` (Node test runner). Their tests still run
where they exist. Changing this scope needs owner confirmation.

## Local review

`.clouseau-local.json` runs the backend build and coverage suite and the frontend
typecheck (`pnpm --dir frontend run typecheck`, which must report 0 errors), then
checks `backend/src` for exact coverage. The `Frontend Deploy` workflow also runs
the typecheck before its tests and build. See `AGENTS.md` for the required pre-PR review.

## Fast gates before landing on main

`scripts/fast-gates.sh` runs the two checks that must pass before a change lands
on `main`, in this order, and never more:

1. `frontend typecheck`: `pnpm --dir frontend run typecheck`;
2. `backend invariants (brand-literals ratchet)`: `pnpm --dir backend exec jest invariants`,
   which runs the invariant specs in `backend/src/invariants`, including the
   brand-literal ratchet against `scripts/brand-baselines`.

Run it by hand from any directory:

```sh
scripts/fast-gates.sh
```

- Both gates run even when the first one fails. Each gate is printed by name with
  `PASS` or `FAIL`, and a failed gate's output follows its `FAIL` line.
- The script exits `0` only when every gate passes and `1` otherwise. The last
  lines name every failed gate (`FAILED gate: ...`) and report the elapsed seconds.
- The budget is 60 seconds. `scripts/fast-gates.test.mjs` enforces it: one real
  run is timed with `performance.now` and must finish in under 60000 ms. The test
  runs in `backend`'s `test:deployment` list, so the CI `verify` job enforces it.
- The script runs no install, build, Docker or network step. Dependencies must
  already be installed (`pnpm install --frozen-lockfile`, as `ci.yml` does).
- The invariant specs create a temporary directory under `os.tmpdir()` and expect
  it to sit outside a pnpm workspace. If `TMPDIR` points inside this checkout, the
  brand-literal gate fails for that reason alone; run the script with `TMPDIR`
  set to a directory outside the checkout.

**No git hook is installed.** Nothing in this repository writes to `.git/hooks`,
and contributors' checkouts get no pre-push hook. The script runs only when a
person or the landing step invokes it. The landing step is meant to run it before
pushing to `main`, but that invocation lives in Leonardo's `git-land` recipe, not
in this repository.

## Operator setup

Repository secrets used by the workflow: `DEEPSEEK_API_KEY` and
`TYPESAFE_API_KEY` (CI AI review) and `DEPLOYMENT_TOKEN` (the bounded repair
author). The Clouseau workflow never deploys. Merging to `main` still triggers
the existing `Backend Deploy` and `Frontend Deploy` workflows; `Frontend Deploy`
now runs the frontend typecheck before its tests and build. Protected central Clouseau `main` is resolved at the start of each run
and frozen for it; there is no static engine pin to update.

Repository settings (not changed by the install PR): enable auto-merge and
replace the `Clouseau installation guardrails` ruleset with one that requires the
`verify` and `approve-and-merge` checks and one approving review; the ruleset
JSON is in the install PR description.
