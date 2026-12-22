# shellcheck shell=bash
# Throwaway, never for main: a gate shell of two stages, for the trial of page B1. The values go
# to the second stage through a file descriptor, never on a command line, and nothing forks.
PATH=/usr/bin:/bin
LC_ALL=C
set -euo pipefail
trial_script=$1
trial_text=
trial_env=()
add() { trial_text+="$1 ${#2}"$'\n'"$2"; }
case "$RUNNER_OS" in
  Linux)
    add PATH "/opt/hostedtoolcache/node/24.22.1/x64/bin:/home/runner/.cargo/bin:/usr/local/bin:/usr/bin:/bin"
    add HOME /home/runner
    ;;
  Windows)
    add PATH "/c/hostedtoolcache/windows/node/24.22.1/x64:/c/Users/runneradmin/.cargo/bin:/ucrt64/bin:/usr/bin:/c/Program Files/PowerShell/7:/c/Windows/System32:/c/Windows"
    add HOME /c/Users/runneradmin
    add SYSTEMDRIVE C:
    add TEMP 'C:\Users\runneradmin\AppData\Local\Temp'
    add TMP 'C:\Users\runneradmin\AppData\Local\Temp'
    add NODEFAULTCURRENTDIRECTORYINEXEPATH 1
    add COMSPEC 'C:\Windows\System32\cmd.exe'
    add PATHEXT '.COM;.EXE;.BAT;.CMD'
    add PSMODULEANALYSISCACHEPATH 'C:\PSModuleAnalysisCachePath\ModuleAnalysisCache'
    # A name bash cannot set, so env sets it: a constant, never a value of the step's.
    trial_env=('ProgramFiles(x86)=C:\Program Files (x86)')
    ;;
esac
add CI true
add RUSTFLAGS "-D warnings"
add CARGO_TERM_COLOR always
if [ "${TRIAL_KIND:-}" != noflag ]; then add NODE_OPTIONS --disallow-code-generation-from-strings; fi
for trial_name in "${!GITHUB_@}" "${!RUNNER_@}"; do add "$trial_name" "${!trial_name}"; done
exec -c /usr/bin/env "${trial_env[@]}" /usr/bin/bash --noprofile --norc -p "${TRIAL_STAGE:-spikes/tier1-latency}/gate-stage-trial.sh" "$trial_script" 3<<< "$trial_text"
