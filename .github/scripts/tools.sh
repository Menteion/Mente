# Records, or checks, what the later steps of a testing job run and read: every file and link of
# cargo's bin directory, every entry of every rustup toolchain, rustup's settings, the cargo
# configuration in CARGO_HOME, the repository's .github and .config, and every file that would choose
# a toolchain, each by its SHA-256, a link by its target and a directory by its path. A testing job
# records them once the tools are installed, before any code of the change runs, and checks them after
# every line that ran such code. The check also fails unless the $GITHUB_PATH and $GITHUB_ENV of its own
# step, through which that step would reach the next, are empty. In mutants.yml and mutants-full.yml it
# ends the step that ran the code, and so judges that code's files. In ci.yml#rust, a job under the gate
# shell, it is a step of its own, whose files are its own alone; there gate-shell.sh judges what a step
# wrote to them, by what the next step is given. Every command it runs it names by
# its absolute path: directories before /usr/bin on the path (~/.local/bin, ~/.cargo/bin) are where a
# stub would go.
#
#   /usr/bin/bash .github/scripts/tools.sh record
#   /usr/bin/bash .github/scripts/tools.sh verify
#
# What it stops, and what it does not: it catches a tool damaged by accident, and a stub, a
# setting or a script a step left in place. It does not stop code of the change that sets out to
# defeat it, which runs with the job's rights, and on GitHub's runners with sudo: a process that
# swaps a tool and restores it between two checks, a write to this script, its record or .git
# before they run, a stub that answers as the tool would, or a toolchain or a stub earlier on the
# path that the record already holds. Against that, on Linux, that code runs in a sandbox, where it
# can write none of these (.github/scripts/test-sandbox.sh); on Windows the guard is still the
# review of the change (docs/design-review.md, untrusted-test-isolation).
# The workflow policy (.github/scripts/policy/) pins this script and the steps that run
# it, and runs it against a changed tool.
set -euo pipefail
posix() { if [ -x /usr/bin/cygpath ]; then /usr/bin/cygpath -u "$1"; else printf '%s\n' "$1"; fi; }
cargo_home=$(posix "${CARGO_HOME:-$HOME/.cargo}")
rustup_home=$(posix "${RUSTUP_HOME:-$HOME/.rustup}")
toolchains=$rustup_home/toolchains
record=$(posix "$RUNNER_TEMP")/tools.sha256
# The paths it reads, of the type the arguments name. Every entry of every toolchain but those under
# a share/ directory, which holds documentation and manual pages, read by neither rustup nor cargo to
# choose or run a toolchain; so a toolchain added, or one a link names, is a change. Every
# rust-toolchain file under the workspace, target/ included, which rustup reads from a step that
# starts in its directory: by its name in any case, since on Windows rustup finds one so.
paths() {
  /usr/bin/find "$cargo_home/bin" "$@"
  /usr/bin/find "$cargo_home" -maxdepth 1 -name 'config*' "$@"
  if [ -d "$toolchains" ]; then /usr/bin/find "$toolchains" -mindepth 1 -not -path '*/share/*' "$@"; fi
  /usr/bin/find .github .config "$@"
  /usr/bin/find . -path ./.git -prune -o \( -iname rust-toolchain -o -iname rust-toolchain.toml \) "$@"
}
# The files that would choose a toolchain at fixed paths, each there or not: rustup's settings, which
# hold its default and its directory overrides, and a rust-toolchain file in each directory above the
# workspace, which rustup reads from any step that starts inside it.
fixed() {
  printf '%s\n' "$rustup_home/settings.toml"
  dir=$(/usr/bin/dirname "$(posix "$PWD")")
  while :; do
    # The root's own, as /rust-toolchain: // starts a network path on Windows.
    printf '%s\n' "${dir%/}/rust-toolchain" "${dir%/}/rust-toolchain.toml"
    if [ "$dir" = / ] || [ "$dir" = . ]; then break; fi
    dir=$(/usr/bin/dirname "$dir")
  done
}
# Every directory by its path, every link by its target, every file by its digest, and each fixed
# path as one of those or as absent, in one order on every runner.
listing() {
  paths -type d -print0 | LC_ALL=C /usr/bin/sort -z | while IFS= read -r -d '' d; do
    printf 'directory %s\n' "$d"
  done
  paths -type l -print0 | LC_ALL=C /usr/bin/sort -z | while IFS= read -r -d '' link; do
    printf 'link %s -> %s\n' "$link" "$(/usr/bin/readlink "$link")"
  done
  paths -type f -print0 | LC_ALL=C /usr/bin/sort -z | /usr/bin/xargs -0 -r /usr/bin/sha256sum
  fixed | while IFS= read -r f; do
    if [ -L "$f" ]; then
      printf 'link %s -> %s\n' "$f" "$(/usr/bin/readlink "$f")"
    elif [ -f "$f" ]; then
      /usr/bin/sha256sum "$f"
    elif [ -e "$f" ]; then
      printf 'neither a file nor a link %s\n' "$f"
    else
      printf 'absent %s\n' "$f"
    fi
  done
}
case "${1:-}" in
  record)
    listing > "$record"
    echo "Recorded $(/usr/bin/wc -l < "$record") files, digest $(/usr/bin/sha256sum < "$record" | /usr/bin/cut -c1-64)"
    ;;
  verify)
    if [ ! -s "$record" ]; then
      echo "::error::no record of the tools: tools.sh record runs before the code of the change"
      exit 1
    fi
    failed=0
    if ! listing | /usr/bin/diff "$record" -; then
      echo "::error::a tool, a setting or a script changed since it was recorded: a step that ran code of the change replaced, added or removed it"
      failed=1
    fi
    for file in "${GITHUB_PATH:-}" "${GITHUB_ENV:-}"; do
      if [ -n "$file" ] && [ -s "$(posix "$file")" ]; then
        echo "::error::this step set the path or the environment of the steps after it:"
        /usr/bin/cat "$(posix "$file")"
        failed=1
      fi
    done
    exit "$failed"
    ;;
  *)
    echo "usage: /usr/bin/bash .github/scripts/tools.sh record|verify"
    exit 2
    ;;
esac
