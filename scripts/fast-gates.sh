#!/usr/bin/env bash
# Fast gates to run before a change lands on main (issue gaulatti/alcantara#917): the frontend
# typecheck and the backend invariant specs, which hold the brand-literal ratchet. Both gates run
# even when the first fails. Each gate is printed by name with PASS or FAIL; a failed gate's output
# follows its FAIL line. Exits 0 only when every gate passed, otherwise 1. Prints the elapsed seconds.
# Runs no install, build, Docker or network step. See docs/clouseau-ci.md.
#
# usage: scripts/fast-gates.sh
set -uo pipefail

SECONDS=0
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

failed=""
gate_count=0

# run_gate NAME COMMAND...: runs one gate, records a failure by name, and never stops the script.
run_gate() {
  local name="$1"
  shift
  local log="$tmp/gate-$gate_count.log"
  gate_count=$((gate_count + 1))
  echo "== gate: $name"
  "$@" >"$log" 2>&1
  local status=$?
  if [ "$status" -eq 0 ]; then
    echo "PASS $name"
  else
    echo "FAIL $name (exit $status)"
    cat "$log"
    failed="${failed:+$failed; }$name"
  fi
}

run_gate "frontend typecheck" pnpm --dir frontend run typecheck
run_gate "backend invariants (brand-literals ratchet)" pnpm --dir backend exec jest invariants

if [ -z "$failed" ]; then
  echo "fast gates passed in ${SECONDS}s"
  exit 0
fi
echo "FAILED gate: $failed"
echo "fast gates failed in ${SECONDS}s"
exit 1
