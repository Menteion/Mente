#!/bin/bash
# The mount code the benchmark's two root halves share: the sandbox's (sandbox-root.sh, installed as
# /usr/local/sbin/mente-sandbox) and a secret step's (step-root.sh, installed as
# /usr/local/sbin/mente-step). benchmark/harness/lock-sudo.sh installs a root-owned copy at
# /usr/local/lib/mente/mounts.sh; each root half carries this file's SHA-256 in its own text and
# refuses to source a copy whose digest differs, so sudo's digest of a root half covers this file
# too (Step 3b, K1). It is sourced, as root, by each root half before it reads a path it is handed,
# and inside the new mount namespace; it is never run.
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

# Runs its arguments as a command in a fresh anonymous session keyring, joined here as root, so that
# the command, once dropped to the caller, holds a session keyring root owns, which it cannot
# change and which goes with the run, never the one the runner's user owns and every later run
# would inherit (Step 3b, W4). keyutils is not on every runner image (measured: absent on one image,
# present on another), so the join is the keyctl(2) call itself, KEYCTL_JOIN_SESSION_KEYRING with
# no name, through perl's syscall: perl-base is Essential on Ubuntu. Measured on the runner: the
# keyring inside is root's, the caller's setperm of it is refused, and nothing is printed.
mente_exec_in_fresh_keyring() {
  exec perl -e '
    use strict;
    use Config;
    my ($arch) = $Config{archname} =~ /^(x86_64|aarch64)/ or die "mente: no keyctl number for $Config{archname}\n";
    my $keyctl = $arch eq "x86_64" ? 250 : 219;
    syscall($keyctl, 1, 0) >= 0 or die "mente: cannot join a fresh session keyring: $!\n";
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
