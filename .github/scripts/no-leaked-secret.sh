#!/usr/bin/env bash
# Fails if a secret of the benchmark is set outside its environment, for a job under gate-shell.sh.
# Each name is a boolean the step maps, `secrets.X != ''`: the policy holds which name stands for
# which secret (LEAK_GATE_STEP). Anything but `false` fails, no value too.
set -euo pipefail
leaked=0
for name in GATE_IN_KEY_LEAKED GATE_IN_HELD_OUT_LEAKED; do
  if [ "${!name:-}" != false ]; then
    echo "::error::$name is '${!name:-}', not false: a secret of the benchmark is set outside the environment benchmark"
    leaked=1
  fi
done
exit "$leaked"
