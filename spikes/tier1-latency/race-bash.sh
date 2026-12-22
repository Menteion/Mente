#!/usr/bin/env bash
# Throwaway, never for main: whether bash loses a child's exit when a trapped SIGTERM comes as the
# child ends (13z of benchmark/harness/step-check.sh). Each round runs the wait loop of
# step-root.sh on a child; a process that is no child of the shell sends the shell SIGTERM and the
# child SIGKILL, a random time apart, from 400 us before to 400 us after. A round prints a word:
#   LOST    the loop came back 200 times, the child has no entry in /proc, and running() says it runs
#   stuck   the loop came back 200 times and the child has an entry
#   signal  the loop ended, the trap having run
#   quiet   the loop ended, no trap run
#   none    the round printed nothing (its time limit, or an error)
#
#   bash race-bash.sh <table|kernel> <mark|stop> <free|pinned|hog> <both|apart> <rounds>
#
# table: step-root.sh's own running(); kernel: one that reads /proc. mark: the trap sets a variable;
# stop: it is step-root.sh's own stop(). free: any CPU; pinned: all on one CPU; hog: the shell on a
# CPU of its own at idle priority beside a busy loop, so that it wakes late, with both there. apart:
# the child is killed 50 ms after the signal, the control, in which nothing can be lost.
set -euo pipefail
reader="$1" trap="$2" pace="$3" when="$4" rounds="$5"
part() { sed -n "/^$1() {\$/,/^}\$/p" benchmark/harness/step-root.sh; }
running="$(part running)"
stop="$(part stop)"
[ "$(grep -c 'jobs -rp' <<< "$running")" = 1 ] && [ "$(grep -c 'pkill -KILL -P' <<< "$stop")" = 1 ] || { echo "step-root.sh's running() or stop() was not found" >&2; exit 2; }
if [ "$reader" = kernel ]; then
  running='running() {
    local s=""
    local -a f=()
    [ -n "$ns" ] || return 1
    { read -r s < "/proc/$ns/stat"; } 2> /dev/null
    read -r -a f <<< "${s##*) }"
    [ "${f[1]:-}" = "$$" ]
  }'
fi
if [ "$trap" = mark ]; then stop='stop() { stopped=true; }'; fi
export SIGNALLER='use Time::HiRes qw(usleep clock_gettime CLOCK_MONOTONIC);
my ($shell, $child, $us, $pace) = @ARGV;
my $hog;
if ($pace eq "hog") { $hog = fork // die; if (!$hog) { exec "/usr/bin/taskset", "-c", "0", "/usr/bin/perl", "-e", "1 while 1" } }
usleep(30000);
sub spin { my $t = clock_gettime(CLOCK_MONOTONIC) + $_[0] / 1e6; 1 while clock_gettime(CLOCK_MONOTONIC) < $t }
if ($us >= 0) { kill 15, $shell; $us > 1000 ? usleep($us) : spin($us); kill 9, $child }
else { kill 9, $child; spin(-$us); kill 15, $shell }
if ($hog) { usleep(20000); kill 9, $hog; waitpid $hog, 0 }'
round="$running
$stop"'
stopped=false
ns=""
trap stop TERM
/usr/bin/sleep 60 &
ns=$!
off=()
if [ "$1" = hog ]; then
  /usr/bin/taskset -c -p 1 "$ns" > /dev/null
  off=(/usr/bin/taskset -c 1)
fi
( "${off[@]}" /usr/bin/perl -e "$SIGNALLER" "$$" "$ns" "$2" "$1" < /dev/null > /dev/null 2>&1 & )
if [ "$1" = hog ]; then /usr/bin/taskset -c -p 0 $$ > /dev/null; /usr/bin/chrt -i -p 0 $$ || exit 3; fi
n=0
over=false
while :; do
  wait "$ns"
  status=$?
  running || break
  n=$((n + 1))
  if [ "$n" -ge 200 ]; then over=true; break; fi
done
if $over && [ ! -e "/proc/$ns" ]; then
  echo "LOST $status"
  echo "$2" >> "$3"
elif $over; then echo "stuck $status"
elif $stopped; then echo "signal $status"
else echo "quiet $status"
fi'
if [ "$when" = trace ]; then
  for i in $(seq "$rounds"); do
    at="$(mktemp)"
    out="$(/usr/bin/timeout -k 1 20 /usr/bin/strace -r -o "$at.trace" -e trace=wait4,rt_sigreturn -e signal=TERM,CHLD /usr/bin/bash --noprofile --norc -c "$round" race "$pace" "$((RANDOM % 801 - 400))" "$at" 2> /dev/null || true)"
    if [[ "$out" = LOST* ]]; then
      echo "round $i: $out"
      grep -n -m 1 -B 4 -A 14 "SIGTERM" "$at.trace"
      echo "wait4 ending in ECHILD: $(grep -c ECHILD "$at.trace")"
      exit 0
    fi
  done
  echo "nothing lost under strace in $rounds rounds"
  exit 0
fi
pin=()
if [ "$pace" = pinned ]; then pin=(/usr/bin/taskset -c 0); fi
at="$(mktemp)"
for _ in $(seq "$rounds"); do
  if [ "$when" = apart ]; then us=50000; else us=$((RANDOM % 801 - 400)); fi
  out="$(/usr/bin/timeout -k 1 20 "${pin[@]}" /usr/bin/bash --noprofile --norc -c "$round" race "$pace" "$us" "$at" 2> /dev/null || true)"
  echo "${out:-none}"
done | sort | uniq -c | sed "s/^/$reader $trap $pace $when:/"
if [ -s "$at" ]; then echo "$reader $trap $pace $when: lost at us $(sort -n "$at" | head -n 60 | tr '\n' ' ')"; fi
rm -f "$at"
