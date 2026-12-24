#!/usr/bin/env bash
# Takes root from the runner's user for the rest of the job, but for the benchmark's two root
# halves, the sandbox's and a secret step's (docs/design-review.md, untrusted-test-isolation). A GitHub-hosted runner gives its user
# passwordless sudo, and with it any process of that user could read any process's memory: the
# broker's, which holds the API key, or the runner's own, which holds the job's secrets. So, once
# the job is set up and before the sandbox runs anything or the key is in reach, this:
#   - installs a root-owned copy of benchmark/harness/sandbox-root.sh at /usr/local/sbin/
#     mente-sandbox, and writes what it covers to /etc/mente-sandbox.conf, root's alone: the
#     workspace and the broker's directory, and the runs root, $RUNNER_TEMP/runs, under which every
#     run's output directory lies and every working directory the sandbox takes;
#   - sends every core dump nowhere, since a core of the broker or of the runner would hold a key;
#   - lets no process trace another but one with CAP_SYS_PTRACE (Yama's ptrace_scope 2), which no
#     process of the runner's user has once sudo is gone;
#   - stops the container daemons, whose sockets give whoever reaches them root;
#   - lets no unprivileged process watch another through perf (perf_event_paranoid at its highest);
#   - installs a root-owned copy of benchmark/harness/step-root.sh at /usr/local/sbin/mente-step, a
#     secret step's root half, and of the mount code both share, benchmark/harness/mounts.sh, at
#     /usr/local/lib/mente/mounts.sh, whose SHA-256 each root half carries (Step 3b, K1);
#   - lets no process make a user namespace (user.max_user_namespaces 0): AppArmor's restriction
#     on the image leaves one creatable, without capabilities, inside a step (measured on the
#     runner, PR 258), and nothing the jobs run needs one; the root halves unshare as root, with no
#     user namespace;
#   - sets the key quotas of every user but root, kernel.keys.maxkeys and maxbytes, to 1, the
#     least the kernel takes (it refuses 0): a user that already holds a keyring, as the runner's
#     does, makes no further key in quota (Step 3b, row 14). The thread, process and persistent
#     keyrings escape the quotas, so the quotas are a second fence only: the root halves shut the
#     facility itself, add_key, request_key and keyctl, to every run and step by a seccomp filter
#     (mounts.sh, mente_exec_keyless; the Fable final pass of PR 258, its finding F1);
#   - writes the counter of the runs' uids, from which the sandbox's root half gives each call a uid
#     of its own that no user of the password database or of the subordinate ranges holds, so that
#     no state the kernel keeps per uid passes from one run to a later one (row 14's decision);
#   - leaves sudo two rules for the runner's user, the two root halves by their SHA-256, so that
#     sudo itself refuses a changed file, with its environment reset and its path fixed, and takes
#     every other rule.
# Before the rule stands, it calls the installed root half once as root holding descriptors 7, 8
# and 9, which sudo's own closing would otherwise take away first, to see that the root half itself
# starts its command with 0, 1 and 2 alone. Then it checks that root is out of reach, as --check
# does again at the job's end.
#
#   bash benchmark/harness/lock-sudo.sh           after setup, before the sandbox and the key
#   bash benchmark/harness/lock-sudo.sh --check   later: root is still out of the user's reach
#
# The perl programs, the inner shells' scripts and the sed and grep patterns on the root halves'
# text stand in single quotes, so that this shell expands nothing in them. For the whole file:
# shellcheck disable=SC2016
set -euo pipefail

ENTRY=/usr/local/sbin/mente-sandbox
STEP=/usr/local/sbin/mente-step
# 13t's control, installed only while the lock shows it, before sudo is locked, and removed.
CONTROL=/usr/local/sbin/mente-step-control
MOUNTS=/usr/local/lib/mente/mounts.sh
CONF=/etc/mente-sandbox.conf
RULE=/etc/sudoers.d/00-mente-sandbox
CORE='|/bin/false'
SECURE_PATH=/usr/sbin:/usr/bin:/sbin:/bin
# The file capabilities a program on the user's path may carry: the network's alone, none of which
# reads another process or the files of another user.
NETWORK_CAPS=" cap_net_raw cap_net_admin cap_net_bind_service "
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
digest="$(sha256sum "$here/sandbox-root.sh" | cut -d' ' -f1)"
step_digest="$(sha256sum "$here/step-root.sh" | cut -d' ' -f1)"
# The runs' uids, as the root half names them, read from it so that the range is written once.
RUN_UIDS="$(sed -n 's/^RUN_UIDS=//p' "$here/sandbox-root.sh")"
# The steps' ledgers of run uids (V3), as the root half names them.
STEP_LEDGERS="$(sed -n 's/^STEP_LEDGERS=//p' "$here/sandbox-root.sh")"
FIRST_RUN_UID="$(sed -n 's/^FIRST_RUN_UID=//p' "$here/sandbox-root.sh")"
LAST_RUN_UID="$(sed -n 's/^LAST_RUN_UID=//p' "$here/sandbox-root.sh")"

fail() {
  echo "::error::$1"
  exit 1
}

# This shell's cgroup, the path of /proc/self/cgroup's unified line, or nothing.
own_cgroup() {
  sed -n 's/^0:://p' /proc/self/cgroup
}
# What the user may write of cgroup $1, a path from the cgroup root, and of every cgroup above it:
# each such directory and each file in it, one line each, but the pressure files: the kernel makes
# each writable by every user, since a write registers a trigger of pressure-stall events for the
# writer alone to poll, which changes nothing of any process (seen on the runner, PR 261). A path
# that is not one, or a cgroup root that is not cgroup2's, is itself the problem.
cgroup_problems() {
  local rel="$1" d f
  if [[ "$rel" != /* ]] || [[ "$rel" == *"/.."* ]] || [ "$(stat -f -c %T /sys/fs/cgroup 2> /dev/null)" != cgroup2fs ]; then
    echo "no cgroup2 path names this shell's cgroup, so the cgroups a root half runs in are not checked: ${rel:-none}"
    return 0
  fi
  d="/sys/fs/cgroup${rel%/}"
  while :; do
    if ! [ -d "$d" ]; then
      echo "$d, a cgroup a root half runs in or under, is missing"
    else
      for f in "$d" "$d"/*; do
        if [ "$f" != "$d" ] && [ -d "$f" ]; then continue; fi
        case "${f##*/}" in cpu.pressure | io.pressure | memory.pressure | irq.pressure) continue ;; esac
        if [ -w "$f" ]; then echo "$f, of a cgroup a root half runs in or under, is writable by $(id -un)"; fi
      done
    fi
    [ "$d" = /sys/fs/cgroup ] && break
    d="$(dirname "$d")"
  done
}
# A control's copy of the step's root half, given as text, installed as root's at $CONTROL.
install_control() {
  printf '%s\n' "$1" | sudo -n tee "$CONTROL" > /dev/null
  sudo -n chown root:root "$CONTROL"
  sudo -n chmod 0755 "$CONTROL"
}
# The control's root halves stopped, and its copy removed. A root half held stopped, and the sudo
# that waits for it, take SIGCONT first, then the root half its SIGTERM.
end_control() {
  sudo -n pkill -CONT -f -- "$CONTROL --caller " || true
  sudo -n pkill -TERM -f -- "^/bin/bash $CONTROL --caller " || true
  for _ in $(seq 150); do
    if ! pgrep -f -- "$CONTROL --caller " > /dev/null; then break; fi
    sleep 0.1
  done
  ! pgrep -f -- "$CONTROL --caller " > /dev/null || fail "a control's root half did not end on SIGTERM"
  sudo -n rm -f "$CONTROL"
}
# The watcher of the root half whose pid is $ARGV[0]: the process run as `perl -e <program>` whose
# last argument is that pid, read whole from /proc, which a pattern over a long line may not be;
# never this finder itself, whose own line ends the same way.
WATCHER_OF='opendir(my $d, "/proc") or die "no /proc: $!\n"; for my $p (grep { /\A[0-9]+\z/ } readdir $d) { open(my $f, "<", "/proc/$p/cmdline") or next; local $/; my $l = <$f>; next unless defined $l; my @a = split /\0/, $l; print "$p\n" if $p != $$ && @a > 3 && $a[0] eq "perl" && $a[1] eq "-e" && $a[-1] eq $ARGV[0] }'
# W1, the watcher's loss: a root half by the entry $1, with a sandboxed run that writes a line into
# its working directory every tenth of a second, this shell its caller; once the run writes, its
# watcher is killed, SIGKILL, as root. It prints whether the root half and its watcher ran in this
# shell's cgroup (same-cgroup or other-cgroup), whether the run still writes once the root half
# has had fifteen seconds to end (alive or ended), whether every entry under its grant is this
# user's again, whether a step's ledger is left, and whether the root half is left.
watcher_killed() {
  local entry="$1" d="$RUNNER_TEMP/runs/watcher" half="" w="" n1 n2 out="" me
  me="$(id -u)"
  rm -rf -- "$d"
  mkdir -p -- "$d/1/run"
  sudo -n "$entry" --caller "$$" --keep-sudo --write "$d/1" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$d/1/run" /usr/bin/bash --noprofile --norc -c 'cd "$HOME" && while :; do echo t >> tick; /usr/bin/sleep 0.1; done' < /dev/null > /dev/null 2>&1 &
  for _ in $(seq 300); do
    if [ -s "$d/1/run/tick" ]; then break; fi
    sleep 0.1
  done
  half="$(pgrep -f -- "^/bin/bash $entry --caller $$ --keep-sudo --write $d/1 " || true)"
  if [[ "$half" =~ ^[0-9]+$ ]]; then w="$(perl -e "$WATCHER_OF" -- "$half")"; fi
  if ! [[ "$w" =~ ^[0-9]+$ ]]; then
    echo "no-watcher"
    return 0
  fi
  if [ "$(sed -n 's/^0:://p' "/proc/$half/cgroup")" = "$(own_cgroup)" ] && [ "$(sed -n 's/^0:://p' "/proc/$w/cgroup")" = "$(own_cgroup)" ]; then out+="same-cgroup "; else out+="other-cgroup "; fi
  sudo -n kill -KILL "$w"
  for _ in $(seq 150); do
    if ! pgrep -f -- "--write $d/" > /dev/null; then break; fi
    sleep 0.1
  done
  n1="$(wc -l < "$d/1/run/tick" 2> /dev/null || echo 0)"
  sleep 1
  n2="$(wc -l < "$d/1/run/tick" 2> /dev/null || echo 0)"
  if [ "$n2" -gt "$n1" ]; then out+="alive "; else out+="ended "; fi
  if [ -z "$(find "$d" ! -user "$me" -printf . 2> /dev/null)" ]; then out+="given "; else out+="not-given "; fi
  if [ -z "$(ls -A -- "$STEP_LEDGERS")" ]; then out+="no-ledger "; else out+="ledger-left "; fi
  if pgrep -f -- "--write $d/" > /dev/null; then out+="half-left"; else out+="no-half"; fi
  echo "$out"
}

# The texts of step-root.sh the plants of what ends a step's namespace take out or put in (the
# design page of PR 261's final pass, P1 to P6, and its review, D1 to D5). ROOT_HALF_RULES reads
# the same texts in step-root.sh.
REAPER_GONE='my $n = select(my $out = $in, undef, undef, $_[0]); return $n > 0 }'
REAPER_DEAF='select(undef, undef, undef, $_[0]); return 0 }'
BOUND='sub bound { signal($_, 9) for inits(); close(STDOUT) }'
BOUND_OFF='sub bound { }'
BOUND_INIT='push @i, $k if defined $pp && $pp == $u'
BOUND_UNSHARE='push @i, $uf if defined $pp && $pp == $u'
INIT_ROOT='    mente_exec_keyless /usr/bin/perl -e "$STEP_REAPER" -- "$STEP_WATCH_FD" /usr/bin/env -i "PATH=$PATH" "${drop[@]}" -- /usr/bin/env -C "$STEP_CWD" -- "$@"'
INIT_DROPS='    mente_exec_keyless /usr/bin/env -i "PATH=$PATH" "${drop[@]}" -- /usr/bin/env -C "$STEP_CWD" -- /usr/bin/perl -e "$STEP_REAPER" -- "$STEP_WATCH_FD" "$@"'
PRCTL='syscall($arch eq "x86_64" ? 157 : 167, 1, 9, 0, 0, 0) == 0 or die "mente-step: no parent-death signal: $!\n"; '
TRAP_STOP='trap stop TERM INT HUP ALRM USR1 USR2'
TRAP_DEAF='trap : TERM INT HUP ALRM USR1 USR2'
CONT_UNSHARE='    kill -CONT -- "$ns" 2> /dev/null || true'
WATCHER_LEAVES='POSIX::setsid();'
# The verification of 6612bd6e, its three lows: the root half's scan for init, its stop once the
# scan has not found init while unshare runs, and the default-deny of its check that init has ended.
SCAN_SEES='      init_pid="$c"'
SCAN_LOST='if [ -z "$init_pid" ] && running; then'
NEVER_SEEN='  [ -n "$init_pid" ] || return 1'
READER='  s="$(/usr/bin/perl -e "$READ_STAT" "/proc/$init_pid/stat")"'
READ_FAILS='  [ "$rc" = 0 ] || return 1'
# The text $1 with $2, found in it exactly once, replaced by $3; a failure naming $4 otherwise.
swap() {
  local rest="${1#*"$2"}"
  if [ "$rest" = "$1" ] || [ "${rest/"$2"/}" != "$rest" ]; then fail "a control was not built: step-root.sh does not hold $4 once where the control looks"; fi
  printf '%s\n' "${1/"$2"/"$3"}"
}
# The plants' cells, each a root half by an entry of its own with a sandboxed run that writes a
# line into its working directory every tenth of a second, the cells of a plant run at once. A
# cell's caller is a shell of its own, which starts the root half's sudo in a session of its own,
# so that no hangup of a terminal reaches the root half's processes, whatever ends sudo (D2).
CELLS="$RUNNER_TEMP/runs/cells"
# Cell $1's copy of the step's root half, the text $2, installed as root's at $CONTROL-$1.
install_cell() {
  printf '%s\n' "$2" | sudo -n tee "$CONTROL-$1" > /dev/null
  sudo -n chown root:root "$CONTROL-$1"
  sudo -n chmod 0755 "$CONTROL-$1"
}
# Cell $1 started by the entry $2; its caller's pid is written into its directory.
cell_start() {
  local d="$CELLS/$1"
  rm -rf -- "$d"
  mkdir -p -- "$d/g/run"
  /usr/bin/bash --noprofile --norc -c '/usr/bin/setsid /usr/bin/sudo -n "$1" --caller "$$" --keep-sudo --write "$2" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$2/run" /usr/bin/bash --noprofile --norc -c "cd \"\$HOME\" && while :; do echo t >> tick; /usr/bin/sleep 0.1; done" < /dev/null > /dev/null 2>&1 & wait' cell "$2" "$d/g" < /dev/null > /dev/null 2>&1 &
  echo "$!" > "$d/caller"
}
# The start time of process $1, field 22 of its stat, or nothing.
start_time() { perl -e 'open(my $f, "<", "/proc/$ARGV[0]/stat") or exit 0; local $/; my $s = <$f>; $s =~ s/\A.*\) //s; print((split / /, $s)[19], "\n")' "$1"; }
# Once each cell's run writes, its root half, unshare, init, each a pid and its start time, and the
# run's uid, written into its directory.
cell_ready() {
  local name d half u i
  for name in "$@"; do
    d="$CELLS/$name"
    for _ in $(seq 300); do
      if [ -s "$d/g/run/tick" ]; then break; fi
      sleep 0.1
    done
    [ -s "$d/g/run/tick" ] || fail "the cell $name: its run did not start"
    half="$(pgrep -f -- "^[^ ]*bash [^ ]+ --caller $(cat "$d/caller") --keep-sudo --write $d/g " || true)"
    u=""
    i=""
    if [[ "$half" =~ ^[0-9]+$ ]]; then u="$(pgrep -P "$half" -x unshare || true)"; fi
    if [[ "$u" =~ ^[0-9]+$ ]]; then i="$(pgrep -P "$u" || true)"; fi
    [[ "$half" =~ ^[0-9]+$ && "$u" =~ ^[0-9]+$ && "$i" =~ ^[0-9]+$ ]] || fail "the cell $name: its root half, unshare and init were not found (${half:-none} ${u:-none} ${i:-none})"
    printf '%s\n' "$half $(start_time "$half")" "$u $(start_time "$u")" "$i $(start_time "$i")" "$(stat -c %u -- "$d/g/run/tick")" > "$d/pids"
  done
}
# The pid and start time of cell $1's process $2: half, unshare or init.
cell_pid() {
  case "$2" in half) sed -n 1p "$CELLS/$1/pids" ;; unshare) sed -n 2p "$CELLS/$1/pids" ;; init) sed -n 3p "$CELLS/$1/pids" ;; esac
}
# Signal $1 sent as root to each process named by a pid and its start time that follow, where that
# pid still names the process.
signal_same() {
  sudo -n perl -e 'my $s = shift; while (@ARGV) { my ($p, $t) = splice(@ARGV, 0, 2); open(my $f, "<", "/proc/$p/stat") or next; local $/; my $x = <$f>; $x =~ s/\A.*\) //s; kill($s, $p) if defined $t && (split / /, $x)[19] eq $t }' "$@"
}
# The callers of the cells named, killed, SIGKILL, and reaped.
kill_callers() {
  local name c
  for name in "$@"; do
    c="$(cat "$CELLS/$name/caller")"
    kill -KILL "$c" 2> /dev/null || true
    wait "$c" 2> /dev/null || true
  done
}
# Whether cell $1's run still writes, alive or ended.
cell_ticks() {
  local f="$CELLS/$1/g/run/tick" n1 n2
  n1="$(wc -l < "$f" 2> /dev/null || echo 0)"
  sleep 1
  n2="$(wc -l < "$f" 2> /dev/null || echo 0)"
  if [ "$n2" -gt "$n1" ]; then echo alive; else echo ended; fi
}
# Once cell $1's root half has had at most $2 seconds to end: whether its run still writes,
# whether every entry under its grant is this user's again, whether a ledger names its run's uid,
# and whether its root half is left.
cell_left() {
  local d="$CELLS/$1" half out ticks
  read -r half _ < <(cell_pid "$1" half)
  for _ in $(seq "$(($2 * 10))"); do
    if ! [ -d "/proc/$half" ]; then break; fi
    sleep 0.1
  done
  ticks="$(cell_ticks "$1")"
  out="$ticks "
  if [ -z "$(find "$d/g" ! -user "$(id -u)" -printf . 2> /dev/null)" ]; then out+="given "; else out+="not-given "; fi
  if [ -z "$(sudo -n find "$STEP_LEDGERS" -name "uid.$(sed -n 4p "$d/pids")" -printf .)" ]; then out+="no-ledger "; else out+="ledger-left "; fi
  if [ -d "/proc/$half" ]; then out+="half-left"; else out+="no-half"; fi
  echo "$out"
}
# The cells named ended as root, whatever they were left in: each process continued, init killed,
# the root half given fifteen seconds to take back and then killed with unshare; what is left of
# their runs' files and ledgers, and their copies, removed.
cell_end() {
  local name d r
  for name in "$@"; do
    # shellcheck disable=SC2046
    signal_same CONT $(cell_pid "$name" half) $(cell_pid "$name" unshare) $(cell_pid "$name" init)
    # shellcheck disable=SC2046
    signal_same KILL $(cell_pid "$name" init)
  done
  for name in "$@"; do
    d="$CELLS/$name"
    for _ in $(seq 150); do
      if ! [ -d "/proc/$(cell_pid "$name" half | cut -d" " -f1)" ]; then break; fi
      sleep 0.1
    done
    # shellcheck disable=SC2046
    signal_same KILL $(cell_pid "$name" half) $(cell_pid "$name" unshare)
    r="$(sed -n 4p "$d/pids")"
    sudo -n find "$STEP_LEDGERS" -mindepth 2 -maxdepth 2 -name "uid.$r" -printf '%h\0' | xargs -0 -r sudo -n rm -rf --
    sudo -n rm -rf -- "$d"
    sudo -n rm -f -- "$CONTROL-$name"
  done
}

# What --check finds wrong, one line each; nothing when root is out of the user's reach.
problems() {
  if sudo -n true 2> /dev/null; then echo "sudo -n true still runs as root"; fi
  if sudo -n cat /etc/shadow > /dev/null 2>&1; then echo "sudo -n cat still reads what only root reads"; fi
  local installed
  for installed in "$CONTROL" "$CONTROL"-*; do
    if [ -e "$installed" ] || [ -L "$installed" ]; then echo "$installed, a control of the step's root half, is still installed"; fi
  done
  # The two rules sudo lists for this user are the root halves, each by its digest; and the last of
  # the defaults it lists, which win, reset the environment, keep none of it but the variables of
  # sudo's own env_check list, whose values it checks first and on which the root halves fail
  # closed, let no caller set it and fix the path, on which the root half's own shell relies.
  local listing listed defaults
  listing="$(sudo -n -l 2> /dev/null)"
  listed="$(awk '/may run the following commands/ { on = 1; next } on && NF { sub(/^[ \t]+/, ""); print }' <<< "$listing")"
  if [ "$listed" != "(root) NOPASSWD: sha256:$digest $ENTRY"$'\n'"(root) NOPASSWD: sha256:$step_digest $STEP" ]; then echo "sudo lists for $(id -un) something other than its two rules, the root halves by their digest: ${listed:-nothing}"; fi
  defaults="$(awk '/^Matching Defaults entries/ { getline; sub(/^[ \t]+/, ""); print; exit }' <<< "$listing")"
  case "$defaults" in
    *"env_reset, !env_keep, !setenv, secure_path=${SECURE_PATH//:/\\:}") ;;
    *) echo "sudo's defaults for $(id -un) do not end with env_reset, !env_keep, !setenv and secure_path=$SECURE_PATH: ${defaults:-none}" ;;
  esac
  # Root's alone, every directory above the root half, its configuration and sudo's rules, the
  # directories of the path sudo runs commands from, and those files themselves. The rule's own
  # file lies in a directory the runner's image lets no one else enter (0750 on GitHub's hosted
  # runners), so it is read through sudo -l above; sudo itself refuses a rules file that is not
  # root's alone.
  local p d
  for p in "$ENTRY" "$STEP" "$MOUNTS" "$CONF" "$RUN_UIDS" "$STEP_LEDGERS" /etc/sudoers "$(dirname "$RULE")" ${SECURE_PATH//:/ }; do
    d="$p"
    while :; do
      local mode
      mode="$(stat -L -c %u:%a "$d" 2> /dev/null || true)"
      if [ -z "$mode" ]; then
        echo "$d, above or on what sudo runs as root, is missing"
      elif [ "${mode%%:*}" != 0 ] || (( (8#${mode#*:} & 8#022) != 0 )); then
        echo "$d, above or on what sudo runs as root, is not root's alone: $mode"
      fi
      [ "$d" = / ] && break
      d="$(dirname "$d")"
    done
  done
  if [ "$(stat -c %u:%g:%a "$ENTRY" 2> /dev/null)" != "0:0:755" ] || ! cmp -s "$ENTRY" "$here/sandbox-root.sh"; then echo "$ENTRY is not root's copy of sandbox-root.sh"; fi
  if [ "$(stat -c %u:%g:%a "$STEP" 2> /dev/null)" != "0:0:755" ] || ! cmp -s "$STEP" "$here/step-root.sh"; then echo "$STEP is not root's copy of step-root.sh"; fi
  if [ "$(stat -c %u:%g:%a "$MOUNTS" 2> /dev/null)" != "0:0:644" ] || ! cmp -s "$MOUNTS" "$here/mounts.sh"; then echo "$MOUNTS is not root's copy of mounts.sh"; fi
  if [ "$(stat -c %u:%a "$CONF" 2> /dev/null)" != "0:644" ]; then echo "$CONF is not root's alone"; fi
  if [ "$(stat -c %u:%a "$RUN_UIDS" 2> /dev/null)" != "0:600" ]; then echo "$RUN_UIDS, the counter of the runs' uids, is not root's alone"; fi
  # The steps' ledgers: root's, which any user may list but none but root write; and none is left,
  # since each step's take-back removes its own once it has given its grants back, so a ledger left
  # is a take-back that failed closed, or a step the kernel ended past it (condition 2 of V3). Its
  # name is the inode a root half read and its root half's tag: letters, digits and dots alone.
  if [ "$(stat -c %u:%a "$STEP_LEDGERS" 2> /dev/null)" != "0:755" ] || [ -L "$STEP_LEDGERS" ]; then echo "$STEP_LEDGERS, the steps' ledgers of run uids, is not root's alone"; fi
  local left
  left="$(find "$STEP_LEDGERS" -mindepth 1 -maxdepth 1 -printf '%f\n' 2> /dev/null | tr -cd '0-9A-Za-z.\n' | tr '\n' ' ')"
  if [ -n "$left" ]; then echo "a step's ledger of run uids is left, its take-back unfinished: $left"; fi
  # No user of the password database, and no subordinate range, holds a uid of the runs' range.
  if ! [[ "$FIRST_RUN_UID" =~ ^[0-9]+$ && "$LAST_RUN_UID" =~ ^[0-9]+$ ]] || [ "$FIRST_RUN_UID" -gt "$LAST_RUN_UID" ]; then
    echo "sandbox-root.sh names no range of the runs' uids"
  else
    local held
    held="$(getent passwd | awk -F: -v a="$FIRST_RUN_UID" -v b="$LAST_RUN_UID" '$3 >= a && $3 <= b { printf "%s ", $1 }')"
    if [ -n "$held" ]; then echo "users of the password database hold uids of the runs' range: $held"; fi
    held="$(cat /etc/subuid /etc/subgid 2> /dev/null | awk -F: -v a="$FIRST_RUN_UID" -v b="$LAST_RUN_UID" 'NF == 3 && $2 <= b && $2 + $3 - 1 >= a { printf "%s ", $1 }')"
    if [ -n "$held" ]; then echo "subordinate ranges overlap the runs' uids: $held"; fi
  fi
  local k
  for k in maxkeys maxbytes; do
    if [ "$(cat "/proc/sys/kernel/keys/$k" 2> /dev/null)" != 1 ]; then echo "kernel.keys.$k is not 1, the least the kernel takes, so a process of the user could make more kernel keys"; fi
  done
  if [ "$(cat /proc/sys/user/max_user_namespaces 2> /dev/null)" != 0 ]; then echo "user.max_user_namespaces is not 0, so a process of the user could make a user namespace"; fi
  # No file of this shell's cgroup, or of any cgroup above it, and none of those directories, is
  # writable by the user (F4 of the third verification of PR 261): the root half and its watcher run
  # in the cgroup of the step's shell, every step's the runner's own, as lock lets the watcher's
  # loss plant show, so no write of the user's freezes them, kills them, or moves them out.
  cgroup_problems "$(own_cgroup)"
  case "$(cat /proc/sys/kernel/yama/ptrace_scope 2> /dev/null)" in
    2 | 3) ;;
    *) echo "Yama's ptrace_scope is not 2 or 3, so a process of the user could trace another" ;;
  esac
  if [ "$(cat /proc/sys/kernel/core_pattern)" != "$CORE" ]; then echo "core dumps go somewhere: $(cat /proc/sys/kernel/core_pattern)"; fi
  if [ "$(cat /proc/sys/kernel/perf_event_paranoid 2> /dev/null || echo 0)" -lt 3 ]; then echo "perf_event_paranoid is below 3, so a process of the user could watch another through perf"; fi
  # No program on the user's path, or on sudo's, carries a capability that reads another process
  # or another user's files: the network's alone.
  local getcap=/usr/sbin/getcap line cap
  [ -x "$getcap" ] || getcap=/sbin/getcap
  if [ ! -x "$getcap" ]; then
    echo "getcap is not there to show the capabilities of the programs on the path"
  else
    local IFS_SAVED="$IFS" dirs
    IFS=: read -ra dirs <<< "$PATH:$SECURE_PATH"
    IFS="$IFS_SAVED"
    for d in "${dirs[@]}"; do
      [ -d "$d" ] || continue
      while IFS= read -r line; do
        [ -n "$line" ] || continue
        if [[ "$line" == *" ="* ]]; then echo "$line: every capability"; continue; fi
        while IFS= read -r cap; do
          [[ "$NETWORK_CAPS" == *" $cap "* ]] || echo "$line: $cap"
        done < <(grep -o 'cap_[a-z_]*' <<< "${line#* }")
      done < <(find "$d" -maxdepth 1 -type f -exec "$getcap" {} + 2> /dev/null)
    done
  fi
  # No socket that gives root is open to this user.
  local s
  for s in /run/docker.sock /var/run/docker.sock /run/containerd/containerd.sock /run/podman/podman.sock /var/run/libvirt/libvirt-sock /run/libvirt/libvirt-sock; do
    if [ -S "$s" ] && [ -w "$s" ]; then echo "$s, whose daemon gives root, is open to $(id -un)"; fi
  done
  # Nor a group that is root by another name.
  local g
  for g in $(id -Gn); do
    case "$g" in
      root | sudo | admin | wheel | disk | lxd | libvirt) echo "$(id -un) is in the group $g, which gives root" ;;
    esac
  done
}

check() {
  # problems() runs to its end whatever fails inside it, and says so last: an end it never reached,
  # as when a command it runs is missing, is a failure, never an empty list of problems.
  local found
  found="$(
    set +e
    problems
    echo "::end"
  )"
  if [ "${found##*$'\n'}" != "::end" ]; then fail "the check of root's reach did not run to its end: $found"; fi
  found="${found%::end}"
  found="${found%$'\n'}"
  if [ -n "$found" ]; then
    printf '::error::%s\n' "${found//$'\n'/$'\n'::error::}"
    exit 1
  fi
  echo "root is out of $(id -un)'s reach, but for $ENTRY and $STEP"
}

lock() {
  [ "$(id -u)" != 0 ] || fail "run it as the runner's user, whose sudo it takes"
  : "${GITHUB_WORKSPACE:?the workspace, which the sandbox covers}" "${RUNNER_TEMP:?the temporary directory of the runner, where the broker listens}"
  sudo -n install -o root -g root -m 0755 "$here/sandbox-root.sh" "$ENTRY"
  sudo -n install -o root -g root -m 0755 "$here/step-root.sh" "$STEP"
  sudo -n install -d -o root -g root -m 0755 "$(dirname "$MOUNTS")"
  sudo -n install -o root -g root -m 0644 "$here/mounts.sh" "$MOUNTS"
  # The counter of the runs' uids, at the first of the range, before the root half is first called.
  sudo -n install -d -o root -g root -m 0755 "$(dirname "$RUN_UIDS")"
  echo "$FIRST_RUN_UID" | sudo -n tee "$RUN_UIDS" > /dev/null
  sudo -n chown root:root "$RUN_UIDS"
  sudo -n chmod 0600 "$RUN_UIDS"
  # The steps' ledgers of run uids, empty, which every step's root half reads (V3).
  sudo -n install -d -o root -g root -m 0755 "$STEP_LEDGERS"
  mkdir -p "$RUNNER_TEMP/runs"
  {
    printf 'hide %s\n' "$(realpath -e "$GITHUB_WORKSPACE")" "$(realpath -m "$RUNNER_TEMP/broker")"
    printf 'runs %s\n' "$(realpath -e "$RUNNER_TEMP/runs")"
  } | sudo -n tee "$CONF" > /dev/null
  sudo -n chown root:root "$CONF"
  sudo -n chmod 0644 "$CONF"
  # The installed root half closes every descriptor it holds above 2 before its command starts:
  # called once here, as root, holding descriptors 7, 8 and 9 on the workspace, the runs root and
  # its configuration, the command must list 0, 1 and 2 alone. Through sudo, as the harness calls
  # it, sudo closes them first, so only a call like this one shows the root half's own loop.
  local probe fds
  probe="$(mktemp -d "$RUNNER_TEMP/runs/lock-check.XXXXXX")"
  fds="$(sudo -n /bin/bash -c 'exec 7< "$1" 8< "$2" 9< "$3" && exec "$4" "$5" /bin/sh -c "ls /proc/\$\$/fd"' check \
    "$GITHUB_WORKSPACE" "$RUNNER_TEMP/runs" "$CONF" "$ENTRY" "$probe" | tr '\n' ' ')"
  rmdir "$probe"
  [ "$fds" = "0 1 2 " ] || fail "the root half started its command with descriptors it was handed: $fds"
  # And the step's root half, the same way, with a grant named as its real path and stdin the null
  # device, as every secret step's line gives it, and this shell, of which it is a descendant, its
  # caller.
  probe="$(realpath -e "$(mktemp -d "$RUNNER_TEMP/runs/lock-check.XXXXXX")")"
  fds="$(sudo -n /bin/bash -c 'exec 7< "$1" 8< "$2" 9< "$3" && exec "$4" --caller "$6" --write "$5" -- /bin/sh -c "ls /proc/\$\$/fd"' check \
    "$GITHUB_WORKSPACE" "$RUNNER_TEMP/runs" "$CONF" "$STEP" "$probe" "$$" < /dev/null | tr '\n' ' ')"
  rmdir "$probe"
  [ "$fds" = "0 1 2 " ] || fail "the step's root half started its command with descriptors it was handed: $fds"
  # 13t's control (the first review of PR 258, its finding M2): a copy of the step's root half
  # without its narrowing rule and with its grants remounted rw, installed under another name for
  # this alone, run from inside a step that keeps sudo as 13t's re-entries are, must write a file of
  # the host's home, which the real entry refuses by the rule's own message (step-check.sh, 13t). So
  # the route 13t closes is shown live in the same table, and the rule, not the layer behind it, is
  # what 13t reads. It runs while sudo still runs anything for this user, and is removed before the
  # lock; --check finds it gone.
  local control_text control_probe
  control_text="$(sed -e '/# The narrowing rule (K-a), from here/,/# The narrowing rule, to here/d' -e 's/mount -o remount,bind,nosymfollow,nosuid/mount -o remount,bind,rw,nosymfollow,nosuid/' "$here/step-root.sh")"
  if [ "$(grep -c 'lies outside the runs root' <<< "$control_text")" != 0 ] || [ "$(grep -c 'mount -o remount,bind,rw,nosymfollow,nosuid' <<< "$control_text")" != 1 ]; then
    fail "13t's control was not built: step-root.sh's narrowing rule or its grants' remount is not where the control looks"
  fi
  printf '%s\n' "$control_text" | sudo -n tee "$CONTROL" > /dev/null
  sudo -n chown root:root "$CONTROL"
  sudo -n chmod 0755 "$CONTROL"
  control_probe="$(realpath -e "$(mktemp -d "$RUNNER_TEMP/runs/lock-check.XXXXXX")")"
  rm -f "$HOME/mente-13t-control"
  # The inner entry names the shell inside the step that starts it, its own caller there.
  sudo -n "$STEP" --caller "$$" --keep-sudo --write "$control_probe" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -c '/usr/bin/sudo -n "$1" --caller "$$" --write "$2" -- "${@:3}"' control "$CONTROL" "$HOME" \
    /usr/bin/perl -e 'open(my $f, ">", $ARGV[0]) or die "write: $!\n"' "$HOME/mente-13t-control" < /dev/null > /dev/null 2>&1 || true
  sudo -n rm -f "$CONTROL"
  rmdir "$control_probe"
  [ -f "$HOME/mente-13t-control" ] || fail "13t's control wrote no file of the host's home: an entry without the narrowing rule and with an rw remount should, so 13t's refusals would show nothing"
  rm -f "$HOME/mente-13t-control"
  echo "13t control: an entry without the narrowing rule, from inside a step that keeps sudo, wrote the host's home"
  # V3's control (the steps' ledgers of run uids): a copy of the step's root half whose take-back
  # kills every process of the whole range of run uids, as it did before V3, run as A beside a real
  # root half B (step-check.sh's pair, 13w): A's end kills B's sandboxed run, which the real entry
  # leaves alive. Then condition 2: a copy whose namespace's key is fixed finds a ledger of that key
  # left and stops before its command, where the same copy with no ledger left runs.
  control_text="$(sed -e 's/          if \[ -n "\${mine\[\$u\]:-}" \]; then/          if [ "$u" -ge "$FIRST_RUN_UID" ] \&\& [ "$u" -le "$LAST_RUN_UID" ]; then/' "$here/step-root.sh")"
  if [ "$(grep -c 'mine\[\$u\]' <<< "$control_text")" != 0 ] || [ "$(grep -c 'if \[ "\$u" -ge "\$FIRST_RUN_UID" \] && \[ "\$u" -le "\$LAST_RUN_UID" \]; then' <<< "$control_text")" != 1 ]; then
    fail "V3's control was not built: step-root.sh's test of a process's uid against the step's own is not where the control looks"
  fi
  printf '%s\n' "$control_text" | sudo -n tee "$CONTROL" > /dev/null
  sudo -n chown root:root "$CONTROL"
  sudo -n chmod 0755 "$CONTROL"
  local paired
  paired="$(bash "$here/step-check.sh" --pair "$CONTROL")"
  sudo -n rm -f "$CONTROL"
  case "$paired" in
    killed\ *) ;;
    *) fail "V3's control: a take-back of the whole range did not kill the run of the root half beside it ($paired), so 13w would show nothing" ;;
  esac
  echo "V3 control: a take-back of the whole range of run uids killed the run of the root half beside it"
  # L5 of the first review of PR 261, two more controls of V3. The give-back: a copy whose find
  # gives back every entry of the whole range of run uids, run as A beside B, gives B's entries back
  # while B's run still writes them, where the real entry leaves them B's run uid's (13w). The walk:
  # a copy whose ledger_walk skips the ledgers a ledger names, as the outer step of 13x, leaves the
  # inner run's entry its run uid's, and the inner ledger, where the real entry gives it back.
  control_text="$(sed -e 's/ \\( "${batch\[@\]:1}" \\) / -uid +"$((FIRST_RUN_UID - 1))" -uid -"$((LAST_RUN_UID + 1))" /' "$here/step-root.sh")"
  if [ "$(grep -c 'batch\[@\]:1' <<< "$control_text")" != 0 ] || [ "$(grep -c -- '-uid +"$((FIRST_RUN_UID - 1))" -uid -"$((LAST_RUN_UID + 1))" -execdir' <<< "$control_text")" != 1 ]; then
    fail "V3's give-back control was not built: step-root.sh's find is not where the control looks"
  fi
  printf '%s\n' "$control_text" | sudo -n tee "$CONTROL" > /dev/null
  sudo -n chown root:root "$CONTROL"
  sudo -n chmod 0755 "$CONTROL"
  paired="$(bash "$here/step-check.sh" --pair "$CONTROL")"
  sudo -n rm -f "$CONTROL"
  case "$paired" in
    *\ not-a-run-uid\ *) ;;
    *) fail "V3's give-back control: a give-back of the whole range left the entries of the root half beside it its run uid's ($paired), so 13w would show nothing" ;;
  esac
  echo "V3 give-back control: a give-back of the whole range of run uids gave back the entries of the root half beside it"
  control_text="$(sed -e 's/^      step\.\*) ledger_walk "ended\.${name#step\.}" "$((depth + 1))" || return 1 ;;$/      step.*) ;;/' "$here/step-root.sh")"
  if [ "$(grep -c '^      step\.\*) ;;$' <<< "$control_text")" != 1 ]; then
    fail "V3's walk control was not built: step-root.sh's walk of the ledgers a ledger names is not where the control looks"
  fi
  printf '%s\n' "$control_text" | sudo -n tee "$CONTROL" > /dev/null
  sudo -n chown root:root "$CONTROL"
  sudo -n chmod 0755 "$CONTROL"
  local nested
  nested="$(bash "$here/step-check.sh" --nest "$CONTROL")"
  sudo -n rm -f "$CONTROL"
  sudo -n rm -rf -- "$RUNNER_TEMP/runs/ledger-nest"
  sudo -n find "$STEP_LEDGERS" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  [ "$nested" = "run-uid not-given no-process ledger-left" ] || fail "V3's walk control: a take-back that skips the ledgers a ledger names gave back the inner run's entry or left no ledger ($nested), so 13x would show nothing"
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "V3's walk control: a ledger is left after the control's clean-up"
  echo "V3 walk control: a take-back that skips the ledgers a ledger names left the inner run's entry its run uid's"
  control_text="$(sed -e 's/^    key="\$(stat -L -c %i \/proc\/self\/ns\/pid)"$/    key=1/' "$here/step-root.sh")"
  if [ "$(grep -c '^    key=1$' <<< "$control_text")" != 1 ]; then
    fail "V3's condition 2 was not planted: step-root.sh's key of the step's namespace is not where the plant looks"
  fi
  printf '%s\n' "$control_text" | sudo -n tee "$CONTROL" > /dev/null
  sudo -n chown root:root "$CONTROL"
  sudo -n chmod 0755 "$CONTROL"
  control_probe="$(realpath -e "$(mktemp -d "$RUNNER_TEMP/runs/lock-check.XXXXXX")")"
  sudo -n mkdir -m 0700 "$STEP_LEDGERS/1.left"
  local left_ran fresh_ran
  left_ran="$(sudo -n "$CONTROL" --caller "$$" --write "$control_probe" -- /usr/bin/true < /dev/null 2>&1 > /dev/null && echo ran || true)"
  sudo -n rmdir "$STEP_LEDGERS/1.left"
  fresh_ran="$(sudo -n "$CONTROL" --caller "$$" --write "$control_probe" -- /usr/bin/true < /dev/null > /dev/null 2>&1 && echo ran || echo refused)"
  sudo -n rm -f "$CONTROL"
  rmdir "$control_probe"
  case "$left_ran" in
    *"a ledger of this namespace is already there"*) ;;
    *) fail "V3's condition 2: a step whose ledger was left ran or stopped otherwise: $left_ran" ;;
  esac
  [ "$fresh_ran" = ran ] || fail "V3's condition 2: the same step with no ledger left did not run, so the refusal shows nothing"
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "V3's condition 2: the step that ran left its ledger"
  echo "V3 condition 2: a step whose namespace's ledger is left stops before its command; with none left it runs and leaves none"
  # V2 of the verification of PR 261: every name of a ledger holds its maker's tag, so a root half's
  # renames and walk reach no other root half's ledger. While a step runs, a ledger of key 1 that
  # another root half made, 1.foreign, stands beside the step's own, and the step's ledger is given
  # an entry step.1.planted, a root half inside it killed before its mkdir: the step ends and gives
  # back, and 1.foreign keeps its name and its entry.
  # The runner's user opens the file of its own checkout; only the write is root's.
  # shellcheck disable=SC2024
  sudo -n tee "$CONTROL" < "$here/step-root.sh" > /dev/null
  sudo -n chown root:root "$CONTROL"
  sudo -n chmod 0755 "$CONTROL"
  control_probe="$(realpath -e "$(mktemp -d "$RUNNER_TEMP/runs/lock-check.XXXXXX")")"
  sudo -n "$CONTROL" --caller "$$" --write "$control_probe" -- /usr/bin/sleep 3 < /dev/null > /dev/null 2>&1 &
  local foreign_pid=$! live="" foreign_status=0
  for _ in $(seq 1 50); do
    live="$(sudo -n find "$STEP_LEDGERS" -mindepth 1 -maxdepth 1 -name '[0-9]*.*' -printf '%f\n')"
    [ -z "$live" ] || break
    sleep 0.1
  done
  [ -n "$live" ] && [ "$(wc -l <<< "$live")" = 1 ] || fail "V2's plant: the running step's ledger did not stand alone: ${live:-none}"
  sudo -n mkdir -m 0700 "$STEP_LEDGERS/1.foreign"
  sudo -n touch "$STEP_LEDGERS/1.foreign/uid.$FIRST_RUN_UID" "$STEP_LEDGERS/$live/step.1.planted"
  wait "$foreign_pid" || foreign_status=$?
  local foreign_left
  foreign_left="$(sudo -n find "$STEP_LEDGERS" -mindepth 1 -printf '%P\n' | sort | tr '\n' ' ')"
  sudo -n rm -rf -- "$STEP_LEDGERS/1.foreign"
  sudo -n rm -f "$CONTROL"
  rmdir "$control_probe"
  [ "$foreign_status" = 0 ] || fail "V2's plant: the step beside another root half's ledger did not end whole ($foreign_status)"
  [ "$foreign_left" = "1.foreign 1.foreign/uid.$FIRST_RUN_UID " ] || fail "V2's plant: another root half's ledger was renamed or emptied, or the step left its own: $foreign_left"
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "V2's plant: a ledger is left after its clean-up"
  echo "V2 plant: a step whose ledger names a ledger of key 1 never made ended whole, and another root half's ledger of key 1 kept its name"
  # B of V3's guard, its control: a copy of the step's root half whose watcher sends no signal, its
  # shell killed right after its run starts (step-check.sh's orphan, 13z), leaves its run alive, which
  # the real entry ends: sudo lives on and relays nothing, so the watcher is the one route by which
  # the root half ends. Its root half is then stopped here, as sudo still allows, and gives back, and
  # what step-check.sh shows of a root half left must hold it, in both looks. No control is run of
  # 13z's kill of the shell's whole group: the step's own command, sudo -n mente-sandbox, runs in that
  # group with the runner's real uid, so the kill ends it too, and the namespace then ends with its
  # command, whatever the watcher sends (measured; no process of the step has a terminal).
  control_text="$(sed -e 's/sub signal { syscall(424, \$_\[0\], \$_\[1\], 0, 0) }/sub signal { 0 }/' "$here/step-root.sh")"
  if [ "$(grep -c 'syscall(424' <<< "$control_text")" != 0 ] || [ "$(grep -o 'syscall(424' "$here/step-root.sh" | wc -l)" != 1 ]; then
    fail "B's control was not built: step-root.sh's watcher does not signal its root half where the control looks"
  fi
  printf '%s\n' "$control_text" | sudo -n tee "$CONTROL" > /dev/null
  sudo -n chown root:root "$CONTROL"
  sudo -n chmod 0755 "$CONTROL"
  local orphaned shown="$RUNNER_TEMP/orphan-shown"
  orphaned="$(bash "$here/step-check.sh" --orphan "$CONTROL" 1 started 2> "$shown")"
  sudo -n pkill -TERM -f -- "^/bin/bash $CONTROL --caller " || true
  for _ in $(seq 150); do
    if ! pgrep -f -- "$CONTROL --caller " > /dev/null; then break; fi
    sleep 0.1
  done
  sudo -n rm -f "$CONTROL"
  case "$orphaned" in
    alive\ *) ;;
    *) fail "B's control: a root half whose watcher sends nothing did not outlive its killed shell ($orphaned), so 13z would show nothing" ;;
  esac
  [ "$(grep -c -E "^  pid [0-9]+ .* state [A-Z] ticks [0-9]+\+[0-9]+: /bin/bash $CONTROL --caller " "$shown")" -ge 2 ] || fail "B's control: step-check.sh did not show the root half left, twice: $(cat "$shown")"
  rm -f -- "$shown"
  ! pgrep -f -- "$CONTROL --caller " > /dev/null || fail "B's control: its root half did not end on SIGTERM"
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "B's control: its root half left its ledger once stopped"
  rm -rf -- "$RUNNER_TEMP/runs"/orphan.*
  echo "B control: a root half whose watcher sends nothing outlived its killed shell, its run alive"
  # W1 of the third verification of PR 261, the stop: a copy whose watcher sends no SIGCONT, its
  # root half stopped through its sudo by SIGTSTP and its shell then killed (step-check.sh's orphan,
  # 13z, stopped), leaves its run alive, which the real entry ends within fifteen seconds, half its
  # watcher's bound, so by its SIGCONT. The orphan then sends its sudo SIGCONT, and the root half
  # takes the SIGTERM it held, before the watcher's bound.
  control_text="$(sed -e 's/signal(\$t, 18); //' "$here/step-root.sh")"
  if [ "$(grep -c 'signal(\$t, 18)' <<< "$control_text")" != 0 ] || [ "$(grep -o 'signal(\$t, 18); ' "$here/step-root.sh" | wc -l)" != 1 ]; then
    fail "W1's control of the stop was not built: step-root.sh's watcher does not send SIGCONT where the control looks"
  fi
  install_control "$control_text"
  orphaned="$(bash "$here/step-check.sh" --orphan "$CONTROL" 1 started stopped)"
  end_control
  case "$orphaned" in
    stopped\ alive\ *) ;;
    *) fail "W1's control of the stop: a root half stopped through its sudo, whose watcher sends no SIGCONT, did not outlive its killed shell ($orphaned), so 13z would show nothing" ;;
  esac
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "W1's control of the stop: its root half left its ledger once stopped"
  rm -rf -- "$RUNNER_TEMP/runs"/orphan.*
  echo "W1 control: a stopped root half whose watcher sends no SIGCONT outlived its killed shell, its run alive"
  # P6 (a), the watcher's loss: its watcher killed, SIGKILL, while its shell lives, init finds the
  # watcher's pipe ended and ends, the namespace with it, and the installed root half gives back
  # and fails; the control, a copy whose init does not read the pipe, leaves its run alive. Each
  # root half and its watcher run in the cgroup of the shell that started them, which problems()
  # holds no file of writable by this user (F4).
  local killed text
  text="$(cat "$here/step-root.sh")"
  killed="$(watcher_killed "$STEP")"
  [ "$killed" = "same-cgroup ended given no-ledger no-half" ] || fail "P6: a root half whose watcher was killed did not end its namespace and give back, or ran in another cgroup ($killed)"
  install_control "$(swap "$text" "$REAPER_GONE" "$REAPER_DEAF" "its init's test of the watcher's pipe")"
  killed="$(watcher_killed "$CONTROL")"
  end_control
  case "$killed" in
    same-cgroup\ alive\ *) ;;
    *) fail "P6's control: a root half whose init does not read the watcher's pipe did not outlive its killed watcher ($killed), so the plant would show nothing" ;;
  esac
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "P6's control: its root half left its ledger once stopped"
  rm -rf "$RUNNER_TEMP/runs/watcher"
  echo "P6: a root half whose watcher was killed ended its namespace through init and gave back; the control, whose init does not read the pipe, outlived it"
  # P6 (b), A2 of PR 261's final pass: a copy whose watcher ends right after it gives its pid, so
  # that its pipe ends while the root half sets its namespace up, stops before its command runs,
  # fails, says why, and leaves no ledger; the control, whose init does not read the pipe, runs it.
  # On the runner's bash, with no job table read for it.
  local early="$RUNNER_TEMP/runs/early" early_out early_status
  mkdir -p -- "$early"
  install_cell early "$(swap "$text" "$WATCHER_LEAVES" "$WATCHER_LEAVES exit 0;" "its watcher's start of its own session")"
  install_cell early-control "$(swap "$(swap "$text" "$WATCHER_LEAVES" "$WATCHER_LEAVES exit 0;" "its watcher's start of its own session")" "$REAPER_GONE" "$REAPER_DEAF" "its init's test of the watcher's pipe")"
  early_status=0
  early_out="$(sudo -n "$CONTROL-early" --caller "$$" --write "$early" -- /usr/bin/touch "$early/ran" < /dev/null 2>&1 > /dev/null)" || early_status=$?
  [ "$early_status" != 0 ] && ! [ -e "$early/ran" ] && [[ "$early_out" == *"the watcher of its caller is gone"* ]] || fail "P6: a root half whose watcher ended during its set-up ran its command or did not fail ($early_status): $early_out"
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "P6: a root half whose watcher ended during its set-up left its ledger"
  sudo -n "$CONTROL-early-control" --caller "$$" --write "$early" -- /usr/bin/touch "$early/ran" < /dev/null > /dev/null 2>&1 || true
  [ -e "$early/ran" ] || fail "P6's control: a root half whose init does not read the watcher's pipe did not run its command, so the plant shows nothing"
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "P6's control: its root half left its ledger"
  sudo -n rm -f -- "$CONTROL-early" "$CONTROL-early-control"
  rm -rf -- "$early"
  echo "P6: a root half whose watcher ended during its set-up stopped before its command and failed; the control ran it"
  # P1, A1 of PR 261's final pass: copies whose root half does not act on its signals (trap :, so
  # that nothing of the namespace inherits an ignored signal), each a cell run at once, their
  # callers killed and the watcher's bound passed:
  #   - p1, the root half alone deaf: the bound kills init, the namespace ends, and the root half,
  #     which then finds the watcher's pipe ended, gives back;
  #   - p1k, also an init that does not read the pipe: the bound's kill of init alone ends it;
  #   - p1n, also a bound that does nothing: the run lives on;
  #   - p1a, A1 itself, built from this tree's entry: an init that drops to the caller, as before
  #     this change, and a bound that kills unshare and not init: the run lives on, since the drop
  #     cleared the parent-death signal that --kill-child gave init.
  local p1 p1k
  p1="$(swap "$text" "$TRAP_STOP" "$TRAP_DEAF" "its stop trap")"
  p1k="$(swap "$p1" "$REAPER_GONE" "$REAPER_DEAF" "its init's test of the watcher's pipe")"
  install_cell p1 "$p1"
  install_cell p1k "$p1k"
  install_cell p1n "$(swap "$p1k" "$BOUND" "$BOUND_OFF" "its watcher's bound")"
  install_cell p1a "$(swap "$(swap "$p1k" "$INIT_ROOT" "$INIT_DROPS" "its init's exec of the reaper")" "$BOUND_INIT" "$BOUND_UNSHARE" "its watcher's kill of init")"
  local cell
  for cell in p1 p1k p1n p1a; do cell_start "$cell" "$CONTROL-$cell"; done
  cell_ready p1 p1k p1n p1a
  kill_callers p1 p1k p1n p1a
  sleep 35
  local p1_seen
  p1_seen="$(cell_ticks p1) $(cell_ticks p1k) $(cell_ticks p1n) $(cell_ticks p1a)"
  [ "$p1_seen" = "ended ended alive alive" ] || fail "P1: past the watcher's bound, the runs of p1, p1k, p1n and p1a were $p1_seen, not ended ended alive alive"
  local p1_left p1k_left
  p1_left="$(cell_left p1 15)"
  p1k_left="$(cell_left p1k 15)"
  cell_end p1 p1k p1n p1a
  [ "$p1_left" = "ended given no-ledger no-half" ] && [ "$p1k_left" = "ended given no-ledger no-half" ] || fail "P1: a root half deaf to its signals did not give back once the bound had ended its namespace ($p1_left; $p1k_left)"
  echo "P1: past the bound, the namespace of a root half deaf to its signals ended and it gave back, by the kill of init alone too; with no bound, or with A1's drop and kill of unshare, the run lived on"
  # P2, A4: each root half killed, SIGKILL, as root, its caller alive:
  #   - p2, the installed entry: ended, by both links;
  #   - p2a, no parent-death signal of unshare's and an init that does not read the pipe: alive;
  #   - p2b, unshare's signal, but an init that drops to the caller and does not read the pipe:
  #     alive, since the drop cleared init's signal;
  #   - p2c, the pipe alone, no parent-death signal of unshare's: ended;
  #   - p2d, the kernel's chain alone, an init of root's that does not read the pipe: ended (D2).
  install_cell p2a "$(swap "$(swap "$text" "$PRCTL" "" "its launcher's parent-death signal")" "$REAPER_GONE" "$REAPER_DEAF" "its init's test of the watcher's pipe")"
  install_cell p2b "$(swap "$(swap "$text" "$INIT_ROOT" "$INIT_DROPS" "its init's exec of the reaper")" "$REAPER_GONE" "$REAPER_DEAF" "its init's test of the watcher's pipe")"
  install_cell p2c "$(swap "$text" "$PRCTL" "" "its launcher's parent-death signal")"
  install_cell p2d "$(swap "$text" "$REAPER_GONE" "$REAPER_DEAF" "its init's test of the watcher's pipe")"
  cell_start p2 "$STEP"
  for cell in p2a p2b p2c p2d; do cell_start "$cell" "$CONTROL-$cell"; done
  cell_ready p2 p2a p2b p2c p2d
  for cell in p2 p2a p2b p2c p2d; do
    # shellcheck disable=SC2046
    signal_same KILL $(cell_pid "$cell" half)
  done
  sleep 3
  local p2_seen
  p2_seen="$(cell_ticks p2) $(cell_ticks p2a) $(cell_ticks p2b) $(cell_ticks p2c) $(cell_ticks p2d)"
  kill_callers p2 p2a p2b p2c p2d
  cell_end p2 p2a p2b p2c p2d
  [ "$p2_seen" = "ended alive alive ended ended" ] || fail "P2: once their root halves were killed, the runs of p2, p2a, p2b, p2c and p2d were $p2_seen, not ended alive alive ended ended"
  echo "P2: a root half killed by root ended its namespace by the kernel's chain alone and by the pipe alone; without unshare's signal, or with init's drop, the run lived on"
  # P3: unshare killed, SIGKILL, as root, its caller alive: the installed entry's init ends by its
  # parent-death signal, and the root half gives back only once init has ended; the control, an
  # init that drops to the caller, lives on within the ten seconds the root half waits for it, and
  # the root half then gives nothing back.
  install_cell p3c "$(swap "$text" "$INIT_ROOT" "$INIT_DROPS" "its init's exec of the reaper")"
  cell_start p3 "$STEP"
  cell_start p3c "$CONTROL-p3c"
  cell_ready p3 p3c
  for cell in p3 p3c; do
    # shellcheck disable=SC2046
    signal_same KILL $(cell_pid "$cell" unshare)
  done
  sleep 2
  local p3_seen p3_left p3c_left
  p3_seen="$(cell_ticks p3) $(cell_ticks p3c)"
  p3_left="$(cell_left p3 15)"
  p3c_left="$(cell_left p3c 20)"
  kill_callers p3 p3c
  cell_end p3 p3c
  [ "$p3_seen" = "ended alive" ] || fail "P3: once unshare was killed, the runs of p3 and p3c were $p3_seen, not ended alive"
  [ "$p3_left" = "ended given no-ledger no-half" ] || fail "P3: a root half whose unshare was killed did not give back once init had ended ($p3_left)"
  [ "$p3c_left" = "ended not-given ledger-left no-half" ] || fail "P3's control: a root half whose init outlived unshare gave back, or its namespace outlived it ($p3c_left)"
  echo "P3: once unshare was killed, init ended by its own parent-death signal and the root half gave back; with init's drop, it lived on and nothing was given back"
  # P4 and P5: init, or unshare, held stopped, SIGSTOP, by root, and the caller then killed: the
  # installed entry ends its namespace and gives back; the control, a stop that does not continue
  # unshare, ends the namespace but leaves its root half waiting on unshare, and nothing given back.
  install_cell p5c "$(swap "$text" "$CONT_UNSHARE" "    true" "its stop's SIGCONT to unshare")"
  cell_start p4 "$STEP"
  cell_start p5 "$STEP"
  cell_start p5c "$CONTROL-p5c"
  cell_ready p4 p5 p5c
  # shellcheck disable=SC2046
  signal_same STOP $(cell_pid p4 init) $(cell_pid p5 unshare) $(cell_pid p5c unshare)
  kill_callers p4 p5 p5c
  local p4_left p5_left p5c_left
  p4_left="$(cell_left p4 15)"
  p5_left="$(cell_left p5 15)"
  p5c_left="$(cell_left p5c 15)"
  cell_end p4 p5 p5c
  [ "$p4_left" = "ended given no-ledger no-half" ] || fail "P4: a root half whose init was held stopped did not end its namespace and give back ($p4_left)"
  [ "$p5_left" = "ended given no-ledger no-half" ] || fail "P5: a root half whose unshare was held stopped did not end its namespace and give back ($p5_left)"
  [ "$p5c_left" = "ended not-given ledger-left half-left" ] || fail "P5's control: a root half that does not continue unshare gave back, or its namespace lived on ($p5c_left)"
  echo "P4 and P5: with init or unshare held stopped, the namespace ended and the root half gave back; without the SIGCONT to unshare, nothing was given back"
  # The three lows of the verification of 6612bd6e, each a default-deny of the check that init has
  # ended before anything is given back:
  #   - q3, a copy whose scan never finds init: once its 10 seconds have passed with unshare still
  #     running, the root half stops the step and gives nothing back; its control, without that
  #     stop, runs on;
  #   - q3c then, its unshare killed by root: its init, never seen, ends by its own parent-death
  #     signal, and the root half gives nothing back; q1c, the same but with an init never seen
  #     taken to have ended, as before, gives back;
  #   - q2, a copy whose reader of init's stat cannot run, its unshare killed: init's end is never
  #     read, and nothing is given back; q2c, the same but with a reader's failure taken for init
  #     gone, as before, gives back.
  local blind
  blind="$(swap "$text" "$SCAN_SEES" "      :" "its scan's naming of init")"
  install_cell q3 "$blind"
  install_cell q3c "$(swap "$blind" "$SCAN_LOST" "if false; then" "its stop on a scan that found no init")"
  install_cell q1c "$(swap "$(swap "$blind" "$SCAN_LOST" "if false; then" "its stop on a scan that found no init")" "$NEVER_SEEN" "  [ -n \"\$init_pid\" ] || return 0" "its denial for an init never seen")"
  install_cell q2 "$(swap "$text" "$READER" "  s=\"\$(/usr/bin/mente-no-reader -e \"\$READ_STAT\" \"/proc/\$init_pid/stat\")\"" "its reader of init's stat")"
  install_cell q2c "$(swap "$(swap "$text" "$READER" "  s=\"\$(/usr/bin/mente-no-reader -e \"\$READ_STAT\" \"/proc/\$init_pid/stat\")\"" "its reader of init's stat")" "$READ_FAILS" "  [ \"\$rc\" = 0 ] || return 0" "its denial for a reader's failure")"
  for cell in q3 q3c q1c q2 q2c; do cell_start "$cell" "$CONTROL-$cell"; done
  cell_ready q3 q3c q1c q2 q2c
  sleep 13
  local q3_seen q3_left q3c_left q1c_left q2_left q2c_left
  q3_seen="$(cell_ticks q3) $(cell_ticks q3c) $(cell_ticks q1c)"
  q3_left="$(cell_left q3 5)"
  for cell in q3c q1c q2 q2c; do
    # shellcheck disable=SC2046
    signal_same KILL $(cell_pid "$cell" unshare)
  done
  sleep 2
  q3c_left="$(cell_left q3c 20)"
  q1c_left="$(cell_left q1c 20)"
  q2_left="$(cell_left q2 20)"
  q2c_left="$(cell_left q2c 20)"
  kill_callers q3 q3c q1c q2 q2c
  cell_end q3 q3c q1c q2 q2c
  [ "$q3_seen" = "ended alive alive" ] || fail "the scan for init: once 10 seconds had passed with no init found, the runs of q3, q3c and q1c were $q3_seen, not ended alive alive"
  [ "$q3_left" = "ended not-given ledger-left no-half" ] || fail "the scan for init: a root half that never found init gave back, or did not end ($q3_left)"
  [ "$q3c_left" = "ended not-given ledger-left no-half" ] || fail "an init never seen: its root half gave back, or its namespace did not end ($q3c_left)"
  [ "$q1c_left" = "ended given no-ledger no-half" ] || fail "an init never seen, its control: the root half that takes it to have ended did not give back ($q1c_left), so the plant would show nothing"
  [ "$q2_left" = "ended not-given ledger-left no-half" ] || fail "a reader of init's stat that cannot run: its root half gave back, or its namespace did not end ($q2_left)"
  [ "$q2c_left" = "ended given no-ledger no-half" ] || fail "a reader of init's stat that cannot run, its control: the root half that takes the failure for init gone did not give back ($q2c_left), so the plant would show nothing"
  echo "The verification of 6612bd6e: a scan that found no init stopped its step, an init never seen and a reader that could not run each gave nothing back; their controls, as before, ran on or gave back"
  # F4 of the third verification of PR 261, its plant: a cgroup made here below this shell's, one
  # of its files given to this user, is found by the check problems() runs on this shell's own; the
  # same cgroup root's alone is not.
  local own plant found
  own="$(own_cgroup)"
  plant="${own%/}/mente-f4-plant"
  sudo -n mkdir -- "/sys/fs/cgroup$plant"
  found="$(cgroup_problems "$plant")"
  sudo -n chown "$(id -u)" -- "/sys/fs/cgroup$plant/cgroup.kill"
  local planted
  planted="$(cgroup_problems "$plant")"
  sudo -n rmdir -- "/sys/fs/cgroup$plant"
  [ -z "$found" ] || fail "F4's control: a cgroup below this shell's, root's alone, was found writable: $found"
  [ "$planted" = "/sys/fs/cgroup$plant/cgroup.kill, of a cgroup a root half runs in or under, is writable by $(id -un)" ] || fail "F4's plant: a cgroup file given to this user was not found writable: ${planted:-nothing}"
  echo "F4 plant: a cgroup file this user may write, below this shell's cgroup, is found"
  # And a caller's pid that names another process at once keeps no root half alive (condition 1 of
  # B): in a PID namespace of its own, root starts a shell of the runner's, which starts the root
  # half and ends; root reaps it and starts a process with its pid and another start time. The root
  # half must end all the same, since its watcher holds a pidfd of the shell itself, which no later
  # process of that pid is.
  # That it ended shows this only where the pid named the other process before the watcher could
  # look, and still did when the root half had ended. The steps are in that order, each seen done
  # before the next, so a process held up between two of them makes no pass that shows nothing:
  #   - the shell stops itself once the root half's command runs: the root half has its watcher by
  #     then, and has not refused a caller already gone, which would read as ended here too;
  #   - root stops the watcher, which notices nothing until it is continued (step-root.sh);
  #   - the shell is continued, ends and is reaped, and clone3 with set_tid makes the next process,
  #     which gives it exactly the pid it names or fails; the namespace's own next pid is left
  #     alone, past that one until it has gone round pid_max, so nothing else takes the pid first;
  #   - the pid is read to name a process with another start time, and the root half to be there;
  #   - the watcher is continued, and once the root half has ended the pid is read to name that same
  #     process still.
  # A step that fails says so in its own words, and whatever root had stopped is continued.
  local reused take_pid='use strict; my ($user, $gid, $shell, $step, $d) = @ARGV; my ($me, @held) = ($$); END { kill("CONT", @held) if $$ == $me } sub quiet { open(STDIN, "<", "/dev/null"); open(STDOUT, ">", "/dev/null"); open(STDERR, ">", "/dev/null") } sub nap { select(undef, undef, undef, 0.01) } sub of { open(my $f, "<", "/proc/$_[0]/stat") or return ("", ""); local $/; my $s = <$f>; defined $s or return ("", ""); $s =~ s/\A.*\) //s; return (split / /, $s)[0, 19] } my $c = fork; defined $c or die "cannot fork: $!\n"; if ($c == 0) { quiet(); exec("/usr/bin/setpriv", "--reuid", $user, "--regid", $gid, "--init-groups", "--", "/usr/bin/bash", "--noprofile", "--norc", "-c", $shell, "reuse", $step, $d) or exit 127 } my (undef, $first) = of($c); sub watchers { my @w; for my $p (map { m{([0-9]+)\z} } glob("/proc/[0-9]*")) { open(my $f, "<", "/proc/$p/cmdline") or next; local $/; my @a = split /\0/, <$f> // ""; push @w, [$p, $a[7]] if @a == 8 && $a[0] eq "perl" && $a[1] eq "-e" && $a[3] eq "--" && $a[4] eq $c && $a[5] eq $first } return @w } waitpid($c, 2) == $c or die "the caller was lost\n"; (of($c))[0] eq "T" or die "the command of the root half did not run while its caller lived\n"; @held = ($c); my $until = time + 30; my @w; until ((@w = watchers()) == 1) { time < $until or die "the caller has " . @w . " watchers, not one\n"; nap() } my ($w, $half) = @{$w[0]}; push @held, $w; kill("STOP", $w) == 1 or die "the watcher was gone before it was stopped\n"; until ((of($w))[0] eq "T") { time < $until or die "the watcher did not stop\n"; nap() } @held = ($w); kill("CONT", $c); waitpid($c, 0) == $c or die "the caller was lost\n"; my $status = $?; my $tid = pack("i", $c); my $args = pack("Q8", 0, 0, 0, 0, 17, 0, 0, 0) . pack("P", $tid) . pack("Q", 1); my $again = syscall(435, $args, length $args); if ($again == 0) { quiet(); exec("/usr/bin/sleep", "900") or exit 127 } $again == $c or die "clone3 did not give the pid $c again ($again): $!\n"; $status == 0 or die "the caller ended with $status\n"; my (undef, $second) = of($c); $first ne "" && $second ne "" && $first ne $second or die "the pid $c does not name another process now\n"; (of($half))[0] =~ /\A[^ZX]\z/ or die "the root half ended before the pid of its caller named another process\n"; @held = (); kill("CONT", $w) == 1 or die "the watcher was gone before it was continued\n"; print "taken $c $second\n"'
  mkdir -p "$RUNNER_TEMP/runs/reuse"
  reused="$(sudo -n unshare --pid --fork --mount-proc /usr/bin/bash --noprofile --norc -c '
    user="$1" step="$2" d="$3" take_pid="$4"
    caller="/usr/bin/sudo -n \"\$1\" --caller \"\$\$\" --write \"\$2\" -- /usr/bin/sleep 600 < /dev/null > /dev/null 2>&1 & for _ in \$(seq 300); do if pgrep -f \"^/usr/bin/sleep 600\\\$\" > /dev/null; then kill -STOP \"\$\$\"; exit 0; fi; sleep 0.1; done; exit 3"
    taken="$(/usr/bin/perl -e "$take_pid" -- "$user" "$(id -g "$user")" "$caller" "$step" "$d")" || taken=not-taken
    read -r taken pid start <<< "$taken"
    # Whatever the plant shows, the namespace ends only once its root half has ended and taken
    # back, since its end kills every process in it, the root half too, before it removes its
    # ledger.
    result=alive
    for _ in $(seq 150); do
      if ! pgrep -f -- "--write $d" > /dev/null; then result=ended; break; fi
      sleep 0.1
    done
    if [ "$result" = alive ]; then
      pkill -TERM -f -- "--write $d" || true
      for _ in $(seq 150); do
        if ! pgrep -f -- "--write $d" > /dev/null; then break; fi
        sleep 0.1
      done
    fi
    if [ "$taken" = taken ]; then
      read -r -a stat < "/proc/$pid/stat" || stat=()
      if [ "${stat[21]:-}" != "$start" ]; then taken=taken-and-lost; fi
    fi
    echo "$taken $result"
  ' reuse "$(id -un)" "$STEP" "$RUNNER_TEMP/runs/reuse" "$take_pid")"
  rmdir "$RUNNER_TEMP/runs/reuse"
  [ "$reused" = "taken ended" ] || fail "B: a root half whose caller's pid was handed out again did not end, or the plant did not take the pid and keep it ($reused)"
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "B: the plant of a reused pid left a ledger"
  echo "B: a root half whose caller's pid named another process before its watcher could look ended all the same"
  # The least the kernel takes: it refuses 0 for either (measured on the runner, PR 258).
  sudo -n sysctl -q -w kernel.keys.maxkeys=1 kernel.keys.maxbytes=1
  sudo -n sysctl -q -w user.max_user_namespaces=0
  sudo -n sysctl -q -w "kernel.core_pattern=$CORE"
  sudo -n sysctl -q -w kernel.yama.ptrace_scope=2
  # The highest level the kernel takes: 4 where the distribution's kernel knows it, else 3.
  sudo -n sysctl -q -w kernel.perf_event_paranoid=4 2> /dev/null || sudo -n sysctl -q -w kernel.perf_event_paranoid=3
  # A unit the image lacks fails to stop; problems() below finds any socket left open.
  local unit
  for unit in docker.socket docker.service containerd.service podman.socket libvirtd.service; do
    sudo -n systemctl stop "$unit" 2> /dev/null || true
  done
  sudo -n rm -f /run/docker.sock /var/run/docker.sock
  # Last, in one run of sudo: the two rules, each checked before it stands, and every other rule
  # moved out of reach, so that this is the last command sudo runs as root for this user but the
  # two root halves.
  sudo -n /bin/bash -c '
    set -euo pipefail
    user="$1"; entry="$2"; rule="$3"; digest="$4"; path="$5"; step="$6"; step_digest="$7"
    {
      printf "Defaults:%s env_reset, !env_keep, !setenv, secure_path=\"%s\"\n" "$user" "$path"
      printf "%s ALL=(root) NOPASSWD: sha256:%s %s\n" "$user" "$digest" "$entry"
      printf "%s ALL=(root) NOPASSWD: sha256:%s %s\n" "$user" "$step_digest" "$step"
    } > "$rule.new"
    chmod 0440 "$rule.new"
    visudo -cqf "$rule.new"
    mkdir -p -m 0700 /root/sudoers.d.off
    for f in /etc/sudoers.d/*; do
      if [ "$f" != "$rule" ] && [ "$f" != "$rule.new" ]; then mv "$f" /root/sudoers.d.off/; fi
    done
    mv "$rule.new" "$rule"
    visudo -cq
  ' lock "$(id -un)" "$ENTRY" "$RULE" "$digest" "$SECURE_PATH" "$STEP" "$step_digest"
  check
}

case "${1:-}" in
  "") lock ;;
  --check) check ;;
  *)
    echo "usage: lock-sudo.sh [--check]" >&2
    exit 2
    ;;
esac
