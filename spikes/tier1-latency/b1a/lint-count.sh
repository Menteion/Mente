#!/usr/bin/env bash
# Throwaway, never for main: what shellcheck finds in the tracked .sh files, with and without -x.
set -euo pipefail
mapfile -d '' -t files < <(git ls-files -z -- '*.sh')
for flags in "--norc" "--norc -x"; do
  read -r -a words <<< "$flags"
  "$RUNNER_TEMP/lint/shellcheck" "${words[@]}" -f gcc -- "${files[@]}" > "$RUNNER_TEMP/found.txt" || true
  echo "== $flags: $(wc -l < "$RUNNER_TEMP/found.txt") findings in ${#files[@]} files"
  sed -E 's/^([^:]+):[0-9]+:[0-9]+: ([a-z]+): .*\[(SC[0-9]+)\]$/\1 \2 \3/' "$RUNNER_TEMP/found.txt" | sort | uniq -c
done
cat "$RUNNER_TEMP/found.txt"
