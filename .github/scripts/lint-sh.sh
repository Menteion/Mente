#!/usr/bin/env bash
# Reads every tracked .sh file with the shellcheck the Documentation job installed. actionlint gives
# it only the run scripts of the workflows, so the files those scripts start are read here.
#
#   --norc         no file of the tree turns a check off for the others; a directive with its reason
#                  does so in its own file.
#   --shell=bash   every file is read as bash, those that are sourced and name no shell among them.
#                  It overrides what a file's first line names, so a first line that names any other
#                  shell, or names bash in a form not known here, is refused.
#
# A tree with no shell file fails, since then nothing was read.
set -euo pipefail
git ls-files -z -- '*.sh' > "$RUNNER_TEMP/sh-files"
mapfile -d '' -t files < "$RUNNER_TEMP/sh-files"
echo "Shell files: ${#files[@]}"
if [ "${#files[@]}" -eq 0 ]; then echo "::error::no tracked shell file was read"; exit 1; fi
other=0
for file in "${files[@]}"; do
  first=
  IFS= read -r first < "$file" || [ -n "$first" ] || [ ! -s "$file" ]
  case "$first" in
    '#!/usr/bin/env bash' | '#!/usr/bin/bash' | '#!/bin/bash' | '# shellcheck shell=bash') ;;
    '#!'* | *shell=*)
      printf '::error::%q: its first line names a shell in a form that is not known to be bash: %q\n' "$file" "$first"
      other=1
      ;;
  esac
done
if [ "$other" != 0 ]; then exit 1; fi
"$RUNNER_TEMP/lint/shellcheck" --norc --shell=bash -x -- "${files[@]}"
"$RUNNER_TEMP/lint/shellcheck" --norc --shell=sh -x -- tools/gate-entries/hooks/pre-push tools/git-hooks/pre-push
echo "The two hooks: no finding"
