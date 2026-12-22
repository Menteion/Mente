#!/usr/bin/env bash
# Throwaway, never for main: the processes the two stages start and what stands on their command lines.
command -v strace || { echo "no strace here"; exit 0; }
printf 'echo "inner $$"\n' > "$RUNNER_TEMP/line.sh"
GITHUB_TRIAL_MARK=mark-in-the-value strace -f -s 300 -e trace=execve,clone,clone3,fork,vfork,pipe,pipe2,openat -o "$RUNNER_TEMP/trace.txt" /usr/bin/bash --noprofile --norc -p spikes/tier1-latency/gate-shell-trial.sh "$RUNNER_TEMP/line.sh"
grep -E 'execve|clone|fork|pipe|sh-thd' "$RUNNER_TEMP/trace.txt" | cut -c1-260
echo "the mark on a command line: $(grep execve "$RUNNER_TEMP/trace.txt" | grep -c mark-in-the-value || true)"
