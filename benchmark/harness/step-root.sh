#!/bin/bash
# A secret step's root half (Step 3b, K1). benchmark/harness/lock-sudo.sh installs a root-owned copy
# at /usr/local/sbin/mente-step, the second command sudo still runs for the runner's user once a job
# is set up. A step that holds a secret runs its command through it, so that the kernel, not the
# command's own care, holds every write: the command runs in its own mount, PID, IPC and network
# namespaces, where every mount is read-only but the directories the step's line grants it, each
# bound on itself and following no link, and a private /tmp, /run, /dev/shm and mqueue.
#
#   sudo -n /usr/local/sbin/mente-step [--keep-sudo] [--write <dir>]... -- <command> [args...]
#
# A step with no --write, such as the corpus check, gets every mount read-only.
#
# It takes nothing from its caller that would let the caller act as root, nor more than the caller
# already holds, so that a call from inside a step only narrows (K-a, measured):
#   - the user it drops to is the one sudo names as the caller (SUDO_UID, SUDO_GID), never root;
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
#     alone, and a fresh session keyring root owns, which it cannot change and which goes with the
#     step (W4);
#   - everything after `--` is the command, which runs only after the drop.
#
# Inside, as root, before the drop: /dev/null is bound over /dev/fuse, so that no FUSE mount, which
# follows links and could swap a directory for a link between this check and a bind, can be made
# there, even by a setuid fusermount3 in a --keep-sudo step (W2). Every reachable mount is then
# remounted read-only, each grant `remount,bind,nosymfollow`, and the table read afresh must show
# exactly that, or it stops. The spelling names neither rw nor ro, so libmount keeps the flag a
# grant inherited: the rule above is the boundary, and the check that each grant is rw the layer
# behind it.
set -euo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin
CONF=/etc/mente-sandbox.conf
MOUNTS=/usr/local/lib/mente/mounts.sh
MOUNTS_SHA256=011e0c8b4902d87fd3553ec1a783a7b4494794bc776f3f88d7a41348a46185a5
# The directory of the sandbox's counter of run uids, RUN_UIDS in sandbox-root.sh (the harness's
# tests hold the two to one directory).
RUN_UIDS_DIR=/var/lib/mente

refuse() {
  echo "mente-step: $1" >&2
  exit 2
}

uid="${SUDO_UID:-}"
gid="${SUDO_GID:-}"
if [ "$(id -u)" != 0 ] || ! [[ "$uid" =~ ^[0-9]+$ && "$gid" =~ ^[0-9]+$ ]] || [ "$uid" = 0 ] || [ "$gid" = 0 ]; then
  refuse "run it through sudo as the runner's user; it never runs a command as root"
fi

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
[ "$#" -ge 1 ] || refuse "usage: mente-step [--keep-sudo] --write <dir>... -- <command> [args...]"

[ -f "$CONF" ] && [ "$(stat -c %u:%a -- "$CONF")" = "0:644" ] || refuse "$CONF is missing or not root's alone; benchmark/harness/lock-sudo.sh writes it"
[ -f "$MOUNTS" ] && [ "$(stat -c %u:%a -- "$MOUNTS")" = "0:644" ] || refuse "$MOUNTS is missing or not root's alone; benchmark/harness/lock-sudo.sh installs it"
[ "$(sha256sum < "$MOUNTS" | cut -d' ' -f1)" = "$MOUNTS_SHA256" ] || refuse "$MOUNTS is not the mount code this entry was installed with"

# The runs root: the one `runs` line of the configuration, a real directory.
runs=""
while read -r kind path rest; do
  [ -n "$kind" ] || continue
  [ -z "$rest" ] && [[ "$path" == /* ]] || refuse "$CONF holds a line it does not read: $kind $path $rest"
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

# Each grant: a real directory of the caller's, strictly under the runs root, writable where the
# caller stands. A grant named twice is one grant.
seen=""
for g in "${grants[@]}"; do
  [ -d "$g" ] && ! [ -L "$g" ] && [ "$(realpath -e -- "$g")" = "$g" ] || refuse "the grant $g is no real directory, named as its real path"
  case "$g/" in "$runs"/?*) ;; *) refuse "the grant $g lies outside the runs root $runs" ;; esac
  [ "$(stat -c %u -- "$g")" = "$uid" ] || refuse "the grant $g is not the caller's"
  opts="$(findmnt -n -o OPTIONS -T "$g")"
  opts="${opts%%$'\n'*}"
  case "$opts," in rw,*) ;; *) refuse "the grant $g is not writable where the caller stands ($opts)" ;; esac
  case $'\n'"$seen" in *$'\n'"$g"$'\n'*) ;; *) seen+="$g"$'\n' ;; esac
done

# No process of the command outlives the step: on a SIGTERM, SIGINT or SIGHUP, which sudo relays,
# this kills the namespace's first process, and the kernel every other with it. It has no time limit
# of its own: the step's timeout-minutes is that.
ns=""
stopped=false
running() {
  [ -n "$ns" ] || return 1
  local live
  live="$(jobs -rp)"
  [[ $'\n'"$live"$'\n' == *$'\n'"$ns"$'\n'* ]]
}
stop() {
  stopped=true
  if running; then
    pkill -KILL -P "$ns" 2> /dev/null || true
    kill -KILL "$ns" 2> /dev/null || true
  fi
}
trap stop TERM INT HUP
set +e

unshare --mount --pid --ipc --net --fork --mount-proc --kill-child -- \
  /usr/bin/env -i "PATH=$PATH" "MENTE_MOUNTS=$MOUNTS" \
  "STEP_UID=$uid" "STEP_GID=$gid" "STEP_KEEP=$keep" "STEP_GRANTS=$seen" "RUN_UIDS_DIR=$RUN_UIDS_DIR" "STEP_CWD=$PWD" \
  /bin/bash -c '
    set -euo pipefail
    # shellcheck source=benchmark/harness/mounts.sh
    source "$MENTE_MOUNTS"
    mount --make-rprivate /
    grants="$(printf "%s" "$STEP_GRANTS")"
    while IFS= read -r g; do [ -z "$g" ] || mount --bind -- "$g" "$g"; done <<< "$grants"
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
    mente_readonly_pass "$(printf "%s\n" "$grants" "$private")"
    while IFS= read -r g; do [ -z "$g" ] || mount -o remount,bind,nosymfollow -- "$g"; done <<< "$grants"
    mente_readonly_check "$private" "$grants"
    cd /
    for f in "/proc/$BASHPID/fd/"*; do
      n="${f##*/}"
      if [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -gt 2 ] && [ -e "$f" ]; then exec {n}<&-; fi
    done
    ulimit -c 0
    drop=(setpriv --reuid "$STEP_UID" --regid "$STEP_GID" --clear-groups)
    if [ "$STEP_KEEP" != true ]; then drop+=(--no-new-privs); fi
    # The command starts in the caller'"'"'s working directory, where its line names the runtime and
    # its script by relative paths (PR 258'"'"'s first run: from / none was found). The change is made
    # after the drop, as the caller, so that root enters no directory the caller names.
    mente_exec_in_fresh_keyring /usr/bin/env -i "PATH=$PATH" "${drop[@]}" -- /usr/bin/env -C "$STEP_CWD" -- "$@"
  ' step "$@" <&0 &
ns=$!
if $stopped; then stop; fi
status=0
while :; do
  wait "$ns"
  status=$?
  running || break
done
if $stopped; then exit 137; fi
exit "$status"
