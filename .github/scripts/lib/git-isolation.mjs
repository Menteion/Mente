// git as the gate scripts run it, isolated from every program the repository's configuration or
// the runner's environment could name: the one definition .github/scripts/policy-collect.mjs and
// .github/scripts/mutants-floor.mjs both import, which the policy holds (mutation.test.mjs).

/// Every key by which a git command could start a program, set on its own command line, which wins
/// over the repository's configuration: `git ls-files` runs core.fsmonitor from .git/config (the
/// review of 100e1e5). And no fetch of any kind: in a partial clone a command that needs a missing
/// object fetches it lazily and runs `remote.<name>.uploadpack` from .git/config, so a missing object
/// fails the command instead (the gate-classes design, its finding 18).
export const GIT_ISOLATION = Object.freeze([
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.pager=cat",
  "-c", "core.sshCommand=",
  "-c", "core.askPass=",
  "-c", "credential.helper=",
  "-c", "diff.external=",
  "-c", "log.showSignature=false",
  "-c", "gpg.program=",
  "-c", "protocol.allow=never",
]);

/// git's environment from `env`: without a variable of git's own, any of which could name another
/// repository (GIT_DIR) or more configuration (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT); with no
/// system or global configuration, /dev/null naming none on Linux and to Git for Windows alike,
/// which refuses node's os.devNull; and with no lazy fetch of a missing object, set here because
/// every variable of git's in `env` is dropped.
export const gitEnv = (env) => ({
  ...Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith("GIT_"))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_NO_LAZY_FETCH: "1",
});
