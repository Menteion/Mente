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
# The protocol measures every module of examples/, so the base's run prints one median for each of them.
# A line of another form, which sed drops, would leave its module compared with nothing, now and in every
# later run, since the change reads a module the base does not name as a new one.
modules=$(printf '%s\n' ../base/examples/*.mn | sed 's|.*/||' | sort)
measured=$(cut -d ' ' -f 1 "$RUNNER_TEMP/base-medians.txt" | sort)
if [ "$measured" != "$modules" ]; then
  echo "::error::the base branch's run did not print one median for each of its modules; modules: ${modules//$'\n'/ }; medians: ${measured//$'\n'/ }"
  exit 1
fi
