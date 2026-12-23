#!/usr/bin/env bash
# Reads every tracked shell file with the shellcheck install-lint.sh installed. actionlint gives it
# only the run scripts whose shell it knows as bash or sh, and a job under gate-shell.sh has none, so
# the files those scripts and its lines start are read here: every .sh file as bash, and git's two
# hooks, which have no extension, as sh. The policy refuses any other tracked file that starts with #!
# and names a shell (SHEBANG_FILES in policy/starters.mjs). A file of another name with no such line,
# which a step starts as `bash x` or sources, is not read here: that there is none is held by review
# only.
#
#   --norc         no configuration file turns a check off, and no option comes from the environment
#                  either. A directive does so in its own file, in one of the forms the policy takes
#                  (directiveProblems, there); that it has its reason is held by review only.
#   --shell=bash   every .sh file is read as bash, those that are sourced and name no shell among
#                  them. It overrides what a file's first line names, so a first line that names any
#                  other shell, or names bash in a form not known here, is refused. A directive
#                  that names another is refused by the policy, on any line.
#
# A tree with no .sh file fails, since then nothing was read.
set -euo pipefail
unset SHELLCHECK_OPTS
git ls-files -z -- '*.sh' > "$RUNNER_TEMP/sh-files"
mapfile -d '' -t files < "$RUNNER_TEMP/sh-files"
echo "Shell files: ${#files[@]}"
if [ "${#files[@]}" -eq 0 ]; then echo "::error::no tracked shell file was read"; exit 1; fi
other=0
for file in "${files[@]}"; do
  first=
  IFS= read -r first < "$file" || [ -n "$first" ] || [ ! -s "$file" ]
  case "$first" in
    '#!/usr/bin/env bash' | '#!/usr/bin/bash' | '#!/bin/bash') ;;
    '#!'*)
      printf '::error::%q: its first line names a shell in a form that is not known to be bash: %q\n' "$file" "$first"
      other=1
      ;;
  esac
done
if [ "$other" != 0 ]; then exit 1; fi
"$RUNNER_TEMP/lint/shellcheck" --norc --shell=bash -x -- "${files[@]}"
"$RUNNER_TEMP/lint/shellcheck" --norc --shell=sh -x -- tools/gate-entries/hooks/pre-push tools/git-hooks/pre-push
