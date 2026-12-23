#!/usr/bin/env bash
# Throwaway, never for main: whether two controls of benchmark/harness/harness.test.ts can be made to
# break in every round, by a signal placed where bash 5.2 breaks and not sent at some time.
#
#   bash controls.sh <rounds>
set -uo pipefail
rounds="$1"
cd benchmark/harness || exit 2
work="$(mktemp -d)"
cut_of() { sed -n "/^$2() {\$/,/^}\$/p" "$1"; }
lives="$(cut_of mounts.sh mente_child_lives)"
running="$(grep -x 'running() { mente_child_lives "$ns"; }' sandbox-root.sh)"
give="$(cut_of sandbox-root.sh give_back)"
ignores="  trap '' TERM INT HUP ALRM USR1 USR2 PIPE"
pipe="  trap '' PIPE"
control="${give/"$ignores"/"$pipe"}"
[ -n "$lives" ] && [ -n "$running" ] && [ -n "$give" ] && [ "$control" != "$give" ] || { echo "a text was not found" >&2; exit 2; }
seq_word='$(seq 100)'
[[ "$give" == *"$seq_word"* ]] || { echo "no seq" >&2; exit 2; }

tally() { sort | uniq -c | sort -rn | head -n 8 | sed "s/^/  /"; }

give_round() { # <text of give_back> <calls>
  local out err
  out="$(PATH=/usr/bin:/bin timeout -k 1 20 /usr/bin/bash --noprofile --norc -c "$lives
$running
$(cut_of sandbox-root.sh stop)
$1
ns=\"\"
stopped=false
run_uid=1 uid=2 workdir=/none given_back=0
pgrep() { return 1; }
chown() { given_back=\$((given_back + 1)); }
exit() { :; }
for ((i = 0; i < $2; i++)); do
  trap stop TERM INT HUP ALRM USR1 USR2
  give_back
done
echo \"given back \$given_back of $2, stopped \$stopped\"" 2> "$work/err")"
  err="$(head -n 1 "$work/err" | sed 's/.*line [0-9]*: //' | cut -c1-90)"
  echo "${out:-nothing printed} | $err"
}
place() { printf '%s' "${1/"$seq_word"/"$2$seq_word"}"; }
echo "== bash: $(/usr/bin/bash --version | head -n 1), $(uname -mr), $(nproc) CPUs"
kick='$(kill -TERM "$$")'
for calls in 1 100; do
  for word in "$kick" ''; do
    echo "== give_back, $calls calls, placed: ${word:-none}"
    echo " control"; for ((r = 0; r < rounds; r++)); do give_round "$(place "$control" "$word")" "$calls"; done | tally
    echo " real"; for ((r = 0; r < rounds; r++)); do give_round "$(place "$give" "$word")" "$calls"; done | tally
  done
done
echo "== give_back, 1 call, the signal from inside seq itself (the brief's idea)"
inside="${control/"$seq_word"/'$(kill -TERM "$$"; seq 100)'}"
for ((r = 0; r < rounds; r++)); do give_round "$inside" 1; done | tally

# The twin: waitpid as the kernel gives it back with a signal pending. The blocking call lets the
# child end, takes its exit, and raises SIGTERM before it returns, once.
cat > "$work/shim.c" << 'EOF'
#define _GNU_SOURCE
#include <dlfcn.h>
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>
pid_t waitpid(pid_t pid, int *status, int options) {
  static pid_t (*real)(pid_t, int *, int);
  static int done;
  if (!real) real = (pid_t (*)(pid_t, int *, int))dlsym(RTLD_NEXT, "waitpid");
  if (done || (options & WNOHANG)) return real(pid, status, options);
  done = 1;
  if (write(9, "x", 1) != 1) _exit(97);
  pid_t got = real(pid, status, options);
  if (got > 0) raise(SIGTERM);
  return got;
}
EOF
cc -shared -fPIC -O1 -o "$work/shim.so" "$work/shim.c" -ldl || exit 2
mkfifo "$work/fifo"
table='running() {
  local live
  live="$(jobs -rp)"
  [[ $'"'\\n'"'"$live"$'"'\\n'"' == *$'"'\\n'"'"$ns"$'"'\\n'"'* ]]
}'
wait_round() { # <running> <half> <shim or empty>
  local out
  out="$(PATH=/usr/bin:/bin timeout -k 1 20 /usr/bin/env ${3:+LD_PRELOAD="$3"} /usr/bin/bash --noprofile --norc -c "$1
$(cut_of "$2" stop)"'
stopped=false
ns=""
exec 9<> "$1"
trap stop TERM
/usr/bin/env -u LD_PRELOAD /usr/bin/head -c 1 <&9 > /dev/null 2>&1 &
ns=$!
[ -n "$2" ] || printf x >&9
n=0
over=false
while :; do
  wait -- "$ns"
  status=$?
  running || break
  n=$((n + 1))
  if [ "$n" -ge 200 ]; then over=true; break; fi
done
if $over && [ ! -e "/proc/$ns" ]; then echo "lost, stopped $stopped"
elif $over; then echo "stuck, stopped $stopped"
else echo "ended, stopped $stopped, status $status"
fi' twin "$work/fifo" "$3" 2> "$work/err")"
  echo "${out:-nothing printed} | $(head -n 1 "$work/err" | cut -c1-90)"
}
twin() {
  local half shim r
  for half in step-root.sh sandbox-root.sh; do
    for shim in "$work/shim.so" ""; do
      echo "== wait loop, $half, shim: ${shim:-none}"
      echo " control (the job table)"; for ((r = 0; r < rounds; r++)); do wait_round "$table" "$half" "$shim"; done | tally
      echo " real (the kernel)"; for ((r = 0; r < rounds; r++)); do wait_round "$lives
$running" "$half" "$shim"; done | tally
    done
  done
}
twin
echo "== all again beside two busy loops for each CPU"
hogs=()
for ((c = 0; c < 2 * $(nproc); c++)); do perl -e 'alarm 900; 1 while 1' > /dev/null 2>&1 & hogs+=($!); done
echo " control, placed"; for ((r = 0; r < rounds; r++)); do give_round "$(place "$control" "$kick")" 1; done | tally
echo " real, placed"; for ((r = 0; r < rounds; r++)); do give_round "$(place "$give" "$kick")" 1; done | tally
twin
kill "${hogs[@]}"
