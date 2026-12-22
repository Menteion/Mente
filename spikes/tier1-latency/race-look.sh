#!/usr/bin/env bash
# Throwaway, never for main: which processes a kill of 13z's whole group reaches, and what the kill
# of the step's own command alone does, its shell and the outer sudo left alive. After lock-sudo.sh.
set -euo pipefail
d="$RUNNER_TEMP/runs/look"
mkdir -p "$d/run"
/usr/bin/setsid /usr/bin/bash --noprofile --norc -c '
  echo "$$" > "$1.shell"
  /usr/bin/sudo -n /usr/local/sbin/mente-step --caller "$$" --keep-sudo --write "$1" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$1/run" /usr/bin/bash --noprofile --norc -c "cd \"\$HOME\" && while :; do echo t >> tick; /usr/bin/sleep 0.1; done"
  echo "the step ended: $?" > "$1.end"
  /usr/bin/sleep 30
' look "$d" < /dev/null > /dev/null 2>&1 &
for _ in $(seq 100); do [ -s "$d/run/tick" ] && break; sleep 0.1; done
shell="$(cat "$d.shell")"
echo "the shell: $shell; its processes:"
ps -eo pid,ppid,pgid,sid,tty,ruser,euser,stat,args --sort=pid | awk -v s="$shell" 'NR == 1 || $4 == s' | cut -c1-200
echo "in its group, whether this user may signal each:"
for p in $(ps -eo pid,pgid | awk -v s="$shell" '$2 == s { print $1 }'); do
  if kill -0 "$p" 2> /dev/null; then may=yes; else may=no; fi
  echo "$p $may $(tr '\0' ' ' < "/proc/$p/cmdline" 2> /dev/null | cut -c1-90)"
done
inner="$(pgrep -f "^/usr/bin/sudo -n /usr/local/sbin/mente-sandbox $d/run" | head -n 1)"
echo "SIGKILL to the step's command alone, $inner"
kill -KILL "$inner"
for i in $(seq 100); do [ -s "$d.end" ] && break; sleep 0.05; done
echo "after $i looks of 50 ms: $(cat "$d.end" 2> /dev/null || echo "the step still runs"); the shell $(kill -0 "$shell" 2> /dev/null && echo lives || echo is gone)"
