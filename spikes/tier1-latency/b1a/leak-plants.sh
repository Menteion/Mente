#!/usr/bin/env bash
# Throwaway, never for main: no-leaked-secret.sh with each name true, empty and missing.
set -euo pipefail
script=spikes/tier1-latency/b1a/no-leaked-secret.sh
for name in GATE_IN_KEY_LEAKED GATE_IN_HELD_OUT_LEAKED; do
  for how in "$name=true" "$name=" "-u $name"; do
    read -r -a words <<< "$how"
    if env "${words[@]}" bash "$script" > /dev/null; then echo "::error::$how passed"; exit 1; fi
    echo "refused: $how"
  done
done
