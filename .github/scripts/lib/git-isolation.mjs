// git as the gate scripts run it, isolated from every program the repository's configuration or
// the runner's environment could name: the one definition lib/git.mjs runs git by, each read's
// arguments fixed in GIT_READS, which the policy holds (mutation.test.mjs, policy/starters.mjs).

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
  // GIT_GRAFT_FILE names /dev/null (gitEnv), an empty graft file, which git reads and warns of on
  // every command.
  "-c", "advice.graftFileDeprecated=false",
]);

/// git's environment from `env`: without a variable of git's own, any of which could name another
/// repository (GIT_DIR), more configuration (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT) or a graft
/// (GIT_GRAFT_FILE); with no system or global configuration, /dev/null naming none on Linux and to
/// Git for Windows alike, which refuses node's os.devNull; with no graft from the repository's
/// .git/info/grafts, so that git reads the parents the objects store (the first review of pull
/// request 274, its finding 2); with no replacement object from refs/replace, for every read and
/// not only the commits' (the verification of 274's build, T6); and with no lazy fetch of a missing
/// object, set here because every variable of git's in `env` is dropped.
export const gitEnv = (env) => ({
  ...Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith("GIT_"))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_GRAFT_FILE: "/dev/null",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
});

const ID = /^[0-9a-f]{40}$/;
/// A full commit id, 40 lowercase hex digits, or a refusal naming what it was for.
const id = (value, what) => {
  if (typeof value !== "string" || !ID.test(value)) throw new Error(`${what} is no full commit id: ${JSON.stringify(value)}`);
  return value;
};
const FILE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
/// A path inside the tree of plain segments, none starting with `.` or `-`, so no `..` and no option.
const file = (value) => {
  if (typeof value !== "string" || !FILE.test(value)) throw new Error(`no plain path of the tree: ${JSON.stringify(value)}`);
  return value;
};

/// git's arguments for each read lib/git.mjs runs, after GIT_ISOLATION, each fixed and its data
/// checked (the review of the design for pull request 274's N1, its C1). No read sets a key
/// GIT_ISOLATION sets.
export const GIT_READS = Object.freeze({
  isShallow: () => ["rev-parse", "--is-shallow-repository"],
  // The commits' ids, oldest first, with no replacement object and no commit-graph file standing in
  // for the parents the objects store (the first review of pull request 274, its finding 2).
  revList: (base, head) => ["--no-replace-objects", "-c", "core.commitGraph=false", "rev-list", "--reverse", `${id(base, "the base")}..${id(head, "the head")}`],
  catFileBatch: () => ["--no-replace-objects", "cat-file", "--batch"],
  commitOf: (rev) => ["rev-parse", "--verify", `${rev === "HEAD" ? rev : id(rev, "the revision")}^{commit}`],
  mergeBaseOfMain: () => ["merge-base", "HEAD", "origin/main"],
  lsFiles: () => ["ls-files", "-z"],
  lsFilesStaged: () => ["ls-files", "-s", "-z"],
  tags: () => ["tag", "-l"],
  // The blob as stored: cat-file runs no textconv filter, which `git show` may.
  blob: (commit, name) => ["cat-file", "blob", `${id(commit, "the commit")}:${file(name)}`],
});
/// The input `cat-file --batch` reads for `ids`, each a full commit id, one to a line.
export const batchInput = (ids) => `${ids.map((v) => id(v, "an object")).join("\n")}\n`;
