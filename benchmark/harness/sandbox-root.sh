#!/bin/bash
# The benchmark sandbox's root half (benchmark/README.md, "The harness"). benchmark/harness/
# sandbox.sh, which runs as the runner's user, hands it one command through sudo; it enters fresh
# namespaces, covers what the command must not see, and drops to a uid of its own for the run with
# no new privileges before the command runs. benchmark/harness/lock-sudo.sh installs a root-owned
# copy of it at /usr/local/sbin/mente-sandbox, one of the two commands sudo still runs for the
# runner's user once a job is set up, beside a secret step's root half (docs/design-review.md,
# untrusted-test-isolation). So it takes nothing from its caller that lets the caller act as
# root:
#   - the caller is the one sudo names (SUDO_UID, SUDO_GID), never root, and the home whose
#     credential directories it masks is that user's in the password database; the command runs
#     not as the caller but as a uid of its own, the next of the runs' range, which no user of the
#     password database holds and which no other call of the job is given, with the caller's group,
#     so that no state the kernel keeps per uid passes from one run to a later one (Step 3b, row
#     14); the kernel's keys, which a uid alone does not close, are shut besides (below); the
#     working directory is that uid's for the run, and the caller's again once the run has ended;
#   - what it covers comes from /etc/mente-sandbox.conf alone, which the lock writes and only root
#     can change: the directories it hides, and the runs root, under which every working directory
#     lies and which it covers but for that directory; it takes no option and no other path;
#   - the working directory, its one path argument and the one directory the command may write,
#     must be a directory of the caller's strictly under the runs root, and every path it takes,
#     that one and each of its configuration's, holds only the characters of mounts.sh's
#     mente_path_ok, a newline never among them, so that the lists of paths it hands its namespace,
#     one a line, are the paths it checked (the first review of PR 258, its finding M1); the
#     directory it binds must then be the one it checked, by its device and inode (finding L7),
#     which leaves one window: a component swapped to a link when the identity is read, back for
#     the second reading of the real path and in again at the bind, which only the caller can make
#     and which changes owners only of the caller's own files;
#   - it opens nothing as root but its configuration and the shared mount code below: it looks
#     paths up to check and mount them,
#     which follows no device, FIFO or file it could be pointed at, and builds every directory it
#     makes on scratch of its own;
#   - the command starts with descriptors 0, 1 and 2 alone, whatever ran before it, and with the
#     kernel's keys shut to it by mounts.sh's mente_exec_keyless: a fresh session keyring root
#     owns, never the one the runner's user owns and every later run would inherit (Step 3b, W4),
#     and a seccomp filter that refuses add_key, request_key and keyctl but that join, so that no key
#     passes from a run to a later one by any route of the facility, the thread, process and
#     persistent keyrings, which escape the quotas, among them (row 14; the Fable final pass of PR
#     258, its finding F1);
#   - the mount code it shares with the secret step's root half comes from
#     /usr/local/lib/mente/mounts.sh, root's, which it sources only if its SHA-256 is the one this
#     file carries, so that sudo's digest of this file covers that one too (Step 3b, K1);
#   - everything after the working directory is the command, which runs only after the drop.
#
#   sudo -n /usr/local/sbin/mente-sandbox <workdir> <command> [args...]
#
# Inside: a network namespace, so the command has only a down loopback and no route out; a PID
# namespace with its own /proc, so no process outside, the driver and the broker among them, is in
# its table; an IPC namespace; a mount namespace in which an empty tmpfs covers each hidden
# directory and the runs root, an unreadable empty directory covers each credential directory under
# the home, /tmp, /dev/shm, /dev/mqueue and /run are its own, the last with no socket of the
# runner's daemons in it and an empty runtime directory for the caller, and every other mount the
# table lists is read-only, which the root half checks before it runs the command, so that no run
# leaves anything for another to find and the toolchains cannot be changed; <workdir> alone stays
# visible and writable outside those, put back at its own path inside the cover of the runs root.
set -euo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin
CONF=/etc/mente-sandbox.conf
MOUNTS=/usr/local/lib/mente/mounts.sh
MOUNTS_SHA256=53b04b0d8423a745692dfbf991b4ad02b267caabbafc9c8cabc4a81ae94df72a
# The runs' uids, one for each call, never one twice in a job: the next is in RUN_UIDS, root's,
# which lock-sudo.sh writes with the first. lock-sudo.sh reads the range from these two lines.
RUN_UIDS=/var/lib/mente/next-run-uid
# The steps' ledgers of run uids, LEDGERS in step-root.sh: a call inside a step's root half writes
# the uid it takes into that step's ledger, named by the inode of the PID namespace it is called in,
# under the counter's lock and before any process runs as the uid, so that the step's take-back
# ends and gives back this run and no step beside it does (V3). A call under no step, whose
# namespace has no ledger, writes nothing.
STEP_LEDGERS=/var/lib/mente/step-uids
FIRST_RUN_UID=1900000000
LAST_RUN_UID=1900999999

refuse() {
  echo "mente-sandbox: $1" >&2
  exit 2
}

uid="${SUDO_UID:-}"
gid="${SUDO_GID:-}"
if [ "$(id -u)" != 0 ] || ! [[ "$uid" =~ ^[0-9]+$ && "$gid" =~ ^[0-9]+$ ]] || [ "$uid" = 0 ] || [ "$gid" = 0 ]; then
  refuse "run it through sudo as the runner's user; it never runs a command as root"
fi
home="$(getent passwd "$uid" | cut -d: -f6)"
[ -n "$home" ] || refuse "no home for user $uid"
[ "$#" -ge 2 ] || refuse "usage: mente-sandbox <workdir> <command> [args...]"
case "$1" in -*) refuse "it takes no option: what it hides comes from $CONF alone" ;; esac
[ -f "$CONF" ] && [ "$(stat -c %u:%a -- "$CONF")" = "0:644" ] || refuse "$CONF is missing or not root's alone; benchmark/harness/lock-sudo.sh writes it"
[ -f "$MOUNTS" ] && [ "$(stat -c %u:%a -- "$MOUNTS")" = "0:644" ] || refuse "$MOUNTS is missing or not root's alone; benchmark/harness/lock-sudo.sh installs it"
[ "$(sha256sum < "$MOUNTS" | cut -d' ' -f1)" = "$MOUNTS_SHA256" ] || refuse "$MOUNTS is not the mount code this entry was installed with"
# shellcheck source=benchmark/harness/mounts.sh
source "$MOUNTS"

# The configuration: `hide <directory>` lines and one `runs <directory>` line, each an absolute
# path written as the real path it is.
hides=()
runs=""
while read -r kind path rest; do
  [ -n "$kind" ] || continue
  [ -z "$rest" ] && [[ "$path" == /* ]] || refuse "$CONF holds a line it does not read: $kind $path $rest"
  mente_path_ok "$path" || refuse "$CONF names a path with a character outside the set a root half takes in a path"
  case "$kind" in
    hide) hides+=("$path") ;;
    runs)
      [ -z "$runs" ] || refuse "$CONF names two runs roots"
      runs="$path"
      ;;
    *) refuse "$CONF holds a line it does not read: $kind" ;;
  esac
done < "$CONF"
[ -n "$runs" ] && [ -d "$runs" ] && [ "$(realpath -e -- "$runs")" = "$runs" ] || refuse "$CONF names no runs root that is a real directory"
# The sandbox has a /tmp and a /run of its own: a runs root under the host ones would be gone.
case "$runs/" in /tmp/* | /run/*) refuse "$CONF names a runs root under /tmp or /run, which the sandbox replaces with its own" ;; esac

# The working directory: a directory of the caller's, strictly under the runs root.
[ -d "$1" ] || refuse "the working directory $1 is no directory"
workdir="$(realpath -e -- "$1")"
shift
mente_path_ok "$workdir" || refuse "the working directory $(printf %q "$workdir") holds a character outside the set a root half takes in a path"
case "$workdir/" in "$runs"/?*) ;; *) refuse "the working directory $workdir does not lie under the runs root $runs" ;; esac
[ "$(stat -c %u -- "$workdir")" = "$uid" ] || refuse "the working directory $workdir is not the caller's"
# Its device and inode, read between two readings of its real path, which the namespace checks again
# once it has bound it, so that a path swapped between this check and the bind is refused, but for
# a component swapped in, out and in again across the readings (the window the header names).
workdir_id="$(stat -c %d:%i -- "$workdir")"
[ "$(realpath -e -- "$workdir")" = "$workdir" ] || refuse "the working directory $workdir changed while it was checked"

# The directories an empty tmpfs covers: the configured ones that are there, as real paths, and
# the runs root, without repeats, and of nested ones only the outermost, since an inner one is
# covered with its outer one and is gone once that is covered.
hidden=()
for p in "${hides[@]}" "$runs"; do
  [ -d "$p" ] || continue
  real="$(realpath -e -- "$p")"
  mente_path_ok "$real" || refuse "the hidden directory $(printf %q "$real") holds a character outside the set a root half takes in a path"
  case " ${hidden[*]:-} " in
    *" $real "*) ;;
    *) hidden+=("$real") ;;
  esac
done
outermost=()
for p in "${hidden[@]:-}"; do
  [ -n "$p" ] || continue
  inner=false
  for q in "${hidden[@]}"; do
    if [ "$p" != "$q" ]; then
      case "$p/" in "$q"/*) inner=true ;; esac
    fi
  done
  $inner || outermost+=("$p")
done
hidden=("${outermost[@]:-}")

# The working directory lies inside one hidden directory, the runs root or one holding it: that one
# is its parent here, and it is put back inside the tmpfs that covers that. It must contain none.
parent=""
for h in "${hidden[@]:-}"; do
  [ -n "$h" ] || continue
  case "$h/" in "$workdir"/*) refuse "the working directory $workdir is, or contains, the hidden $h" ;; esac
  case "$workdir/" in "$h"/*) parent="$h" ;; esac
done
[ -n "$parent" ] || refuse "the working directory $workdir lies in no covered directory"

# The run's own uid: the next of the range, taken under a lock on the counter, which then names the
# one after it, so that two calls, at once or one after the other, never share one. The range
# spent, the sandbox stops.
[ -f "$RUN_UIDS" ] && [ "$(stat -c %u:%a -- "$RUN_UIDS")" = "0:600" ] || refuse "$RUN_UIDS is missing or not root's alone; benchmark/harness/lock-sudo.sh writes it"
exec 9<> "$RUN_UIDS"
flock 9
next=""
read -r next <&9 || true
[[ "$next" =~ ^[0-9]+$ ]] && [ "$next" -ge "$FIRST_RUN_UID" ] && [ "$next" -le "$LAST_RUN_UID" ] || refuse "the runs' uids are spent, or $RUN_UIDS names none of them"
run_uid="$next"
printf '%s\n' "$((next + 1))" > "$RUN_UIDS"
step_key="$(stat -L -c %i /proc/self/ns/pid)"
[[ "$step_key" =~ ^[0-9]+$ ]] || refuse "its PID namespace names no inode"
shopt -s nullglob
step_ledgers=("$STEP_LEDGERS/$step_key".*)
shopt -u nullglob
[ "${#step_ledgers[@]}" -le 1 ] || refuse "two ledgers name the namespace it is called in, so its uid could be written into neither"
if [ "${#step_ledgers[@]}" = 1 ]; then
  # The three before `refuse` are tests with no command after them that could fail, so it runs only
  # when one of them does.
  # shellcheck disable=SC2015
  [[ "${step_ledgers[0]##*/}" =~ ^[0-9]+\.[A-Za-z0-9]+$ ]] && [ -d "${step_ledgers[0]}" ] && ! [ -L "${step_ledgers[0]}" ] || refuse "its step's ledger is not one"
  : > "${step_ledgers[0]}/uid.$run_uid" || refuse "the run's uid could not be written into its step's ledger"
fi
exec 9>&-

# No process of the command outlives its run (the first review of PR 257). The caller's time
# limit kills sudo, which relays a SIGTERM to this script but cannot relay a SIGKILL, and the
# runner's user cannot signal a process of root's; and unshare's --kill-child is no stop either,
# since the kernel clears a process's parent-death signal when setpriv changes its user. So this
# script, as root, ends the namespace itself: on a signal sudo relays that would end it (SIGTERM,
# SIGINT, SIGHUP, SIGUSR1 or SIGUSR2; bash itself ignores SIGQUIT), on a SIGALRM from anyone else,
# and at LIMIT seconds whatever the caller does, which is longer than any run the harness gives a
# time limit (BUILD_TIMEOUT_MS in build.ts, 180 seconds). sudo relays no SIGALRM: on its own it
# sends this script SIGHUP and SIGTERM, and SIGKILL two seconds later. This script kills the
# namespace's first process, and the kernel then kills every other process of the namespace with it,
# a program's own children and sessions among them; benchmark/harness/no-sandbox-left.sh, after
# each run, finds any left. A SIGPIPE, which sudo does relay, ends this script, and what it runs at
# EXIT kills that process in the same way.
LIMIT=240
ns=""
stopped=false
# Whether unshare is still there, by the kernel's word (mounts.sh).
running() { mente_child_lives "$ns"; }
# The namespace's first process alone, which unshare then reaps before it ends, so that no process
# of the run's uid is left a zombie where no one reaps it, as in a step whose init is its command
# (the first review of PR 258, its finding L2); unshare itself only if that process is not yet
# there, which its parent-death signal then ends.
stop() {
  stopped=true
  if running; then
    pkill -KILL -P "$ns" 2> /dev/null || kill -KILL -- "$ns" 2> /dev/null || true
  fi
}
# Whatever ends this script once the namespace may have started, the run's end, a stop, a refusal or
# an error among them, ends the namespace and gives the working directory back: an EXIT trap, so
# that no path out of the script is left to skip it (the outlive test on the runner, PR 258: an
# error after a stop ended the script before it gave the directory back).
# Only the line that runs at EXIT calls it.
# shellcheck disable=SC2329
give_back() {
  local code=$?
  # From here on a signal has nothing left to stop that this does not end by itself, and a handler
  # could break it: a trapped signal that comes as bash expands a command substitution leaves its
  # parser inside it, and this function then ended before the chown, with the run's own status
  # (docs/escapes/give-back-cut-by-a-trapped-signal.md). So they are ignored, by the programs it
  # starts too, and with them SIGPIPE: a caller that stopped reading its standard error ends nothing
  # here before the chown.
  trap '' TERM INT HUP ALRM USR1 USR2 PIPE
  trap - EXIT
  # Waited again while the kernel still holds unshare.
  while running; do
    stop
    wait "$ns" 2> /dev/null
  done
  # The timer only while it is this script's child, never a PID handed out again (the first review
  # of PR 258, its finding L4).
  if mente_child_lives "${timer:-}"; then kill "$timer" 2> /dev/null; fi
  # The working directory the caller's again, of what the run uid owns in it, following no link,
  # once no process of that uid, which no other call is given, is left to write in it. unshare has
  # ended, but after a stop the kernel ends the namespace's processes on its own time: a program
  # still alive then could make a file the run uid's after the chown had passed, and leave the
  # caller a working directory it cannot remove.
  local left=true
  for _ in $(seq 100); do
    if ! pgrep -u "$run_uid" > /dev/null && ! pgrep -U "$run_uid" > /dev/null; then
      left=false
      break
    fi
    sleep 0.1
  done
  local given=true
  chown -R -P -h --from="$run_uid" "$uid" -- "$workdir" || given=false
  if $left; then
    echo "mente-sandbox: a process of the run's uid outlived its namespace" >&2
    if [ "$code" = 0 ]; then code=2; fi
  fi
  if ! $given; then
    echo "mente-sandbox: the working directory $workdir could not be given back to its caller" >&2
    if [ "$code" = 0 ]; then code=2; fi
  fi
  exit "$code"
}
hidden_lines="$(printf '%s\n' "${hidden[@]:-}")"
workdir_rel="${workdir#"$parent"/}"
# What the namespace's first shell runs, in which nothing is trapped.
# That shell expands it, not this one.
# shellcheck disable=SC2016
INSIDE='
    set -euo pipefail
    # shellcheck source=benchmark/harness/mounts.sh
    source "$MENTE_MOUNTS"
    mount --make-rprivate /
    # A private /tmp first, and on it the scratch: an unreadable empty directory, bound over each
    # credential directory; one to hold the working directory while its parent is covered; and one
    # where the tmpfs that covers the parent is built before it is moved there whole, so that
    # nothing is ever made on a path the caller owns.
    mount -t tmpfs -o mode=1777 tmpfs /tmp
    scratch=/tmp/.mente-sandbox
    mkdir -m 0700 "$scratch" "$scratch/stash" "$scratch/cover"
    mkdir -m 0000 "$scratch/empty"
    # The working directory as a mount of its own, so it stays writable under a read-only root,
    # held aside while its parent is covered.
    mount --bind "$BENCH_WORKDIR" "$scratch/stash"
    if [ "$(stat -c %d:%i -- "$scratch/stash")" != "$BENCH_WORKDIR_ID" ]; then
      echo "mente-sandbox: the working directory changed between its check and its bind" >&2
      exit 2
    fi
    for d in .ssh .config .aws .docker .gnupg .kube .npm; do
      if [ -d "$BENCH_HOME/$d" ]; then
        mount --bind "$scratch/empty" "$BENCH_HOME/$d"
      fi
    done
    while IFS= read -r p; do
      [ -n "$p" ] && [ -d "$p" ] || continue
      if [ "$p" = "$BENCH_PARENT" ]; then
        # The tmpfs that covers the parent: built on the scratch, the working directory put back at
        # its own place inside it, then moved over the parent whole.
        mount -t tmpfs -o size=1m,mode=0755 tmpfs "$scratch/cover"
        mkdir -p "$scratch/cover/$BENCH_REL"
        mount --move "$scratch/stash" "$scratch/cover/$BENCH_REL"
        mount --move "$scratch/cover" "$p"
      else
        mount -t tmpfs -o size=1m,mode=0755 tmpfs "$p"
      fi
    done <<< "$BENCH_HIDDEN"
    rmdir "$scratch/stash" "$scratch/cover" "$scratch/empty" "$scratch"
    # Shared memory, message queues and /run, which the runner, its daemons and other runs also
    # reach: private to this sandbox. A read-only mount stops no connection to a socket, and /run
    # holds the daemons sockets, the system bus and the journal among them; the caller keeps only an
    # empty runtime directory of its own, where the runner has one.
    mount -t tmpfs -o nosuid,nodev,mode=1777 tmpfs /dev/shm
    mount -t mqueue -o nosuid,nodev,noexec mqueue /dev/mqueue
    runtime=false
    if [ -d "/run/user/$BENCH_UID" ]; then runtime=true; fi
    mount -t tmpfs -o nosuid,nodev,mode=0755 tmpfs /run
    if $runtime; then
      mkdir -m 0755 /run/user
      mkdir -m 0700 "/run/user/$BENCH_RUN_UID"
      chown "$BENCH_RUN_UID:$BENCH_GID" "/run/user/$BENCH_RUN_UID"
    fi
    keep="$(printf "%s\n" "$BENCH_WORKDIR" /tmp /dev/shm /dev/mqueue /run)"
    # Every other reachable mount read-only, and then shown read-only by the table read afresh, or
    # the sandbox stops (mounts.sh).
    mente_readonly_pass "$keep"
    mente_readonly_check "$keep"
    # The working directory given to the run uid: what the caller owns in it, following no link, and
    # only now, when every mount but the private ones and the working directory is read-only, so
    # that no file outside it, through a link or a parent swapped meanwhile, changes owner.
    chown -R -P -h --from="$BENCH_UID" "$BENCH_RUN_UID" -- "$BENCH_WORKDIR"
    cd "$BENCH_WORKDIR"
    # The command starts with descriptors 0, 1 and 2 alone: every other this shell holds, whatever
    # opened it, is closed here, last.
    for f in "/proc/$BASHPID/fd/"*; do
      n="${f##*/}"
      if [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -gt 2 ] && [ -e "$f" ]; then exec {n}<&-; fi
    done
    mente_exec_keyless setpriv --reuid "$BENCH_RUN_UID" --regid "$BENCH_GID" --clear-groups --no-new-privs -- "$@"
'
# While stop is set, this shell expands no command or process substitution, here or in a function it
# calls, until give_back ignores the signals: a handler breaks one it comes in (give_back's note).
trap stop TERM INT HUP ALRM USR1 USR2
trap give_back EXIT
set +e

# Enter fresh namespaces; arrange the mounts, still as root, by looking paths up and opening none;
# close every descriptor above 2; then drop to the caller with no new privileges and run the
# command. Everything the mounts need is made inside the namespace, on its private /tmp, so that
# nothing is left on the host whatever happens to this call, a kill among it. A path the caller
# renames while this runs moves a mount within this namespace alone, which changes what the
# command, running as the caller, sees of the caller's own files, and nothing on the host; a swap of
# the working directory's path before its bind is refused by its device and inode below, but for a
# component swapped in, out and in again across the readings, the window the header names.
unshare --net --pid --mount --uts --ipc --fork --mount-proc --kill-child -- \
  /usr/bin/env -i "PATH=$PATH" "MENTE_MOUNTS=$MOUNTS" \
  "BENCH_HOME=$home" "BENCH_UID=$uid" "BENCH_GID=$gid" "BENCH_RUN_UID=$run_uid" \
  "BENCH_WORKDIR=$workdir" "BENCH_WORKDIR_ID=$workdir_id" "BENCH_PARENT=$parent" \
  "BENCH_REL=$workdir_rel" "BENCH_HIDDEN=$hidden_lines" \
  /bin/bash -c "$INSIDE" bench "$@" <&0 &
ns=$!
if [ "$stopped" = true ]; then stop; fi
# Its standard input is /dev/null on purpose, though it reads none.
# shellcheck disable=SC2217
sleep "$LIMIT" < /dev/null > /dev/null 2>&1 &
timer=$!
ended=""
wait -n -p ended -- "$ns" "$timer"
# A trap that interrupts wait leaves ended unset, not empty.
if [ "${ended:-}" != "$ns" ]; then stop; fi
if [ "${ended:-}" != "$timer" ] && mente_child_lives "$timer"; then kill -TERM -- "$timer" 2> /dev/null; fi
# Waited again while the kernel still holds unshare. The status of an exit a trapped signal made bash
# drop is lost, and not needed: the signal set stopped, so this script ends with 137.
status=0
while :; do
  wait -- "$ns"
  status=$?
  running || break
done
wait -- "$timer" 2> /dev/null
timer=""
if [ "$stopped" = true ]; then exit 137; fi
# Bash takes the two dashes as the end of the options; the linter takes them as a second number.
# shellcheck disable=SC2241
exit -- "$status"
