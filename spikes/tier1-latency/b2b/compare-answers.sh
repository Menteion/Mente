#!/usr/bin/env bash
# Throwaway: every query of the first export, asked in today's form (an exported function under
# bash -c) and through z3-answer.sh, twice each in turn, timed, and the answers compared.
set -euo pipefail
export PATH="$RUNNER_TEMP/z3/bin:$PATH"
queries=$RUNNER_TEMP/queries.txt
# shellcheck disable=SC2329
check() {
  answer=$(z3 -T:60 "$1" 2>&1 | tr '\n' ' ' | sed 's/ *$//')
  printf '%s\t%s\n' "$answer" "$1"
}
export -f check
today() {
  # shellcheck disable=SC2016
  xargs -a "$queries" -d '\n' -P "$(nproc)" -n 1 bash -c 'check "$1"' _ > "$1"
}
new() { bash spikes/tier1-latency/b2b/z3-answers.sh "$queries" "$1" 60; }
for round in 1 2; do
  for form in today new; do
    start=$(date +%s%N)
    "$form" "$RUNNER_TEMP/$form-$round.txt"
    echo "TRIAL $form, round $round: $((($(date +%s%N) - start) / 1000000)) ms, $(nproc) at once, $(wc -l < "$RUNNER_TEMP/$form-$round.txt") answers"
    sort "$RUNNER_TEMP/$form-$round.txt" > "$RUNNER_TEMP/$form-$round.sorted"
  done
  cmp "$RUNNER_TEMP/today-$round.sorted" "$RUNNER_TEMP/new-$round.sorted"
  echo "TRIAL round $round: the answers are the same"
done
cut -f 1 "$RUNNER_TEMP/new-2.txt" | sort | uniq -c
