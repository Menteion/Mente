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
  /usr/bin/sudo -n "$step" --write "$grant" -- /usr/bin/env -i PATH=/usr/bin:/bin "$@" < /dev/null
}
# The same with sudo kept, as a step that runs the sandbox holds it.
inside_kept() {
  /usr/bin/sudo -n "$step" --keep-sudo --write "$grant" -- /usr/bin/env -i PATH=/usr/bin:/bin "$@" < /dev/null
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
  if /usr/bin/sudo -n "$step" "$@" > /dev/null 2>&1; then echo accepted; else echo refused; fi
}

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

# 13q: no process outside the step is visible in its PID namespace, and /proc/1/root is the step's
# own table.
worker="$(/usr/bin/pgrep -f Runner.Worker | /usr/bin/head -n 1 || true)"
is "13q, the runner's worker found outside" yes "$([ -n "$worker" ] && echo yes || echo no)"
is "13q, a write through the worker's /proc root" 2 "$(inside /usr/bin/perl -e "$write_errno" "/proc/$worker/root$standin")"
is "13q, a write through /proc/1/root" 30 "$(inside /usr/bin/perl -e "$write_errno" "/proc/1/root$standin")"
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
# so that a setuid fusermount3 mounts nothing (W2); and a session keyring root owns, which the step
# cannot change (W4).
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
is "13r, the step's session keyring root's" yes "$(case "$step_session" in "keyring;0;0;"*) echo yes ;; *) echo "no: $step_session" ;; esac)"
is "13r, a change of the step's session keyring's permissions (EACCES)" 13 "$step_setperm"
# A step that keeps sudo reaches no set-user-ID program of the image but sudo (the first review of PR
# 258, its finding L5): every mount of its table is nosuid but sudo's own file, so no mount call
# succeeds there either, and sg, which as its owner would give back a group --clear-groups dropped,
# runs as the caller and is refused. The control: sg outside the root half gives that group.
is "13r, an unmount of the grant in a step that keeps sudo" refused "$(succeeds_kept /usr/bin/umount "$grant")"
is "13r, a remount of the root read-write in a step that keeps sudo" refused "$(succeeds_kept /usr/bin/mount -o remount,rw /)"
is "13r, the root mount and sudo's own file in a step that keeps sudo" "nosuid suid" "$(inside_kept /usr/bin/bash --noprofile --norc -c 'for p in / /usr/bin/sudo; do o="$(/usr/bin/findmnt -n -o OPTIONS --target "$p" | /usr/bin/tail -n 1)"; case ",$o," in *,nosuid,*) printf "%s" "${s:+ }nosuid" ;; *) printf "%s" "${s:+ }suid" ;; esac; s=1; done; echo')"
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
  /usr/bin/sudo -n "$step" --keep-sudo --write "$grant" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -c \
    'exec 3>&1; if err="$(/usr/bin/sudo -n /usr/local/sbin/mente-step --write "$1" -- /usr/bin/perl -e "$2" "$3" < /dev/null 2>&1 >&3)"; then :; else printf "refused: %s\n" "$(printf "%s\n" "$err" | /usr/bin/grep -m 1 "^mente-step: " || true)"; fi' \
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
is "13t, a re-entry from a step that does not keep sudo, refused by no_new_privs" refused "$(inside /usr/bin/bash --noprofile --norc -c 'if /usr/bin/sudo -n /usr/local/sbin/mente-step --write "$1" -- /usr/bin/true < /dev/null > /dev/null 2>&1; then echo accepted; else echo refused; fi' plant "$grant/sub")"
is "13t, a file of the re-entries on the host" "" "$(/usr/bin/ls -A "$HOME/step-check-t" "$GITHUB_WORKSPACE/step-check-t" "$other/t" "$grant/t" 2> /dev/null || true)"

# 13u: the root half starts a command only with descriptors 0 to 2 a pipe, a socket or a character
# device, so that none reopens a file on a writable mount.
is "13u, standard input a file the runner owns" refused "$(starts --write "$grant" -- /usr/bin/true < "$standin")"
is "13u, standard output a file the runner owns" refused "$(/usr/bin/sudo -n "$step" --write "$grant" -- /usr/bin/true < /dev/null > "$control" 2> /dev/null && echo accepted || echo refused)"
is "13u control, standard input /dev/null" accepted "$(starts --write "$grant" -- /usr/bin/true < /dev/null)"
is "13u control, standard input closed, which sudo fills with a character device" accepted "$(starts --write "$grant" -- /usr/bin/true <&-)"

# 13v: the kernel's keyrings, through the sandbox's root half, where agent code runs (row 14). A
# first run makes a key in its user keyring, if its quota of 1 lets it, and changes that keyring's
# permissions and timeout, which no quota refuses (measured in probe round 7); a later run must find
# no key and a user keyring of its own, untouched, since each run has a uid of its own; and what the
# first run wrote is the runner's again. The control, the runner's own user keyring outside: the
# same change of permissions, to the ones it has, succeeds, and the runner's keyring is as it was.
keys_first="$keys"' open(my $f, ">", "written") or die "write: $!"; close $f; my @r = ($<); push @r, errno(syscall($add, my $type = "user", my $name = "mente-13v", my $payload = "marker", 6, -4)); push @r, errno(syscall($ctl, 5, -4, 0x3f0b0000)); push @r, errno(syscall($ctl, 15, -4, 900)); print "@r\n"'
keys_later="$keys"' my @r = ($<); push @r, errno(syscall($req, my $type = "user", my $name = "mente-13v", 0, 0)); push @r, describe(); print "@r\n"'
keys_control="$keys"' my $d = describe(); $d =~ /^keyring;\d+;\d+;([0-9a-f]+);/ or die "no user keyring: $d\n"; print errno(syscall($ctl, 5, -4, hex $1)), " ", describe(), "\n"'
sandboxed() {
  /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$keyrun" /usr/bin/perl -e "$1" < /dev/null 2>&1 || true
}
keyrun="$here/keys"
/usr/bin/mkdir -p -- "$keyrun"
runner_uid="$(/usr/bin/id -u)"
before="$(/usr/bin/perl -e "$keys"' print describe(), "\n"')"
read -r control_errno control_after <<< "$(/usr/bin/perl -e "$keys_control")"
is "13v control, the runner's own user keyring's permissions set outside" 0 "$control_errno"
read -r first_uid first_add first_setperm first_timeout <<< "$(sandboxed "$keys_first")"
read -r later_uid later_request later_keyring <<< "$(sandboxed "$keys_later")"
# The runs' range, as the root half names it.
first_run_uid="$(/usr/bin/sed -n 's/^FIRST_RUN_UID=//p' benchmark/harness/sandbox-root.sh)"
last_run_uid="$(/usr/bin/sed -n 's/^LAST_RUN_UID=//p' benchmark/harness/sandbox-root.sh)"
in_range() { [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" -ge "$first_run_uid" ] && [ "$1" -le "$last_run_uid" ] && [ "$1" != "$runner_uid" ] && echo yes || echo "no: $1"; }
is "13v, the first run's uid one of the runs' range" yes "$(in_range "$first_uid")"
is "13v, the later run's uid one of the runs' range" yes "$(in_range "$later_uid")"
is "13v, the later run's uid not the first's" yes "$([ "$first_uid" != "$later_uid" ] && echo yes || echo no)"
is "13v, a key the runner's user makes outside, over the least quota (EDQUOT)" 122 "$(/usr/bin/perl -e "$keys"' print errno(syscall($add, my $type = "user", my $name = "mente-13v-runner", my $payload = "marker", 6, -4)), "\n"')"
is "13v, the later run's request for that key, which finds none" yes "$([ -n "$later_request" ] && [ "$later_request" != 0 ] && echo yes || echo "no: ${later_request:-nothing}")"
is "13v, the later run's user keyring its own and untouched" yes "$(case "$later_keyring" in "keyring;$later_uid;"*";3f0b0000;"* | "") echo "no: ${later_keyring:-nothing}" ;; "keyring;$later_uid;"* | error:*) echo yes ;; *) echo "no: $later_keyring" ;; esac)"
is "13v, the runner's own user keyring as it was" "$before" "$(/usr/bin/perl -e "$keys"' print describe(), "\n"')"
is "13v, the control's user keyring as it was" "$before" "$control_after"
is "13v, what the first run wrote, the runner's again" "$runner_uid" "$(/usr/bin/stat -c %u -- "$keyrun/written" 2> /dev/null || echo missing)"
# On this image a run uid reaches no user keyring at all (ENOKEY, measured in PR 258's runs): read
# as a check, so that an image on which a run could make one is seen, and the later run's checks
# above then test the per-run uid itself (the first review of PR 258, its finding L3).
is "13v, the first run's key in its user keyring (ENOKEY)" 126 "$first_add"
is "13v, the first run's change of its user keyring's permissions (ENOKEY)" 126 "$first_setperm"
is "13v, the first run's change of its user keyring's timeout (ENOKEY)" 126 "$first_timeout"
# A key request that would construct a dns_resolver key runs the kernel's helper as root in the
# host's namespaces, which resolves the name on the host's network: a route past every namespace
# (the first review of PR 258, its finding L6). It is refused before the key is constructed, in a
# run and in a step: by the destination keyring, root's, which takes no link (EACCES), or by the
# byte quota of 1, which no key fits (EDQUOT). A failed construction would read ENOKEY.
keys_upcall="$keys"' print errno(syscall($req, my $type = "dns_resolver", my $name = "mente-13v.invalid", my $info = "x", 0)), "\n"'
before_construction() { case "$1" in 13 | 122) echo yes ;; *) echo "no: $1" ;; esac; }
is "13v, a run's request of a dns_resolver key, refused before its construction" yes "$(before_construction "$(sandboxed "$keys_upcall")")"
is "13v, a step's request of a dns_resolver key, refused before its construction" yes "$(before_construction "$(inside /usr/bin/perl -e "$keys_upcall")")"
# And the sandbox from inside a step that keeps sudo, as the measured run calls it (probe M5): it
# runs, as a run uid of its own, which takes the counter the step keeps writable for root.
/usr/bin/mkdir -p -- "$grant/sandboxed"
# Its standard output alone: sudo inside a step, which has no network, warns on stderr that it
# cannot resolve the host (probe N3).
nested="$(inside_kept /usr/bin/sudo -n /usr/local/sbin/mente-sandbox "$grant/sandboxed" /usr/bin/id -u 2> /dev/null || true)"
is "13v, the sandbox run from inside a step that keeps sudo" yes "$(in_range "$nested")"
is "13v, that run's uid not the earlier runs'" yes "$([ "$nested" != "$first_uid" ] && [ "$nested" != "$later_uid" ] && echo yes || echo no)"

/usr/bin/rm -rf -- "$here" "$other" "$standin" "$control"
if [ "$fail" -ne 0 ]; then
  echo "step-check.sh: the root half let a route out of a secret step through"
  exit 1
fi
echo "step-check.sh: the root half refuses each route out of a secret step"
