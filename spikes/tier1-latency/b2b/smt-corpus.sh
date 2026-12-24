#!/usr/bin/env bash
# Throwaway: the corpus of smt.yml's exports, a path a line, of the tree it is started in.
set -euo pipefail
echo examples
for f in conformance/*/*.mn; do
  if [ "$(head -n 1 "$f")" = "// expect: pass" ]; then echo "$f"; fi
done
find benchmark/probe benchmark/prelim -name '*.mn' | sort
