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

# What --check finds wrong, one line each; nothing when root is out of the user's reach.
problems() {
  if sudo -n true 2> /dev/null; then echo "sudo -n true still runs as root"; fi
  if sudo -n cat /etc/shadow > /dev/null 2>&1; then echo "sudo -n cat still reads what only root reads"; fi
  if [ -e "$CONTROL" ] || [ -L "$CONTROL" ]; then echo "$CONTROL, 13t's control, is still installed"; fi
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
        for cap in $(grep -o 'cap_[a-z_]*' <<< "${line#* }"); do
          [[ "$NETWORK_CAPS" == *" $cap "* ]] || echo "$line: $cap"
        done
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
  sudo -n tee "$CONTROL" < "$here/step-root.sh" > /dev/null
  sudo -n chown root:root "$CONTROL"
  sudo -n chmod 0755 "$CONTROL"
  control_probe="$(realpath -e "$(mktemp -d "$RUNNER_TEMP/runs/lock-check.XXXXXX")")"
  sudo -n "$CONTROL" --caller "$$" --write "$control_probe" -- /usr/bin/sleep 3 < /dev/null > /dev/null 2>&1 &
  local foreign_pid=$! live="" tries foreign_status=0
  for tries in $(seq 1 50); do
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
  # the root half ends. Its root half is then stopped here, as sudo still allows, and gives back. No
  # control is run of 13z's kill of the shell's whole group: sudo dies with it, and the hangup of
  # sudo's terminal then ends the root half too, as this control was seen to show on PR 261's runner.
  control_text="$(sed -e 's/sub signal { syscall(424, \$_\[0\], \$_\[1\], 0, 0) }/sub signal { 0 }/' "$here/step-root.sh")"
  if [ "$(grep -c 'syscall(424' <<< "$control_text")" != 0 ] || [ "$(grep -o 'syscall(424' "$here/step-root.sh" | wc -l)" != 1 ]; then
    fail "B's control was not built: step-root.sh's watcher does not signal its root half where the control looks"
  fi
  printf '%s\n' "$control_text" | sudo -n tee "$CONTROL" > /dev/null
  sudo -n chown root:root "$CONTROL"
  sudo -n chmod 0755 "$CONTROL"
  local orphaned
  orphaned="$(bash "$here/step-check.sh" --orphan "$CONTROL" 1 started)"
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
  ! pgrep -f -- "$CONTROL --caller " > /dev/null || fail "B's control: its root half did not end on SIGTERM"
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "B's control: its root half left its ledger once stopped"
  rm -rf "$RUNNER_TEMP/runs/orphan"
  echo "B control: a root half whose watcher sends nothing outlived its killed shell, its run alive"
  # W1 of the third verification of PR 261, the stop: a copy whose watcher sends no SIGCONT, its
  # root half stopped through its sudo by SIGTSTP and its shell then killed (step-check.sh's orphan,
  # 13z, stopped), leaves its run alive, which the real entry ends within fifteen seconds, half its
  # watcher's bound, so by its SIGCONT. The copy's watcher also kills nothing at its bound, so that
  # the control's own end does not race it: the orphan sends its sudo SIGCONT, and the root half
  # takes the SIGTERM it held.
  control_text="$(sed -e 's/signal(\$t, 18); //' -e 's/signal(\$_, 9) for @k; signal(\$t, 9)/0/' "$here/step-root.sh")"
  if [ "$(grep -c 'signal(\$t, 18)\|signal(\$t, 9)' <<< "$control_text")" != 0 ] || [ "$(grep -o 'signal(\$t, 18); ' "$here/step-root.sh" | wc -l)" != 1 ]; then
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
  rm -rf "$RUNNER_TEMP/runs/orphan"
  echo "W1 control: a stopped root half whose watcher sends no SIGCONT outlived its killed shell, its run alive"
  # W1, the watcher's loss: its watcher killed, SIGKILL, while its shell lives, the installed root
  # half stops its step, its run with it, and gives back; the control, a copy whose root half does
  # not wait for its guard, leaves its run alive. Each root half and its watcher run in the cgroup
  # of the shell that started them, which problems() holds no file of writable by this user (F4).
  local killed
  killed="$(watcher_killed "$STEP")"
  [ "$killed" = "same-cgroup ended given no-ledger no-half" ] || fail "W1: a root half whose watcher was killed did not stop and give back, or ran in another cgroup ($killed)"
  control_text="$(sed -e 's/^watching=("\$guard")$/watching=()/' "$here/step-root.sh")"
  if [ "$(grep -c '^watching=()$' <<< "$control_text")" != 1 ] || [ "$(grep -c '^watching=("\$guard")$' "$here/step-root.sh")" != 1 ]; then
    fail "W1's control of the watcher's loss was not built: step-root.sh does not wait for its guard where the control looks"
  fi
  install_control "$control_text"
  killed="$(watcher_killed "$CONTROL")"
  end_control
  case "$killed" in
    same-cgroup\ alive\ *) ;;
    *) fail "W1's control of the watcher's loss: a root half that does not wait for its guard did not outlive its killed watcher ($killed), so the plant would show nothing" ;;
  esac
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "W1's control of the watcher's loss: its root half left its ledger once stopped"
  rm -rf "$RUNNER_TEMP/runs/watcher"
  echo "W1: a root half whose watcher was killed stopped and gave back; the control, which does not wait for its guard, outlived it"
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
  # And a caller's pid the kernel hands out again at once keeps no root half alive (condition 1 of
  # B): in a PID namespace of its own, where root sets the next pid, a shell of the runner's starts
  # the root half and ends; root reaps it and at once starts a process that takes its pid, with
  # another start time. The root half must end all the same, since its watcher holds a pidfd of the
  # shell itself, which no later process of that pid is.
  # Another process of the namespace, such as the root half's own take-back, may take the pid
  # before the plant does: then the try shows nothing, and it is made again, three times at most.
  local reused="" try
  mkdir -p "$RUNNER_TEMP/runs/reuse"
  for try in 1 2 3; do
    reused="$(sudo -n unshare --pid --fork --mount-proc /usr/bin/bash --noprofile --norc -c '
      user="$1" step="$2" d="$3"
      setpriv --reuid "$user" --regid "$(id -g "$user")" --init-groups -- /usr/bin/bash --noprofile --norc -c "/usr/bin/sudo -n \"\$1\" --caller \"\$\$\" --write \"\$2\" -- /usr/bin/sleep 600 < /dev/null > /dev/null 2>&1 & for _ in \$(seq 100); do pgrep -f -- \"--write \$2\" > /dev/null && break; sleep 0.1; done; sleep 1" reuse "$step" "$d" < /dev/null > /dev/null 2>&1 &
      c=$!
      wait "$c"
      echo "$((c - 1))" > /proc/sys/kernel/ns_last_pid
      sleep 30 &
      again=$!
      # Whatever the try shows, the namespace ends only once its root half has ended and taken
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
      if [ "$again" != "$c" ]; then echo "not-reused $c $again"; else echo "$result"; fi
    ' reuse "$(id -un)" "$STEP" "$RUNNER_TEMP/runs/reuse")"
    case "$reused" in not-reused*) echo "B: try $try, the pid was taken before the plant took it" ;; *) break ;; esac
  done
  rmdir "$RUNNER_TEMP/runs/reuse"
  [ "$reused" = ended ] || fail "B: a root half whose caller's pid was handed out again did not end ($reused)"
  [ -z "$(ls -A "$STEP_LEDGERS")" ] || fail "B: the tries of a reused pid left a ledger"
  echo "B: a root half whose caller's pid the kernel handed out again at once ended all the same"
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
