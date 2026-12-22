#!/bin/bash
# The mount code the benchmark's two root halves share: the sandbox's (sandbox-root.sh, installed as
# /usr/local/sbin/mente-sandbox) and a secret step's (step-root.sh, installed as
# /usr/local/sbin/mente-step). benchmark/harness/lock-sudo.sh installs a root-owned copy at
# /usr/local/lib/mente/mounts.sh; each root half carries this file's SHA-256 in its own text and
# refuses to source a copy whose digest differs, so sudo's digest of a root half covers this file
# too (Step 3b, K1). It is sourced, as root, by each root half before it reads a path it is handed,
# and inside the new mount namespace; it is never run. It also holds the one reading of whether a
# root half's child lives (mente_child_lives).
#
# The table is read whole, so that a table it cannot read stops the caller, in the order the mounts
# were made: a mount is reachable by its path unless a later one lies on that path or on one above
# it, as a cover, a new /proc and a private /run do. A path the table escapes past these two forms
# is no path that exists, and its remount stops the caller.

# Whether $1 is a path a root half takes: absolute, and every character one of the letters, the
# digits and / . _ + - (the first review of PR 258, its finding M1). The lists of paths a root half
# hands on are text, one path a line, read again line by line where they are used, so a path that
# held a newline would be one path where it is checked and two where it is bound or exempted: with
# this rule, applied to every path before any other check of it, each path is one line by
# construction, and no other byte that a later reader could split or escape gets in either. The
# characters are listed one by one, never as a range, so that no locale widens the set.
mente_path_ok() {
  case "$1" in
    /*) ;;
    *) return 1 ;;
  esac
  case "$1" in
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/._+-]*) return 1 ;;
  esac
  return 0
}

# Whether $1, a process this shell started in the background, is still there, a zombie not yet reaped
# included: read from the kernel, never from bash's job table. A trapped signal that comes as a child
# ends can leave the table wrong for ever: bash's wait jumps out of the signal's handler with the
# exit the kernel has just handed it and drops it, jobs -r lists the child from then on, and a loop
# on that never ends (docs/escapes/child-exit-lost-to-a-trapped-signal.md).
#   - Gone, where the kernel knows no process of this pid, and where the process of this pid has
#     another parent than this shell: the child was reaped and its pid handed out again.
#   - There, in every other case, one that could not be read among them (no descriptor left for the
#     redirection or for /proc, no /proc), so that a loop on this waits again and gives nothing back
#     early. The kill runs inside the redirection for that reason: a redirection that fails runs
#     nothing and leaves gone empty. A root half may signal every process, so its kill fails only
#     for a pid that names none.
# $$ is the shell the script runs in, and so the child's parent, in a subshell of it too. Held by
# review only: that /proc is that of the shell's own PID namespace.
mente_child_lives() {
  local gone="" s=""
  [ -n "$1" ] || return 1
  { kill -0 -- "$1" || gone=yes; IFS= read -r -d '' s < "/proc/$1/stat"; } 2> /dev/null || true
  [ -z "$gone" ] || return 1
  # The parent, the second field past the command's name, which may itself hold ") " and newlines.
  s="${s##*) }"
  s="${s#* }"
  s="${s%% *}"
  ! [[ "$s" =~ ^[0-9]+$ ]] || [ "$s" = "$$" ]
}

# Runs its arguments as a command with the kernel's keys shut to it and to every process it starts
# (Step 3b, row 14; the Fable final pass of PR 258, its finding F1). Two steps, as root, before the
# command and its drop to the caller:
#   - it joins a fresh anonymous session keyring, so that the command holds a session keyring root
#     owns, never the one the runner's user owns and every later run would inherit (W4);
#   - it then installs a seccomp filter that refuses the whole facility, add_key, request_key and
#     keyctl, with EPERM, but one form, keyctl(KEYCTL_JOIN_SESSION_KEYRING, NULL), the join above,
#     which the sandbox's root half makes when a step that keeps sudo calls it; a process that makes
#     it joins an anonymous keyring of its own, which it can neither fill nor link anywhere, and
#     which goes with it. The filter refuses every system call of another architecture's numbers
#     (i386's on x86-64, arm's on aarch64) and every x32 number, so no second table reaches the
#     facility; it is inherited across fork and every exec, set-user-ID ones included, and no
#     process can remove it. So no key passes from a run or a step to a later one by any of the
#     three calls, the thread, process and persistent keyrings, which escape the quotas, among them,
#     and none is made for /proc/keys to show, whatever the kernel's configuration. A key the kernel
#     itself requests for a process, outside the three calls (a socket option of AF_RXRPC, for one),
#     is allocated in quota, and the quotas of 1 that lock-sudo.sh sets, the second fence, hold it.
# keyutils is not on every runner image (measured: absent on one image, present on another), and no
# helper is compiled: both steps are perl's syscall, and perl-base is Essential on Ubuntu. The
# filter is classic BPF over struct seccomp_data, little-endian on both architectures: nr at 0,
# arch at 4, the low and high words of args[0] at 16 and 20, of args[1] at 24 and 28. Root installs
# it, holding CAP_SYS_ADMIN, without no_new_privs, which the drop sets after it, but in a step that
# keeps sudo, where no_new_privs is never set and the filter holds sudo and all it starts the same.
# harness.test.ts interprets these rows, read out of this file, over the calls of both
# architectures, and mutated copies of them must fail it.
mente_exec_keyless() {
  exec perl -e '
    use strict;
    use Config;
    my ($arch) = $Config{archname} =~ /^(x86_64|aarch64)-linux/ or die "mente: no system call numbers for $Config{archname}\n";
    my ($audit, $add_key, $request_key, $keyctl, $prctl) = $arch eq "x86_64"
      ? (0xc000003e, 248, 249, 250, 157)
      : (0xc00000b7, 217, 218, 219, 167);
    syscall($keyctl, 1, 0) >= 0 or die "mente: cannot join a fresh session keyring: $!\n";
    my ($ld, $jeq, $jge, $ret) = (0x20, 0x15, 0x35, 0x06);
    my ($allow, $refuse) = (0x7fff0000, 0x00050001);
    my @filter = (
      [$ld, 0, 0, 4],
      [$jeq, 0, 12, $audit],
      [$ld, 0, 0, 0],
      [$jge, 10, 0, 0x40000000],
      [$jeq, 9, 0, $add_key],
      [$jeq, 8, 0, $request_key],
      [$jeq, 0, 6, $keyctl],
      [$ld, 0, 0, 16],
      [$jeq, 0, 5, 1],
      [$ld, 0, 0, 24],
      [$jeq, 0, 3, 0],
      [$ld, 0, 0, 28],
      [$jeq, 0, 1, 0],
      [$ret, 0, 0, $allow],
      [$ret, 0, 0, $refuse],
    );
    my $program = join "", map { pack "SCCL", @$_ } @filter;
    my $fprog = pack "S x6 P", scalar @filter, $program;
    syscall($prctl, 22, 2, $fprog) >= 0 or die "mente: cannot shut the kernel keys: $!\n";
    exec { $ARGV[0] } @ARGV or die "mente: cannot run $ARGV[0]: $!\n";
  ' -- "$@"
}

# The mount table: its targets and their options, in order, as the arrays mente_targets and
# mente_options.
mente_table() {
  mente_targets=()
  mente_options=()
  local text line t o
  text="$(cat /proc/self/mountinfo)"
  while IFS= read -r line; do
    read -r _ _ _ _ t o _ <<< "$line"
    t="${t//\\040/ }"
    t="${t//\\134/\\}"
    mente_targets+=("$t")
    mente_options+=("$o")
  done <<< "$text"
  if [ "${#mente_targets[@]}" -lt 2 ]; then
    echo "mente: the mount table holds too little to be read" >&2
    exit 2
  fi
}

# Whether the table's mount at index $1 is reachable by its path.
mente_reachable() {
  local j u t="${mente_targets[$1]}"
  for ((j = $1 + 1; j < ${#mente_targets[@]}; j++)); do
    u="${mente_targets[$j]}"
    if [ "$u" = "$t" ] || [ "$u" = / ] || [[ "$t" == "$u"/* ]]; then return 1; fi
  done
  return 0
}

# The options of the mount the real path $1 lies on, as the table read afresh says: of the
# reachable mounts, the one whose target is the longest that is $1 or a directory above it. This is
# the one reading of where a path stands, for the narrowing rule of a secret step's root half and
# for the plants that read a mount's options (the Fable final pass of PR 258, its finding F2):
# findmnt -T lists every mount at the target, oldest first, so its first line can be a mount a later
# one covers. A path no reachable mount holds stops the caller.
mente_options_at() {
  local i t best=-1 length=-1
  mente_table
  for i in "${!mente_targets[@]}"; do
    t="${mente_targets[$i]}"
    if ! mente_reachable "$i"; then continue; fi
    if [ "$t" = "$1" ] || [ "$t" = / ] || [[ "$1" == "$t"/* ]]; then
      if [ "${#t}" -gt "$length" ]; then
        best="$i"
        length="${#t}"
      fi
    fi
  done
  if [ "$best" -lt 0 ]; then
    echo "mente: no reachable mount holds $1" >&2
    exit 2
  fi
  printf '%s\n' "${mente_options[$best]}"
}

# Every reachable mount read-only but those listed, one a line, in $1: each one the table lists, so
# that one the caller does not know of, a new shared mount among them, is read-only too, and given
# the further options $2 names, if any, such as nosuid. A remount that fails stops the caller.
mente_readonly_pass() {
  local i t
  mente_table
  for i in "${!mente_targets[@]}"; do
    t="${mente_targets[$i]}"
    if grep -qxF -- "$t" <<< "$1" || ! mente_reachable "$i"; then continue; fi
    mount -o "remount,bind,ro${2:+,$2}" -- "$t"
  done
}

# Every reachable mount honours no set-user-ID bit, as the table read afresh says, but the one
# mount named in $1, if any, or the caller stops.
mente_nosuid_check() {
  local i t
  mente_table
  for i in "${!mente_targets[@]}"; do
    t="${mente_targets[$i]}"
    if ! mente_reachable "$i" || [ "$t" = "${1:-}" ]; then continue; fi
    if [[ ",${mente_options[$i]}," != *,nosuid,* ]]; then
      echo "mente: $t honours a set-user-ID bit: ${mente_options[$i]}" >&2
      exit 2
    fi
  done
}

# And then they are read-only, as the table read afresh says, or the caller stops. Each mount
# listed in $2, one a line, must instead be writable and follow no link (rw and nosymfollow); each
# listed in $1 is left as it is.
mente_readonly_check() {
  local i t g seen=""
  mente_table
  for i in "${!mente_targets[@]}"; do
    t="${mente_targets[$i]}"
    if ! mente_reachable "$i"; then continue; fi
    if [ -n "${2:-}" ] && grep -qxF -- "$t" <<< "$2"; then
      if [[ ",${mente_options[$i]}," != ,rw,* || ",${mente_options[$i]}," != *,nosymfollow,* ]]; then
        echo "mente: the grant $t is not writable with links unfollowed: ${mente_options[$i]}" >&2
        exit 2
      fi
      seen+="$t"$'\n'
      continue
    fi
    if grep -qxF -- "$t" <<< "$1"; then continue; fi
    case "${mente_options[$i]}," in
      ro,*) ;;
      *)
        echo "mente: $t is still writable after the read-only pass" >&2
        exit 2
        ;;
    esac
  done
  # Each grant is a reachable mount of its own, or it was never bound and is not what it claims.
  while IFS= read -r g; do
    [ -n "$g" ] || continue
    if ! grep -qxF -- "$g" <<< "$seen"; then
      echo "mente: the grant $g is no reachable mount of its own" >&2
      exit 2
    fi
  done <<< "${2:-}"
}
