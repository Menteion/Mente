#!/usr/bin/env bash
# Throwaway: smt.yml's step "Install Z3", to one path, with nothing written to $GITHUB_PATH.
set -euo pipefail
version=5.3.3
asset=z3-5.3.3-x64-glibc-2.39
digest=d56f60b06f432f33de5810f7f1a384a339131f361e2d54d08ea83eea14326880
curl -fsSL --retry 3 -o "$RUNNER_TEMP/z3.zip" "https://github.com/Z3Prover/z3/releases/download/z3-$version/$asset.zip"
echo "$digest  $RUNNER_TEMP/z3.zip" | sha256sum -c -
unzip -q "$RUNNER_TEMP/z3.zip" -d "$RUNNER_TEMP/z3-unpacked"
mv "$RUNNER_TEMP/z3-unpacked/$asset" "$RUNNER_TEMP/z3"
chmod +x "$RUNNER_TEMP/z3/bin/z3"
"$RUNNER_TEMP/z3/bin/z3" --version
