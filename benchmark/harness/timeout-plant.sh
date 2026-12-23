#!/bin/bash
# A step the runner itself times out mid-run, through two root halves of one shell, each with a
# sandboxed run in flight (the Fable final pass of PR 260, F2; condition 1 of V3): the harness's
# fixtures job runs it in a step whose timeout-minutes the runs outlast, and checks after it that
# nothing of them outlived the step, that their grant is the caller's again, and that their records
# are kept.
#
#   timeout-plant.sh snapshot <dir>                before the step: what the check compares outside <dir>
#   timeout-plant.sh run <dir> <name>              inside the step, through a root half, <dir> its grant
#   timeout-plant.sh wait <dir> <name> <seconds>   in the step's shell: until run <name> is ready, and
#                                                  then until the shell has run LAST_AT seconds, or up
#                                                  to two more, given its SECONDS so far
#   timeout-plant.sh check <dir> <before>          after the step, of the runs first and last
#
# Each run starts a sandboxed program in <dir>/<name> that writes a file, a hard link of it, a link
# to a host file root owns (/etc/hostname) and a directory with a file in it, and then waits; the
# run then records the control, that those are a run uid's and the caller cannot remove them,
# writes its own record, and waits for the runner's timeout. The runner ends the step's shell; each
# root half's watcher sees its caller gone and stops its root half, which ends its namespace, kills
# every process of its own run uids and gives back what they own under the grant, and nothing else.
# It prints nothing a run chose.
set -euo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin
# When the last root half starts, in seconds of the step's shell: before the runner's timeout of a
# minute, by enough for its run to be ready.
LAST_AT=50
fail() {
  echo "$1"
  exit 1
}
mode="${1:-}"
dir="${2:-}"
[ -n "$dir" ] || fail "usage: timeout-plant.sh snapshot|run|wait|check <dir> ..."
name_ok() { [[ "${1:-}" =~ ^(first|last)$ ]] || fail "a run is named first or last, not ${1:-nothing}"; }
# What lies outside the grant, which the give-back must leave as it was: the owner and mode of each
# entry of the runs root but the grant, two levels down, and of the host files a link could name.
outside() {
  find "$(dirname -- "$dir")" -mindepth 1 -maxdepth 2 -not -path "$dir" -not -path "$dir/*" -printf '%U %m %p\n' | sort
  stat -c '%u %a %n' /etc/hostname /etc/passwd
}
case "$mode" in
  snapshot)
    outside
    ;;
  run)
    name="${3:-}"
    name_ok "$name"
    work="$dir/$name"
    mkdir -- "$work"
    bash benchmark/harness/sandbox.sh "$work" /usr/bin/bash -c 'cd "$HOME" && echo own > f && ln f h && ln -s /etc/hostname s && mkdir d && echo deep > d/g && : > ready && exec sleep 600' > /dev/null 2>&1 &
    for _ in $(seq 600); do
      if [ -e "$work/ready" ]; then break; fi
      sleep 0.1
    done
    [ -e "$work/ready" ] || fail "the sandboxed run $name did not start"
    # The control: until the root half gives them back, the run's entries are a run uid's, and the
    # caller cannot remove one.
    owner="$(stat -c %u -- "$work/f")"
    if [ "$owner" -ge 1900000000 ] && [ "$owner" -le 1900999999 ] && ! rm -f -- "$work/d/g" 2> /dev/null; then echo run-uid > "$dir/$name.control"; fi
    echo '{"record": true}' > "$dir/$name.json"
    exec sleep 600
    ;;
  wait)
    name="${3:-}"
    name_ok "$name"
    ran="${4:-}"
    [[ "$ran" =~ ^[0-9]+$ ]] || fail "wait takes the seconds the step's shell has run"
    # One sleep, begun before anything else, is the wait, so that no clock is read twice. The
    # shell's SECONDS counts the wall clock's whole seconds, and may be up to one more than the
    # shell has run: that one is added (docs/escapes/wait-counted-in-whole-seconds.md).
    left=$((LAST_AT - ran + 1))
    if [ "$left" -lt 0 ]; then left=0; fi
    sleep "$left" > /dev/null 2>&1 &
    timer=$!
    for _ in $(seq 400); do
      if [ -e "$dir/$name.json" ]; then break; fi
      sleep 0.1
    done
    if [ ! -e "$dir/$name.json" ]; then
      kill "$timer" 2> /dev/null || true
      fail "the run $name did not write its record"
    fi
    wait "$timer"
    ;;
  check)
    before="${3:-}"
    me="$(id -u)"
    for name in first last; do
      [ "$(cat -- "$dir/$name.control" 2> /dev/null || true)" = run-uid ] || fail "the control of the run $name: before the give-back its entries were not a run uid's, or the caller could remove them"
      [ -f "$dir/$name.json" ] || fail "the record the run $name wrote is gone"
      [ -L "$dir/$name/s" ] || fail "the link of the run $name is no longer a link"
      [ "$(stat -c %u -- "$dir/$name/s")" = "$me" ] || fail "the link of the run $name is not the caller's"
      [ "$(stat -c %i -- "$dir/$name/f")" = "$(stat -c %i -- "$dir/$name/h")" ] || fail "the hard link of the run $name no longer names its file"
    done
    others="$(find "$dir" ! -user "$me" -printf . | wc -c)"
    [ "$others" = 0 ] || fail "$others entries of the grant are not the caller's after the give-back"
    [ "$(stat -c %u -- /etc/hostname)" = 0 ] || fail "/etc/hostname, which the runs' links name, is no longer root's"
    [ "$(outside)" = "$(cat -- "$before")" ] || fail "an entry outside the grant changed its owner or its mode"
    rm -rf -- "$dir"
    [ ! -e "$dir" ] || fail "the grant could not be removed"
    echo "the two runs the runner timed out, the last started right before it, left no process, and their grant is the caller's, whole, with their records"
    ;;
  *)
    fail "usage: timeout-plant.sh snapshot|run|wait|check <dir> ..."
    ;;
esac
