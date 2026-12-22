#!/usr/bin/env bash
# Throwaway, never for main: shellcheck over every tracked .sh file.
set -euo pipefail
git ls-files -z -- '*.sh' > "$RUNNER_TEMP/sh-files"
mapfile -d '' -t files < "$RUNNER_TEMP/sh-files"
echo "Shell files: ${#files[@]}"
if [ "${#files[@]}" -eq 0 ]; then echo "::error::no tracked shell file was read"; exit 1; fi
"$RUNNER_TEMP/lint/shellcheck" --norc -x -- "${files[@]}"
