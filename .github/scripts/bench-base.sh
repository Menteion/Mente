#!/usr/bin/env bash
# Measures view_projection_protocol on the base branch, in a worktree beside the checkout, and
# writes each median to $RUNNER_TEMP/base-medians.txt, which ci.yml's bench job compares the change
# with. It builds and runs the base's code alone, none of the change's.
# `pipefail`: the measurement's failure or its timeout fails the step, not only sed's.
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
# A base whose run printed no median, in the form read here, leaves nothing to compare the change with.
[ -s "$RUNNER_TEMP/base-medians.txt" ] || { echo "::error::the base branch's run printed no median"; exit 1; }
