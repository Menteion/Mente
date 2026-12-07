#!/bin/bash
# Fails when any process of the benchmark's sandbox is still running: one in a PID namespace inside
# the runner's own, as each sandboxed command runs, or the sandbox's root half itself
# (benchmark/harness/sandbox-root.sh, installed as /usr/local/sbin/mente-sandbox). A job that holds
# a secret runs it after its harness's run and before it removes the held-out set or copies
# anything to upload, so that no agent program is left alive to write, or to make a link, after
# the run (the first review of PR 257: a program outlived its time limit, and the step after it).
#
#   no-sandbox-left.sh [proc]
#
# It reads each process's status and command line under /proc, or under [proc] for its tests: a
# process whose status lists more than one PID on its NSpid line lies in a nested PID namespace,
# which on a runner only the sandbox makes, once lock-sudo.sh has stopped every container service.
# It prints counts alone, never a command line, which could name what an agent wrote.
set -euo pipefail
proc="${1:-/proc}"
nested=0
roots=0
for d in "$proc"/[0-9]*; do
  # A process that ends while this runs is gone, and is no process left: its files cannot be read.
  ids=""
  { while read -r key rest; do
    if [ "$key" = "NSpid:" ]; then ids="$rest"; fi
  done < "$d/status"; } 2> /dev/null || continue
  read -r -a pids <<< "$ids"
  if [ "${#pids[@]}" -gt 1 ]; then nested=$((nested + 1)); fi
  cmd="$(tr '\0' ' ' < "$d/cmdline" 2> /dev/null)" || continue
  case "$cmd" in *"/usr/local/sbin/mente-sandbox "*) roots=$((roots + 1)) ;; esac
done
echo "processes left in a sandbox's namespace: $nested; sandbox root halves still running: $roots"
[ "$nested" = 0 ] && [ "$roots" = 0 ]
