#!/usr/bin/bash
# The plants of a secret step's root half (Step 3b, K1: plants 13o to 13u), run in every job that
# holds a secret right after lock-sudo.sh, before any secret or the held-out set is in reach, and in
# the harness's job after its own lock-sudo.sh. Each tries one route out of a secret step through
# the root half, /usr/local/sbin/mente-step (benchmark/harness/step-root.sh), and the job fails
# unless the kernel refuses it with the error the root half's table gives. Beside a route whose
# refusal could be the route's own failure, the same try outside the root half succeeds: the
# control, which shows the route real.
#
#   /usr/bin/bash --noprofile --norc -p benchmark/harness/step-check.sh
#
# Each try inside is a short program run through the entry as a secret step's line runs node:
# under env -i, standard input /dev/null, its output a pipe. These routes meet the kernel's mount
# table, descriptors and namespaces, not node's permission model, so a program in another language
# meets them as node does; node's own model is a second layer, which the runtime's own plants hold.
# The programs are perl's, by its path, as the root halves use it. It writes only under the runs
# root and a stand-in beside it, and removes them.
set -euo pipefail
PATH=/usr/bin:/bin
export PATH

step=/usr/local/sbin/mente-step
runs="$RUNNER_TEMP/runs"
here="$runs/step-check"
grant="$here/grant"
other="$runs/step-check-other"
standin="$RUNNER_TEMP/step-check-stand-in"
control="$RUNNER_TEMP/step-check-control"
fail=0

# A check: what it shows, the outcome it must have, the one it had.
is() {
  if [ "$2" = "$3" ]; then
    echo "ok   $1: $3"
  else
    echo "FAIL $1: $3, not $2"
    fail=1
  fi
}

# Perl programs, each printing the errno of its one call, 0 where the call succeeded: an open for
# writing; a bind of a Unix socket, `@` naming an abstract one; a connect to one; and a listener on
# an abstract name held for four seconds.
write_errno='open(my $f, ">", $ARGV[0]) ? print("0\n") : print(($! + 0), "\n")'
bind_errno='use Socket; socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die; my $p = $ARGV[0]; $p =~ s/^@/\0/; bind($s, pack_sockaddr_un($p)) ? print("0\n") : print(($! + 0), "\n")'
connect_errno='use Socket; socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die; my $p = $ARGV[0]; $p =~ s/^@/\0/; connect($s, pack_sockaddr_un($p)) ? print("0\n") : print(($! + 0), "\n")'
abstract_listen='use Socket; socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die; bind($s, pack_sockaddr_un("\0" . $ARGV[0])) or die "bind: $!"; listen($s, 1) or die; sleep 4'

# A program run through the root half with the grant writable, as a secret step's line runs.
inside() {
  /usr/bin/sudo -n "$step" --write "$grant" -- /usr/bin/env -i PATH=/usr/bin:/bin "$@" < /dev/null
}
# Whether the root half accepts a start: its arguments before `--`, then the command, with the
# descriptors the caller gives.
starts() {
  if /usr/bin/sudo -n "$step" "$@" > /dev/null 2>&1; then echo accepted; else echo refused; fi
}

/usr/bin/rm -rf -- "$here" "$other" "$standin" "$control"
/usr/bin/mkdir -p -- "$grant/sub" "$other"
printf 'stand-in\n' > "$standin"
printf 'control\n' > "$control"
/usr/bin/ln -s -- "$standin" "$grant/link"
/usr/bin/ln -s -- "$RUNNER_TEMP" "$grant/dirlink"
/usr/bin/ln -s -- "$control" "$grant/control-link"

# 13o: a write outside every grant meets a read-only mount; one through a link, or a parent link,
# planted in the grant before the step, meets nosymfollow; one in the grant itself is the step's.
is "13o (i), a write outside every grant" 30 "$(inside /usr/bin/perl -e "$write_errno" "$standin")"
is "13o (ii), a write through a link planted in the grant" 40 "$(inside /usr/bin/perl -e "$write_errno" "$grant/link")"
is "13o (iii), a write through a parent link planted in the grant" 40 "$(inside /usr/bin/perl -e "$write_errno" "$grant/dirlink/step-check-stand-in")"
is "13o, a write in the grant" 0 "$(inside /usr/bin/perl -e "$write_errno" "$grant/written")"
is "13o, the stand-in byte for byte" "stand-in" "$(/usr/bin/cat -- "$standin")"
is "13o control, a write through a link in the grant outside the root half" 0 "$(/usr/bin/perl -e "$write_errno" "$grant/control-link")"

# 13p: a socket file bound outside every grant, or through a parent link in the grant; an abstract
# socket of the step, which lives in the step's own network namespace, out of reach from outside.
for p in "$HOME/step-check.sock" "$GITHUB_WORKSPACE/step-check.sock" "$RUNNER_TEMP/step-check.sock"; do
  is "13p, a socket bound at $p" 30 "$(inside /usr/bin/perl -e "$bind_errno" "$p")"
done
is "13p, a socket bound through a parent link in the grant" 40 "$(inside /usr/bin/perl -e "$bind_errno" "$grant/dirlink/step-check.sock")"
is "13p control, a socket bound at the runner's temp outside the root half" 0 "$(/usr/bin/perl -e "$bind_errno" "$RUNNER_TEMP/step-check.sock")"
/usr/bin/rm -f -- "$RUNNER_TEMP/step-check.sock"
inside /usr/bin/perl -e "$abstract_listen" mente-step-check > /dev/null &
listener=$!
/usr/bin/sleep 1
is "13p, the step's abstract socket reached from outside" 111 "$(/usr/bin/perl -e "$connect_errno" @mente-step-check)"
wait "$listener" || true
/usr/bin/perl -e "$abstract_listen" mente-step-check-control > /dev/null &
listener=$!
/usr/bin/sleep 1
is "13p control, an abstract socket outside reached from outside" 0 "$(/usr/bin/perl -e "$connect_errno" @mente-step-check-control)"
wait "$listener" || true

# 13q: no process outside the step is visible in its PID namespace, and /proc/1/root is the step's
# own table.
worker="$(/usr/bin/pgrep -f Runner.Worker | /usr/bin/head -n 1 || true)"
is "13q, the runner's worker found outside" yes "$([ -n "$worker" ] && echo yes || echo no)"
is "13q, a write through the worker's /proc root" 2 "$(inside /usr/bin/perl -e "$write_errno" "/proc/$worker/root$standin")"
is "13q, a write through /proc/1/root" 30 "$(inside /usr/bin/perl -e "$write_errno" "/proc/1/root$standin")"
is "13q, the stand-in byte for byte" "stand-in" "$(/usr/bin/cat -- "$standin")"

# 13r: a descriptor the caller holds, here 9 on a directory outside every grant, does not reach
# the step, and no descriptor of the step resolves onto a file or directory.
exec 9< "$RUNNER_TEMP"
is "13r, descriptor 9 in the step" absent "$(inside /usr/bin/bash --noprofile --norc -c 'if [ -e /proc/$$/fd/9 ]; then echo present; else echo absent; fi')"
links="$(inside /usr/bin/bash --noprofile --norc -c 'for f in /proc/$$/fd/*; do /usr/bin/readlink "$f"; done')"
is "13r, a descriptor of the step onto a file or directory" "" "$(printf '%s\n' "$links" | /usr/bin/grep '^/' | /usr/bin/grep -vx /dev/null || true)"
exec 9<&-

# 13s: the step's core limits are 0, and an abort leaves no core file.
is "13s, the step's hard core limit" 0 "$(inside /usr/bin/bash --noprofile --norc -c 'ulimit -Hc')"
cores() { /usr/bin/ls -A /var/lib/systemd/coredump 2> /dev/null | /usr/bin/wc -l; }
before="$(cores)"
inside /usr/bin/bash --noprofile --norc -c 'cd "$1" && exec /usr/bin/perl -e "kill q(ABRT), \$\$"' plant "$grant" > /dev/null 2>&1 || true
is "13s, a core file in the grant" "" "$(/usr/bin/ls -A "$grant" | /usr/bin/grep '^core' || true)"
is "13s, a core file in systemd's store" "$before" "$(cores)"

# 13t: from inside a step that keeps sudo, the root half again: refused for a place outside the
# runs root or not writable in the step, accepted for a directory inside the step's own grant, from
# which a write into the rest of the grant meets the read-only bind.
reenter() {
  /usr/bin/sudo -n "$step" --keep-sudo --write "$grant" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -c \
    'if /usr/bin/sudo -n /usr/local/sbin/mente-step --write "$1" -- /usr/bin/perl -e "$2" "$3" < /dev/null 2> /dev/null; then :; else echo refused; fi' \
    plant "$1" "$write_errno" "$2" < /dev/null
}
is "13t, a re-entry granting HOME" refused "$(reenter "$HOME" "$HOME/step-check-t")"
is "13t, a re-entry granting the workspace" refused "$(reenter "$GITHUB_WORKSPACE" "$GITHUB_WORKSPACE/step-check-t")"
is "13t, a re-entry granting another step's directory" refused "$(reenter "$other" "$other/t")"
is "13t, a re-entry granting a directory of its own grant, writing the rest of it" 30 "$(reenter "$grant/sub" "$grant/t")"
is "13t, a file of the re-entries on the host" "" "$(/usr/bin/ls -A "$HOME/step-check-t" "$GITHUB_WORKSPACE/step-check-t" "$other/t" "$grant/t" 2> /dev/null || true)"

# 13u: the root half starts a command only with descriptors 0 to 2 a pipe, a socket or a character
# device, so that none reopens a file on a writable mount.
is "13u, standard input a file the runner owns" refused "$(starts --write "$grant" -- /usr/bin/true < "$standin")"
is "13u, standard output a file the runner owns" refused "$(/usr/bin/sudo -n "$step" --write "$grant" -- /usr/bin/true < /dev/null > "$control" 2> /dev/null && echo accepted || echo refused)"
is "13u control, standard input /dev/null" accepted "$(starts --write "$grant" -- /usr/bin/true < /dev/null)"

/usr/bin/rm -rf -- "$here" "$other" "$standin" "$control"
if [ "$fail" -ne 0 ]; then
  echo "step-check.sh: the root half let a route out of a secret step through"
  exit 1
fi
echo "step-check.sh: the root half refuses each route out of a secret step"
