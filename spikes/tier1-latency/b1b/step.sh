# shellcheck shell=bash
# Throwaway, never for main: page B1b's gate shell, sourced by the shell the runner started, so that
# every hop is an exec of the runner's own child. It runs the line named $1 of lines.txt.
PATH=/usr/bin:/bin
LC_ALL=C
set -euo pipefail
unset TMPDIR
trial_begin=$EPOCHREALTIME
trial_id=$1
trial_dir=spikes/tier1-latency/b1b
trial_line=
while IFS= read -r trial_row; do
  if [ "${trial_row%% *}" = "$trial_id" ]; then trial_line=${trial_row#* }; fi
done < "$trial_dir/lines.txt"
[ -n "$trial_line" ] || { echo "::error::no line $trial_id"; exit 1; }
trial_script=$RUNNER_TEMP/b1b-line.sh
printf '%s\n' "$trial_line" > "$trial_script"
printf 'line %s: %s\n' "$trial_id" "$trial_line"
# V5: what the runner gave this step, against what it gave the job's first line. Names alone are printed.
trial_file_env=${GITHUB_ENV##*[/\\]}
trial_file_path=${GITHUB_PATH##*[/\\]}
printf 'files %s %s\n' "$trial_file_env" "$trial_file_path"
if [ -s "$GITHUB_ENV" ] || [ -s "$GITHUB_PATH" ]; then echo "files NOT EMPTY at the start"; fi
declare -A trial_now=() trial_base=()
while IFS= read -r -d '' trial_entry; do
  trial_now["k:${trial_entry%%=*}"]=${trial_entry#*=}
done < /proc/self/environ
trial_record=$RUNNER_TEMP/b1b-given
if [ ! -f "$trial_record" ]; then
  while IFS= read -r -d '' trial_entry; do printf '%s\0' "$trial_entry"; done < /proc/self/environ > "$trial_record"
  printf 'baseline of %s names:' "${#trial_now[@]}"
  printf ' %s' "${!trial_now[@]}"
  printf '\n'
else
  while IFS= read -r -d '' trial_entry; do
    trial_base["k:${trial_entry%%=*}"]=${trial_entry#*=}
  done < "$trial_record"
  for trial_name in "${!trial_now[@]}"; do
    if [ -z "${trial_base["$trial_name"]+x}" ]; then echo "diff ADDED $trial_name"
    elif [ "${trial_base["$trial_name"]}" != "${trial_now["$trial_name"]}" ]; then echo "diff CHANGED $trial_name"; fi
  done
  for trial_name in "${!trial_base[@]}"; do
    if [ -z "${trial_now["$trial_name"]+x}" ]; then echo "diff REMOVED $trial_name"; fi
  done
fi
trial_count=0
trial_text=
trial_env=()
trial_add() {
  trial_count=$((trial_count + 1))
  trial_text+="$1 ${#2}"$'\n'"$2"
}
case "$RUNNER_OS-$RUNNER_ARCH" in
  Linux-X64)
    trial_add PATH /opt/hostedtoolcache/node/24.22.1/x64/bin:/home/runner/.cargo/bin:/usr/local/bin:/usr/bin:/bin
    trial_add HOME /home/runner
    ;;
  Linux-ARM64)
    trial_add PATH /opt/hostedtoolcache/node/24.22.1/arm64/bin:/home/runner/.cargo/bin:/usr/local/bin:/usr/bin:/bin
    trial_add HOME /home/runner
    ;;
  Windows-X64)
    trial_add PATH "/c/hostedtoolcache/windows/node/24.22.1/x64:/c/Users/runneradmin/.cargo/bin:/ucrt64/bin:/usr/bin:/c/Program Files/PowerShell/7:/c/Windows/System32:/c/Windows"
    trial_add HOME /c/Users/runneradmin
    trial_add SYSTEMDRIVE C:
    if [ "$TRIAL_TEMP" != notemp ]; then
      trial_add TEMP 'C:\Users\runneradmin\AppData\Local\Temp'
      trial_add TMP 'C:\Users\runneradmin\AppData\Local\Temp'
    fi
    trial_add COMSPEC 'C:\Windows\System32\cmd.exe'
    trial_add PATHEXT '.COM;.EXE;.BAT;.CMD'
    trial_add PSMODULEANALYSISCACHEPATH 'C:\PSModuleAnalysisCachePath\ModuleAnalysisCache'
    trial_add NODEFAULTCURRENTDIRECTORYINEXEPATH 1
    trial_add MSYSTEM UCRT64
    # A name bash cannot set, so env sets it: a constant, never a value of the step's.
    trial_env=(/usr/bin/env 'ProgramFiles(x86)=C:\Program Files (x86)')
    ;;
  *) echo "::error::no values for $RUNNER_OS-$RUNNER_ARCH"; exit 1 ;;
esac
trial_add CI true
trial_add CARGO_TERM_COLOR always
if [ "$TRIAL_KIND" = rust ]; then trial_add RUSTFLAGS "-D warnings"; fi
for trial_name in "${!GITHUB_@}" "${!RUNNER_@}" "${!GATE_IN_@}"; do trial_add "$trial_name" "${!trial_name}"; done
trial_add NODE_OPTIONS --disallow-code-generation-from-strings
trial_end=$EPOCHREALTIME
printf 'gate shell: %s microseconds before the stage\n' "$((${trial_end//[!0-9]/} - ${trial_begin//[!0-9]/}))"
exec -c "${trial_env[@]}" /usr/bin/bash --noprofile --norc -p .github/scripts/gate-stage.sh "$trial_script" 3<<< "$trial_count"$'\n'"$trial_text"
