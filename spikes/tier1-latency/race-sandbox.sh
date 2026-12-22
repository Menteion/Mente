#!/usr/bin/env bash
# Throwaway, never for main: the sandbox's own root half in a loop, after lock-sudo.sh. Its command
# ends at a set moment, and SIGTERM goes to its sudo, which relays it, about as the namespace's
# process ends: the offset moves later after a round the signal stopped and earlier after one it
# did not, so that it stays about the moment the two meet. A round whose sudo is still there after
# twenty seconds is lost.
#
#   STORM=<signals a round, 1 by default, 0.4 ms apart> bash race-sandbox.sh <rounds>
set -euo pipefail
begin=$SECONDS
export END='my $t = shift; select(undef, undef, undef, $t - time - 0.003) if $t - time > 0.003; 1 while time < $t'
export SEND='my ($t, $pid) = @ARGV; select(undef, undef, undef, $t - time - 0.003) if $t - time > 0.003; 1 while time < $t; my $n = $ENV{STORM} || 1; while ($n-- > 0 && kill 15, $pid) { select(undef, undef, undef, 0.0004) if $n }'
off=3000
early=0
late=0
other=""
for i in $(seq "$1"); do
  d="$RUNNER_TEMP/runs/race.$i"
  mkdir -- "$d"
  t="$(/usr/bin/perl -MTime::HiRes=time -e 'printf "%.6f", time + 0.7')"
  at="$(/usr/bin/perl -e 'printf "%.6f", $ARGV[0] + ($ARGV[1] + $ARGV[2]) / 1e6' "$t" "$off" "$((RANDOM % 601 - 300))")"
  /usr/bin/setsid /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$d" /usr/bin/perl -MTime::HiRes=time -e "$END" "$t" < /dev/null > "$RUNNER_TEMP/race.out" 2>&1 &
  pid=$!
  /usr/bin/perl -MTime::HiRes=time -e "$SEND" "$at" "$pid"
  for _ in $(seq 200); do [ -e "/proc/$pid" ] || break; sleep 0.1; done
  if [ -e "/proc/$pid" ]; then
    echo "round $i of $1, after $((SECONDS - begin)) s, offset $off us: LOST"
    for _ in 1 2; do
      ps -eo pid,ppid,stat,time,wchan:32,args | grep -E 'PPID|mente-sandbox|unshare' | grep -v grep | cut -c1-200
      sleep 1
    done
    exit 1
  fi
  status=0
  wait "$pid" || status=$?
  case "$status" in
    0) late=$((late + 1)); off=$((off - 100)) ;;
    137) early=$((early + 1)); off=$((off + 100)) ;;
    *) other+=" $status"; echo "round $i: status $status: $(cat "$RUNNER_TEMP/race.out")"; off=$((off + 100)) ;;
  esac
  [ -z "$(find "$d" ! -user "$(id -u)")" ] || { echo "round $i: $d was not given back"; exit 1; }
  rm -rf -- "$d"
  if [ $((i % 100)) = 0 ]; then echo "$i rounds clean, $((SECONDS - begin)) s: $early stopped, $late ended first, offset $off us, other:$other"; fi
done
echo "no failure in $1 rounds: $early stopped, $late ended first, other:$other"
