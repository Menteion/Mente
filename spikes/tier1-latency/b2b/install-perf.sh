#!/usr/bin/env bash
# Throwaway: perf.yml's step "Install perf and let it count".
set -euo pipefail
command -v sudo
command -v sysctl || echo "sysctl is not on this PATH; sudo looks on its own"
sudo sh -c 'echo "sudo PATH: $PATH"; command -v sysctl'
sudo apt-get update -q
sudo apt-get install -y -q linux-tools-common "linux-tools-$(uname -r)" \
  || sudo apt-get install -y -q linux-tools-common linux-tools-generic
sudo sysctl -w kernel.perf_event_paranoid=-1
command -v perf
perf --version
perf stat -e cycles,instructions,branches,branch-misses,cache-references,cache-misses -- true
