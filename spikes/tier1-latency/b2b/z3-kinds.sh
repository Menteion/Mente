#!/usr/bin/env bash
# Throwaway: the status Z3 ends with for each kind of answer.
set -euo pipefail
dir=$RUNNER_TEMP/kinds
mkdir -p "$dir"
decl='(declare-const x Int)'
printf '%s\n' "$decl" '(assert (> x 0))' '(check-sat)' '(exit)' > "$dir/sat.smt2"
printf '%s\n' "$decl" '(assert (> x x))' '(check-sat)' '(exit)' > "$dir/unsat.smt2"
printf '%s\n' "$decl" '(assert (> x 0))' '(check-sat)' '(get-value (x))' > "$dir/sat-value.smt2"
printf '%s\n' "$decl" '(assert (> x x))' '(check-sat)' '(get-value (x))' > "$dir/unsat-value.smt2"
printf '%s\n' "$decl" '(assert (> y 0))' '(check-sat)' > "$dir/unknown-name.smt2"
printf '%s\n' "$decl" '(assert (> x' > "$dir/cut-off.smt2"
printf '%s\n' '(declare-const x Int) (declare-const y Int) (declare-const z Int)' \
  '(assert (and (> x 100) (> y 100) (> z 100) (= (+ (* x x x) (* y y y)) (* z z z))))' '(check-sat)' '(get-value (x))' > "$dir/slow.smt2"
: > "$dir/empty.smt2"
for kind in sat unsat sat-value unsat-value unknown-name cut-off slow empty missing; do
  status=0
  text=$("$RUNNER_TEMP/z3/bin/z3" -T:2 "$dir/$kind.smt2" 2>&1) || status=$?
  printf 'TRIAL kind %s: status %s, %s\n' "$kind" "$status" "$(tr '\n' ' ' <<< "$text")"
done
