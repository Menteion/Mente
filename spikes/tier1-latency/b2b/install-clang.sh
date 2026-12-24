#!/usr/bin/env bash
# Throwaway: perf.yml's step "Install clang 18".
set -euo pipefail
command -v clang-18 || { echo "clang-18 is not on the image's PATH"; sudo apt-get update -q; sudo apt-get install -y -q clang-18; }
command -v clang-18 clang++-18
clang-18 --version
clang++-18 --version
