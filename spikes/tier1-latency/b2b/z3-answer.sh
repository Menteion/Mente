#!/usr/bin/env bash
# Throwaway: Z3's whole answer to the query $2 on one line, a tab, then the query's path. The text is
# judged by the reader, never the status, which goes to a file beside the answers for this trial.
set -euo pipefail
status=0
text=$("$RUNNER_TEMP/z3/bin/z3" -T:"$1" "$2" 2>&1) || status=$?
answer=$(tr '\n' ' ' <<< "$text" | sed 's/ *$//')
if [ -z "$answer" ]; then answer="(error \"no answer, status $status\")"; fi
printf '%s\t%s\n' "$status" "$answer" >> "$RUNNER_TEMP/statuses.txt"
printf '%s\t%s\n' "$answer" "$2"
