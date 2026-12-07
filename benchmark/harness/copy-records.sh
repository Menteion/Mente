#!/bin/bash
# Copies the records a harness script writes, and nothing else, out of its output directory into a
# new directory under $RUNNER_TEMP/upload, which no sandbox's mount can write, for a job that holds
# a secret to check and upload (the first review of PR 257). The output directory also holds the
# trees agent code wrote into, an agent build's working directory and `mn`'s, where a program can
# make a link to anything the runner's user reads, and upload-artifact follows links; so an upload
# takes only this copy, never a tree agent code wrote into.
#
#   copy-records.sh <kind> <from> <to>
#
# <kind> names the script, and so the records, by their places alone:
#   bench   results.json, and runs/<run>/record.json, prompt.md and <attempt>.reply.md, which
#           benchmark/harness/bench.ts writes; never held-out/ nor an attempt's build directory
#   prelim  results.json, <name>.mn and <name>.reply.md, which benchmark/harness/prelim.ts writes
#   probe   results.json, <name>.mn and <name>.reply.md, which benchmark/harness/probe.ts writes
# It lists only the directories the script itself makes, at their fixed depth: the output
# directory, and for bench runs/ and each runs/<run>/. It never opens any other directory, so no
# directory an agent made, unreadable or not, stands in its way (the verification of PR 257: a
# `chmod 000` directory inside a build made a walk of the whole tree fail, and nothing uploaded).
# It copies only regular files of at most 16 MB, looked at without following a link. Whatever else
# stands at a record's place, a link, a FIFO or a file past the limit, is left out, and the copy then
# fails after copying the rest, so that no record is dropped from a green job: a results.json past
# 16 MB, left out, once uploaded a summary-less artifact from a job that passed (the Fable pass on
# PR 257, its finding 1). It fails if <to> is there already, so that it never writes into a tree anything else made, and if
# it cannot list one of the directories it lists; it prints counts alone, never a name.
set -euo pipefail
shopt -s nullglob dotglob
if [ "$#" -ne 3 ]; then
  echo "usage: copy-records.sh <bench|prelim|probe> <from> <to>" >&2
  exit 2
fi
kind="$1"
from="$2"
to="$3"
case "$kind" in
  bench | prelim | probe) ;;
  *)
    echo "copy-records.sh: no records of the kind $kind" >&2
    exit 2
    ;;
esac
case "$to" in
  /*) ;;
  *)
    echo "copy-records.sh: the copy's directory must be an absolute path" >&2
    exit 2
    ;;
esac
if [ -L "$from" ] || ! [ -d "$from" ]; then
  echo "copy-records.sh: the output directory is no directory" >&2
  exit 1
fi
/usr/bin/mkdir -p -- "$(/usr/bin/dirname -- "$to")"
/usr/bin/mkdir -- "$to"
cd -- "$from"

# A directory the script made, which this lists: a real directory it can read, or the copy fails.
listable() {
  if [ -L "$1" ] || ! [ -d "$1" ] || ! [ -r "$1" ] || ! [ -x "$1" ]; then
    echo "copy-records.sh: a directory the harness makes cannot be listed" >&2
    exit 1
  fi
}

# The places, found whole before anything is copied, each by its name in a listed directory.
found=()
listable .
case "$kind" in
  bench)
    found+=(results.json)
    if [ -e runs ] || [ -L runs ]; then
      listable runs
      for r in runs/*; do
        case "${r#runs/}" in . | ..) continue ;; esac
        # A run's directory is the harness's; anything else at its level is no run and is left out.
        if [ -L "$r" ] || ! [ -d "$r" ]; then continue; fi
        listable "$r"
        found+=("$r/record.json" "$r/prompt.md")
        for f in "$r"/*.reply.md; do
          if [[ "${f##*/}" =~ ^[0-9]+\.reply\.md$ ]]; then found+=("$f"); fi
        done
      done
    fi
    ;;
  prelim | probe)
    found+=(results.json)
    for f in ./*; do
      name="${f#./}"
      if [[ "$name" =~ ^[^/]+\.(mn|reply\.md)$ ]]; then found+=("$name"); fi
    done
    ;;
esac

copied=0
skipped=0
for f in "${found[@]}"; do
  if ! [ -e "$f" ] && ! [ -L "$f" ]; then continue; fi
  if [ -f "$f" ] && ! [ -L "$f" ] && [ "$(/usr/bin/stat -c %s -- "$f")" -le 16777216 ]; then
    /usr/bin/mkdir -p -- "$to/$(/usr/bin/dirname -- "$f")"
    /usr/bin/cp --no-dereference -- "$f" "$to/$f"
    copied=$((copied + 1))
  else
    skipped=$((skipped + 1))
  fi
done
echo "records copied: $copied; left out, not a regular file of at most 16 MB: $skipped"
if [ "$skipped" -ne 0 ]; then
  echo "copy-records.sh: a record is left out, so the records are not uploaded" >&2
  exit 1
fi
