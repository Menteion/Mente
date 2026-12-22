#!/usr/bin/env bash
# Throwaway, never for main: what the tools of a Windows leg need of their environment.
set -uo pipefail
echo "PATH=$PATH"
echo "HOME=$HOME CARGO_HOME=${CARGO_HOME:-unset} RUSTUP_HOME=${RUSTUP_HOME:-unset}"
for t in bash env node git cargo rustup rustc cargo-nextest timeout sed curl cdb link cl; do
  p="$(command -v "$t" || true)"
  echo "$t: ${p:-none}  $([ -n "$p" ] && cygpath -s -w "$p")"
done
for d in "/c/Program Files" "/c/Program Files (x86)" "/c/Program Files/Git" "$HOME"; do echo "$d: $(cygpath -s -w "$d")"; done
mkdir -p "$RUNNER_TEMP/w" && cd "$RUNNER_TEMP/w"
printf 'fn main() { println!("built"); }\n' > hello.rs
P="$(dirname "$(command -v node)"):$(dirname "$(command -v cargo)"):$(dirname "$(command -v git)"):/usr/bin:/bin"
names=(SYSTEMROOT WINDIR COMSPEC PATHEXT TEMP TMP USERPROFILE LOCALAPPDATA APPDATA PROGRAMDATA ProgramFiles "ProgramFiles(x86)" ProgramW6432 CommonProgramFiles SYSTEMDRIVE HOMEDRIVE HOMEPATH USERNAME NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE MSYSTEM OS HOME)
under() { # the names in keep, then a command
  local pairs=() n v
  for n in "${keep[@]}"; do
    v="$(env | grep -i -m 1 "^$(printf '%s' "$n" | sed 's/[()]/\\&/g')=" || env | grep -i -m 1 -F "$n=")"
    [ -n "$v" ] && pairs+=("$n=${v#*=}")
  done
  env -i "PATH=$P" "${pairs[@]}" "$@"
}
declare -A cmds=(
  [node]='node -e "require(\"crypto\").randomBytes(8);require(\"fs\").mkdtempSync(require(\"os\").tmpdir()+\"/x\");require(\"child_process\").execFileSync(\"git\",[\"--version\"])"'
  [git]='git --version && git -C "$PWD" init -q g && git -C g status -s'
  [rustc]='rustc hello.rs -o hello.exe && ./hello.exe'
  [cargo]='cargo --version && rustup show active-toolchain'
)
for k in node git rustc cargo; do
  keep=()
  if under bash --noprofile --norc -c "${cmds[$k]}" > out.txt 2>&1; then
    echo "== $k: runs with PATH alone"
    continue
  fi
  echo "-- $k with PATH alone:"; head -n 5 out.txt | cut -c1-300
  keep=("${names[@]}")
  if ! under bash --noprofile --norc -c "${cmds[$k]}" > out.txt 2>&1; then
    echo "== $k: fails with every name:"; head -n 8 out.txt | cut -c1-300
    continue
  fi
  for n in "${names[@]}"; do
    before=("${keep[@]}")
    keep=()
    for m in "${before[@]}"; do [ "$m" = "$n" ] || keep+=("$m"); done
    under bash --noprofile --norc -c "${cmds[$k]}" > /dev/null 2>&1 || keep=("${before[@]}")
  done
  echo "== $k: needs ${keep[*]}"
done
echo "== env -i adds:"
env -i /usr/bin/env | cut -c1-200
exit 0
