#!/bin/bash
# A step the runner itself times out mid-run, through the root half, with a sandboxed run in flight
# (the Fable final pass of PR 260, F2): the harness's fixtures job runs it in a step whose
# timeout-minutes the run outlasts, and checks after it that nothing of it outlived the step, that
# its grant is the caller's again, and that its record is kept.
#
#   timeout-plant.sh snapshot <dir>        before the step: what the check compares outside <dir>
#   timeout-plant.sh run <dir>             inside the step, through the root half, <dir> its grant
#   timeout-plant.sh check <dir> <before>  after the step
#
# The run starts a sandboxed program in <dir>/run that writes a file, a hard link of it, a link to a
# host file root owns (/etc/hostname) and a directory with a file in it, and then waits; the step
# then records the control, that those are a run uid's and the caller cannot remove them, writes its
# own record, and waits for the runner's timeout. The runner ends the step's shell; the step's guard
# relays the end to the root half, which ends the namespace, kills every process of the runs' uids
# and gives back what they own under the grant, and nothing else. It prints nothing a run chose.
set -euo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin
fail() {
  echo "$1"
  exit 1
}
mode="${1:-}"
dir="${2:-}"
[ -n "$dir" ] || fail "usage: timeout-plant.sh snapshot|run|check <dir> [before]"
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
    work="$dir/run"
    mkdir -- "$work"
    bash benchmark/harness/sandbox.sh "$work" /usr/bin/bash -c 'cd "$HOME" && echo own > f && ln f h && ln -s /etc/hostname s && mkdir d && echo deep > d/g && : > ready && exec sleep 600' > /dev/null 2>&1 &
    for _ in $(seq 600); do
      if [ -e "$work/ready" ]; then break; fi
      sleep 0.1
    done
    [ -e "$work/ready" ] || fail "the sandboxed run did not start"
    # The control: until the root half gives them back, the run's entries are a run uid's, and the
    # caller cannot remove one.
    owner="$(stat -c %u -- "$work/f")"
    if [ "$owner" -ge 1900000000 ] && [ "$owner" -le 1900999999 ] && ! rm -f -- "$work/d/g" 2> /dev/null; then echo run-uid > "$dir/control"; fi
    echo '{"record": true}' > "$dir/record.json"
    exec sleep 600
    ;;
  check)
    before="${3:-}"
    me="$(id -u)"
    [ "$(cat -- "$dir/control" 2> /dev/null || true)" = run-uid ] || fail "the control: before the give-back the run's entries were not a run uid's, or the caller could remove them"
    [ -f "$dir/record.json" ] || fail "the record the step wrote is gone"
    others="$(find "$dir" ! -user "$me" -printf . | wc -c)"
    [ "$others" = 0 ] || fail "$others entries of the grant are not the caller's after the give-back"
    [ -L "$dir/run/s" ] || fail "the run's link is no longer a link"
    [ "$(stat -c %u -- "$dir/run/s")" = "$me" ] || fail "the run's link is not the caller's"
    [ "$(stat -c %i -- "$dir/run/f")" = "$(stat -c %i -- "$dir/run/h")" ] || fail "the run's hard link no longer names its file"
    [ "$(stat -c %u -- /etc/hostname)" = 0 ] || fail "/etc/hostname, which the run's link names, is no longer root's"
    [ "$(outside)" = "$(cat -- "$before")" ] || fail "an entry outside the grant changed its owner or its mode"
    rm -rf -- "$dir"
    [ ! -e "$dir" ] || fail "the grant could not be removed"
    echo "the run the runner timed out left no process, and its grant is the caller's, whole, with its record"
    ;;
  *)
    fail "usage: timeout-plant.sh snapshot|run|check <dir> [before]"
    ;;
esac
