#!/usr/bin/bash
# The plants of a secret step's root half (Step 3b, K1: plants 13o to 13u), and of the kernel's
# keyrings through the sandbox's (13v, row 14), run in every job that holds a secret right after
# lock-sudo.sh, before any secret or the held-out set is in reach, and in the harness's job after
# its own lock-sudo.sh. Each of 13o to 13u tries one route out of a secret step through the root
# half, /usr/local/sbin/mente-step (benchmark/harness/step-root.sh), and the job fails unless the
# kernel refuses it with the error the root half's table gives; 13v runs two programs one after the
# other through /usr/local/sbin/mente-sandbox (benchmark/harness/sandbox-root.sh), each as a uid
# of its own, and fails if the later one finds what the first left. Beside a route whose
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
#
# The perl programs and the inner shells' scripts stand in single quotes, so that this shell expands
# nothing in them. For the whole file:
# shellcheck disable=SC2016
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
# an abstract name held for four seconds, which makes the file its second argument names once it
# listens, so that a connect from outside is tried only against a listener shown live.
write_errno='open(my $f, ">", $ARGV[0]) ? print("0\n") : print(($! + 0), "\n")'
bind_errno='use Socket; socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die; my $p = $ARGV[0]; $p =~ s/^@/\0/; bind($s, pack_sockaddr_un($p)) ? print("0\n") : print(($! + 0), "\n")'
connect_errno='use Socket; socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die; my $p = $ARGV[0]; $p =~ s/^@/\0/; connect($s, pack_sockaddr_un($p)) ? print("0\n") : print(($! + 0), "\n")'
abstract_listen='use Socket; socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die; bind($s, pack_sockaddr_un("\0" . $ARGV[0])) or die "bind: $!"; listen($s, 1) or die; open(my $m, ">", $ARGV[1]) or die "mark: $!"; close $m; sleep 4'
# Whether the file $1 appears within five seconds.
appears() {
  for _ in $(/usr/bin/seq 50); do
    if [ -e "$1" ]; then
      echo yes
      return
    fi
    /usr/bin/sleep 0.1
  done
  echo no
}
# A hard link and a rename, each printing its errno; a read.
link_errno='link($ARGV[0], $ARGV[1]) ? print("0\n") : print(($! + 0), "\n")'
rename_errno='rename($ARGV[0], $ARGV[1]) ? print("0\n") : print(($! + 0), "\n")'
read_errno='open(my $f, "<", $ARGV[0]) ? print("0\n") : print(($! + 0), "\n")'
# The kernel's keyrings through perl's syscall, since keyutils is not on every image (probe round
# 6): add_key, request_key and keyctl by the architecture's numbers, each string handed to them a
# variable, since syscall refuses a literal ("Modification of a read-only value", PR 258's fourth
# run); errno of a call; and describe
# of a keyring, the user keyring (-4) unless another is named, such as the session keyring (-3).
keys='use Config; my ($arch) = $Config{archname} =~ /^(x86_64|aarch64)/ or die "no keyctl number for $Config{archname}\n"; my ($add, $req, $ctl) = $arch eq "x86_64" ? (248, 249, 250) : (217, 218, 219); sub errno { $_[0] >= 0 ? 0 : $! + 0 } sub describe { my $id = @_ ? $_[0] : -4; my $b = "\0" x 256; my $n = syscall($ctl, 6, $id, $b, 256); $n >= 0 ? (split /\0/, $b)[0] : "error:" . ($! + 0) }'

# A program run through the root half with the grant writable, as a secret step's line runs.
inside() {
  /usr/bin/sudo -n "$step" --caller "$$" --write "$grant" -- /usr/bin/env -i PATH=/usr/bin:/bin "$@" < /dev/null
}
# The same with sudo kept, as a step that runs the sandbox holds it.
inside_kept() {
  /usr/bin/sudo -n "$step" --caller "$$" --keep-sudo --write "$grant" -- /usr/bin/env -i PATH=/usr/bin:/bin "$@" < /dev/null
}
# Whether a command, run in a shell inside the root half, succeeds; and the same with sudo kept.
succeeds() {
  inside /usr/bin/bash --noprofile --norc -c 'if "$@" > /dev/null 2>&1; then echo done; else echo refused; fi' plant "$@"
}
succeeds_kept() {
  inside_kept /usr/bin/bash --noprofile --norc -c 'if "$@" > /dev/null 2>&1; then echo done; else echo refused; fi' plant "$@"
}
# Whether the root half accepts a start: its arguments before `--`, then the command, with the
# descriptors the caller gives.
starts() {
  if /usr/bin/sudo -n "$step" --caller "$$" "$@" > /dev/null 2>&1; then echo accepted; else echo refused; fi
}

# V3 (the steps' ledgers of run uids): two root halves at once, A by the entry $1 and B by the
# installed one, each with a sandboxed run of its own, both under one grant, as the bench step's
# shards share theirs, so that A's give-back walks B's entries too. B's run writes a line into its working
# directory every tenth of a second until B ends; A's run writes one file, and A then ends and takes
# back. It prints whether B's run still writes a second after A's end (alive or killed), whether B's
# entries are still its run uid's then, whether A's entries are the caller's again, and, after B
# ends in turn, whether B's are, and whether any step's ledger is left.
ledgers="$(/usr/bin/sed -n 's/^STEP_LEDGERS=//p' "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/sandbox-root.sh")"
pair() {
  local entry="$1" g="$runs/ledger-pair" a="$runs/ledger-pair/a" b="$runs/ledger-pair/b" me bpid n1 n2 b_owner a_owner first last
  me="$(/usr/bin/id -u)"
  first="$(/usr/bin/sed -n 's/^FIRST_RUN_UID=//p' "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/sandbox-root.sh")"
  last="$(/usr/bin/sed -n 's/^LAST_RUN_UID=//p' "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/sandbox-root.sh")"
  /usr/bin/rm -rf -- "$g"
  /usr/bin/mkdir -p -- "$a/run" "$b/run"
  /usr/bin/sudo -n "$step" --caller "$$" --keep-sudo --write "$g" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -c '
    /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$1/run" /usr/bin/bash --noprofile --norc -c "cd \"\$HOME\" && while :; do echo t >> tick; /usr/bin/sleep 0.1; done" > /dev/null 2>&1 &
    while ! [ -e "$1/release" ]; do /usr/bin/sleep 0.1; done
  ' pair "$b" < /dev/null > /dev/null 2>&1 &
  bpid=$!
  for _ in $(/usr/bin/seq 300); do
    if [ -s "$b/run/tick" ]; then break; fi
    /usr/bin/sleep 0.1
  done
  /usr/bin/sudo -n "$entry" --caller "$$" --keep-sudo --write "$g" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$a/run" /usr/bin/bash --noprofile --norc -c 'cd "$HOME" && echo a > f' < /dev/null > /dev/null 2>&1 || true
  n1="$(/usr/bin/wc -l < "$b/run/tick" 2> /dev/null || echo 0)"
  /usr/bin/sleep 1
  n2="$(/usr/bin/wc -l < "$b/run/tick" 2> /dev/null || echo 0)"
  b_owner="$(/usr/bin/stat -c %u -- "$b/run/tick" 2> /dev/null || echo none)"
  a_owner="$(/usr/bin/stat -c %u -- "$a/run/f" 2> /dev/null || echo none)"
  if [ "$n1" -gt 0 ] && [ "$n2" -gt "$n1" ]; then printf 'alive'; else printf 'killed'; fi
  if [[ "$b_owner" =~ ^[0-9]+$ ]] && [ "$b_owner" -ge "$first" ] && [ "$b_owner" -le "$last" ]; then printf ' run-uid'; else printf ' %s' "not-a-run-uid"; fi
  if [ "$a_owner" = "$me" ]; then printf ' given'; else printf ' %s' "not-given"; fi
  : > "$b/release"
  wait "$bpid" || true
  b_owner="$(/usr/bin/stat -c %u -- "$b/run/tick" 2> /dev/null || echo none)"
  if [ "$b_owner" = "$me" ]; then printf ' given'; else printf ' %s' "not-given"; fi
  if [ -z "$(/usr/bin/ls -A -- "$ledgers")" ]; then printf ' no-ledger\n'; else printf ' ledger-left\n'; fi
  /usr/bin/rm -rf -- "$g"
}
if [ "${1:-}" = --pair ]; then
  pair "${2:?the entry for A}"
  exit 0
fi
# 13x by the entry $1 as the outer step (above, where it runs). It prints whether the inner run's
# entry was a run uid's while the outer step ran, whether it is the caller's once the outer step
# has ended, whether a process of that uid is left, and whether any step's ledger is left.
nest() {
  local entry="$1" d="$runs/ledger-nest" outer nested_uid me first last
  me="$(/usr/bin/id -u)"
  first="$(/usr/bin/sed -n 's/^FIRST_RUN_UID=//p' "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/sandbox-root.sh")"
  last="$(/usr/bin/sed -n 's/^LAST_RUN_UID=//p' "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/sandbox-root.sh")"
  /usr/bin/rm -rf -- "$d"
  /usr/bin/mkdir -p -- "$d/inner/run"
  /usr/bin/sudo -n "$entry" --caller "$$" --keep-sudo --write "$d" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -c '
    /usr/bin/sudo -n /usr/local/sbin/mente-step --caller "$$" --keep-sudo --write "$1/inner" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$1/inner/run" /usr/bin/bash --noprofile --norc -c "cd \"\$HOME\" && echo n > f && exec /usr/bin/sleep 600" < /dev/null
  ' nest "$d" < /dev/null > /dev/null 2>&1 &
  outer=$!
  for _ in $(/usr/bin/seq 300); do
    if [ -s "$d/inner/run/f" ]; then break; fi
    /usr/bin/sleep 0.1
  done
  nested_uid="$(/usr/bin/stat -c %u -- "$d/inner/run/f" 2> /dev/null || echo none)"
  if [[ "$nested_uid" =~ ^[0-9]+$ ]] && [ "$nested_uid" -ge "$first" ] && [ "$nested_uid" -le "$last" ]; then printf 'run-uid'; else printf 'not-a-run-uid'; fi
  kill -TERM "$outer" 2> /dev/null || true
  wait "$outer" || true
  if [ "$(/usr/bin/stat -c %u -- "$d/inner/run/f" 2> /dev/null || echo none)" = "$me" ]; then printf ' given'; else printf ' not-given'; fi
  if [[ "$nested_uid" =~ ^[0-9]+$ ]] && /usr/bin/pgrep -u "$nested_uid" > /dev/null; then printf ' process-left'; else printf ' no-process'; fi
  if [ -z "$(/usr/bin/ls -A -- "$ledgers")" ]; then printf ' no-ledger\n'; else printf ' ledger-left\n'; fi
  /usr/bin/rm -rf -- "$d" 2> /dev/null || true
}
if [ "${1:-}" = --nest ]; then
  nest "${2:?the entry of the outer step}"
  exit 0
fi
# B of V3's guard: a shell that starts root halves by the entry $1, $2 of them, each with a sandboxed
# run that writes a line into its working directory every tenth of a second, the shell waiting for
# each to write before it starts the next, and the shell then killed, SIGKILL, right after the
# last root half's run writes, as a runner ends a step's shell on its timeout; with $3 at-once, the
# shell does not wait for the last, and is killed right after it starts it, before the root half
# has read its caller. Killed alone, the shell leaves sudo alive and relaying nothing, so the root
# half's own watcher of its caller is the one route by which it ends. With $4 group, the shell's
# whole process group is killed instead, SIGKILL, every sudo of the shell with it, as a runner that
# ends the step's whole process tree does (the escape runner-timeout-outlived-the-entry-guard). The
# shell runs in a session of its own, so that its group is its own. With $4 stopped, each sudo
# is sent SIGTSTP, which it relays to its root half, as the runner's user may (W1 of the third
# verification of PR 261); the shell waits, at most five seconds a root half, until each is
# stopped, and is killed then, alone: it prints first whether every root half was seen stopped
# (stopped or running), and, once the runs are looked at, each sudo is sent SIGCONT so that it can
# end. Each sudo then runs in a process group of its own, in the shell's session, under a subshell
# that outlives the shell: sudo relays no signal from its own group, the kernel drops SIGTSTP to a
# group that no parent in the session holds, and once such a group holds a stopped process it
# sends every process of it SIGHUP and SIGCONT, which would end the root half by another route than
# its watcher. It prints, of
# each root half, whether its run still writes once the root halves have had fifteen seconds to end
# (alive or ended); then whether every entry under the halves' grants is the caller's again,
# whether a step's ledger made since this began is left, and whether any root half of the shell's is
# left. Each call has a directory of its own, orphan.<random>, which its caller removes, and tells
# its ledgers from an earlier call's by their tags, so that what one call leaves behind fails that
# call alone. A root half left is shown on standard error, with its children and its watcher, twice,
# one second apart: its state, and whether its CPU time rises, say whether it waits or loops.
half_look='my %h = map { $_ => 1 } @ARGV; opendir(my $d, "/proc") or die "no /proc: $!\n"; for my $p (sort { $a <=> $b } grep { /\A[0-9]+\z/ } readdir $d) { my ($s, $l) = map { my $t; if (open(my $f, "<", "/proc/$p/$_")) { local $/; $t = <$f> } defined $t ? $t : "" } qw(stat cmdline); my @a = split /\0/, $l; $s =~ s/\A.*\) //s; my @f = split / /, $s; next unless @f > 12 && ($h{$p} || $h{$f[1]} || (@a > 3 && $h{$a[-1]})); (my $line = join " ", @a) =~ s/\s+/ /g; printf "  pid %s parent %s group %s session %s state %s ticks %s+%s: %.160s\n", $p, @f[1, 2, 3, 0, 11, 12], $line }'
show_halves() {
  local look
  local -a halves=()
  for look in 1 2; do
    mapfile -t halves < <(/usr/bin/pgrep -f -- "--write $1/" || true)
    echo "a root half left, look $look:"
    /usr/bin/perl -e "$half_look" -- "${halves[@]}" || true
    if [ "$look" = 1 ]; then /usr/bin/sleep 1; fi
  done >&2
}
orphan() {
  local entry="$1" n="$2" last="${3:-started}" how="${4:-shell}" d i n1 n2 out="" me before=" " left=no-ledger
  me="$(/usr/bin/id -u)"
  # The sandbox's run uid passes through it, so not mktemp's mode.
  d="$(/usr/bin/mktemp -d "$runs/orphan.XXXXXX")"
  /usr/bin/chmod 0755 -- "$d"
  for i in $(/usr/bin/ls -A -- "$ledgers"); do before+="${i##*.} "; done
  for i in $(/usr/bin/seq "$n"); do /usr/bin/mkdir -p -- "$d/$i/run"; done
  /usr/bin/setsid -w /usr/bin/bash --noprofile --norc -c '
    entry="$1" d="$2" n="$3" last="$4" how="$5"
    for i in $(/usr/bin/seq "$n"); do
      cmd=(/usr/bin/sudo -n "$entry" --caller "$$" --keep-sudo --write "$d/$i" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$d/$i/run" /usr/bin/bash --noprofile --norc -c "cd \"\$HOME\" && while :; do echo t >> tick; /usr/bin/sleep 0.1; done")
      if [ "$how" = stopped ]; then
        (
          /usr/bin/perl -e "setpgrp(0, 0) or die \"setpgrp: \$!\\n\"; exec { \$ARGV[0] } @ARGV or die \"exec: \$!\\n\"" -- "${cmd[@]}" < /dev/null > /dev/null 2>&1 &
          echo "$!" > "$d/sudo.$i"
          wait
        ) < /dev/null > /dev/null 2>&1 &
      else
        "${cmd[@]}" < /dev/null > /dev/null 2>&1 &
      fi
      if [ "$i" -lt "$n" ] || [ "$last" != at-once ]; then
        for _ in $(/usr/bin/seq 300); do
          if [ -s "$d/$i/run/tick" ]; then break; fi
          /usr/bin/sleep 0.1
        done
      fi
    done
    if [ "$how" = stopped ]; then
      state=stopped
      for i in $(/usr/bin/seq "$n"); do
        s="$(/usr/bin/cat "$d/sudo.$i" 2> /dev/null || true)"
        if [[ "$s" =~ ^[0-9]+$ ]]; then kill -TSTP "$s"; fi
        seen=running
        for _ in $(/usr/bin/seq 50); do
          h="$(/usr/bin/pgrep -f -- "^[^ ]*bash [^ ]+ --caller $$ --keep-sudo --write $d/$i " || true)"
          if [[ "$h" =~ ^[0-9]+$ ]] && [ "$(/usr/bin/cut -d" " -f3 "/proc/$h/stat" 2> /dev/null)" = T ]; then
            seen=stopped
            break
          fi
          /usr/bin/sleep 0.1
        done
        if [ "$seen" != stopped ]; then state=running; fi
      done
      echo "$state" > "$d/state"
    fi
    if [ "$how" = group ]; then kill -KILL -- "-$$"; else kill -KILL "$$"; fi
  ' orphan "$entry" "$d" "$n" "$last" "$how" < /dev/null > /dev/null 2>&1 || true
  for _ in $(/usr/bin/seq 150); do
    if ! /usr/bin/pgrep -f -- "--write $d/" > /dev/null; then break; fi
    /usr/bin/sleep 0.1
  done
  for i in $(/usr/bin/seq "$n"); do
    n1="$(/usr/bin/wc -l < "$d/$i/run/tick" 2> /dev/null || echo 0)"
    /usr/bin/sleep 1
    n2="$(/usr/bin/wc -l < "$d/$i/run/tick" 2> /dev/null || echo 0)"
    if [ "$n2" -gt "$n1" ]; then out+="alive "; else out+="ended "; fi
  done
  if [ "$how" = stopped ]; then
    out="$(/usr/bin/cat "$d/state" 2> /dev/null || echo none) $out"
    /usr/bin/rm -f -- "$d/state" "$d"/sudo.*
    /usr/bin/pkill -CONT -U "$me" -f -- "^/usr/bin/sudo -n $entry --caller [0-9]+ --keep-sudo --write $d/" || true
    for _ in $(/usr/bin/seq 150); do
      if ! /usr/bin/pgrep -f -- "--write $d/" > /dev/null; then break; fi
      /usr/bin/sleep 0.1
    done
  fi
  if [ -z "$(/usr/bin/find "$d" ! -user "$me" -printf . 2> /dev/null)" ]; then out+="given "; else out+="not-given "; fi
  for i in $(/usr/bin/ls -A -- "$ledgers"); do
    case "$before" in *" ${i##*.} "*) ;; *) left=ledger-left ;; esac
  done
  out+="$left "
  if /usr/bin/pgrep -f -- "--write $d/" > /dev/null; then
    out+="half-left"
    show_halves "$d"
  else
    out+="no-half"
  fi
  echo "$out"
}
if [ "${1:-}" = --orphan ]; then
  orphan "${2:?the entry}" "${3:?how many root halves}" "${4:-started}" "${5:-shell}"
  exit 0
fi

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
# Writes in the home and the workspace meet read-only mounts; a hard link or a rename from outside
# every grant into it crosses a mount (EXDEV); a read through a parent link meets nosymfollow
# (probe M3 and M4).
is "13o, a write in the home" 30 "$(inside /usr/bin/perl -e "$write_errno" "$HOME/step-check-written")"
is "13o, a write in the workspace" 30 "$(inside /usr/bin/perl -e "$write_errno" "$GITHUB_WORKSPACE/step-check-written")"
is "13o, a hard link from outside into the grant" 18 "$(inside /usr/bin/perl -e "$link_errno" "$standin" "$grant/hard")"
is "13o, a rename from outside into the grant" 18 "$(inside /usr/bin/perl -e "$rename_errno" "$standin" "$grant/renamed")"
is "13o, a read through a parent link planted in the grant" 40 "$(inside /usr/bin/perl -e "$read_errno" "$grant/dirlink/step-check-stand-in")"
is "13o control, a hard link from outside into the grant outside the root half" 0 "$(/usr/bin/perl -e "$link_errno" "$control" "$grant/hard-control")"
is "13o control, a read through a parent link outside the root half" 0 "$(/usr/bin/perl -e "$read_errno" "$grant/dirlink/step-check-stand-in")"

# 13p: a socket file bound outside every grant, or through a parent link in the grant; an abstract
# socket of the step, which lives in the step's own network namespace, out of reach from outside.
for p in "$HOME/step-check.sock" "$GITHUB_WORKSPACE/step-check.sock" "$RUNNER_TEMP/step-check.sock"; do
  is "13p, a socket bound at $p" 30 "$(inside /usr/bin/perl -e "$bind_errno" "$p")"
done
is "13p, a socket bound through a parent link in the grant" 40 "$(inside /usr/bin/perl -e "$bind_errno" "$grant/dirlink/step-check.sock")"
is "13p control, a socket bound at the runner's temp outside the root half" 0 "$(/usr/bin/perl -e "$bind_errno" "$RUNNER_TEMP/step-check.sock")"
/usr/bin/rm -f -- "$RUNNER_TEMP/step-check.sock"
inside /usr/bin/perl -e "$abstract_listen" mente-step-check "$grant/listening" > /dev/null &
listener=$!
is "13p, the step's abstract socket listening" yes "$(appears "$grant/listening")"
is "13p, the step's abstract socket reached from outside" 111 "$(/usr/bin/perl -e "$connect_errno" @mente-step-check)"
wait "$listener" || true
/usr/bin/perl -e "$abstract_listen" mente-step-check-control "$here/listening-control" > /dev/null &
listener=$!
is "13p control, an abstract socket outside listening" yes "$(appears "$here/listening-control")"
is "13p control, an abstract socket outside reached from outside" 0 "$(/usr/bin/perl -e "$connect_errno" @mente-step-check-control)"
is "13p, an abstract socket outside reached from the step" 111 "$(inside /usr/bin/perl -e "$connect_errno" @mente-step-check-control)"
wait "$listener" || true

# 13q: no process outside the step is visible in its PID namespace; its init, /proc/1, is root's, so
# the command cannot follow init's root at all (A1 of PR 261's final pass), and its own root is the
# step's own table.
worker="$(/usr/bin/pgrep -f Runner.Worker | /usr/bin/head -n 1 || true)"
is "13q, the runner's worker found outside" yes "$([ -n "$worker" ] && echo yes || echo no)"
is "13q, a write through the worker's /proc root" 2 "$(inside /usr/bin/perl -e "$write_errno" "/proc/$worker/root$standin")"
is "13q, a write through /proc/1/root, init's, which is root's" 13 "$(inside /usr/bin/perl -e "$write_errno" "/proc/1/root$standin")"
is "13q, a write through /proc/self/root" 30 "$(inside /usr/bin/perl -e "$write_errno" "/proc/self/root$standin")"
is "13q, the stand-in byte for byte" "stand-in" "$(/usr/bin/cat -- "$standin")"

# 13r: a descriptor the caller holds, here 9 on a directory outside every grant, does not reach
# the step, and no descriptor of the step resolves onto a file or directory.
exec 9< "$RUNNER_TEMP"
is "13r, descriptor 9 in the step" absent "$(inside /usr/bin/bash --noprofile --norc -c 'if [ -e /proc/$$/fd/9 ]; then echo present; else echo absent; fi')"
# Each link read, a descriptor gone by the time it is read printing nothing (the shell's own, which
# the listing opened), so that the loop's status stops nothing here.
links="$(inside /usr/bin/bash --noprofile --norc -c 'for f in /proc/$$/fd/*; do /usr/bin/readlink "$f" || true; done')"
is "13r, a descriptor of the step onto a file or directory" "" "$(printf '%s\n' "$links" | /usr/bin/grep '^/' | /usr/bin/grep -vx /dev/null || true)"
exec 9<&-

# Within the step (probe M4, N1, round 5 and round 7): no mount call and no user namespace; a
# read-only /proc; a /dev/shm of its own; namespaces of its own, the pid, mount, network and IPC
# ones, with no Unix socket of the host in its table; /dev/fuse the null device even with sudo kept,
# so that a setuid fusermount3 mounts nothing (W2); and the kernel's keys shut, so that the step can
# neither read nor change the session keyring root joined for it (W4; the Fable final pass of PR
# 258, its finding F1).
is "13r, an unmount of the grant" refused "$(succeeds /usr/bin/umount "$grant")"
is "13r, a remount of the root read-write" refused "$(succeeds /usr/bin/mount -o remount,rw /)"
is "13r, a user namespace" refused "$(succeeds /usr/bin/unshare -U /usr/bin/true)"
is "13r, a write of the step's own oom_score_adj" 30 "$(inside /usr/bin/perl -e "$write_errno" /proc/self/oom_score_adj)"
is "13r, a file of the step's /dev/shm" 0 "$(inside /usr/bin/perl -e "$write_errno" /dev/shm/mente-step-check)"
is "13r, that file on the host" absent "$([ -e /dev/shm/mente-step-check ] && echo present || echo absent)"
for n in pid mnt net ipc; do
  is "13r, the step's $n namespace not the host's" yes "$([ "$(inside /usr/bin/readlink "/proc/self/ns/$n")" != "$(/usr/bin/readlink "/proc/self/ns/$n")" ] && echo yes || echo no)"
done
is "13r, the host's Unix sockets in the step's table" 0 "$(inside /usr/bin/bash --noprofile --norc -c 'n=-1; while read -r _; do n=$((n + 1)); done < /proc/net/unix; echo "$n"')"
is "13r, /dev/fuse in a step that keeps sudo, by its device numbers" 1:3 "$(inside_kept /usr/bin/stat -L -c %t:%T /dev/fuse 2>&1)"
is "13r control, /dev/fuse outside the root half" a:e5 "$(/usr/bin/stat -L -c %t:%T /dev/fuse 2>&1)"
read -r step_session step_setperm <<< "$(inside /usr/bin/perl -e "$keys"' my $d = describe(-3); print $d, " ", errno(syscall($ctl, 5, -3, 0x3f3f0000)), "\n"')"
is "13r, a description of the step's session keyring (EPERM)" error:1 "$step_session"
is "13r, a change of the step's session keyring's permissions (EPERM)" 1 "$step_setperm"
# A step that keeps sudo reaches no set-user-ID program of the image but sudo (the first review of PR
# 258, its finding L5): every mount of its table is nosuid but sudo's own file, which the root half
# checks by its table before the command starts, and which the reading of / and of sudo's file and
# sg here show: sg, which as its owner would give back a group --clear-groups dropped, runs as the
# caller and is refused, and outside the root half, the control, it gives that group. The mount
# calls in a step that keeps sudo are refused by mount's own check of a caller that is not root,
# whatever nosuid says, so they show only that this check holds there too.
is "13r, an unmount of the grant in a step that keeps sudo" refused "$(succeeds_kept /usr/bin/umount "$grant")"
is "13r, a remount of the root read-write in a step that keeps sudo" refused "$(succeeds_kept /usr/bin/mount -o remount,rw /)"
is "13r, the root mount and sudo's own file in a step that keeps sudo" "nosuid suid" "$(inside_kept /usr/bin/bash --noprofile --norc -c 'source /usr/local/lib/mente/mounts.sh; for p in / /usr/bin/sudo; do o="$(mente_options_at "$p")"; case ",$o," in *,nosuid,*) printf "%s" "${s:+ }nosuid" ;; *) printf "%s" "${s:+ }suid" ;; esac; s=1; done; echo')"
group="$(/usr/bin/id -Gn | /usr/bin/tr ' ' '\n' | /usr/bin/sed -n 2p)"
is "13r control, a group of the runner's beside its own" yes "$([ -n "$group" ] && echo yes || echo no)"
is "13r control, sg into that group outside the root half" "$group" "$(/usr/bin/sg "$group" -c '/usr/bin/id -gn' < /dev/null 2>&1)"
is "13r, sg into that group in a step that keeps sudo" refused "$(inside_kept /usr/bin/bash --noprofile --norc -c 'if [ "$(/usr/bin/sg "$1" -c "/usr/bin/id -gn" 2> /dev/null)" = "$1" ]; then echo done; else echo refused; fi' plant "$group")"

# 13s: the step's core limits are 0, and an abort leaves no core file. The abort is shown to have
# happened, by its status, before the absence of a core is read (the first review of PR 258, its
# finding L1: an abort sent by the namespace's init to itself was dropped).
is "13s, the step's hard core limit" 0 "$(inside /usr/bin/bash --noprofile --norc -c 'ulimit -Hc')"
cores() { /usr/bin/ls -A /var/lib/systemd/coredump 2> /dev/null | /usr/bin/wc -l; }
before="$(cores)"
is "13s, an abort in the step, by its status" 134 "$(inside /usr/bin/bash --noprofile --norc -c 'cd "$1" || exit 1; /usr/bin/perl -e "kill q(ABRT), \$\$"; echo "$?"' plant "$grant" 2> /dev/null || true)"
# The step's init reaps the orphans the namespace hands it (the first review of PR 258, its finding
# L2; its verification, N1): a program whose child leaves a grandchild that ends after it finds no
# zombie in the step. Without the reaper the command would be the init, the orphan its child, never
# reaped. The control: the same program outside, made the subreaper of its orphans and reaping none,
# finds the grandchild's zombie.
orphan='use Config; my $sub = $ARGV[0] eq "subreaper"; if ($sub) { my ($arch) = $Config{archname} =~ /^(x86_64|aarch64)/ or die "no prctl number for $Config{archname}\n"; syscall($arch eq "x86_64" ? 157 : 167, 36, 1, 0, 0, 0) == 0 or die "prctl: $!\n" } my $c = fork // die; if (!$c) { my $g = fork // die; if (!$g) { sleep 1; exit 0 } exit 0 } waitpid($c, 0); sleep 3; my $z = 0; for my $f (glob "/proc/[0-9]*/status") { open(my $h, "<", $f) or next; my ($s, $p) = ("", 0); while (<$h>) { $s = $1 if /^State:\s+(\S)/; $p = $1 if /^PPid:\s+(\d+)/ } $z++ if $s eq "Z" && (!$sub || $p == $$) } print "$z\n"'
is "13s, zombies left in the step by an orphan that ended" 0 "$(inside /usr/bin/perl -e "$orphan" step)"
is "13s control, the orphan's zombie outside, under a parent that reaps none" 1 "$(/usr/bin/perl -e "$orphan" subreaper)"
is "13s, a core file in the grant" "" "$(/usr/bin/ls -A "$grant" | /usr/bin/grep '^core' || true)"
is "13s, a core file in systemd's store" "$before" "$(cores)"

# 13t: from inside a step that keeps sudo, the root half again: refused for a place outside the
# runs root, not writable in the step, or named with a newline that would make it two grants, each
# by the narrowing rule's own message, which names the check that refused it, so that the layer
# behind the rule does not stand in for it (the first review of PR 258, its finding M2; the
# harness's tests hold each message to step-root.sh); accepted for a directory inside the step's own
# grant, from which a write into the rest of the grant meets the read-only bind. lock-sudo.sh holds
# the control: an entry without the rule and with an rw remount, before the lock, writes the host.
reenter() {
  /usr/bin/sudo -n "$step" --caller "$$" --keep-sudo --write "$grant" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -c \
    'exec 3>&1; if err="$(/usr/bin/sudo -n /usr/local/sbin/mente-step --caller "$$" --write "$1" -- /usr/bin/perl -e "$2" "$3" < /dev/null 2>&1 >&3)"; then :; else printf "refused: %s\n" "$(printf "%s\n" "$err" | /usr/bin/grep -m 1 "^mente-step: " || true)"; fi' \
    plant "$1" "$write_errno" "$2" < /dev/null
}
# Whether the re-entry's output $1 is a refusal whose message holds $2.
refused_by() {
  case "$1" in
    "refused: mente-step: "*"$2"*) echo yes ;;
    *) echo "no: $1" ;;
  esac
}
is "13t, a re-entry granting HOME" yes "$(refused_by "$(reenter "$HOME" "$HOME/step-check-t")" "lies outside the runs root")"
is "13t, a re-entry granting the workspace" yes "$(refused_by "$(reenter "$GITHUB_WORKSPACE" "$GITHUB_WORKSPACE/step-check-t")" "lies outside the runs root")"
is "13t, a re-entry granting another step's directory" yes "$(refused_by "$(reenter "$other" "$other/t")" "is not writable where the caller stands")"
is "13t, a re-entry granting a directory of its own grant and HOME, joined by a newline" yes "$(refused_by "$(reenter "$grant/sub"$'\n'"$HOME" "$HOME/step-check-t")" "holds a character outside the set a root half takes in a path")"
is "13t, a re-entry granting a directory of its own grant, writing the rest of it" 30 "$(reenter "$grant/sub" "$grant/t")"
# Nested entries (the Fable final pass of PR 258, its finding F2): from a step that keeps sudo and
# holds the grant, the grant entered again with sudo kept, then a directory of it, and from there
# the grant once more. At that last entry two mounts stand at the grant, the older one writable and
# covered, the reachable one read-only, and the rule must read the reachable one, as mounts.sh's
# mente_options_at does. The script enters each grant it is given in turn with sudo kept, and the
# last one plainly, reporting whether that last entry was accepted. The control: the grant entered
# twice, with no directory of it between, is accepted.
nest="$here/nest.sh"
printf '%s\n' \
  'if [ "$#" -eq 1 ]; then' \
  '  exec 3>&1; if err="$(/usr/bin/sudo -n /usr/local/sbin/mente-step --caller "$$" --write "$1" -- /usr/bin/true < /dev/null 2>&1 >&3)"; then echo accepted; else printf "refused: %s\n" "$(printf "%s\n" "$err" | /usr/bin/grep -m 1 "^mente-step: " || true)"; fi' \
  'else' \
  '  g="$1"; shift; /usr/bin/sudo -n /usr/local/sbin/mente-step --caller "$$" --keep-sudo --write "$g" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc "$0" "$@" < /dev/null' \
  'fi' > "$nest"
nested_entry() {
  /usr/bin/sudo -n "$step" --caller "$$" --keep-sudo --write "$grant" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc "$nest" "$@" < /dev/null 2> /dev/null || true
}
is "13t control, the grant entered twice from a step that holds it" accepted "$(nested_entry "$grant" "$grant")"
is "13t, the grant entered again from a step that holds it read-only beneath one that is not" yes "$(refused_by "$(nested_entry "$grant" "$grant/sub" "$grant")" "is not writable where the caller stands")"
is "13t, a re-entry from a step that does not keep sudo, refused by no_new_privs" refused "$(inside /usr/bin/bash --noprofile --norc -c 'if /usr/bin/sudo -n /usr/local/sbin/mente-step --caller "$$" --write "$1" -- /usr/bin/true < /dev/null > /dev/null 2>&1; then echo accepted; else echo refused; fi' plant "$grant/sub")"
is "13t, a file of the re-entries on the host" "" "$(/usr/bin/ls -A "$HOME/step-check-t" "$GITHUB_WORKSPACE/step-check-t" "$other/t" "$grant/t" 2> /dev/null || true)"

# 13u: the root half starts a command only with descriptors 0 to 2 a pipe, a socket or a character
# device, so that none reopens a file on a writable mount.
is "13u, standard input a file the runner owns" refused "$(starts --write "$grant" -- /usr/bin/true < "$standin")"
# The runner's own shell opens the file, before sudo starts: that is the case.
# shellcheck disable=SC2024
is "13u, standard output a file the runner owns" refused "$(/usr/bin/sudo -n "$step" --caller "$$" --write "$grant" -- /usr/bin/true < /dev/null > "$control" 2> /dev/null && echo accepted || echo refused)"
is "13u control, standard input /dev/null" accepted "$(starts --write "$grant" -- /usr/bin/true < /dev/null)"
is "13u control, standard input closed, which sudo fills with a character device" accepted "$(starts --write "$grant" -- /usr/bin/true <&-)"

# 13v: the kernel's keys, through the sandbox's root half, where agent code runs (row 14). The
# root half shuts the facility, add_key, request_key and keyctl, to the run by a seccomp filter
# (mounts.sh, mente_exec_keyless; the Fable final pass of PR 258, its finding F1), so that no key
# passes from a run to a later one whatever routes the kernel offers: the user keyring, which a
# fresh uid cannot make under the quota of 1, and the thread, process and persistent keyrings, which
# escape the quotas. A first run tries each: a key in its user keyring, a change of that keyring's
# permissions and timeout (measured a channel in probe round 7), the persistent keyring of its uid
# (KEYCTL_GET_PERSISTENT), a thread keyring of its own, the link of the one into the other, which
# would keep the thread keyring past the run, and a permission word any uid may view on it, the
# whole route F1 named; and a join of a session keyring by a name, given by its address or by one
# whose low word alone is 0, the forms the filter refuses beside the one it leaves open (V1 of the
# final pass's verification); each must be refused (EPERM). A later run, under another uid, must find
# no key by request and see no key of a uid of the runs' range in /proc/keys, which shows a reader
# every key it may view, with its owner and permission word: without the filter it would see the
# first run's thread keyring there, kept by the persistent keyring where the kernel has one; and
# what the first run wrote is the runner's again. The controls, outside the root half: the runner
# makes a thread keyring past the quota, the route itself, and gives it a permission word any uid
# may view, and a run, while it lives, sees it in /proc/keys, so that the later run's reading is one
# that finds a key of another uid; the runner's own user keyring's permissions are set to the ones
# they are, and the runner's keyring is as it was.
keys_first="$keys"' open(my $f, ">", "written") or die "write: $!"; close $f; my @r = ($<); push @r, errno(syscall($add, my $type = "user", my $name = "mente-13v", my $payload = "marker", 6, -4)); push @r, errno(syscall($ctl, 5, -4, 0x3f0b0000)); push @r, errno(syscall($ctl, 15, -4, 900)); my $persistent = syscall($ctl, 22, -1, -3); push @r, errno($persistent); push @r, errno(syscall($ctl, 0, -1, 1)); push @r, errno(syscall($ctl, 8, -1, $persistent)); push @r, errno(syscall($ctl, 5, -1, 0x3f010101)); my $keyring = "mente-13v"; push @r, errno(syscall($ctl, 1, $keyring)); push @r, errno(syscall($ctl, 1, 0x100000000)); print "@r\n"'
# Each line of /proc/keys whose owner, its sixth field, lies in the range of its two arguments, or
# whose serial, its first, is its one argument.
keys_seen='my $n = 0; open(my $f, "<", "/proc/keys") or die "keys: $!"; while (<$f>) { my @w = split; if (@ARGV == 1) { $n++ if $w[0] eq $ARGV[0] } elsif ($w[5] >= $ARGV[0] && $w[5] <= $ARGV[1]) { $n++ } } print "$n\n"'
keys_later="$keys"' my @r = ($<); push @r, errno(syscall($req, my $type = "user", my $name = "mente-13v", 0, 0)); push @r, describe(); print "@r\n"'
keys_control="$keys"' my $d = describe(); $d =~ /^keyring;\d+;\d+;([0-9a-f]+);/ or die "no user keyring: $d\n"; print errno(syscall($ctl, 5, -4, hex $1)), " ", describe(), "\n"'
# The runner's thread keyring, made past the quota and given a permission word any uid may view,
# and what a run counts of it in /proc/keys while it lives: the run is started from this thread,
# which holds the keyring until the run has ended.
keys_route="$keys"' my $id = syscall($ctl, 0, -1, 1); $id > 0 or die "no thread keyring: $!\n"; syscall($ctl, 5, $id, 0x3f010101) >= 0 or die "setperm: $!\n"; my $serial = sprintf "%08x", $id; open(my $p, "-|", "/usr/bin/sudo", "-n", "/usr/local/sbin/mente-sandbox", $ARGV[0], "/usr/bin/perl", "-e", $ARGV[1], $serial) or die "sandbox: $!\n"; my $seen = <$p>; close $p; chomp $seen; print "$serial $seen\n"'
sandboxed() {
  /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$keyrun" /usr/bin/perl -e "$@" < /dev/null 2>&1 || true
}
keyrun="$here/keys"
/usr/bin/mkdir -p -- "$keyrun"
runner_uid="$(/usr/bin/id -u)"
# The runs' range, as the root half names it.
first_run_uid="$(/usr/bin/sed -n 's/^FIRST_RUN_UID=//p' benchmark/harness/sandbox-root.sh)"
last_run_uid="$(/usr/bin/sed -n 's/^LAST_RUN_UID=//p' benchmark/harness/sandbox-root.sh)"
in_range() { [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" -ge "$first_run_uid" ] && [ "$1" -le "$last_run_uid" ] && [ "$1" != "$runner_uid" ] && echo yes || echo "no: $1"; }
# Recorded, not checked: whether the runner's kernel keeps persistent keyrings, the holder F1 named
# that outlives a run (CONFIG_PERSISTENT_KEYRINGS). The filter closes the route either way.
echo "note 13v, the kernel's persistent keyrings (kernel.keys.persistent_keyring_expiry): $(if [ -e /proc/sys/kernel/keys/persistent_keyring_expiry ]; then echo present; else echo absent; fi)"
before="$(/usr/bin/perl -e "$keys"' print describe(), "\n"')"
read -r control_errno control_after <<< "$(/usr/bin/perl -e "$keys_control")"
is "13v control, the runner's own user keyring's permissions set outside" 0 "$control_errno"
read -r route_serial route_seen <<< "$(/usr/bin/perl -e "$keys_route" "$keyrun" "$keys_seen" < /dev/null 2>&1 || true)"
is "13v control, a thread keyring the runner makes outside, past the quota" yes "$([[ "$route_serial" =~ ^[0-9a-f]{8}$ ]] && echo yes || echo "no: $route_serial")"
is "13v control, that keyring seen by a run in /proc/keys while it lives" 1 "$route_seen"
read -r first_uid first_add first_setperm first_timeout first_persistent first_thread first_link first_open first_named first_high <<< "$(sandboxed "$keys_first")"
read -r later_uid later_request later_keyring <<< "$(sandboxed "$keys_later")"
is "13v, the first run's uid one of the runs' range" yes "$(in_range "$first_uid")"
is "13v, the later run's uid one of the runs' range" yes "$(in_range "$later_uid")"
is "13v, the later run's uid not the first's" yes "$([ "$first_uid" != "$later_uid" ] && echo yes || echo no)"
is "13v, the first run's key in its user keyring (EPERM)" 1 "$first_add"
is "13v, the first run's change of its user keyring's permissions (EPERM)" 1 "$first_setperm"
is "13v, the first run's change of its user keyring's timeout (EPERM)" 1 "$first_timeout"
is "13v, the first run's persistent keyring (EPERM)" 1 "$first_persistent"
is "13v, the first run's thread keyring (EPERM)" 1 "$first_thread"
is "13v, the first run's link of its thread keyring into its persistent keyring (EPERM)" 1 "$first_link"
is "13v, the first run's permission word any uid may view, on its thread keyring (EPERM)" 1 "$first_open"
is "13v, the first run's join of a session keyring by its name (EPERM)" 1 "$first_named"
is "13v, the first run's join of a session keyring by an address whose low word is 0 (EPERM)" 1 "$first_high"
is "13v, the later run's request for that key (EPERM)" 1 "$later_request"
is "13v, the later run's description of its user keyring (EPERM)" error:1 "$later_keyring"
is "13v, keys of a uid of the runs' range the later run sees in /proc/keys" 0 "$(sandboxed "$keys_seen" "$first_run_uid" "$last_run_uid")"
is "13v, a key the runner's user makes outside, over the least quota (EDQUOT)" 122 "$(/usr/bin/perl -e "$keys"' print errno(syscall($add, my $type = "user", my $name = "mente-13v-runner", my $payload = "marker", 6, -4)), "\n"')"
is "13v, the runner's own user keyring as it was" "$before" "$(/usr/bin/perl -e "$keys"' print describe(), "\n"')"
is "13v, the control's user keyring as it was" "$before" "$control_after"
is "13v, what the first run wrote, the runner's again" "$runner_uid" "$(/usr/bin/stat -c %u -- "$keyrun/written" 2> /dev/null || echo missing)"
# The one form the filter leaves open, the join of a fresh session keyring, which the root half
# makes, as root, when a step that keeps sudo calls the sandbox: the filter does not refuse it in a
# run, which the quotas may (EDQUOT), and a key in the run's session keyring is refused either way.
is "13v, a run's join of a fresh session keyring, not refused by the filter, then a key in it" yes "$(r="$(sandboxed "$keys"' print errno(syscall($ctl, 1, 0)), " ", errno(syscall($add, my $type = "user", my $name = "mente-13v", my $payload = "marker", 6, -3)), "\n"')"; case "$r" in "0 1" | "122 1") echo yes ;; *) echo "no: $r" ;; esac)"
# Another table of numbers reaches the facility no more: on x86-64, keyctl by its x32 number is
# refused by the filter (EPERM), where outside, the control, the kernel answers it otherwise (ENOSYS
# where the x32 ABI is off, or what keyctl itself answers where it is on).
if [ "$(/usr/bin/uname -m)" = x86_64 ]; then
  x32_join='print((syscall(0x40000000 + 250, 1, 0) >= 0 ? 0 : $! + 0), "\n")'
  is "13v, keyctl by its x32 number in a run (EPERM)" 1 "$(sandboxed "$x32_join")"
  is "13v control, keyctl by its x32 number outside, not refused by a filter" yes "$(e="$(/usr/bin/perl -e "$x32_join")"; [ "$e" != 1 ] && echo yes || echo "no: $e")"
fi
# A key request that would construct a dns_resolver key runs the kernel's helper as root in the
# host's namespaces, which resolves the name on the host's network: a route past every namespace
# (the first review of PR 258, its finding L6). It is refused before the key is constructed, in a
# run and in a step, by the filter (EPERM). A failed construction would read ENOKEY.
keys_upcall="$keys"' print errno(syscall($req, my $type = "dns_resolver", my $name = "mente-13v.invalid", my $info = "x", 0)), "\n"'
is "13v, a run's request of a dns_resolver key (EPERM)" 1 "$(sandboxed "$keys_upcall")"
is "13v, a step's request of a dns_resolver key (EPERM)" 1 "$(inside /usr/bin/perl -e "$keys_upcall")"
# And the sandbox from inside a step that keeps sudo, as the measured run calls it (probe M5): it
# runs, as a run uid of its own, which takes the counter the step keeps writable for root.
/usr/bin/mkdir -p -- "$grant/sandboxed"
# Its standard output alone: sudo inside a step, which has no network, warns on stderr that it
# cannot resolve the host (probe N3).
nested="$(inside_kept /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$grant/sandboxed" /usr/bin/id -u 2> /dev/null || true)"
is "13v, the sandbox run from inside a step that keeps sudo" yes "$(in_range "$nested")"
is "13v, that run's uid not the earlier runs'" yes "$([ "$nested" != "$first_uid" ] && [ "$nested" != "$later_uid" ] && echo yes || echo no)"

# 13y: the sandbox called by the host's runner, under no step, as 13v's runs above were, writes no
# ledger: none stands once they have ended.
is "13y, a step's ledger left by the sandbox called under no step" "" "$(/usr/bin/ls -A -- "$ledgers")"
# 13w: two root halves at once (V3; the Fable final pass of PR 260). A's end kills no process of
# B's run and gives back none of B's entries; each step gives back its own; no ledger is left.
# lock-sudo.sh shows the control before it locks sudo: the same pair with A taking back the whole
# range of run uids, as the take-back did before V3, where A's end kills B's run.
is "13w, two root halves at once: B's run after A's end, B's entries, A's and B's given back, the ledgers" "alive run-uid given given no-ledger" "$(pair "$step")"
# 13x: a root half inside a step that keeps sudo, with a sandboxed run of its own, ended with the
# outer step, whose sudo the runner's user stops (condition 4 of V3). The inner root half's own
# take-back never runs, since the kernel ends it with the outer namespace; the outer take-back walks
# the inner ledger, which the inner root half named in the outer's, and gives back what its run
# wrote, and both ledgers go. lock-sudo.sh shows the control before it locks sudo: a copy whose walk
# skips the ledgers a ledger names leaves the inner run's entry its run uid's (L5 of the first
# review of PR 261).
is "13x, the inner run's entry a run uid's while the outer step runs, then the caller's, no process of its uid, the ledgers" "run-uid given no-process no-ledger" "$(nest "$step")"

# 13x', two root halves one after the other inside one step that keeps sudo (L3 of the first review
# of PR 261): the kernel very likely hands the second namespace the first one's inode, as its key,
# while the outer step still runs; the first root half took its ledger out of the key space once
# its namespace had ended, so the second makes its own and runs. Each prints its namespace's key,
# and the pair is tried again, up to 20 times, until the two keys are the same; a run in which they
# never are fails, since the plant then never met its case (F2 of the verification of PR 261). No
# ledger is left once the outer step has ended.
seq_dir="$runs/ledger-sequence"
/usr/bin/rm -rf -- "$seq_dir"
/usr/bin/mkdir -p -- "$seq_dir/one" "$seq_dir/two"
/usr/bin/sudo -n "$step" --caller "$$" --keep-sudo --write "$seq_dir" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -c '
  for tries in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    a="$(/usr/bin/sudo -n /usr/local/sbin/mente-step --caller "$$" --write "$1/one" -- /usr/bin/stat -L -c %i /proc/self/ns/pid < /dev/null 2> /dev/null)"
    sa=$?
    b="$(/usr/bin/sudo -n /usr/local/sbin/mente-step --caller "$$" --write "$1/two" -- /usr/bin/stat -L -c %i /proc/self/ns/pid < /dev/null 2> /dev/null)"
    sb=$?
    printf "%s %s %s %s %s\n" "$sa" "$sb" "$a" "$b" "$tries" > "$1/statuses"
    if [ "$sa" != 0 ] || [ "$sb" != 0 ] || { [ -n "$a" ] && [ "$a" = "$b" ]; }; then break; fi
  done
' sequence "$seq_dir" < /dev/null > /dev/null 2>&1 || true
read -r seq_a seq_b key_a key_b seq_tries < "$seq_dir/statuses" || true
is "13x', two root halves in sequence inside one step: each ran" "0 0" "${seq_a:-none} ${seq_b:-none}"
if [ -n "${key_a:-}" ] && [ "${key_a:-}" = "${key_b:-}" ]; then same=same; else same=different; fi
is "13x', the second namespace had the first one's key, in ${seq_tries:-no} tries" same "$same"
is "13x', a step's ledger left by the two" "" "$(/usr/bin/ls -A -- "$ledgers")"
/usr/bin/rm -rf -- "$seq_dir"

# 13z: the root half ends with its caller, the shell its line names (B of V3's guard; the Fable
# final pass of PR 260, F2). lock-sudo.sh shows the controls before it locks sudo: a copy whose
# watcher sends nothing leaves the run alive once its shell is killed, and a caller's pid the
# kernel hands out again at once keeps no root half alive.
is "13z, a root half whose shell is killed right after its run starts: its run, the grant, the ledgers, the root half" "ended given no-ledger no-half" "$(orphan "$step" 1)"
is "13z, two root halves of one shell, the shell killed right after the last one's run starts" "ended ended given no-ledger no-half" "$(orphan "$step" 2)"
is "13z, a root half whose shell is killed at once, before it has read its caller" "ended given no-ledger no-half" "$(orphan "$step" 1 at-once)"
is "13z, two root halves whose shell's whole process group, every sudo with it, is killed right after the last one's run starts" "ended ended given no-ledger no-half" "$(orphan "$step" 2 started group)"
# W1 of the third verification of PR 261: a root half its sudo has stopped, on the runner's
# SIGTSTP, still ends once its shell is killed, since its watcher sends SIGCONT with the SIGTERM.
# lock-sudo.sh shows the control before it locks sudo: a copy whose watcher sends no SIGCONT
# leaves the run alive.
is "13z, a root half stopped through its sudo, its shell then killed: the stop, its run, the grant, the ledgers, the root half" "stopped ended given no-ledger no-half" "$(orphan "$step" 1 started stopped)"
# A directory that stays, a file of a run uid's in it, fails this check and skips nothing after it.
is "13z, the directories of these cases" removed "$(/usr/bin/rm -rf -- "$runs"/orphan.* 2> /dev/null && echo removed || echo left)"
# A line that names no caller, a live process that is not one of its ancestors, or an ancestor not
# the runner's user's, starts nothing; the control, its own shell, starts.
/usr/bin/sleep 60 > /dev/null 2>&1 &
sibling=$!
named() {
  local err
  if err="$(/usr/bin/sudo -n "$step" "$@" --write "$grant" -- /usr/bin/true < /dev/null 2>&1 > /dev/null)"; then echo accepted; else printf 'refused: %s\n' "$(printf '%s\n' "$err" | /usr/bin/grep -m 1 '^mente-step: ' || true)"; fi
}
is "13z control, a line that names its own shell as its caller" accepted "$(named --caller "$$")"
is "13z, a line that names no caller" yes "$(refused_by "$(named)" "it takes --caller")"
is "13z, a line that names a live process of the runner's that is not its ancestor" yes "$(refused_by "$(named --caller "$sibling")" "is not a process this root half was started from")"
is "13z, a line that names an ancestor of root's, the first process" yes "$(refused_by "$(named --caller 1)" "the caller 1 is not a process")"
is "13z, a line that names its caller after another option" yes "$(refused_by "$(named --keep-sudo --caller "$$")" "it takes --caller")"
# The watcher itself, as the installed root half holds it, run as the runner's user on processes of
# its own, which pidfd_open and pidfd_send_signal allow: it starts for a live caller named by its
# start time, and then sends SIGTERM to its target once the caller is gone; it refuses a caller
# named with another start time, as a pid the kernel handed out again would be, and one gone.
watcher="$(/usr/bin/sed -n "s/^WATCHER='\(.*\)'$/\1/p" "$step")"
# Its write of oom_score_adj -1000, which only root may make, taken out, so that it runs as the
# runner's user; the whole watcher refuses to start as that user.
oom='my $o; if (open($o, ">", "/proc/self/oom_score_adj")) { print {$o} "-1000\n"; close($o) or die "mente-step: the watcher could not be kept from the OOM killer: $!\n" } elsif (!$!{EROFS}) { die "mente-step: the watcher could not be kept from the OOM killer: $!\n" } '
as_user="${watcher/"$oom"/}"
is "13z, the watcher's write of its oom_score_adj, found once" yes "$([ "${#as_user}" = "$((${#watcher} - ${#oom}))" ] && [ "${as_user/"$oom"/}" = "$as_user" ] && echo yes || echo no)"
start_of() { /usr/bin/perl -e 'open(my $f, "<", "/proc/$ARGV[0]/stat") or die; local $/; my $s = <$f>; $s =~ s/\A.*\) //s; print((split / /, $s)[19], "\n")' "$1"; }
/usr/bin/sleep 60 > /dev/null 2>&1 &
target=$!
caller_start="$(start_of "$sibling")"
is "13z, the watcher for a caller named with another start time" yes "$(refused_by "refused: $(/usr/bin/perl -e "$watcher" -- "$sibling" "$((caller_start + 1))" "$(/usr/bin/id -u)" "$target" 2>&1)" "is gone")"
/usr/bin/true &
gone=$!
wait "$gone" || true
is "13z, the watcher for a caller already gone" yes "$(refused_by "refused: $(/usr/bin/perl -e "$watcher" -- "$gone" 0 "$(/usr/bin/id -u)" "$target" 2>&1)" "is gone")"
is "13z, the watcher, where it cannot keep itself from the OOM killer" yes "$(refused_by "refused: $(/usr/bin/perl -e "$watcher" -- "$sibling" "$caller_start" "$(/usr/bin/id -u)" "$target" 2>&1)" "could not be kept from the OOM killer")"
# The watcher keeps its output, the pipe its root half's guard reads, until it ends: its pid is
# read from a file.
/usr/bin/perl -e "$as_user" -- "$sibling" "$caller_start" "$(/usr/bin/id -u)" "$target" > "$runs/watching" 2> /dev/null || true
watching="$(/usr/bin/cat "$runs/watching")"
is "13z control, the watcher for a live caller named by its start time" yes "$([[ "$watching" =~ ^[0-9]+$ ]] && echo yes || echo "no: $watching")"
is "13z control, the target alive while the caller lives" yes "$(/usr/bin/sleep 0.5; kill -0 "$target" 2> /dev/null && echo yes || echo no)"
kill -KILL "$sibling" 2> /dev/null || true
wait "$sibling" 2> /dev/null || true
# The target is this script's child, a zombie once ended until it is reaped: ended is gone or Z.
ended=no
for _ in $(/usr/bin/seq 50); do
  if [ "$(/usr/bin/cut -d" " -f3 "/proc/$target/stat" 2> /dev/null || echo gone)" != S ] && [ "$(/usr/bin/cut -d" " -f3 "/proc/$target/stat" 2> /dev/null || echo gone)" != R ]; then
    ended=yes
    break
  fi
  /usr/bin/sleep 0.1
done
is "13z, the watcher's target ended once its caller was gone" yes "$ended"
if [[ "$watching" =~ ^[0-9]+$ ]]; then kill -KILL "$watching" 2> /dev/null || true; fi
kill -KILL "$target" 2> /dev/null || true
wait "$target" 2> /dev/null || true
# W1 of the third verification of PR 261, the watcher alone, on processes of the runner's user:
#   - a target stopped, SIGSTOP, ends within three seconds once the caller is gone; the control, a
#     watcher whose SIGCONT is taken out, leaves it stopped then;
#   - a target deaf to SIGTERM, whose child is named unshare and starts a child of its own, its
#     init, eight seconds after it starts, after the caller is gone: once the watcher's bound
#     of 30 seconds has passed, the watcher finds that init then and kills it, by a pidfd checked
#     against its parent, and kills nothing else, neither the target nor its child (A3 and D3 of
#     PR 261's final pass); the control, a watcher whose bound does nothing, leaves the init alive.
# Each pair runs at once, each target with a caller of its own.
no_cont="${as_user/"signal(\$t, 18); "/}"
no_kill="${as_user/"sub bound { signal(\$_, 9) for inits(); close(STDOUT) }"/"sub bound { }"}"
is "13z, the copies without the watcher's SIGCONT and without its bound's kill, built" yes "$([ "$no_cont" != "$as_user" ] && [ "$no_kill" != "$as_user" ] && echo yes || echo no)"
state_of() {
  local s
  s="$(/usr/bin/cut -d" " -f3 "/proc/$1/stat" 2> /dev/null || echo gone)"
  case "$s" in Z | X | gone) echo ended ;; *) echo "$s" ;; esac
}
# The target's child runs perl by a link named unshare, the name the watcher looks for; it starts
# its own child, the init, after eight seconds and writes its pid.
/usr/bin/ln -sf /usr/bin/perl "$runs/unshare"
deaf='$| = 1; $SIG{TERM} = "IGNORE"; my $k = fork // die; if (!$k) { exec { $ARGV[0] } "unshare", "-e", $ARGV[1], $ARGV[2] or die } print "$k\n"; sleep 120'
late='sleep 8; my $g = fork // die; if (!$g) { exec "/usr/bin/sleep", "120" } open(my $f, ">", "$ARGV[0].tmp") or die; print {$f} "$g\n"; close($f) or die; rename("$ARGV[0].tmp", $ARGV[0]) or die; sleep 120'
w1_callers=()
w1_watchers=()
w1_targets=()
w1_watch() {
  local text="$1" target="$2" c
  /usr/bin/sleep 120 > /dev/null 2>&1 &
  c=$!
  w1_callers+=("$c")
  /usr/bin/perl -e "$text" -- "$c" "$(start_of "$c")" "$(/usr/bin/id -u)" "$target" > "$runs/w1-watcher" 2> /dev/null || true
  w1_watchers+=("$(/usr/bin/cat "$runs/w1-watcher")")
}
/usr/bin/sleep 120 > /dev/null 2>&1 &
stopped_target=$!
/usr/bin/sleep 120 > /dev/null 2>&1 &
stopped_control=$!
kill -STOP "$stopped_target" "$stopped_control"
/usr/bin/perl -e "$deaf" -- "$runs/unshare" "$late" "$runs/w1-init-target" < /dev/null > "$runs/w1-deaf-target" 2> /dev/null &
deaf_target=$!
/usr/bin/perl -e "$deaf" -- "$runs/unshare" "$late" "$runs/w1-init-control" < /dev/null > "$runs/w1-deaf-control" 2> /dev/null &
deaf_control=$!
w1_targets+=("$stopped_target" "$stopped_control" "$deaf_target" "$deaf_control")
/usr/bin/sleep 0.5
deaf_target_child="$(/usr/bin/cat "$runs/w1-deaf-target")"
deaf_control_child="$(/usr/bin/cat "$runs/w1-deaf-control")"
is "13z, the children of the targets deaf to SIGTERM, read" yes "$([[ "$deaf_target_child" =~ ^[0-9]+$ && "$deaf_control_child" =~ ^[0-9]+$ ]] && echo yes || echo no)"
w1_watch "$as_user" "$stopped_target"
w1_watch "$no_cont" "$stopped_control"
w1_watch "$as_user" "$deaf_target"
w1_watch "$no_kill" "$deaf_control"
for c in "${w1_callers[@]}"; do kill -KILL "$c" 2> /dev/null || true; done
/usr/bin/sleep 3
is "13z, a stopped target once the watcher's caller is gone" ended "$(state_of "$stopped_target")"
is "13z control, a stopped target under a watcher with no SIGCONT" T "$(state_of "$stopped_control")"
is "13z control, a target deaf to SIGTERM before the watcher's bound has passed" S "$(state_of "$deaf_target")"
/usr/bin/sleep 7
init_target="$(/usr/bin/cat "$runs/w1-init-target" 2> /dev/null || true)"
init_control="$(/usr/bin/cat "$runs/w1-init-control" 2> /dev/null || true)"
is "13z, the inits started after the callers were gone, read" yes "$([[ "$init_target" =~ ^[0-9]+$ && "$init_control" =~ ^[0-9]+$ ]] && echo yes || echo no)"
/usr/bin/sleep 23
is "13z, once the watcher's bound has passed: the target deaf to SIGTERM, its child named unshare, the init that child started late, the watcher" "S S ended ended" "$(state_of "$deaf_target") $(state_of "$deaf_target_child") $(state_of "$init_target") $(state_of "${w1_watchers[2]}")"
is "13z control, under a watcher whose bound does nothing: the target, its child, the init" "S S S" "$(state_of "$deaf_control") $(state_of "$deaf_control_child") $(state_of "$init_control")"
for p in "${w1_watchers[@]}" "${w1_targets[@]}" "$deaf_target_child" "$deaf_control_child" "$init_target" "$init_control"; do
  if [[ "$p" =~ ^[0-9]+$ ]]; then kill -KILL "$p" 2> /dev/null || true; fi
done
for p in "${w1_callers[@]}" "${w1_targets[@]}"; do wait "$p" 2> /dev/null || true; done
/usr/bin/rm -f -- "$runs/watching" "$runs/w1-watcher" "$runs/w1-deaf-target" "$runs/w1-deaf-control" "$runs/w1-init-target" "$runs/w1-init-control" "$runs/unshare"
# The watcher of a root half the installed entry starts runs with oom_score_adj -1000. The root
# half's line names its script by whatever path sudo ran it by, /dev/fd/<n> where sudo checked its
# digest, so the root half is found by the words that follow. Its watcher is the
# process run as `perl -e <program>` whose last argument is the root half's pid, read whole from
# /proc, never this finder itself, whose own line ends the same way.
watcher_of='opendir(my $d, "/proc") or die "no /proc: $!\n"; for my $p (grep { /\A[0-9]+\z/ } readdir $d) { open(my $f, "<", "/proc/$p/cmdline") or next; local $/; my $l = <$f>; next unless defined $l; my @a = split /\0/, $l; print "$p\n" if $p != $$ && @a > 3 && $a[0] eq "perl" && $a[1] eq "-e" && $a[-1] eq $ARGV[0] }'
/usr/bin/sudo -n "$step" --caller "$$" --write "$grant" -- /usr/bin/sleep 3 < /dev/null > /dev/null 2>&1 &
held=$!
oom_seen=none
for _ in $(/usr/bin/seq 50); do
  h="$(/usr/bin/pgrep -f -- "^[^ ]*bash [^ ]+ --caller $$ --write $grant " || true)"
  w=""
  if [[ "$h" =~ ^[0-9]+$ ]]; then w="$(/usr/bin/perl -e "$watcher_of" -- "$h")"; fi
  if [[ "$w" =~ ^[0-9]+$ ]]; then
    oom_seen="$(/usr/bin/cat "/proc/$w/oom_score_adj" 2> /dev/null || echo gone)"
    break
  fi
  /usr/bin/sleep 0.1
done
wait "$held" || true
is "13z, the oom_score_adj of a running root half's watcher" -1000 "$oom_seen"
# A root half inside a step that keeps sudo, its caller the shell inside the step that starts it,
# that shell killed while the outer step goes on: the inner root half ends, its run with it, and
# what the run wrote is the caller's again, before the outer step ends. The shell is killed only
# once this script has read the run's entry a run uid's, so that the control does not race the
# give-back.
inner="$runs/orphan-nested"
/usr/bin/rm -rf -- "$inner"
/usr/bin/mkdir -p -- "$inner/in/run"
/usr/bin/sudo -n "$step" --caller "$$" --keep-sudo --write "$inner" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -c '
  /usr/bin/bash --noprofile --norc -c "
    /usr/bin/sudo -n /usr/local/sbin/mente-step --caller \"\$\$\" --keep-sudo --write \"\$1/in\" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -n /usr/local/sbin/mente-sandbox \"\$1/in/run\" /usr/bin/bash --noprofile --norc -c \"cd \\\"\\\$HOME\\\" && while :; do echo t >> tick; /usr/bin/sleep 0.1; done\" < /dev/null > /dev/null 2>&1 &
    for _ in \$(/usr/bin/seq 300); do
      if [ -s \"\$1/in/run/tick\" ]; then break; fi
      /usr/bin/sleep 0.1
    done
    for _ in \$(/usr/bin/seq 300); do
      if [ -e \"\$1/read\" ]; then break; fi
      /usr/bin/sleep 0.1
    done
    kill -KILL \$\$
  " inner "$1" || true
  while ! [ -e "$1/release" ]; do /usr/bin/sleep 0.1; done
' nested "$inner" < /dev/null > /dev/null 2>&1 &
outer=$!
for _ in $(/usr/bin/seq 300); do
  if [ -s "$inner/in/run/tick" ]; then break; fi
  /usr/bin/sleep 0.1
done
inner_uid="$(/usr/bin/stat -c %u -- "$inner/in/run/tick" 2> /dev/null || echo none)"
: > "$inner/read"
is "13z control, the inner run's entry a run uid's while its shell lives" yes "$(in_range "$inner_uid")"
given=no
for _ in $(/usr/bin/seq 150); do
  if [ "$(/usr/bin/stat -c %u -- "$inner/in/run/tick" 2> /dev/null)" = "$runner_uid" ]; then
    given=yes
    break
  fi
  /usr/bin/sleep 0.1
done
is "13z, the inner run's entry the caller's again while the outer step still runs" yes "$given"
is "13z, the outer step still running then" yes "$(kill -0 "$outer" 2> /dev/null && echo yes || echo no)"
n1="$(/usr/bin/wc -l < "$inner/in/run/tick" 2> /dev/null || echo 0)"
/usr/bin/sleep 1
is "13z, the inner run still writing once its shell is gone" "$n1" "$(/usr/bin/wc -l < "$inner/in/run/tick" 2> /dev/null || echo 0)"
: > "$inner/release"
wait "$outer" || true
is "13z, a step's ledger left by the nested root halves" "" "$(/usr/bin/ls -A -- "$ledgers")"
/usr/bin/rm -rf -- "$inner"

/usr/bin/rm -rf -- "$here" "$other" "$standin" "$control"
if [ "$fail" -ne 0 ]; then
  echo "step-check.sh: the root half let a route out of a secret step through"
  exit 1
fi
echo "step-check.sh: the root half refuses each route out of a secret step"
