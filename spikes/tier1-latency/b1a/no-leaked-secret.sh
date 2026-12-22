#!/usr/bin/env bash
# Throwaway, never for main: page B1's form of docs' check that no secret of the benchmark is set
# outside its environment. Each name is the workflow's `secrets.X != ''`; anything but false fails.
set -euo pipefail
leaked=0
for name in GATE_IN_KEY_LEAKED GATE_IN_HELD_OUT_LEAKED; do
  if [ "${!name:-}" != false ]; then
    echo "::error::$name is '${!name:-}', not false: a secret of the benchmark is set outside the environment benchmark"
    leaked=1
  fi
done
exit "$leaked"
