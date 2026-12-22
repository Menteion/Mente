#!/usr/bin/env bash
# Throwaway, never for main: ci.yml's measurement of the base branch, as a script.
# The measurement's failure or its timeout fails the step, not only sed's.
set -euo pipefail
# The base each event names: a pull request's branch, a merge group's base commit, the
# commit before a push; a dispatched run compares with the commit before its own.
case "$GITHUB_EVENT_NAME" in
  pull_request) base="origin/$GITHUB_BASE_REF" ;;
  merge_group) base="${GATE_IN_GROUP_BASE:-}" ;;
  push) base="${GATE_IN_PUSH_BEFORE:-}" ;;
  *) base="HEAD~1" ;;
esac
if [ -z "$base" ]; then echo "::error::the $GITHUB_EVENT_NAME event names no base"; exit 1; fi
git worktree add ../base "$base"
(cd ../base && timeout 15m cargo test --release --locked -p mente-cli -- --ignored --nocapture view_projection_protocol) \
  | sed -n -E 's/^([^ :]+): median ([0-9.]+) .*/\1 \2/p' > "$RUNNER_TEMP/base-medians.txt"
cat "$RUNNER_TEMP/base-medians.txt"
