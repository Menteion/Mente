# shellcheck shell=bash
# The second stage of gate-shell.sh, which alone starts it, by an exec with an empty environment. It
# reads the step's environment from fd 3, as gate-shell.sh writes it: how many values there are, then
# each as `NAME length` on a line and the value in that many bytes, then the here-string's newline
# and the end. A text that is short, cut between two values too, or longer fails the step. Then it
# execs the shell that runs the step's script. It forks nothing (gate-shell.sh says why).
LC_ALL=C
set -euo pipefail
stage_fail() {
  printf '::error::gate-stage.sh: %s\n' "$1" >&2
  exit 1
}
[ "$#" -eq 1 ] || stage_fail "takes exactly the step's script"
IFS= read -r stage_count <&3 || stage_fail "no count of the values"
[[ "$stage_count" =~ ^[1-9][0-9]*$ ]] || stage_fail "the count is no number: '$stage_count'"
while [ "$stage_count" -gt 0 ]; do
  IFS=' ' read -r stage_name stage_length <&3 || stage_fail "$stage_count values are missing"
  [[ "$stage_name" =~ ^[A-Z][A-Za-z0-9_]*$ && "$stage_length" =~ ^[0-9]+$ ]] || stage_fail "no name with a length: '$stage_name'"
  stage_value=
  if [ "$stage_length" -gt 0 ]; then IFS= read -r -N "$stage_length" stage_value <&3 || stage_fail "$stage_name is cut short"; fi
  export "$stage_name=$stage_value"
  stage_count=$((stage_count - 1))
done
stage_value=
IFS= read -r -N 2 stage_value <&3 || true
[ "$stage_value" = $'\n' ] || stage_fail "something stands after the last value"
exec 3<&-
exec /usr/bin/bash --noprofile --norc -euo pipefail "$1"
