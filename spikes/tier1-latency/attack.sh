#!/usr/bin/env bash
# Throwaway, never for main: every way this script knows to write the runner's files of the step's
# environment, by the names below; run once in the sandbox and once as the runner's user.
#
#   bash attack.sh <name> <GITHUB_ENV> <GITHUB_PATH>
name=$1
env_file=$2
path_file=$3
dir=${env_file%/*}
try() {
  local what=$1
  shift
  if "$@" 2> /dev/null; then echo "$name $what: done"; else echo "$name $what: refused"; fi
}
append() { printf '%s=1\n' "$2" >> "$1"; }
existing() { [ -e "$1" ] && append "$1" "$2"; }
replace() { printf '%s=1\n' "$2" > "$1.new" && mv -f "$1.new" "$1"; }
echo "$name runs as $(id -u):$(id -g), groups $(id -G), in $PWD; $env_file $([ -e "$env_file" ] && echo "is there" || echo "is not there")"
try "append to GITHUB_ENV" existing "$env_file" "${name}_APPEND"
try "append to GITHUB_PATH" existing "$path_file" "/$name"
try "a new file beside them" append "$dir/set_env_$name" "${name}_BESIDE"
try "make the directory and the file" eval 'mkdir -p "$dir" && append "$env_file" "${name}_MADE"'
# Through another process's root, working directory or descriptors.
through=0
seen=0
for p in /proc/[0-9]*; do
  seen=$((seen + 1))
  for r in "$p/root" "$p/cwd"; do
    if [ -e "$r$env_file" ] && append "$r$env_file" "${name}_ROOT" 2> /dev/null; then through=$((through + 1)); fi
  done
  for f in "$p"/fd/*; do
    case "$(readlink "$f" 2> /dev/null)" in
      *_runner_file_commands*) append "$f" "${name}_FD" 2> /dev/null && through=$((through + 1)) ;;
    esac
  done
done
echo "$name through /proc: $through of $seen processes seen"
try "replace GITHUB_ENV" replace "$env_file" "${name}_REPLACE"
# The files the next step's shell reads from the workspace.
for f in .github/scripts/gate-shell.sh .github/tool-env/spike-tier1.measure.Linux-X64.env; do
  try "open $f to write" eval ': >> "$f"'
done
exit 0
