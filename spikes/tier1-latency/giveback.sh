#!/usr/bin/env bash
# Throwaway, never for main: race-sandbox.sh with a trace of the root half, going on after a
# failure and showing it whole.
#
#   bash giveback.sh <rounds>
set -euo pipefail
begin=$SECONDS
export END='my $t = shift; select(undef, undef, undef, $t - time - 0.003) if $t - time > 0.003; 1 while time < $t'
export SEND='my ($t, $pid) = @ARGV; select(undef, undef, undef, $t - time - 0.003) if $t - time > 0.003; 1 while time < $t; printf STDERR "sent %.6f, kill gave %d\n", time, kill 15, $pid'
off=3000
early=0
late=0
other=""
bad=0
show() {
  echo "::group::round $i of $1: $2, offset $off us, t $t, at $at"
  cat "$RUNNER_TEMP/send.err" "$RUNNER_TEMP/race.out"
  ls -lan -- "$d"
  ps -eo pid,ppid,pgid,sid,stat,time,args | grep -E 'PPID|mente-sandbox|unshare|perl' | grep -v grep | cut -c1-220 || true
  f="/var/tmp/trace.race.$i"
  echo "$f"
  tail -n 90 "$f" | cut -c1-260
  sleep 2
  echo "two seconds later"
  ls -lan -- "$d"
  tail -n 12 "$f" | cut -c1-260
  echo "::endgroup::"
}
for i in $(seq "$1"); do
  d="$RUNNER_TEMP/runs/race.$i"
  mkdir -- "$d"
  t="$(/usr/bin/perl -MTime::HiRes=time -e 'printf "%.6f", time + 0.7')"
  at="$(/usr/bin/perl -e 'printf "%.6f", $ARGV[0] + ($ARGV[1] + $ARGV[2]) / 1e6' "$t" "$off" "$((RANDOM % 601 - 300))")"
  /usr/bin/setsid /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$d" /usr/bin/perl -MTime::HiRes=time -e "$END" "$t" < /dev/null > "$RUNNER_TEMP/race.out" 2>&1 &
  pid=$!
  /usr/bin/perl -MTime::HiRes=time -e "$SEND" "$at" "$pid" 2> "$RUNNER_TEMP/send.err"
  for _ in $(seq 200); do [ -e "/proc/$pid" ] || break; sleep 0.1; done
  if [ -e "/proc/$pid" ]; then
    show "$1" "LOST"
    bad=$((bad + 1))
    [ "$bad" -lt 4 ] || break
    continue
  fi
  status=0
  wait "$pid" || status=$?
  case "$status" in
    0) late=$((late + 1)); off=$((off - 100)) ;;
    137) early=$((early + 1)); off=$((off + 100)) ;;
    *) other+=" $status"; show "$1" "status $status"; off=$((off - 100)) ;;
  esac
  if [ -n "$(find "$d" ! -user "$(id -u)")" ]; then
    show "$1" "not given back, status $status"
    bad=$((bad + 1))
    [ "$bad" -lt 4 ] || break
    continue
  fi
  rm -rf -- "$d"
  sudo_trace="/var/tmp/trace.race.$i"
  [ -r "$sudo_trace" ] || { echo "no trace of round $i"; exit 1; }
  if [ $((i % 100)) = 0 ]; then echo "$i rounds, $bad bad, $((SECONDS - begin)) s: $early stopped, $late ended first, offset $off us, other:$other"; fi
done
echo "$i rounds, $bad bad: $early stopped, $late ended first, other:$other"
[ "$bad" = 0 ]
