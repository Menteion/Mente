#!/usr/bin/env bash
# Throwaway, never for main: the environment a line gets, and which program each name is.
env | sort | cut -c1-200
for p in bash env node npm git cargo rustc sudo pwsh curl tar sha256sum timeout link; do echo "$p: $(command -v "$p" || echo none)"; done
node -e 'console.log(process.version, process.platform, require("os").tmpdir(), require("os").homedir(), process.env.TEMP)'
