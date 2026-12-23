# The time of a step whose line is `true`, under gate-shell.sh before the comparison and with it.
set -euo pipefail
export GITHUB_WORKFLOW_REF=${GITHUB_WORKFLOW_REF/spike-tier1.yml/ci.yml} GITHUB_JOB=rust
cp spikes/tier1-latency/b1b/before.txt "$RUNNER_TEMP/before.sh"
printf 'node .github/scripts/gate-env.mjs\n' > "$RUNNER_TEMP/first.sh"
printf 'true\n' > "$RUNNER_TEMP/true.sh"
gate() { /usr/bin/bash --noprofile --norc -p "$1" "$2"; }
gate .github/scripts/gate-shell.sh "$RUNNER_TEMP/first.sh" || echo "the first line itself fails here, with a shell between"
test -s "$RUNNER_TEMP/gate-given"
echo "TRIAL entries: $(tr -d -c '\0' < "$RUNNER_TEMP/gate-given" | wc -c), bytes: $(wc -c < "$RUNNER_TEMP/gate-given")"
for round in 1 2 3; do
  for script in "$RUNNER_TEMP/before.sh" .github/scripts/gate-shell.sh; do
    start=${EPOCHREALTIME/./}
    for ((k = 0; k < 50; k++)); do gate "$script" "$RUNNER_TEMP/true.sh"; done
    end=${EPOCHREALTIME/./}
    echo "TRIAL round $round ${script##*/}: $(((end - start) / 50)) us a step"
  done
done
