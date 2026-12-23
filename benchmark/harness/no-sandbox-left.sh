#!/bin/bash
# Fails when any process of the benchmark's sandbox is still running: one in a PID namespace inside
# the runner's own, as each sandboxed command runs, the sandbox's root half itself
# (benchmark/harness/sandbox-root.sh, installed as /usr/local/sbin/mente-sandbox), or a step's root
# half (benchmark/harness/step-root.sh, installed as /usr/local/sbin/mente-step), which after a
# timeout or a cancellation outlives the step's shell while it ends the step's namespace and gives
# its grants back (the Fable final pass of PR 260, F2). A job that holds
# a secret runs it after its harness's run and before it removes the held-out set or copies
# anything to upload, so that no agent program is left alive to write, or to make a link, after
# the run (the first review of PR 257: a program outlived its time limit, and the step after it).
#
#   no-sandbox-left.sh [proc [seconds]]
#
# It waits for them, up to [seconds], 270 by default: the root half ends every namespace itself at
# LIMIT, 240 seconds, so after a step's timeout, a cancellation or a crash of the harness the
# programs it left end within that, and the run's records are still uploaded (the Fable pass on PR
# 257, its finding 2). Past [seconds] it fails, as it does on a table it cannot read.
#
# It reads each process's status and command line under /proc, or under [proc] for its tests: a
# process whose status lists more than one PID on its NSpid line lies in a nested PID namespace,
# which on a runner only the sandbox makes, once lock-sudo.sh has stopped every container service.
# It prints counts alone, never a command line, which could name what an agent wrote.
set -euo pipefail
proc="${1:-/proc}"
wait_for="${2:-270}"
case "$wait_for" in
  "" | *[!0-9]*)
    echo "usage: no-sandbox-left.sh [proc [seconds]]" >&2
    exit 2
    ;;
esac
# A table this cannot read whole shows nothing: under hidepid, another user's processes are not
# listed at all, and a sandboxed one would pass unseen. The init process, root's, must be readable,
# or this fails (the verification of PR 257).
init_ok=false
{ while read -r key _; do
  if [ "$key" = "NSpid:" ]; then init_ok=true; fi
done < "$proc/1/status"; } 2> /dev/null || true
if ! $init_ok; then
  echo "the process table cannot be read whole: the init process's status is not readable"
  exit 1
fi
scan() {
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
    case "$cmd" in *"/usr/local/sbin/mente-sandbox "* | *"/usr/local/sbin/mente-step "*) roots=$((roots + 1)) ;; esac
  done
}
# The hundredths of a second since the runner booted, of a clock nothing sets, and not bash's SECONDS:
# that counts the wall clock's whole seconds, so that a wait begun late in one ended up to a second
# early (docs/escapes/wait-counted-in-whole-seconds.md). The wait is over only once more than
# [seconds] have passed, so it is never shorter than its caller asked for.
clock() {
  read -r now _ < /proc/uptime
  now="${now/./}"
}
clock
deadline=$((10#$now + 10#$wait_for * 100))
scan
while [ "$nested" != 0 ] || [ "$roots" != 0 ]; do
  clock
  if [ "$((10#$now))" -gt "$deadline" ]; then break; fi
  sleep 1
  scan
done
echo "processes left in a sandbox's namespace: $nested; root halves of the sandbox or a step still running: $roots"
[ "$nested" = 0 ] && [ "$roots" = 0 ]
