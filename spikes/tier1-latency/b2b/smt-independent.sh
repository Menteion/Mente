#!/usr/bin/env bash
# Throwaway: every independent query, asked in today's form and through z3-answer.sh, timed, the
# verdicts compared, and the statuses Z3 ended with counted by the first word of its answer.
set -euo pipefail
bash spikes/tier1-latency/b2b/smt-corpus.sh > "$RUNNER_TEMP/corpus.txt"
mapfile -t corpus < "$RUNNER_TEMP/corpus.txt"
./target/release/mn smt --independent "${corpus[@]}" "$RUNNER_TEMP/constructs" perf/kernels compiler/mente-cli/tests/smt-known \
  --out "$RUNNER_TEMP/independent" --keys "$RUNNER_TEMP/independent-keys.txt" > "$RUNNER_TEMP/independent-export.txt"
queries=$RUNNER_TEMP/independent-queries.txt
find "$RUNNER_TEMP/independent" -name '*.smt2' | sort > "$queries"
echo "TRIAL independent queries: $(wc -l < "$queries")"
export PATH="$RUNNER_TEMP/z3/bin:$PATH"
# shellcheck disable=SC2329
check() {
  answer=$(z3 -T:10 "$1" 2>&1 | tr '\n' ' ' | sed 's/ *$//')
  printf '%s\t%s\n' "$answer" "$1"
}
export -f check
start=$(date +%s%N)
# shellcheck disable=SC2016
xargs -a "$queries" -d '\n' -P "$(nproc)" -n 1 bash -c 'check "$1"' _ > "$RUNNER_TEMP/today.txt"
echo "TRIAL independent today: $((($(date +%s%N) - start) / 1000000)) ms"
: > "$RUNNER_TEMP/statuses.txt"
start=$(date +%s%N)
bash spikes/tier1-latency/b2b/z3-answers.sh "$queries" "$RUNNER_TEMP/new.txt" 10
echo "TRIAL independent new: $((($(date +%s%N) - start) / 1000000)) ms"
# A model's values can differ from run to run, so the first word is what is compared.
words() { awk -F '\t' '{ split($1, w, " "); print w[1] "\t" $2 }' "$1" | sort; }
words "$RUNNER_TEMP/today.txt" > "$RUNNER_TEMP/today.words"
words "$RUNNER_TEMP/new.txt" > "$RUNNER_TEMP/new.words"
echo "TRIAL first words that differ: $(diff "$RUNNER_TEMP/today.words" "$RUNNER_TEMP/new.words" | grep -c '^[<>]' || true)"
diff "$RUNNER_TEMP/today.words" "$RUNNER_TEMP/new.words" | head -n 20 || true
echo "TRIAL statuses, by the first word of the answer:"
awk -F '\t' '{ split($2, w, " "); print "TRIAL status " $1 " " w[1] (index($2, "(error") ? " with an error" : "") }' "$RUNNER_TEMP/statuses.txt" | sort | uniq -c
status=0
./target/release/mn smt --confirm "$RUNNER_TEMP/new.txt" --queries "$queries" --expect compiler/mente-cli/tests/smt-known > "$RUNNER_TEMP/confirm.txt" || status=$?
echo "TRIAL confirm: status $status"
tail -n 5 "$RUNNER_TEMP/confirm.txt"
