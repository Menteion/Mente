#!/usr/bin/env bash
# Throwaway, never for main: whether a script whose one trap is on EXIT still runs it whole when a
# SIGTERM ends the script as bash expands a substitution. Each round starts a script that expands one
# form over and over, ends it by one SIGTERM or by a storm of them, and reads what its EXIT trap said.
#
#   bash exit-only.sh <rounds>
set -uo pipefail
bash --version | head -n 1
dir="$(mktemp -d)"
ONE='use Time::HiRes qw(usleep); my $p = shift; usleep(1000 + int(rand(30000))); kill 15, $p; for (1 .. 3000) { kill(0, $p) or exit; usleep(1000) } kill 9, $p'
STORM='use Time::HiRes qw(usleep); my $p = shift; usleep(1000 + int(rand(10000))); for (1 .. 20000) { kill(15, $p) or last; usleep(100 + int(rand(400))) } kill 9, $p'
declare -A form=(
  [none]='[ "$i" != x ]; y="${i#a}"'
  [program]='/usr/bin/true'
  [comsub]='x="$(:)"'
  [comsub-program]='x="$(/usr/bin/true)"'
  [comsub-for]='for w in $(echo 1 2); do :; done'
  [backtick]='x=`:`'
  [procsub]='read -r x < <(echo a)'
)
order=(none program comsub comsub-program comsub-for backtick procsub)
declare -A trap_body=(
  [plain]='echo ended'
  [deaf]="trap '' TERM; echo ended"
  [function]='end'
  [expands]='x="$(echo ended)"; echo "$x"'
)
one() { # how the signals come, the trap's body, the form, rounds
  local how=$1 t=$2 f=$3 rounds=$4 bad=0 noisy=0 r p s last="" send="$ONE"
  [ "$how" = one ] || send="$STORM"
  printf '%s\n' "end() { trap '' TERM; echo ended; }" "trap '${trap_body[$t]//\'/\'\\\'\'}' EXIT" ": > $dir/ready" \
    "i=0; while :; do i=\$((i + 1)); ${form[$f]}; done" > "$dir/body.sh"
  for ((r = 0; r < rounds; r++)); do
    rm -f "$dir/ready"
    bash "$dir/body.sh" > "$dir/out" 2> "$dir/err" &
    p=$!
    until [ -e "$dir/ready" ]; do :; done
    perl -e "$send" "$p" &
    s=0
    wait "$p" 2> /dev/null || s=$?
    wait
    if [ "$(grep -cx ended "$dir/out")" != 1 ] || [ "$s" != 143 ]; then
      bad=$((bad + 1))
      last="status $s, out: $(head -c 100 "$dir/out" | tr '\n' '|') err: $(head -c 200 "$dir/err" | tr '\n' '|')"
    elif [ -s "$dir/err" ]; then
      noisy=$((noisy + 1))
      [ -n "$last" ] || last="noise: $(head -c 200 "$dir/err" | tr '\n' '|')"
    fi
  done
  printf '%-6s %-9s %-15s %3d of %d broken, %d noisy  %s\n' "$how" "$t" "$f" "$bad" "$rounds" "$noisy" "$last"
}
for how in one storm; do
  for t in plain deaf function expands; do
    for f in "${order[@]}"; do one "$how" "$t" "$f" "$1"; done
  done
done
rm -rf -- "${dir:?}"
