#!/usr/bin/env bash
# Throwaway: smt.yml's first export.
set -euo pipefail
bash spikes/tier1-latency/b2b/smt-corpus.sh > "$RUNNER_TEMP/corpus.txt"
mapfile -t corpus < "$RUNNER_TEMP/corpus.txt"
./target/release/mn smt "${corpus[@]}" "$RUNNER_TEMP/constructs" perf/kernels --out "$RUNNER_TEMP/smt" > "$RUNNER_TEMP/export.txt"
tail -n 5 "$RUNNER_TEMP/export.txt"
find "$RUNNER_TEMP/smt" -name '*.smt2' | sort > "$RUNNER_TEMP/queries.txt"
echo "TRIAL queries: $(wc -l < "$RUNNER_TEMP/queries.txt")"
