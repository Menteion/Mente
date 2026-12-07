#!/usr/bin/env bash
# Refuses an upload of a directory that holds anything but regular files and directories: a
# symbolic link, a FIFO, a socket or a device. actions/upload-artifact does not say whether it
# follows a symbolic link, and an agent's program, in the sandbox, can make one in its own build
# folder that names the held-out set or any other file the runner's user can read (the
# verification of step 3b's revision 3 of the gate classes, 2026-12-07). So nothing that names
# another file is uploaded at all, whatever the action does with it.
#
#   /usr/bin/bash --noprofile --norc -p benchmark/harness/regular-files.sh <path>...
#
# Each job that holds a secret runs it over exactly the paths of each of its uploads, after the
# held-out set is removed, and the upload runs only if it passed (uploadProblems in
# .github/scripts/policy/secrets-and-broker.test.mjs). A path that is not there holds nothing to
# upload and passes; a path that is itself a link fails. find does not follow links. It prints a
# count alone, never a name, since a name is the agent's to choose.
set -euo pipefail
if [ "$#" -eq 0 ]; then
  echo "regular-files.sh: no path to check"
  exit 1
fi
bad=0
for dir in "$@"; do
  if [ -L "$dir" ]; then
    bad=$((bad + 1))
    continue
  fi
  [ -e "$dir" ] || continue
  # A directory find cannot read fails the substitution, and so the check: nothing unread passes.
  # find's own message would name it, so it goes unprinted.
  n="$(/usr/bin/find "$dir" ! -type f ! -type d -printf . 2>/dev/null | /usr/bin/wc -c)"
  bad=$((bad + n))
done
if [ "$bad" -ne 0 ]; then
  echo "regular-files.sh: $bad entries are neither regular files nor directories, so nothing is uploaded"
  exit 1
fi
