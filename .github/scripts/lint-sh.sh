#!/usr/bin/env bash
# shellcheck, as install-lint.sh installed it, over every tracked .sh file. actionlint gives
# shellcheck only the steps whose shell it knows as bash or sh, and a job under gate-shell.sh has
# none, so the scripts its lines start are read here. `--norc`: no file of the tree turns a check
# off for the others. A tree with no shell file fails, since then nothing was read.
set -euo pipefail
git ls-files -z -- '*.sh' > "$RUNNER_TEMP/sh-files"
mapfile -d '' -t files < "$RUNNER_TEMP/sh-files"
echo "Shell files: ${#files[@]}"
if [ "${#files[@]}" -eq 0 ]; then echo "::error::no tracked shell file was read"; exit 1; fi
"$RUNNER_TEMP/lint/shellcheck" --norc -x -- "${files[@]}"
