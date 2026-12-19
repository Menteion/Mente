# The limits the compiler's tests run under where a required check or a mutation run runs them:
# sourced by the step that runs them (ci.yml's Rust jobs, mutants.yml and mutants-full.yml), so
# that they hold for every process the step starts after. They are defined here once. The workflow
# policy (.github/scripts/policy/) pins this file, the scripts it runs and those steps by
# their digests, so that a change to any of them is a change to the policy too.
#
# A test that allocates or writes without end would take the runner down with it, as a mutant
# took two shards of the first full mutation run. Each test process may reserve at most 8 GB and,
# on Linux, write a file of at most 2 GB, so that such a test fails instead. A runner has 16 GB
# and nextest runs a test on each of its 4 CPUs, so each runner also bounds them together:
#
# - Linux: ulimit for each process, and a guard on the runner's memory (memory-guard.sh), which
#   stops the process taking the most memory when less than 2 GB is left.
# - Windows: a job object holding the step's shell and every process it starts after, each
#   committing at most 8 GB and all of them together at most 12 GB (job-limits.ps1).
#
# On Linux the code of the change, every test executable and every binary `cargo run` starts,
# also runs in a sandbox, apart from the tools that judge it: this script names the sandbox as
# cargo's runner, the one runner it lets through (test-sandbox-env.sh; the job sets the sandbox up
# and proves it before any such code runs, test-sandbox.sh). Windows has none yet
# (docs/design-review.md, untrusted-test-isolation).
#
# First, nothing from outside the repository may change what the tests run. No cargo
# configuration file may exist from here up or in CARGO_HOME: one can hold an alias, a runner for
# the test binaries or an [env] table, in more spellings than a check could read, and the
# repository keeps none (the workflow policy refuses a tracked one). No variable of the families
# cargo, rustc, rustup, nextest, bash or the loader reads may be set, but the few named below.
limits_home=${CARGO_HOME:-$HOME/.cargo}
limits_dir=$PWD
# On Windows, as this shell names paths: `C:/a` would walk up to `.`, never to `/`.
if command -v cygpath > /dev/null; then
  limits_home=$(cygpath -u "$limits_home")
  limits_dir=$(cygpath -u "$limits_dir")
fi
limits_found=()
for limits_file in "$limits_home/config" "$limits_home/config.toml"; do
  if [ -e "$limits_file" ]; then limits_found+=("$limits_file"); fi
done
while :; do
  # `${dir%/}`: at the root, `/.cargo`, never `//.cargo`, which Windows' shells read as a network path.
  for limits_file in "${limits_dir%/}/.cargo/config" "${limits_dir%/}/.cargo/config.toml"; do
    if [ -e "$limits_file" ]; then limits_found+=("$limits_file"); fi
  done
  limits_up=$(dirname "$limits_dir")
  if [ "$limits_up" = "$limits_dir" ]; then break; fi
  limits_dir=$limits_up
done
if [ "${#limits_found[@]}" -gt 0 ]; then
  echo "::error::a cargo configuration file outside the repository could change what the tests run: ${limits_found[*]}"
  exit 1
fi
# Nor may a variable change how the tests are built or run. Every variable of a family that cargo,
# rustc, rustdoc, rustup, nextest, Rust's test harness and standard library, bash or the dynamic
# loader and C library read is refused, but six: two the jobs set to one value, compared whole
# (RUSTFLAGS and NEXTEST_PROFILE), and four the jobs set with any value, three that say where a
# tool lives or how it prints (CARGO_HOME, RUSTUP_HOME, CARGO_TERM_COLOR) and the commit of
# cargo-mutants the mutation runs build (CARGO_MUTANTS_REV). The variables are read by name from
# `env -0`, so a value is one value whatever it holds (the T3 bug hunt of 19bfe68b:
# `RUSTFLAGS=$'-D warnings\n-C overflow-checks=off'` passed a check of `env`'s lines, its first
# line allowed and its second named nothing). Windows reads a name in any case, so the families are
# matched in upper case. Outside the families, and so held by review and by the policy's rule over
# what a job sets: PATH, HOME, TMPDIR and the variables of git, node and a proxy. The check stands
# until every gate job runs under the built environment of gate-shell.sh, and goes with the last
# (the gate-classes design, page B, B3).
limits_refused=()
while IFS= read -r -d '' limits_entry; do
  limits_name=${limits_entry%%=*}
  case "${limits_name^^}" in
    CARGO_HOME | RUSTUP_HOME | CARGO_TERM_COLOR | CARGO_MUTANTS_REV) ;;
    RUSTFLAGS) if [ "$limits_entry" != "RUSTFLAGS=-D warnings" ]; then limits_refused+=("$limits_name"); fi ;;
    NEXTEST_PROFILE) if [ "$limits_entry" != "NEXTEST_PROFILE=mutants" ]; then limits_refused+=("$limits_name"); fi ;;
    CARGO_* | __CARGO_* | RUSTC* | RUSTDOC* | RUSTUP_* | RUST_* | NEXTEST_* | BASH_ENV | BASH_FUNC_* | SHELLOPTS | BASHOPTS | PS4 | ENV | LD_* | DYLD_* | GLIBC_TUNABLES | GCONV_PATH) limits_refused+=("$limits_name") ;;
  esac
done < <(env -0)
if [ "${#limits_refused[@]}" -gt 0 ]; then
  printf '%s\n' "${limits_refused[@]}"
  echo "::error::a variable above would change what the tests run"
  exit 1
fi
unset limits_home limits_found limits_dir limits_file limits_up limits_refused limits_entry limits_name
# The mutation runs build with every lint capped at a warning, so that a lint the change denies
# cannot make a mutant fail to build and count as unviable, not missed. The baseline gets the same
# flags as every mutant, which cargo-mutants passes through as they are, so that the first mutant
# reuses the baseline's build instead of rebuilding everything. No other run gets them: they would
# undo the Rust jobs' `-D warnings`.
if [ "${NEXTEST_PROFILE:-}" = mutants ]; then export CARGO_ENCODED_RUSTFLAGS=--cap-lints=warn; fi
case "$RUNNER_OS" in
  Linux)
    ulimit -v 8388608 -f 2097152
    # One guard, this step's: a step before it may have left its own, writing to a log that ended.
    limits_guard=$RUNNER_TEMP/memory-guard.pid
    if [ -f "$limits_guard" ]; then kill "$(cat "$limits_guard")" 2> /dev/null || true; fi
    bash .github/scripts/memory-guard.sh &
    echo "$!" > "$limits_guard"
    unset limits_guard
    # From here on cargo, nextest and cargo-mutants hand every executable they run to the sandbox;
    # without one set up, the step fails.
    . .github/scripts/test-sandbox-env.sh
    ;;
  Windows)
    pwsh -NoProfile -NonInteractive -File .github/scripts/job-limits.ps1 -ProcessId "$(cat "/proc/$$/winpid")" -ProcessBytes 8589934592 -JobBytes 12884901888
    ;;
  *)
    echo "::error::.github/scripts/limits.sh defines no limits for $RUNNER_OS"
    exit 1
    ;;
esac
