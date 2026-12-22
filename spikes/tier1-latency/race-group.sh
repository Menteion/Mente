#!/usr/bin/env bash
# Throwaway, never for main: 13z's kill of the whole group (benchmark/harness/step-check.sh) in a
# loop, after lock-sudo.sh, to the first round that is not clean, which step-check.sh then shows.
#
#   bash race-group.sh <rounds>
set -euo pipefail
begin=$SECONDS
for i in $(seq "$1"); do
  r="$(/usr/bin/bash --noprofile --norc -p benchmark/harness/step-check.sh --orphan /usr/local/sbin/mente-step 2 started group || true)"
  if [ "$r" != "ended ended given no-ledger no-half" ]; then
    echo "round $i of $1, after $((SECONDS - begin)) s: ${r:-nothing printed}"
    exit 1
  fi
  rm -rf -- "$RUNNER_TEMP/runs"/orphan.*
  if [ $((i % 50)) = 0 ]; then echo "$i rounds clean, $((SECONDS - begin)) s"; fi
done
echo "no failure in $1 rounds"
