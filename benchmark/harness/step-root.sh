#!/bin/bash
# A secret step's root half (Step 3b, K1). benchmark/harness/lock-sudo.sh installs a root-owned copy
# at /usr/local/sbin/mente-step, the second command sudo still runs for the runner's user once a job
# is set up. A step that holds a secret runs its command through it, so that the kernel, not the
# command's own care, holds every write: the command runs in its own mount, PID, IPC and network
# namespaces, where every mount is read-only but the directories the step's line grants it, each
# bound on itself and following no link, and a private /tmp, /run, /dev/shm and mqueue.
#
#   sudo -n /usr/local/sbin/mente-step --caller "$$" [--keep-sudo] [--write <dir>]... -- <command> [args...]
#
# A step with no --write, such as the corpus check, gets every mount read-only.
#
# It takes nothing from its caller that would let the caller act as root, nor more than the caller
# already holds, so that a call from inside a step only narrows (K-a, measured):
#   - the user it drops to is the one sudo names as the caller (SUDO_UID, SUDO_GID), never root;
#   - every path it takes, each --write and each of its configuration's, holds only the characters
#     of mounts.sh's mente_path_ok, a newline never among them, checked before anything else of it,
#     so that the grants it hands its namespace, one a line, are the grants it checked;
#   - each --write must be a real directory of the caller's, strictly under the runs root of
#     /etc/mente-sandbox.conf, and writable in the caller's own mount table, which sudo keeps: a
#     directory the caller holds read-only stays read-only, and $HOME or the workspace is refused;
#   - descriptors 0, 1 and 2 must each be a pipe, a socket or a character device, since a file
#     reopened through /proc/self/fd reaches its own mount, writable on the host (measured);
#   - it opens nothing as root but its configuration and the shared mount code, whose SHA-256 it
#     carries below and checks before it sources it, so that sudo's digest of this file covers that
#     one too;
#   - it drops with --no-new-privs unless --keep-sudo, which the policy allows only for a step whose
#     command runs the benchmark's sandbox, itself through sudo;
#   - the command starts with descriptors 0, 1 and 2 alone, no core file, the environment of PATH
#     alone, and the kernel's keys shut to it by mounts.sh's mente_exec_keyless: a fresh session
#     keyring root owns, and a seccomp filter that refuses add_key, request_key and keyctl but that
#     join, which the sandbox's root half makes when the step calls it (W4 and row 14; the Fable
#     final pass of PR 258, its finding F1);
#   - everything after `--` is the command, which runs only after the drop, as the child of a
#     process of the caller's that reaps every process of the namespace left to it, so that no
#     orphan stays a zombie, and that the command is not the namespace's init, to which the kernel
#     delivers no signal it has no handler for.
#
# Inside, as root, before the drop: each grant is bound on itself and must then be the directory
# checked above, by its device and inode, so that a path swapped between the check and the bind is
# refused, but for a component swapped to a link when the identity is read, back for the second
# reading of the real path and in again at the bind: a window only the caller can use, which binds
# the caller's own directory, read-only to it in a step's table, where the layer behind the rule
# refuses a grant that is not rw. /dev/null is bound over /dev/fuse, so that no FUSE mount, which follows links and could
# swap a directory for a link between this check and a bind, can be made there (W2). Every reachable
# mount is then remounted read-only and nosuid, each grant `remount,bind,nosymfollow,nosuid`, and
# the table read afresh must show exactly that, or it stops: no set-user-ID program of the image
# runs as its owner in a step, but sudo itself in a --keep-sudo step, bound on its own file with the
# bit honoured (the first review of PR 258, its finding L5). The grants' spelling names neither rw
# nor ro, so libmount keeps the flag a grant inherited: the rule below is the boundary, and the check
# that each grant is rw the layer behind it; lock-sudo.sh shows, before it locks sudo, that an entry
# without the rule and with an rw remount writes the host's files (13t's control).
set -euo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin
CONF=/etc/mente-sandbox.conf
MOUNTS=/usr/local/lib/mente/mounts.sh
MOUNTS_SHA256=53b04b0d8423a745692dfbf991b4ad02b267caabbafc9c8cabc4a81ae94df72a
# The runs' uids, FIRST_RUN_UID to LAST_RUN_UID in sandbox-root.sh (the harness's tests hold the two
# to one range): every process of a sandboxed run is one of them, and nothing else is.
FIRST_RUN_UID=1900000000
LAST_RUN_UID=1900999999
# The directory of the sandbox's counter of run uids, RUN_UIDS in sandbox-root.sh (the harness's
# tests hold the two to one directory).
RUN_UIDS_DIR=/var/lib/mente
# The counter itself, whose lock also orders the ledgers below.
RUN_UIDS="$RUN_UIDS_DIR/next-run-uid"
# The steps' ledgers of run uids, STEP_LEDGERS in sandbox-root.sh (V3 of the gate classes' design,
# the Fable final pass of PR 260): one directory, root's, 0700, for each step's root half, named
# <key>.<tag>: the key is the inode of the step's PID namespace, which the kernel gives and no
# process of the step can choose, and the tag is its root half's own, a random UUID of
# the kernel's, so that a name, which the kernel's reuse of an inode cannot make twice, names the
# ledger of one root half alone (V2 of the verification of PR 261). The sandbox's root
# half, called inside a step, writes there the uid it takes, under the counter's lock, before any
# process runs as it; a step's root half writes there the name of a root half it starts inside
# itself. So a step's take-back kills and gives back the run uids of its own runs alone, never
# those of a step beside it.
LEDGERS="$RUN_UIDS_DIR/step-uids"

refuse() {
  echo "mente-step: $1" >&2
  exit 2
}

uid="${SUDO_UID:-}"
gid="${SUDO_GID:-}"
if [ "$(id -u)" != 0 ] || ! [[ "$uid" =~ ^[0-9]+$ && "$gid" =~ ^[0-9]+$ ]] || [ "$uid" = 0 ] || [ "$gid" = 0 ]; then
  refuse "run it through sudo as the runner's user; it never runs a command as root"
fi

# The caller (B of V3's guard; the Fable final pass of PR 260, F2): on a timeout or a cancellation
# the runner signals the step's shell alone, never the sudo it waits for, so the root half must end
# itself once that shell is gone. Its line names the shell, `--caller "$$"`, first, which the policy
# requires of every line that enters a root half; before anything else of it, as root:
#   - the caller must be one of its ancestors, walked from its own parent (sudo) up the real parent
#     chain in /proc, and a process of the runner's user (SUDO_UID); a pid that names any other
#     process, and no --caller, are refused;
#   - the caller is known by its pid and its start time, field 22 of /proc/<pid>/stat, read in that
#     walk; the watcher then opens a pidfd of it, reads the start time again and finds the pidfd not
#     yet readable, or refuses: a caller already gone, or a pid reused between the walk and the
#     open, starts nothing;
#   - the watcher, a process of root's in its own session, holds that pidfd and one of this root
#     half; once the caller's is readable, the caller gone whatever ended it, it sends SIGTERM to
#     this root half through its pidfd, whose stop ends the namespace and gives the grants back.
#     It ends once this root half has ended. A pidfd names one process for its life, so a pid the
#     kernel hands out again after the caller keeps nothing alive, and a poll's window there is none.
# What ends the step's namespace, whatever ends or stops a process of the chain (the design page
# of PR 261's final pass, its findings A1 to A4, and its review, D1 to D5); each link is the
# kernel's where one exists:
#   - the namespace's init stays root's and never changes its credentials: it runs the reaper as
#     root, and only the reaper's child drops to the caller. So the parent-death signal unshare's
#     --kill-child gives it holds for its whole life, where a change of its user would clear it
#     (prctl(2); A1), and no process of the caller's may signal it, but SIGCONT, or attach to it;
#   - unshare is started by a launcher that gives it a parent-death signal of its own, SIGKILL,
#     and then checks that this root half is still its parent: whatever ends this root half, root,
#     the kernel, the OOM killer or its own error, ends unshare, then init, and init's end the
#     kernel follows by SIGKILL to every other process of the namespace (A4);
#   - the watcher sends SIGCONT with its SIGTERM, so that a root half stopped, as sudo's relay of
#     SIGTSTP stops it, takes the SIGTERM; if this root half has not ended 30 seconds later, the
#     watcher looks for init then, as the child of this root half's unshare, each by a pidfd
#     checked against its parent, sends it SIGKILL, and closes its end of the pipe below. It kills
#     nothing else, so that a take-back that is only slow runs on (A3);
#   - the watcher's oom_score_adj is -1000, written before it forks, or it refuses, so that the
#     OOM killer never picks it; but for a /proc mounted read-only, as a step's root half mounts it
#     for every process in the step: a root half started inside a step, whose watcher cannot write
#     it there, ends with that step, whose own root half's watcher holds -1000;
#   - the watcher holds the one writing end of a pipe whose reading end init holds: init tests it
#     before it forks the command, and then as it reaps, and ends once the watcher is gone,
#     whatever ended it, and with it the namespace; this root half then finds the pipe ended and
#     fails (A2). No job table of bash is read for it;
#   - this root half gives nothing back until init, named by its pid and its start time, is gone
#     or a zombie: the kernel completes init's exit only once every other process of the
#     namespace, those of nested ones included, has ended (D1).
# One premise is trusted: a watcher held stopped, which only root can do (it has its own session,
# and F4 keeps its cgroup from this user), notices nothing until it is continued.
# Until the stop below is set, a SIGTERM ends this root half by the kernel's own default. It has
# started its watcher alone by then, which ends with it, and has made nothing that outlives it. A
# handler would run in the command substitutions of the checks below, and break the one it comes in
# (docs/escapes/give-back-cut-by-a-trapped-signal.md).
[ "${1:-}" = --caller ] && [ "$#" -ge 2 ] || refuse "it takes --caller \"\$\$\" first, the shell its line runs in, with which it ends"
caller="$2"
shift 2
[[ "$caller" =~ ^[1-9][0-9]{0,9}$ ]] || refuse "--caller takes the shell's process id"
# Field 4 (the parent) and field 22 (the start time) of /proc/<pid>/stat, read past the command's
# name, which may hold spaces and parentheses.
stat_fields() {
  local s f
  s="$(cat -- "/proc/$1/stat" 2> /dev/null)" || return 1
  s="${s##*) }"
  read -r -a f <<< "$s"
  [ "${#f[@]}" -ge 20 ] || return 1
  printf '%s %s\n' "${f[1]}" "${f[19]}"
}
caller_start=""
p="$PPID"
for _ in $(seq 64); do
  fields="$(stat_fields "$p")" || break
  read -r parent start <<< "$fields"
  if [ "$p" = "$caller" ]; then
    caller_start="$start"
    break
  fi
  [[ "$parent" =~ ^[1-9][0-9]*$ ]] || break
  p="$parent"
done
[[ "$caller_start" =~ ^[0-9]+$ ]] || refuse "the caller $caller is not a process this root half was started from"
# Perl's own text, which this shell does not expand.
# shellcheck disable=SC2016
WATCHER='use POSIX (); my ($caller, $start, $uid, $target) = @ARGV; sub fields { open(my $f, "<", "/proc/$_[0]/stat") or return; local $/; my $s = <$f>; my ($n) = $s =~ /\((.*)\) /s; $s =~ s/\A.*\) //s; my @f = split / /, $s; return ($f[1], $f[19], $f[0], $n) } sub ruid { open(my $f, "<", "/proc/$_[0]/status") or return ""; while (<$f>) { return $1 if /^Uid:\s+(\d+)/ } return "" } sub ready { my $in = ""; vec($in, $_, 1) = 1 for @_; my $n = select(my $out = $in, undef, undef, 0); return $n > 0 } sub signal { syscall(424, $_[0], $_[1], 0, 0) } sub ended { my ($fd, $wait) = @_; my $until = time + $wait; while (1) { my $in = ""; vec($in, $fd, 1) = 1; my $left = $until - time; return 0 if $left < 0; my $n = select(my $out = $in, undef, undef, $left); return 1 if $n > 0; next if $n < 0 && $!{EINTR}; return 0 } } my $c = syscall(434, $caller + 0, 0); $c >= 0 or die "mente-step: the caller $caller is gone\n"; my $t = syscall(434, $target + 0, 0); $t >= 0 or die "mente-step: no pidfd of the root half: $!\n"; sub kids { open(my $f, "<", "/proc/$_[0]/task/$_[0]/children") or return; my $l = <$f>; return split " ", defined $l ? $l : "" } sub inits { my @k; for my $u (kids($target)) { my $uf = syscall(434, $u + 0, 0); next if $uf < 0; my ($up, undef, undef, $name) = fields($u); next unless defined $up && $up == $target && defined $name && $name eq "unshare"; my @i; for my $p (kids($u)) { my $k = syscall(434, $p + 0, 0); next if $k < 0; my ($pp) = fields($p); push @i, $k if defined $pp && $pp == $u } push @k, @i unless ready($uf) || ready($t) } return @k } sub bound { signal($_, 9) for inits(); close(STDOUT) } my (undef, $now) = fields($caller); defined $now && $now eq $start && !ready($c) or die "mente-step: the caller $caller is gone\n"; ruid($caller) eq $uid or die "mente-step: the caller $caller is not a process of the user sudo names\n"; my $o; if (open($o, ">", "/proc/self/oom_score_adj")) { print {$o} "-1000\n"; close($o) or die "mente-step: the watcher could not be kept from the OOM killer: $!\n" } elsif (!$!{EROFS}) { die "mente-step: the watcher could not be kept from the OOM killer: $!\n" } defined(my $w = fork) or die "mente-step: cannot fork: $!\n"; if ($w) { print "$w\n"; exit 0 } POSIX::setsid(); open(STDIN, "<", "/dev/null"); open(STDERR, ">", "/dev/null"); while (1) { my $in = ""; vec($in, $c, 1) = 1; vec($in, $t, 1) = 1; my $n = select(my $out = $in, undef, undef, undef); next if $n < 0 && $!{EINTR}; if ($n < 0 || (vec($out, $c, 1) && !vec($out, $t, 1))) { signal($t, 18); signal($t, 15); bound() unless ended($t, 30) } exit 0 }'
exec {watch_fd}< <(exec perl -e "$WATCHER" -- "$caller" "$caller_start" "$uid" "$$")
read -r watcher <&"$watch_fd" || watcher=""
[[ "$watcher" =~ ^[0-9]+$ ]] || refuse "the caller's watcher did not start"

keep=false
grants=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --keep-sudo)
      keep=true
      shift
      ;;
    --write)
      [ "$#" -ge 2 ] || refuse "--write takes a directory"
      grants+=("$2")
      shift 2
      ;;
    --)
      shift
      break
      ;;
    *) refuse "it takes no option $1" ;;
  esac
done
[ "$#" -ge 1 ] || refuse "usage: mente-step --caller \"\$\$\" [--keep-sudo] --write <dir>... -- <command> [args...]"

[ -f "$CONF" ] && [ "$(stat -c %u:%a -- "$CONF")" = "0:644" ] || refuse "$CONF is missing or not root's alone; benchmark/harness/lock-sudo.sh writes it"
[ -f "$MOUNTS" ] && [ "$(stat -c %u:%a -- "$MOUNTS")" = "0:644" ] || refuse "$MOUNTS is missing or not root's alone; benchmark/harness/lock-sudo.sh installs it"
[ "$(sha256sum < "$MOUNTS" | cut -d' ' -f1)" = "$MOUNTS_SHA256" ] || refuse "$MOUNTS is not the mount code this entry was installed with"
# shellcheck source=benchmark/harness/mounts.sh
source "$MOUNTS"

# The runs root: the one `runs` line of the configuration, a real directory.
runs=""
while read -r kind path rest; do
  [ -n "$kind" ] || continue
  [ -z "$rest" ] && [[ "$path" == /* ]] || refuse "$CONF holds a line it does not read: $kind $path $rest"
  mente_path_ok "$path" || refuse "$CONF names a path with a character outside the set a root half takes in a path"
  case "$kind" in
    hide) ;;
    runs)
      [ -z "$runs" ] || refuse "$CONF names two runs roots"
      runs="$path"
      ;;
    *) refuse "$CONF holds a line it does not read: $kind" ;;
  esac
done < "$CONF"
[ -n "$runs" ] && [ -d "$runs" ] && [ "$(realpath -e -- "$runs")" = "$runs" ] || refuse "$CONF names no runs root that is a real directory"

# Descriptors 0 to 2: each a pipe, a socket or a character device.
for fd in 0 1 2; do
  kind="$(stat -L -c %F "/proc/$$/fd/$fd" 2> /dev/null || echo closed)"
  case "$kind" in
    fifo | socket | "character special file") ;;
    *) refuse "descriptor $fd is a $kind, not a pipe, a socket or a character device" ;;
  esac
done

# Each grant: a path of the one set, a real directory of the caller's, strictly under the runs root,
# writable where the caller stands; then its device and inode, read between two readings of its real
# path, which the namespace checks again once it has bound it. A grant named twice is one grant.
seen=""
ids=""
for g in "${grants[@]}"; do
  # The narrowing rule (K-a), from here; lock-sudo.sh builds 13t's control without it.
  mente_path_ok "$g" || refuse "the grant $(printf %q "$g") holds a character outside the set a root half takes in a path"
  [ -d "$g" ] && ! [ -L "$g" ] && [ "$(realpath -e -- "$g")" = "$g" ] || refuse "the grant $g is no real directory, named as its real path"
  case "$g/" in "$runs"/?*) ;; *) refuse "the grant $g lies outside the runs root $runs" ;; esac
  [ "$(stat -c %u -- "$g")" = "$uid" ] || refuse "the grant $g is not the caller's"
  opts="$(mente_options_at "$g")"
  case "$opts," in rw,*) ;; *) refuse "the grant $g is not writable where the caller stands ($opts)" ;; esac
  # The narrowing rule, to here.
  id="$(stat -c %d:%i -- "$g")"
  [ "$(realpath -e -- "$g")" = "$g" ] || refuse "the grant $g changed while it was checked"
  case $'\n'"$seen" in
    *$'\n'"$g"$'\n'*) ;;
    *)
      seen+="$g"$'\n'
      ids+="$id $g"$'\n'
      ;;
  esac
done

# The ledger's directory and the counter, root's alone, as lock-sudo.sh made them; the key of the
# namespace this root half is called in, a parent step's if it is called inside one.
[ -d "$LEDGERS" ] && ! [ -L "$LEDGERS" ] && [ "$(stat -c %u:%a -- "$LEDGERS")" = "0:755" ] || refuse "$LEDGERS is missing or not root's alone; benchmark/harness/lock-sudo.sh makes it"
[ -f "$RUN_UIDS" ] && ! [ -L "$RUN_UIDS" ] && [ "$(stat -c %u:%a -- "$RUN_UIDS")" = "0:600" ] || refuse "$RUN_UIDS is missing or not root's alone; benchmark/harness/lock-sudo.sh writes it"
parent_key="$(stat -L -c %i /proc/self/ns/pid)"
[[ "$parent_key" =~ ^[0-9]+$ ]] || refuse "its PID namespace names no inode"

# No process of the command outlives the step: on a signal sudo relays that would end this root half
# (SIGTERM, SIGINT, SIGHUP, SIGUSR1 or SIGUSR2; bash itself ignores SIGQUIT), or on a SIGALRM from
# anyone else, this kills the namespace's first process, and the kernel every other with it. sudo
# relays no SIGALRM: on its own it sends this root half SIGHUP and SIGTERM, and SIGKILL two seconds
# later. This root half has no time limit of its own: the step's timeout-minutes is that.
ns=""
stopped=false
# Whether unshare is still there, by the kernel's word (mounts.sh).
running() { mente_child_lives "$ns"; }
# The namespace's first process alone, which unshare then reaps before it ends, so that no process
# of the namespace is left a zombie of the host; unshare itself only if that process is not yet
# there, which its parent-death signal then ends. unshare is continued first, so that one held
# stopped, as sudo's relay of SIGTSTP to the group may hold it, reaps init and lets the take-back
# run (P5 of the design page).
stop() {
  stopped=true
  if running; then
    kill -CONT -- "$ns" 2> /dev/null || true
    pkill -KILL -P "$ns" 2> /dev/null || kill -KILL -- "$ns" 2> /dev/null || true
  fi
}
# Whether the namespace has ended (D1 of the design review of PR 261): its init, named by its pid
# and its start time, is gone, another process, or a zombie, and the kernel completes init's exit
# only once every other process of the namespace has ended. Never by the namespace's inode, which
# the kernel hands to the next namespace at once. Default-deny (the Fable verification of 6612bd6e,
# its first two lows): an init never seen is never taken to have ended, whether unshare then ended
# by itself or was killed, by root or by this root half's own stop in the same moment; and init
# reads as gone only where its stat is found missing, ENOENT, never where the reader could not run
# or read it whole.
# Perl's own text, which this shell does not expand.
# shellcheck disable=SC2016
READ_STAT='open(my $f, "<", $ARGV[0]) or exit($!{ENOENT} ? 3 : 1); local $/; my $s = <$f>; defined $s && length $s or exit 1; print $s'
init_pid=""
init_start=""
ns_empty() {
  local s rc
  local -a f=()
  [ -n "$init_pid" ] || return 1
  s="$(/usr/bin/perl -e "$READ_STAT" "/proc/$init_pid/stat")"
  rc=$?
  [ "$rc" != 3 ] || return 0
  [ "$rc" = 0 ] || return 1
  s="${s##*) }"
  read -r -a f <<< "$s"
  [[ "${f[19]:-}" =~ ^[0-9]+$ ]] || return 1
  [ "${f[19]}" != "$init_start" ] || [ "${f[0]}" = Z ] || [ "${f[0]}" = X ]
}
# This step's tag, no other's: a random UUID of the kernel's, for which no file is made that a signal
# before the stop is set would leave behind.
tag=""
read -r tag < /proc/sys/kernel/random/uuid || refuse "the kernel gave the step no tag"
tag="${tag//-/}"
[[ "$tag" =~ ^[0-9a-f]{32}$ ]] || refuse "the kernel gave the step no tag of 32 hexadecimal digits"
# The namespace's init, root's to its end (the first review of PR 258, its finding L2; A1 of PR
# 261's final pass): it takes the descriptor of the watcher's pipe first and marks it to close on
# exec, so that the command never holds it; ends at once, before it forks the command, where the
# pipe has ended; starts the command, whose child alone drops to the caller; reaps every process
# the namespace hands it until the command has ended, and ends with the command's status, 128 and
# the signal's number for a command a signal ended; and ends, 137, once the pipe ends, the watcher
# gone. The kernel then ends whatever is left.
# Perl's own text, which this shell does not expand.
# shellcheck disable=SC2016
REAPER='use POSIX (); use Fcntl; my $w = shift @ARGV; my $p; $w =~ /\A[0-9]+\z/ && open($p, "<&=", $w) or die "mente-step: no pipe of the watcher\n"; fcntl($p, F_SETFD, FD_CLOEXEC) or die "mente-step: the pipe of the watcher would stay open in the command: $!\n"; sub gone { my $in = ""; vec($in, fileno($p), 1) = 1; my $n = select(my $out = $in, undef, undef, $_[0]); return $n > 0 } exit 137 if gone(0); $SIG{CHLD} = sub { }; my $pid = fork; defined $pid or die "mente-step: cannot fork: $!\n"; if ($pid == 0) { exec { $ARGV[0] } @ARGV or die "mente-step: cannot run $ARGV[0]: $!\n" } while (1) { my $r; while (($r = waitpid(-1, POSIX::WNOHANG())) > 0) { next if $r != $pid; my $s = $?; exit($s & 127 ? 128 + ($s & 127) : $s >> 8) } die "mente-step: the command was lost\n" if $r < 0; exit 137 if gone(1) }'
# unshare's own parent-death signal, SIGKILL, set before it runs, and this root half checked to be
# its parent still once it is set, since one that ended before leaves the signal tied to another.
# Perl's own text, which this shell does not expand.
# shellcheck disable=SC2016
LAUNCHER='use Config; my ($arch) = $Config{archname} =~ /^(x86_64|aarch64)-linux/ or die "mente-step: no system call numbers for $Config{archname}\n"; my $parent = shift @ARGV; syscall($arch eq "x86_64" ? 157 : 167, 1, 9, 0, 0, 0) == 0 or die "mente-step: no parent-death signal: $!\n"; getppid() == $parent or die "mente-step: its root half is gone\n"; $SIG{PIPE} = "DEFAULT"; exec { $ARGV[0] } @ARGV or die "mente-step: cannot run $ARGV[0]: $!\n"'
# What the namespace's first shell runs, in which nothing is trapped: its ledger, its mounts, and then
# init in its place.
# That shell expands it, not this one.
# shellcheck disable=SC2016
INSIDE='
    set -euo pipefail
    # shellcheck source=benchmark/harness/mounts.sh
    source "$MENTE_MOUNTS"
    mount --make-rprivate /
    # The step'"'"'s ledger, before anything else of it, named by its key and this root half'"'"'s
    # tag, and made by mkdir, which fails on any entry of that name, so that no ledger is ever
    # inherited; under the counter'"'"'s lock, with its name first written into the ledger of the
    # step it is called in, if any, so that the outer take-back walks it however this half ends
    # (condition 4 of V3). The entry names this ledger alone, made or not, so no end of this half
    # between the two leaves it naming another (V2 of the verification of PR 261). Every root half
    # takes its ledgers out of the key space once its namespace has ended (retire_tree, below), so
    # a ledger of this key, or a second of the key of the step it is called in, belongs to a
    # namespace that has just ended, whose root half has yet to rename it: the lock is let go and
    # the ledgers looked at again, for five seconds at most, and then the step stops (L3 of the
    # first review of PR 261).
    key="$(stat -L -c %i /proc/self/ns/pid)"
    if ! [[ "$key" =~ ^[0-9]+$ ]] || [ "$key" = "$STEP_PARENT_KEY" ]; then
      echo "mente-step: the step'"'"'s namespace names no inode of its own" >&2
      exit 2
    fi
    shopt -s nullglob
    tries=0
    while :; do
      exec 9<> "$STEP_RUN_UIDS"
      flock 9
      own=("$STEP_LEDGERS/$key".*)
      parents=("$STEP_LEDGERS/$STEP_PARENT_KEY".*)
      if [ "${#own[@]}" = 0 ] && [ "${#parents[@]}" -le 1 ]; then break; fi
      exec 9>&-
      tries=$((tries + 1))
      if [ "$tries" -ge 50 ]; then
        echo "mente-step: a ledger of this namespace is already there, or a second of the namespace it is called in, and no step inherits one" >&2
        exit 2
      fi
      sleep 0.1
    done
    shopt -u nullglob
    if [ "${#parents[@]}" = 1 ]; then
      if ! [[ "${parents[0]##*/}" =~ ^[0-9]+\.[A-Za-z0-9]+$ ]] || ! [ -d "${parents[0]}" ] || [ -L "${parents[0]}" ]; then
        echo "mente-step: the ledger of the step it is called in is not one" >&2
        exit 2
      fi
      : > "${parents[0]}/step.$key.$STEP_TAG"
    fi
    if ! mkdir -m 0700 -- "$STEP_LEDGERS/$key.$STEP_TAG"; then
      echo "mente-step: the step'"'"'s ledger could not be made" >&2
      exit 2
    fi
    exec 9>&-
    grants="$(printf "%s" "$STEP_GRANTS")"
    # Each grant bound on itself, and then the directory checked before the namespace, by its device
    # and inode, or the step stops (the first review of PR 258, its finding L7).
    while read -r id g; do
      [ -n "$g" ] || continue
      mount --bind -- "$g" "$g"
      if [ "$(stat -c %d:%i -- "$g")" != "$id" ]; then
        echo "mente-step: the grant $g changed between its check and its bind" >&2
        exit 2
      fi
    done <<< "$STEP_GRANT_IDS"
    mount -t tmpfs -o nosuid,nodev,nosymfollow,mode=1777 tmpfs /tmp
    mount -t tmpfs -o nosuid,nodev,mode=0755 tmpfs /run
    mkdir -m 0755 /run/user
    mkdir -m 0700 "/run/user/$STEP_UID"
    chown "$STEP_UID:$STEP_GID" "/run/user/$STEP_UID"
    mount -t tmpfs -o nosuid,nodev,nosymfollow,mode=1777 tmpfs /dev/shm
    mount -t mqueue -o nosuid,nodev,noexec mqueue /dev/mqueue
    if [ -e /dev/fuse ]; then mount --bind /dev/null /dev/fuse; fi
    private="$(printf "%s\n" /tmp /run /dev/shm /dev/mqueue)"
    # A step that keeps sudo may call the sandbox, whose root half takes each run'"'"'s uid from the
    # counter in RUN_UIDS_DIR, root'"'"'s alone: that directory stays writable here, for root only, so
    # that one counter serves every step of the job and no two runs share a uid (row 14).
    if [ "$STEP_KEEP" = true ]; then
      mount --bind -- "$RUN_UIDS_DIR" "$RUN_UIDS_DIR"
      private="$(printf "%s\n" "$private" "$RUN_UIDS_DIR")"
    fi
    mente_readonly_pass "$(printf "%s\n" "$grants" "$private")" nosuid
    while IFS= read -r g; do [ -z "$g" ] || mount -o remount,bind,nosymfollow,nosuid -- "$g"; done <<< "$grants"
    if [ "$STEP_KEEP" = true ]; then
      mount -o remount,bind,nosuid -- "$RUN_UIDS_DIR"
      # sudo alone keeps its set-user-ID bit: bound on its own file, read-only, the bit honoured.
      mount --bind -- /usr/bin/sudo /usr/bin/sudo
      mount -o remount,bind,ro,suid -- /usr/bin/sudo
      mente_readonly_check "$private" "$grants"
      mente_nosuid_check /usr/bin/sudo
    else
      mente_readonly_check "$private" "$grants"
      mente_nosuid_check
    fi
    cd /
    # Every descriptor but 0, 1, 2 and the watcher'"'"'s pipe, which init holds and closes on its
    # command'"'"'s exec.
    if ! [[ "$STEP_WATCH_FD" =~ ^[0-9]+$ ]] || [ "$STEP_WATCH_FD" -le 2 ] || ! [ -e "/proc/$BASHPID/fd/$STEP_WATCH_FD" ]; then
      echo "mente-step: the pipe of the watcher did not reach the step" >&2
      exit 2
    fi
    for f in "/proc/$BASHPID/fd/"*; do
      n="${f##*/}"
      if [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -gt 2 ] && [ "$n" != "$STEP_WATCH_FD" ] && [ -e "$f" ]; then exec {n}<&-; fi
    done
    ulimit -c 0
    drop=(setpriv --reuid "$STEP_UID" --regid "$STEP_GID" --clear-groups)
    if [ "$STEP_KEEP" != true ]; then drop+=(--no-new-privs); fi
    # The command starts in the caller'"'"'s working directory, where its line names the runtime and
    # its script by relative paths (PR 258'"'"'s first run: from / none was found). The change is made
    # after the drop, as the caller, so that root enters no directory the caller names.
    mente_exec_keyless /usr/bin/perl -e "$STEP_REAPER" -- "$STEP_WATCH_FD" /usr/bin/env -i "PATH=$PATH" "${drop[@]}" -- /usr/bin/env -C "$STEP_CWD" -- "$@"
'
# When the scan for init below gives up, ten seconds after the launch.
scan_end=$((SECONDS + 10))

# While stop is set, this shell expands no command or process substitution, here or in a function it
# calls: a trapped signal that comes as bash expands one leaves its parser inside it, and what
# follows is lost (docs/escapes/give-back-cut-by-a-trapped-signal.md).
trap stop TERM INT HUP ALRM USR1 USR2
set +e

/usr/bin/perl -e "$LAUNCHER" -- "$$" unshare --mount --pid --ipc --net --fork --mount-proc --kill-child -- \
  /usr/bin/env -i "PATH=$PATH" "MENTE_MOUNTS=$MOUNTS" \
  "STEP_UID=$uid" "STEP_GID=$gid" "STEP_KEEP=$keep" "STEP_GRANTS=$seen" "STEP_GRANT_IDS=$ids" "RUN_UIDS_DIR=$RUN_UIDS_DIR" "STEP_RUN_UIDS=$RUN_UIDS" "STEP_LEDGERS=$LEDGERS" "STEP_PARENT_KEY=$parent_key" "STEP_TAG=$tag" "STEP_CWD=$PWD" "STEP_REAPER=$REAPER" "STEP_WATCH_FD=$watch_fd" \
  /bin/bash -c "$INSIDE" step "$@" <&0 &
ns=$!
# From here on a write to a reader that is gone ends nothing of this root half; the launcher is
# forked already, so the command does not inherit it (D5 of the design review of PR 261).
trap '' PIPE
if [ "$stopped" = true ]; then stop; fi
# init, named by its pid and its start time while unshare, its parent, still runs (D1), read for at
# most 10 seconds by the shell's own reads, with no process started and no pause between them, so
# that no init, which lives at least through two execs and its ledger, ends unseen between two.
while [ -z "$init_pid" ] && [ "$SECONDS" -le "$scan_end" ]; do
  scan_u=""
  { read -r scan_u < "/proc/$ns/stat"; } 2> /dev/null
  [ -n "$scan_u" ] && [[ "${scan_u##*) }" != Z* ]] || break
  scan_kids=()
  { read -r -a scan_kids < "/proc/$ns/task/$ns/children"; } 2> /dev/null
  for c in "${scan_kids[@]}"; do
    scan_s=""
    { read -r scan_s < "/proc/$c/stat"; } 2> /dev/null
    read -r -a scan_f <<< "${scan_s##*) }"
    if [ "${scan_f[1]:-}" = "$ns" ] && [[ "${scan_f[19]:-}" =~ ^[0-9]+$ ]]; then
      init_pid="$c"
      init_start="${scan_f[19]}"
    fi
  done
done
# An init not found while unshare still runs stops the step, and then, never seen, gives nothing
# back (the Fable verification of 6612bd6e, its third low).
if [ -z "$init_pid" ] && running; then
  echo "mente-step: the step's init was not found, so the step stops" >&2
  stop
fi
# A wait a trapped signal cuts short is waited again while the kernel still holds unshare. The status
# of an exit such a signal made bash drop is lost, and not needed: the signal set stopped, so this
# root half ends with 137.
status=0
while :; do
  wait -- "$ns"
  status=$?
  running || break
done
# unshare has ended, so a signal has nothing left to stop, and a handler could break the take-back,
# which is full of command substitutions: ignored to the end, by the programs it starts too.
trap '' TERM INT HUP ALRM USR1 USR2
empty=false
for _ in $(seq 100); do
  if ns_empty; then
    empty=true
    break
  fi
  [ -n "$init_pid" ] || break
  sleep 0.1
done
# The watcher's pipe ended: the watcher is gone, and init has ended the namespace for it.
if read -t 0 -u "$watch_fd"; then
  echo "mente-step: the watcher of its caller is gone, so the step stops" >&2
  stopped=true
fi

# The step's ledgers taken out of the key space once its namespace has ended (L3 of the first review
# of PR 261): the kernel hands an ended namespace's inode to the next namespace first, so a ledger
# still named by it would hold up that namespace's step. Under the counter's lock, the step's own
# ledger, found by this root half's tag alone (so that one made just before the namespace's end is
# found too), is renamed ended.<key>.<tag>; then every ledger an entry of it names still by its
# live name, that of a root half inside the step that the namespace's end killed, is renamed the
# same way, at most 8 deep. A name holds its maker's tag, so a rename takes no other root half's
# ledger (V2 of the verification of PR 261). Every process of the namespace has ended by now, so
# none of them writes a ledger again. The take-back walks from the new name; anything that fails
# leaves a name the walk refuses, and nothing is given back. No ledger of this tag, and the
# namespace ran nothing, since its ledger comes before anything else of it.
# The ledgers each entry step.<key>.<tag> of ledger `$1` names, depth `$2` on, renamed
# ended.<key>.<tag> where still live, and those they name, walked on.
retire_tree() {
  local at="$1" depth="$2" e name k
  [ "$depth" -le 8 ] || return 1
  for e in "$LEDGERS/$at"/step.*; do
    [ -e "$e" ] || [ -L "$e" ] || continue
    name="${e##*/}"
    k="${name#step.}"
    [[ "$k" =~ ^[0-9]+\.[A-Za-z0-9]+$ ]] || return 1
    if [ -d "$LEDGERS/$k" ] && ! [ -L "$LEDGERS/$k" ]; then mv -T -- "$LEDGERS/$k" "$LEDGERS/ended.$k" || return 1; fi
    if [ -d "$LEDGERS/ended.$k" ] && ! [ -L "$LEDGERS/ended.$k" ]; then retire_tree "ended.$k" "$((depth + 1))" || return 1; fi
  done
}
walk_root="unretired"
if $empty && exec 9<> "$RUN_UIDS" && flock 9; then
  shopt -s nullglob
  made=("$LEDGERS"/[0-9]*".$tag")
  shopt -u nullglob
  if [ "${#made[@]}" = 0 ]; then
    walk_root=""
  elif [ "${#made[@]}" = 1 ] && [[ "${made[0]##*/}" =~ ^[0-9]+\.[A-Za-z0-9]+$ ]] && [ -d "${made[0]}" ] && ! [ -L "${made[0]}" ]; then
    name="${made[0]##*/}"
    if mv -T -- "$LEDGERS/$name" "$LEDGERS/ended.$name" && retire_tree "ended.$name" 0; then walk_root="ended.$name"; fi
  fi
  exec 9>&-
fi

# The step's grants given back, whatever ended its namespace: the command's end, a stop, or the
# kernel (the Fable final pass of PR 260, F2). A sandboxed run the namespace's end killed never ran
# its root half's EXIT trap, so its working directory, under a grant, stayed its run uid's, which
# the caller can neither remove nor copy from. In this order, as root:
#   - the step's own run uids are read from its ledger and the ledgers of the root halves it started
#     inside itself, walked from the name retire_tree gave it (ledger_walk); a ledger it cannot read
#     whole, or no ledger where its name says one, and nothing is given back: the step fails;
#   - every process of one of those uids is killed, SIGKILL, and the step waits, at most 10 seconds,
#     until none is left; one still alive then, and nothing is given back: the step fails;
#   - then, under each grant alone, which the narrowing rule checked to be a directory of the
#     caller's, every entry below it (never the grant itself) that one of those uids owns is made the
#     caller's, the uids tested by the ranges they make, at most 200 ranges to a find, so that no
#     line grows with the run uids (L6 of the first review of PR 261): on the grant's file system
#     alone (-xdev), following no link (find -P, chown -h),
#     each by its one name from inside its own directory (-execdir), so that no component of its
#     path is looked up again. A link the run made is itself given back, never its target; a hard
#     link is one the run could make only of a file it owned (protected_hardlinks).
#   - last, once all of that has held, the ledgers walked are removed; the entry naming this step's
#     own in the ledger of a step it was called in stays, and that step's walk finds it gone.
# No process of the step's run uids is left to make another entry once the wait has passed, and the
# caller can put at an entry's name only what it may already write there. A run uid of a step beside
# this one is in no ledger this walk reads, so its runs live on and its entries stay its own (V3).
declare -A mine=()
# The ledger `$1` and every ledger it names, depth `$2` on, at most 8 deep: `ledger <name>` for
# each, then `uid <n>` for each run uid in it; it fails on any entry it does not read as one of
# those two. Every ledger it walks is named ended.<key>.<tag> by now, by retire_tree's or its own
# root half's rename; an entry step.<key>.<tag> names the one ledger ended.<key>.<tag>. One that a
# root half inside this one names and that is gone was removed by its own take-back, or never
# made, its root half killed first; one still under its live name, or the step's own ledger gone,
# and the walk fails.
ledger_walk() {
  local k="$1" depth="$2" e name u
  [ "$depth" -le 8 ] || return 1
  [[ "$k" =~ ^ended\.[0-9]+\.[A-Za-z0-9]+$ ]] || return 1
  if ! [ -d "$LEDGERS/$k" ] || [ -L "$LEDGERS/$k" ]; then
    [ "$depth" != 0 ] && ! [ -e "$LEDGERS/$k" ] && ! [ -L "$LEDGERS/$k" ] && ! [ -e "$LEDGERS/${k#ended.}" ] && ! [ -L "$LEDGERS/${k#ended.}" ] || return 1
    return 0
  fi
  echo "ledger $k"
  for e in "$LEDGERS/$k"/*; do
    [ -e "$e" ] || [ -L "$e" ] || continue
    name="${e##*/}"
    case "$name" in
      uid.*)
        u="${name#uid.}"
        [[ "$u" =~ ^[0-9]+$ ]] && [ "$u" -ge "$FIRST_RUN_UID" ] && [ "$u" -le "$LAST_RUN_UID" ] || return 1
        echo "uid $u"
        ;;
      step.*) ledger_walk "ended.${name#step.}" "$((depth + 1))" || return 1 ;;
      *) return 1 ;;
    esac
  done
}
# The processes of which any uid, real, effective, saved or of the file system, is one of the step's
# own run uids (`mine`).
run_uid_pids() {
  local d key real effective saved fsuid u
  for d in /proc/[0-9]*; do
    { while read -r key real effective saved fsuid; do
      if [ "$key" = "Uid:" ]; then
        for u in "$real" "$effective" "$saved" "$fsuid"; do
          if [ -n "${mine[$u]:-}" ]; then
            echo "${d#/proc/}"
            break
          fi
        done
        break
      fi
    done < "$d/status"; } 2> /dev/null || true
  done
}
# Run with its output and errors muted, so that nothing find, chown or kill says about an entry,
# whose name an agent chose, reaches the step's log, which is public: only its own fixed messages
# do, through descriptor 3 (the verification of the final pass of PR 260, V2; the policy holds the
# function to that form, as it holds the held-out removal step).
take_back() {
  # A caller that stopped reading, as a runner does once it has ended the step's shell, ends
  # nothing here.
  trap '' PIPE
  local left=true pids p g given=true key="$walk_root" listing="" kind v u a="" b="" i
  local -a uids=() ranges=() batch=() walked=()
  if [ -n "$key" ] && ! listing="$(ledger_walk "$key" 0)"; then
    echo "mente-step: the step's ledger could not be read whole, so no grant is given back" >&3
    return 1
  fi
  while read -r kind v; do
    case "$kind" in
      ledger) walked+=("$v") ;;
      uid) mine[$v]=1 ;;
    esac
  done <<< "$listing"
  # The step's own run uids, in order, as ranges of consecutive uids, each `-o -uid +<a-1> -uid
  # -<b+1>`, five words.
  mapfile -t uids <<< "$(printf '%s\n' "${!mine[@]}" | sort -n)"
  for u in "${uids[@]}"; do
    [ -n "$u" ] || continue
    if [ -n "$b" ] && [ "$u" = "$((b + 1))" ]; then
      b="$u"
      continue
    fi
    if [ -n "$a" ]; then ranges+=(-o -uid +"$((a - 1))" -uid -"$((b + 1))"); fi
    a="$u"
    b="$u"
  done
  if [ -n "$a" ]; then ranges+=(-o -uid +"$((a - 1))" -uid -"$((b + 1))"); fi
  for _ in $(seq 100); do
    pids="$(run_uid_pids)"
    if [ -z "$pids" ]; then
      left=false
      break
    fi
    for p in $pids; do kill -KILL "$p" 2> /dev/null || true; done
    sleep 0.1
  done
  if $left; then
    echo "mente-step: a process of a run's uid is still alive, so no grant is given back" >&3
    return 1
  fi
  if [ "${#ranges[@]}" -gt 0 ]; then
    while IFS= read -r g; do
      [ -n "$g" ] || continue
      for ((i = 0; i < ${#ranges[@]}; i += 1000)); do
        batch=("${ranges[@]:i:1000}")
        find -P "$g" -xdev -mindepth 1 \( "${batch[@]:1}" \) -execdir chown -h -- "$uid:$gid" {} + || given=false
      done
    done <<< "$seen"
  fi
  if ! $given; then
    echo "mente-step: a grant could not be given back to its caller whole" >&3
    return 1
  fi
  for v in "${walked[@]}"; do rm -rf -- "${LEDGERS:?}/$v" || given=false; done
  if ! $given; then
    echo "mente-step: a ledger of the step could not be removed" >&3
    return 1
  fi
} 3>&2 > /dev/null 2>&1
if ! $empty; then
  if [ -z "$init_pid" ]; then
    echo "mente-step: the step's init was never seen, so nothing is given back" >&2
  else
    echo "mente-step: the step's namespace has not ended, so nothing is given back" >&2
  fi
  if [ "$status" = 0 ]; then status=2; fi
elif ! take_back && [ "$status" = 0 ]; then
  status=2
fi
if [ "$stopped" = true ]; then exit 137; fi
exit "$status"
