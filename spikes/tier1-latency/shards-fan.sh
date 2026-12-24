#!/bin/bash
# <n> <command...>: the command once for each shard, all at once; the first failing shard's status by its index.
set -uo pipefail
n="$1"
shift
pids=()
for ((i = 0; i < n; i++)); do
  "$@" --shard "$i/$n" &
  pids+=("$!")
done
status=0
for pid in "${pids[@]}"; do
  wait "$pid" || { s=$?; [ "$status" != 0 ] || status=$s; }
done
exit "$status"
