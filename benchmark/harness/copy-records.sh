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
# It copies only regular files of at most 16 MB, found without following a link, and leaves out
# whatever else stands at a record's place, a link or a FIFO an agent made there among them. It
# fails if <to> is there already, so that it never writes into a tree anything else made, and if
# it cannot read the tree; it prints counts alone, never a name.
set -euo pipefail
if [ "$#" -ne 3 ]; then
  echo "usage: copy-records.sh <bench|prelim|probe> <from> <to>" >&2
  exit 2
fi
kind="$1"
from="$2"
to="$3"
case "$kind" in
  bench) records='\./(results\.json|runs/[^/]+/(record\.json|prompt\.md|[0-9]+\.reply\.md))' ;;
  prelim | probe) records='\./(results\.json|[^/]+\.mn|[^/]+\.reply\.md)' ;;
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
# The places, found whole before anything is copied; a directory find cannot read fails the copy.
found=()
mapfile -d '' -t found < <(/usr/bin/find -P . -regextype posix-extended -regex "$records" -print0)
wait "$!"
copied=0
skipped=0
for f in "${found[@]}"; do
  if [ -f "$f" ] && ! [ -L "$f" ] && [ "$(/usr/bin/stat -c %s -- "$f")" -le 16777216 ]; then
    /usr/bin/mkdir -p -- "$to/$(/usr/bin/dirname -- "$f")"
    /usr/bin/cp --no-dereference -- "$f" "$to/$f"
    copied=$((copied + 1))
  else
    skipped=$((skipped + 1))
  fi
done
echo "records copied: $copied; left out, not a regular file of at most 16 MB: $skipped"
