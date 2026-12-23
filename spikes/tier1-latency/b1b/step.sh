# shellcheck shell=bash
# Throwaway, never for main: hands the line numbered $1 of the job TRIAL_KIND to gate-shell.sh, as the
# runner would for that job. It is sourced by the shell the runner started, and every hop is an exec.
trial_line=
while read -r trial_id trial_os trial_text; do
  if [ "$trial_id" = "$TRIAL_KIND-$1" ] && { [ "$trial_os" = all ] || [ "$trial_os" = "$TRIAL_OS" ]; }; then trial_line=$trial_text; fi
done < spikes/tier1-latency/b1b/lines.txt
if [ -z "$trial_line" ]; then
  echo "TRIAL no line $1 here"
  exit 0
fi
printf 'TRIAL %s: %s\n' "$1" "$trial_line"
if [ -n "${GATE_IN_RUNNER:-}" ]; then printf 'TRIAL GATE_IN_RUNNER=%s\n' "$GATE_IN_RUNNER"; fi
printf '%s\n' "$trial_line" > "$RUNNER_TEMP/trial-line.sh"
trial_file=ci
if [ "$TRIAL_KIND" = commits ]; then trial_file=commits; fi
GITHUB_WORKFLOW_REF=${GITHUB_WORKFLOW_REF/spike-tier1.yml/"$trial_file.yml"}
GITHUB_JOB=$TRIAL_KIND
if [ "$RUNNER_OS" = Windows ]; then
  exec '/c/PROGRA~1/Git/bin/bash.exe' --noprofile --norc -p .github/scripts/gate-shell.sh "$RUNNER_TEMP/trial-line.sh"
fi
exec /usr/bin/bash --noprofile --norc -p .github/scripts/gate-shell.sh "$RUNNER_TEMP/trial-line.sh"
