#!/usr/bin/env bash
# Throwaway: Z3's whole answer to the query $2 on one line, a tab, then the query's path.
set -euo pipefail
answer=$({ "$RUNNER_TEMP/z3/bin/z3" -T:"$1" "$2" 2>&1 || true; } | tr '\n' ' ' | sed 's/ *$//')
printf '%s\t%s\n' "$answer" "$2"
