#!/usr/bin/env bash
# Prints the commit of the held-out set checked out at <dir>, and refuses a tree with any change, an
# untracked file included: the one command beside `npm run check:benchmark -- --held-out` that reads
# the held-out set, so that benchmark/check.mjs, which loads the set's code, starts no process and
# takes the commit as its argument (G1 (a) of the design of step 3b).
#
# Every git command goes through isolated_git, the one line here that calls git, which passes git
# exactly the arguments of GIT_ISOLATION (.github/scripts/lib/git-isolation.mjs), as a policy test
# holds, so that no configuration of the set's clone starts a program: `git status` would run
# core.fsmonitor from its .git/config. git reads no system or global configuration and fetches no
# missing object. It runs as fetch-held-out.sh runs, under env -i with PATH=/usr/bin:/bin in a
# privileged bash, so that git is the system's, found on that PATH alone, and prints nothing of the
# set but its commit.
#
#   /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/bash --noprofile --norc -p benchmark/held-out-commit.sh <dir>
set -euo pipefail
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_GRAFT_FILE=/dev/null GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1
dir="${1:?usage: held-out-commit.sh <dir>}"
isolated_git() { git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.pager=cat -c core.sshCommand= -c core.askPass= -c credential.helper= -c diff.external= -c log.showSignature=false -c gpg.program= -c protocol.allow=never -c advice.graftFileDeprecated=false -C "$dir" "$@"; }
changes="$(isolated_git status --porcelain --untracked-files=all)" || { echo "$dir: the set's tree could not be read" >&2; exit 1; }
if [ -n "$changes" ]; then
  echo "$dir: uncommitted changes; commit them before checking or blessing" >&2
  exit 1
fi
commit="$(isolated_git rev-parse --verify HEAD)" || { echo "$dir: the set has no commit" >&2; exit 1; }
if ! [[ "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "$dir: the set's commit is no full commit id" >&2
  exit 1
fi
printf '%s\n' "$commit"
