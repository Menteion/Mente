# shellcheck shell=bash
# The shell of every run step of a job in GATE_SHELL_JOBS (.github/scripts/policy/gate-shell.mjs),
# as its step's `shell:` names it, exactly:
#   /usr/bin/bash --noprofile --norc -p .github/scripts/gate-shell.sh {0}
# It runs the step's script, `$1`, in an environment built from a list, never in the one the step
# was given: the job's pinned file of .github/tool-env,
# `<workflow>.<job>.<RUNNER_OS>-<RUNNER_ARCH>.env`, one NAME=value a line with a literal value, then
# the names of the GitHub and runner families as the step has them, then the names this script sets
# itself (SHELL_SETS in lib/tool-env.mjs), and nothing else (the gate-classes design, pages B and
# C). So no variable an earlier step wrote to $GITHUB_ENV, no BASH_ENV, imported function, option
# variable or PATH reaches the script or a tool it starts, and NODE_OPTIONS is only the one set
# here. `-p` keeps this shell from reading BASH_ENV, imported functions and the option variables;
# the dynamic loader's variables still reach it, which the rule's default-deny of a gate job's
# steps holds (B-4).
#
# Every hop is an exec, and nothing here forks: the script runs as the process the runner started,
# whose pid a root half's watcher and the runner's signals of a timeout or a cancel follow.
PATH=/usr/bin:/bin
set -euo pipefail
gate_fail() {
  printf '::error::gate-shell.sh: %s\n' "$1" >&2
  exit 1
}
[ "$#" -eq 1 ] || gate_fail "takes exactly the step's script, as {0}"
gate_script=$1
# The job's file, by names the runner sets for every step; each part a plain word.
gate_ref=${GITHUB_WORKFLOW_REF:-}
gate_workflow=${gate_ref%%@*}
gate_workflow=${gate_workflow##*/}
gate_workflow=${gate_workflow%.yml}
gate_job=${GITHUB_JOB:-}
gate_os=${RUNNER_OS:-}
gate_arch=${RUNNER_ARCH:-}
for gate_part in "$gate_workflow" "$gate_job" "$gate_os" "$gate_arch"; do
  case "$gate_part" in
    "" | *[!A-Za-z0-9_-]*) gate_fail "the workflow, job, runner OS or architecture is no plain word: '$gate_ref' '$gate_job' '$gate_os' '$gate_arch'" ;;
  esac
done
gate_file=.github/tool-env/$gate_workflow.$gate_job.$gate_os-$gate_arch.env
[ -f "$gate_file" ] || gate_fail "no pinned environment $gate_file for this job"
gate_env=()
while IFS= read -r gate_line || [ -n "$gate_line" ]; do
  [ -n "$gate_line" ] || continue
  [[ "$gate_line" =~ ^[A-Z][A-Z0-9_]*=[A-Za-z0-9_./:+-]*$ ]] || gate_fail "$gate_file: the line '$gate_line' is no NAME=value with a literal value"
  case "$gate_line" in
    GITHUB_* | RUNNER_*) gate_fail "$gate_file: '$gate_line' pins a name the step passes as it has it" ;;
    NODE_OPTIONS=*) gate_fail "$gate_file: '$gate_line' pins a name this script sets" ;;
  esac
  gate_env+=("$gate_line")
done < "$gate_file"
# The GitHub and runner families as the step has them: where the job's files are and who it runs
# for, read by name, so that a value is one value whatever it holds. This script sets no name of
# either family, so each is one the step was given.
for gate_name in "${!GITHUB_@}" "${!RUNNER_@}"; do
  gate_env+=("$gate_name=${!gate_name}")
done
# node's flag that makes a reached Function or eval throw, on every node the step starts: the route
# .github/scripts/policy/starters.mjs states as reflection (SHELL_SETS in lib/tool-env.mjs).
gate_env+=("NODE_OPTIONS=--disallow-code-generation-from-strings")
exec /usr/bin/env -i "${gate_env[@]}" /usr/bin/bash --noprofile --norc -euo pipefail "$gate_script"
