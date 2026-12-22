#!/usr/bin/env bash
# Throwaway, never for main: which expansions of bash a trapped signal breaks. Each round starts a
# script that expands one form some hundred times while SIGTERMs come in, trapped by a function that
# only sets a variable, and then says that it ran whole. A round that does not say so is broken.
#
#   bash comsub.sh <rounds>
set -uo pipefail
bash --version | head -n 1
dir="$(mktemp -d)"
read -r -d '' SEND <<'EOF'
use Time::HiRes qw(usleep); my $pid = shift; my $n = 0;
while (kill 15, $pid) { $n++; usleep(100 + int(rand(400))); last if $n > 20000 }
EOF
declare -A form=(
  [none]='[ "$i" != x ]; y="${i#a}"'
  [comsub]='x="$(:)"'
  [comsub-program]='x="$(/usr/bin/true)"'
  [comsub-for]='for w in $(echo 1 2); do :; done'
  [backtick]='x=`:`'
  [comsub-file]='x="$(< /proc/self/stat)"'
  [procsub]='read -r x < <(echo a)'
  [herestring]='read -r x <<< "$i"'
  [arith]='x=$((i + 1))'
  [read-file]='IFS= read -r -d "" x < "/proc/$$/stat"'
  [subshell]='(:)'
  [program]='/usr/bin/true'
  [pipe]=': | :'
  [eval]='eval ":"'
)
order=(none arith herestring read-file eval program subshell pipe comsub comsub-program comsub-for backtick comsub-file procsub)
one() { # where, handling, form, rounds
  local where=$1 how=$2 f=$3 rounds=$4 bad=0 r p s last="" body loop ignore=""
  [ "$how" = trapped ] || ignore="trap '' TERM"
  loop="for ((i = 0; i < 100; i++)); do ${form[$f]}; done"
  case "$where" in
    top) body="trap stop TERM; $ignore
: > $dir/ready
$loop
trap '' TERM; echo whole; exit 7" ;;
    function) body="go() { $loop
}
trap stop TERM; $ignore
: > $dir/ready
go
trap '' TERM; echo whole; exit 7" ;;
    exit) body="end() { trap - EXIT; $ignore
$loop
trap '' TERM; echo whole; exit 7; }
trap stop TERM; trap end EXIT
: > $dir/ready
exit 0" ;;
  esac
  printf 'set +e\nstop() { stopped=true; }\n%s\n' "$body" > "$dir/body.sh"
  for ((r = 0; r < rounds; r++)); do
    rm -f "$dir/ready"
    bash "$dir/body.sh" > "$dir/out" 2>&1 &
    p=$!
    until [ -e "$dir/ready" ]; do :; done
    perl -e "$SEND" "$p" &
    s=0
    wait "$p" || s=$?
    wait
    if [ "$s" != 7 ] || ! grep -qx whole "$dir/out"; then
      bad=$((bad + 1))
      last="status $s: $(head -c 300 "$dir/out" | tr '\n' '|')"
    elif [ "$(wc -l < "$dir/out")" != 1 ]; then
      bad=$((bad + 1))
      last="whole, but said: $(head -c 300 "$dir/out" | tr '\n' '|')"
    fi
  done
  printf '%-9s %-8s %-15s %3d of %d broken  %s\n' "$where" "$how" "$f" "$bad" "$rounds" "$last"
}
for where in top function exit; do
  for f in "${order[@]}"; do one "$where" trapped "$f" "$1"; done
done
for where in top function exit; do
  for f in comsub comsub-for procsub; do one "$where" ignored "$f" "$1"; done
done
rm -rf -- "${dir:?}"
