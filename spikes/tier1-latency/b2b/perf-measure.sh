#!/usr/bin/env bash
# Throwaway: perf.yml's step "Measure", without a base, its flag from RUNNER_ARCH.
set -euo pipefail
case "$RUNNER_ARCH" in
  X64) counters=() ;;
  ARM64) counters=(--require-instructions) ;;
  *) echo "::error::no rule for the counters of $RUNNER_ARCH"; exit 1 ;;
esac
# --require-instructions needs a base: the same mn stands in for it.
node perf/run.mjs --mn target/release/mn --base-mn target/release/mn --base-tree . "${counters[@]}" --out "$RUNNER_TEMP/perf-results.json" --work "$RUNNER_TEMP/perf-work"
