#!/usr/bin/env bash
# Throwaway, never for main: whether bash's `wait` loses a child's exit when a trapped SIGTERM comes
# as the child ends (13z of benchmark/harness/step-check.sh). Each round runs the wait loop of
# step-root.sh, with its own running() taken from the file, or with one that reads /proc, on a
# child that signals its parent and then ends. A round prints one word:
#   LOST    the loop came back a thousand times, the child has no entry in /proc, and running() still
#           says it runs
#   stuck   the loop came back a thousand times and the child has an entry
#   signal  the loop ended, the trap having run
#   quiet   the loop ended, no trap run
#   none    the round printed nothing (its time limit, or an error)
#
#   bash race-bash.sh <table|kernel> <idle|plain> <exit|late|silent> <rounds>
#
# table or kernel: which running(). idle: the parent on the child's CPU at idle priority, so that
# signal and exit are both there when it wakes; plain: neither. exit: the child ends right after
# its signal; late: 50 ms after it, so that nothing can be lost; silent: it sends none.
set -euo pipefail
reader="$1" pace="$2" child="$3" rounds="$4"
text="$(sed -n '/^running() {$/,/^}$/p' benchmark/harness/step-root.sh)"
[ "$(grep -c 'jobs -rp' <<< "$text")" = 1 ] || { echo "step-root.sh's running() was not found" >&2; exit 2; }
if [ "$reader" = kernel ]; then
  text='running() {
    local s=""
    local -a f=()
    [ -n "$ns" ] || return 1
    { read -r s < "/proc/$ns/stat"; } 2> /dev/null
    read -r -a f <<< "${s##*) }"
    [ "${f[1]:-}" = "$$" ]
  }'
fi
round="$text"'
hit=false
trap "hit=true" TERM
/usr/bin/perl -MPOSIX -e "select(undef, undef, undef, 0.05); kill 15, getppid if \$ARGV[0] ne q(silent); select(undef, undef, undef, 0.05) if \$ARGV[0] eq q(late); POSIX::_exit(7)" "$2" &
ns=$!
if [ "$1" = idle ]; then /usr/bin/chrt -i -p 0 $$ || exit 3; fi
n=0
over=false
while :; do
  wait "$ns"
  status=$?
  running || break
  n=$((n + 1))
  if [ "$n" -ge 1000 ]; then over=true; break; fi
done
if $over && [ ! -e "/proc/$ns" ]; then
  echo "LOST $status"
elif $over; then
  echo "stuck $status"
elif $hit; then
  echo "signal $status"
else
  echo "quiet $status"
fi'
pin=()
if [ "$pace" = idle ]; then pin=(/usr/bin/taskset -c 0); fi
for _ in $(seq "$rounds"); do
  out="$(/usr/bin/timeout -k 1 20 "${pin[@]}" /usr/bin/bash --noprofile --norc -c "$round" race "$pace" "$child" || true)"
  echo "${out:-none}"
done | sort | uniq -c | sed "s/^/$reader $pace $child:/"
