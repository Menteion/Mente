#!/usr/bin/env bash
# Throwaway, never for main: 13z's kill of the whole group (benchmark/harness/step-check.sh) in a
# loop, after lock-sudo.sh, to the first round whose root half stays; then what that half does.
#
#   bash race-group.sh <pinned|free> <rounds>
set -euo pipefail
pin=()
if [ "$1" = pinned ]; then pin=(/usr/bin/taskset -c 0); fi
begin=$SECONDS
for i in $(seq "$2"); do
  r="$("${pin[@]}" /usr/bin/bash --noprofile --norc -p benchmark/harness/step-check.sh --orphan /usr/local/sbin/mente-step 2 started group 2> /dev/null || true)"
  if [ "$r" != "ended ended given no-ledger no-half" ]; then
    echo "$1: round $i of $2, after $((SECONDS - begin)) s: ${r:-nothing printed}"
    for _ in 1 2 3; do
      date +%T.%N
      ps -eo pid,ppid,pgid,sid,stat,time,cputimes,wchan:32,args | grep -E 'PPID|mente-step|unshare|--caller' | grep -v grep | cut -c1-220 || true
      for p in $(pgrep -f -- "--caller [0-9]+ --keep-sudo --write " || true); do
        echo "pid $p: utime stime $(cut -d' ' -f14,15 "/proc/$p/stat" 2> /dev/null || true), children: $(cat "/proc/$p/task/$p/children" 2> /dev/null || true)"
        grep -E '^(State|SigPnd|ShdPnd|SigBlk|SigCgt|voluntary|nonvoluntary)' "/proc/$p/status" 2> /dev/null | tr '\n' ' ' || true
        echo
      done
      sleep 1
    done
    exit 0
  fi
  if [ $((i % 50)) = 0 ]; then echo "$1: $i rounds clean, $((SECONDS - begin)) s"; fi
done
echo "$1: no failure in $2 rounds"
