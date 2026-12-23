# shellcheck shell=bash
# Throwaway, never for main: runs the line named $1 of lines.txt under the real gate-shell.sh, as if
# it were a step of ci.yml#rust, whose pinned files it takes. Every hop is an exec.
trial_line=
while IFS= read -r trial_row; do
  if [ "${trial_row%% *}" = "$1" ]; then trial_line=${trial_row#* }; fi
done < spikes/tier1-latency/b2/lines.txt
[ -n "$trial_line" ] || { echo "::error::no line $1"; exit 1; }
printf '%s\n' "$trial_line" > "$RUNNER_TEMP/b2-line.sh"
printf 'line %s: %s\n' "$1" "${trial_line//::/: :}"
export GITHUB_WORKFLOW_REF=Menteion/Mente/.github/workflows/ci.yml@trial GITHUB_JOB=rust
exec /usr/bin/bash --noprofile --norc -p .github/scripts/gate-shell.sh "$RUNNER_TEMP/b2-line.sh"
