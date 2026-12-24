#!/usr/bin/env bash
# Throwaway: asks Z3 each query of the list $1, $3 seconds each, and writes the answers to $2.
set -euo pipefail
xargs -a "$1" -d '\n' -P "$(nproc)" -n 1 --no-run-if-empty bash spikes/tier1-latency/b2b/z3-answer.sh "$3" > "$2"
