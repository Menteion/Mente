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
# review only. `-p` keeps this shell from reading BASH_ENV, imported functions and the option
# variables.
#
# What the runner hands a step may not change between a job's lines. The job's first line, gate-env.mjs,
# writes what it was given, name by name with its value, to a file of $RUNNER_TEMP, once; each later
# line is given the same, or this script fails the step before its line runs, naming the names and no
# value. So a line that writes to $GITHUB_ENV or $GITHUB_PATH, the change's code on Windows among them,
# fails the next step. Two kinds of names are left out, each by its whole name: the value, not the
# presence, of the names the runner gives each step anew (STEP_VARIES in lib/tool-env.mjs); and what a
# step maps for its own line, which .github/tool-env/step-env.txt declares for the job and that very
# line. The step's own value wins there over one written to $GITHUB_ENV, and GITHUB_TOKEN or a name of
# GATE_IN_ that is declared for another line, or for none, is refused. It holds a careless write, not an
# attack: outside the sandbox the change's code can write that file as it can the record of the tools.
# In the sandbox it can neither read nor write it, which the sandbox's check proves. No line follows a
# job's last, so nothing says what that line wrote. A job's upload, its last step where it has one, is an
# action, which this shell does not start: it takes what the last line wrote uncompared, which can
# change the artifact and none of the job's checks.
#
# Three kinds of writes pass unseen, and none changes what a line runs with. One that gives a name the
# value it already has. One to a name of STEP_VARIES, over which the runner sets the step's own value. And
# on Windows one to a name bash sets itself as it starts: msys makes /proc/self/environ of what bash
# exports, not of what the process was given, so bash's own value, or none, stands there in place of the
# one written. Those are BASHPID, BASH_ARGV0, BASH_COMMAND, BASH_MONOSECONDS, BASH_SUBSHELL,
# BASH_VERSINFO, COMP_WORDBREAKS, HISTCMD, OLDPWD, PPID, PWD, RANDOM, SHLVL and SRANDOM (each name
# that stands in Git's bash 5.3 was tried); the declared line is given none of them as written, since
# its environment is built from the list above.
#
# The dynamic loader's variables still reach this shell, and code they load runs before the first
# line here. Outside a declared line the workflow's text has no place to set one (B-4;
# policy/required-checks.test.mjs plants each): of the keys the rule allows, only a run step's
# `env:` sets a variable, and it maps only what step-env.txt declares for its line, names of the
# passed families. One that an earlier declared line or a listed action writes to $GITHUB_ENV, which the
# runner hands this shell in the next step, acts before the comparison above could see it, and is held
# by review only. The change's code cannot write that file from inside the sandbox, which its check
# proves in each job that has it (github-env and github-path); outside the sandbox the policy refuses
# each line after that code that AFTER_CHANGE_CODE does not name with a reason.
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

# The environment this shell was started with, before anything here changes it: bash's own list of its
# variables leaves out each name it cannot set, an imported function's among them. Whole on Linux; on
# Windows without what was written to the names bash sets itself, as the header says.
mapfile -d '' -t gate_raw < /proc/self/environ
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
[ -f "$gate_script" ] || gate_fail "the step's script is no file"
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
gate_maps=$gate_dir/step-env.txt
[ -f "$gate_maps" ] || gate_fail "no table of what a step maps $gate_maps"
# read drops a NUL byte without a word; reading up to one succeeds only where the file holds one.
# The step's script is read last, and is its line: the runner ends it as the platform ends a line.
for gate_text in "$gate_file" "$gate_table" "$gate_maps" "$gate_script"; do
  if IFS= read -r -d '' gate_line < "$gate_text"; then
    gate_fail "$gate_text: it holds a NUL byte"
  fi
done
gate_step=${gate_line%$'\n'}
gate_step=${gate_step%$'\r'}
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
    PATH | HOME | CARGO_HOME | RUSTUP_HOME | CI | RUSTFLAGS | CARGO_TERM_COLOR | CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS) ;;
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
# The names step-env.txt declares for this very line of the job: below a line of a job and its step's
# line, each name the step maps, with its value.
unset gate_mapped gate_names gate_was
declare -A gate_mapped=() gate_names=() gate_was=()
gate_here=
while IFS= read -r gate_line || [ -n "$gate_line" ]; do
  case "$gate_line" in "" | "# "*) continue ;; esac
  if [[ "$gate_line" =~ ^[a-z0-9-]+\.yml#[a-z0-9-]+:\ . ]]; then
    gate_here=other
    if [ "$gate_line" = "$gate_workflow.yml#$gate_job: $gate_step" ]; then gate_here=this; fi
  elif [ -n "$gate_here" ] && [[ "$gate_line" =~ ^[A-Z][A-Z0-9_]*= ]]; then
    if [ "$gate_here" = this ]; then gate_mapped["k:${gate_line%%=*}"]=mapped; fi
  else
    gate_fail "$gate_maps: the line '$gate_line' is neither a job's line nor a name mapped for one"
  fi
done < "$gate_maps"
# What this step was given, as the header says: `gate_given`, each NAME=value to hold, and its names.
gate_given=()
gate_bad=
for gate_line in "${gate_raw[@]}"; do
  [[ "$gate_line" =~ ^[^=]+= ]] || gate_fail "the step was given an entry that is no NAME=value"
  gate_name=${gate_line%%=*}
  printf -v gate_word '%q' "$gate_name"
  [ -z "${gate_names["k:$gate_name"]+x}" ] || gate_fail "the step was given $gate_word twice"
  gate_names["k:$gate_name"]=held
  case "$gate_name" in
    # Exactly STEP_VARIES of lib/tool-env.mjs: the name is held, its value is not.
    GITHUB_ACTION | GITHUB_OUTPUT | GITHUB_PATH | GITHUB_ARTIFACTS_LIST | GITHUB_ARTIFACTS | GITHUB_STATE | GITHUB_ENV | GITHUB_STEP_SUMMARY) gate_line=$gate_name= ;;
    GITHUB_TOKEN | GATE_IN_*)
      [ -n "${gate_mapped["k:$gate_name"]+x}" ] || gate_bad+=" $gate_word"
      continue
      ;;
  esac
  gate_given+=("$gate_line")
done
[ -z "$gate_bad" ] || gate_fail "the step was given what $gate_maps does not declare for its line:$gate_bad; an earlier step wrote to \$GITHUB_ENV"
# An environment that could not be read has no RUNNER_TEMP in it either, whatever this shell has.
[ -n "${gate_names["k:RUNNER_TEMP"]+x}" ] && [ -n "${RUNNER_TEMP:-}" ] || gate_fail "the step was given no RUNNER_TEMP"
gate_first=$RUNNER_TEMP/gate-given
if [ "$gate_step" = "node .github/scripts/gate-env.mjs" ]; then
  # Written once, for its owner alone: noclobber makes the file anew or fails, but for a file of
  # another kind, which the test before it refuses. The umask stays for this one line, whose script
  # writes nothing.
  if [ -e "$gate_first" ] || [ -L "$gate_first" ]; then gate_fail "$gate_first is there before the job's first line, which alone writes it, once"; fi
  umask 077
  set -C
  printf '%s\0' "${gate_given[@]}" > "$gate_first" || gate_fail "$gate_first could not be written"
else
  [ -f "$gate_first" ] || gate_fail "no $gate_first of what the job's first line was given"
  mapfile -d '' -t gate_raw < "$gate_first"
  for gate_line in "${gate_raw[@]}"; do
    gate_name=${gate_line%%=*}
    gate_was["k:$gate_name"]=$gate_line
    printf -v gate_word '%q' "$gate_name"
    [ -n "${gate_names["k:$gate_name"]+x}" ] || gate_bad+=" removed $gate_word"
  done
  for gate_line in "${gate_given[@]}"; do
    gate_name=${gate_line%%=*}
    printf -v gate_word '%q' "$gate_name"
    if [ -z "${gate_was["k:$gate_name"]+x}" ]; then
      gate_bad+=" added $gate_word"
    elif [ "${gate_was["k:$gate_name"]}" != "$gate_line" ]; then
      gate_bad+=" changed $gate_word"
    fi
  done
  [ -z "$gate_bad" ] || gate_fail "the step was not given what the job's first line was:$gate_bad; an earlier step wrote to \$GITHUB_ENV or \$GITHUB_PATH"
fi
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
