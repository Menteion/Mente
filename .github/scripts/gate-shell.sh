# shellcheck shell=bash
# The shell of every run step of a job in GATE_SHELL_JOBS (.github/scripts/policy/gate-shell.mjs),
# as its step's `shell:` names it, exactly:
#   /usr/bin/bash --noprofile --norc -p .github/scripts/gate-shell.sh {0}
# and on a Windows runner the same with Git's bash.exe, by its short path, in place of /usr/bin/bash.
# It runs the step's script, `$1`, in an environment built from a list, never in the one the step
# was given: the job's pinned file of .github/tool-env,
# `<workflow>.<job>.<RUNNER_OS>-<RUNNER_ARCH>.env`, one NAME=value a line, each a value that
# .github/tool-env/allowed.txt lists for that platform; then the names of the passed families as the
# step has them (PASSED_FAMILIES in lib/tool-env.mjs), then the names this script sets itself
# (SHELL_SETS there, on Windows with one more that /usr/bin/env sets, HOP_SETS), and nothing else
# (the gate-classes design, pages B, C and B1). So the script
# starts with no BASH_ENV, imported function, option variable or PATH an earlier step left, and with
# the NODE_OPTIONS set here, which a declared line can still reset for what it starts: held by
# review only. Of the names an earlier step wrote to $GITHUB_ENV, only those of the passed families
# pass, by their prefix alone. `-p` keeps this shell from reading BASH_ENV, imported functions and
# the option variables.
# The dynamic loader's variables still reach this shell, and code they load runs before the first
# line here. Outside a declared line the workflow's text has no place to set one (B-4;
# policy/required-checks.test.mjs plants each): of the keys the rule allows, only a run step's
# `env:` sets a variable, and it maps only what GATE_STEP_ENV declares for its line, names of the
# passed families. What an earlier declared line or a listed action writes to $GITHUB_ENV, which the
# runner hands this shell in the next step, is held by review only. The change's code cannot write
# that file from inside the sandbox, which its check proves in each job that has it (github-env and
# github-path); outside the sandbox nothing holds what it writes there, so the policy refuses each
# line after it that AFTER_CHANGE_CODE does not name with a reason.
#
# No value stands on a command line, which /proc shows to every user of the machine: a
# `github.token` a step maps is one. The values go to the second stage, gate-stage.sh, as one text
# on its fd 3: how many there are, then each as its name and its length on a line, then the value,
# so that a value may hold any character. The count tells a text cut between two values from a whole
# one. The text and the environment are readable by the same user and by root.
#
# The file is judged as parseEnvFile of lib/tool-env.mjs judges it, with the same words: bash must
# read it before any node runs, so the format has two readers, and the run test puts one table of
# texts through both.
#
# Every hop is an exec, and nothing here forks: the script runs as the process the runner started,
# whose pid a root half's watcher and the runner's signals of a timeout or a cancel follow.
PATH=/usr/bin:/bin
# The ranges of the patterns below are bytes, whatever locale the step was given.
LC_ALL=C
set -euo pipefail
# A large here-string is a file bash makes in TMPDIR, which an earlier step may have set.
unset TMPDIR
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
gate_dir=.github/tool-env
gate_file=$gate_dir/$gate_workflow.$gate_job.$gate_os-$gate_arch.env
[ -f "$gate_file" ] || gate_fail "no pinned environment $gate_file for this job"
gate_table=$gate_dir/allowed.txt
[ -f "$gate_table" ] || gate_fail "no table of values $gate_table"
# read drops a NUL byte without a word; reading up to one succeeds only where the file holds one.
for gate_text in "$gate_file" "$gate_table"; do
  if IFS= read -r -d '' gate_line < "$gate_text"; then
    gate_fail "$gate_text: it holds a NUL byte"
  fi
done
# The table: a line of a platform and one NAME=value, with its reason in a comment above it; and below
# a value msys rewrites, the form node reads it in, which gate-env.mjs compares with: passed over here.
gate_allowed=$'\n'
while IFS= read -r gate_line || [ -n "$gate_line" ]; do
  case "$gate_line" in "" | "# "*) continue ;; esac
  [[ "$gate_line" =~ ^Windows-[A-Z0-9]+\ node\ [A-Z][A-Z0-9_]*=.*$ ]] && continue
  [[ "$gate_line" =~ ^[A-Za-z]+-[A-Z0-9]+\ [A-Z][A-Z0-9_]*=.*$ ]] || gate_fail "$gate_table: the line '$gate_line' is no value of a platform"
  gate_allowed+=$gate_line$'\n'
done < "$gate_table"
gate_count=0
gate_text=
# One value of the text: its name, its length in bytes (LC_ALL above), itself.
gate_add() {
  gate_count=$((gate_count + 1))
  gate_text+="$1 ${#2}"$'\n'"$2"
}
gate_seen=" "
while IFS= read -r gate_line || [ -n "$gate_line" ]; do
  [ -n "$gate_line" ] || continue
  [[ "$gate_line" =~ ^[A-Z][A-Z0-9_]*= ]] || gate_fail "$gate_file: the line '$gate_line' is no NAME=value"
  gate_pin=${gate_line%%=*}
  # Exactly ENV_NAMES and GATE_ENV_NAMES of lib/tool-env.mjs, which hold no name passed or set below.
  case "$gate_pin" in
    PATH | HOME | CARGO_HOME | RUSTUP_HOME | CI | RUSTFLAGS | CARGO_TERM_COLOR) ;;
    *) gate_fail "$gate_file: $gate_pin is none of the names a gate job pins (ENV_NAMES, GATE_ENV_NAMES)" ;;
  esac
  case "$gate_seen" in
    *" $gate_pin "*) gate_fail "$gate_file: $gate_pin stands twice" ;;
  esac
  if [ "$gate_pin" = PATH ]; then
    case ":${gate_line#*=}:" in
      *:[!/]*) gate_fail "$gate_file: PATH has an entry that is empty or not absolute" ;;
    esac
  fi
  case "$gate_allowed" in
    *$'\n'"$gate_os-$gate_arch $gate_line"$'\n'*) ;;
    *) gate_fail "$gate_file: '$gate_line' is no value $gate_table lists for $gate_os-$gate_arch" ;;
  esac
  gate_seen+="$gate_pin "
  gate_add "$gate_pin" "${gate_line#*=}"
done < "$gate_file"
case "$gate_seen" in
  *" PATH "*) ;;
  *) gate_fail "$gate_file: it pins no PATH" ;;
esac
# The passed families as the step has them: where the job's files are, who it runs for, and what the
# step maps for its line; read by name, so that a value is one value whatever it holds. This script
# sets no name of a passed family, so each is one the step was given.
for gate_name in "${!GITHUB_@}" "${!RUNNER_@}" "${!GATE_IN_@}"; do
  gate_add "$gate_name" "${!gate_name}"
done
# What a Windows program needs and no POSIX one reads (SHELL_SETS in lib/tool-env.mjs, each with its
# reason): constants, never what the step was given. No shell can set the name `ProgramFiles(x86)`, so
# /usr/bin/env does (HOP_SETS), and execs in turn.
gate_hop=()
case "$gate_os" in
  Linux) ;;
  Windows)
    gate_add SYSTEMDRIVE C:
    gate_add TEMP 'C:\Users\runneradmin\AppData\Local\Temp'
    gate_add TMP 'C:\Users\runneradmin\AppData\Local\Temp'
    gate_add COMSPEC 'C:\Windows\System32\cmd.exe'
    gate_add PATHEXT '.COM;.EXE;.BAT;.CMD'
    gate_add PSMODULEANALYSISCACHEPATH 'C:\PSModuleAnalysisCachePath\ModuleAnalysisCache'
    gate_add NODEFAULTCURRENTDIRECTORYINEXEPATH 1
    gate_add MSYSTEM UCRT64
    gate_hop=(/usr/bin/env 'ProgramFiles(x86)=C:\Program Files (x86)')
    ;;
  *) gate_fail "no values for the runner's OS '$gate_os'" ;;
esac
# node's flag under which Function and eval throw (SHELL_SETS in lib/tool-env.mjs, which says what
# it leaves open).
gate_add NODE_OPTIONS --disallow-code-generation-from-strings
exec -c "${gate_hop[@]}" /usr/bin/bash --noprofile --norc -p .github/scripts/gate-stage.sh "$gate_script" 3<<< "$gate_count"$'\n'"$gate_text"
