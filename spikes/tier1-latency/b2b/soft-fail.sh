#!/usr/bin/env bash
# Throwaway: a step under continue-on-error that has begun its work and then fails.
set -euo pipefail
echo begun > "$RUNNER_TEMP/soft-fail.txt"
exit 7
