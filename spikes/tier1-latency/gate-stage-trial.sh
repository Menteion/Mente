# shellcheck shell=bash
# Throwaway, never for main: the second stage, started with an empty environment.
LC_ALL=C
set -euo pipefail
while IFS=' ' read -r trial_name trial_length <&3 && [ -n "$trial_name" ]; do
  trial_value=
  if [ "$trial_length" -gt 0 ]; then IFS= read -r -N "$trial_length" trial_value <&3; fi
  [ "${#trial_value}" -eq "$trial_length" ] || { echo "::error::$trial_name was cut short"; exit 1; }
  export "$trial_name=$trial_value"
done
exec 3<&-
exec /usr/bin/bash --noprofile --norc -euo pipefail "$1"
