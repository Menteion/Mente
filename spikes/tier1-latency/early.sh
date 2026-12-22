#!/usr/bin/env bash
# Throwaway, never for main: whether one SIGTERM ends a shell that expands command substitutions,
# under a handler `exit 143` and under the kernel's default.
#
#   bash early.sh <rounds>
set -uo pipefail
dir="$(mktemp -d)"
for how in "trap 'exit 143' TERM" ":"; do
  printf '%s\n: > %s/ready\nfor ((i = 0; i < 300; i++)); do x="$(:)"; done\necho ran on\nexit 7\n' "$how" "$dir" > "$dir/body.sh"
  ended=0 ranon=0 other=0 last=""
  for ((r = 0; r < $1; r++)); do
    rm -f "$dir/ready"
    bash "$dir/body.sh" > "$dir/out" 2>&1 &
    p=$!
    until [ -e "$dir/ready" ]; do :; done
    perl -MTime::HiRes=usleep -e 'usleep(2000 + int(rand(40000))); kill 15, shift' "$p"
    s=0
    wait "$p" 2> /dev/null || s=$?
    case "$s" in
      143) ended=$((ended + 1)) ;;
      7) ranon=$((ranon + 1)); last="$(tr '\n' '|' < "$dir/out" | head -c 300)" ;;
      *) other=$((other + 1)); last="status $s: $(tr '\n' '|' < "$dir/out" | head -c 300)" ;;
    esac
  done
  echo "[$how] of $1: ended $ended, ran on $ranon, other $other  $last"
done
rm -rf -- "${dir:?}"
