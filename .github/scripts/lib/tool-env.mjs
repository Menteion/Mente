// The pinned environments of the jobs that run under a built one, one definition read by the
// policy (.github/scripts/policy/) and, for the gate jobs, by .github/scripts/gate-shell.sh, which
// applies the same line rule in bash (the gate-classes design, page C). This module starts no
// process and reads no file.

/// The names a job's file may pin, each with its reason: those whose value changes what runs. A
/// closed list: no other name stands in a job's file, and no name of the GitHub or runner families,
/// which a step passes as it has them.
export const ENV_NAMES = new Map([
  ["PATH", "where the programs a step starts by name are found, rustc and node among them"],
  ["HOME", "the runner's user's home, which rustup, git and the sandbox check read"],
  ["CARGO_HOME", "where rustup's proxies are"],
  ["RUSTUP_HOME", "the toolchain the job installed, under the runner's temp"],
  ["CI", "the tools' and the sandbox check's reading of a run in CI"],
]);
/// The families a gate step passes as it has them, each with its reason: the runner's own names,
/// where the job's files are and what it runs for, which no tool the gates start reads to choose
/// what it runs. gate-shell.sh passes exactly these (the policy compares its text).
export const PASSED_FAMILIES = new Map([
  ["GITHUB_", "the workspace, the event, the token a step maps in its env:, and the files a step writes its outputs to"],
  ["RUNNER_", "the runner's temporary directory, tool cache, OS and architecture"],
]);
/// The names gate-shell.sh sets itself, after the job's file and the passed families, each with its
/// one value, which no job's file pins: node's flag that makes a reached Function or eval throw, on
/// every node a gate step starts, which closes the route policy/starters.mjs states as reflection.
export const SHELL_SETS = new Map([["NODE_OPTIONS", "--disallow-code-generation-from-strings"]]);
/// The directory of the pinned environment files, one per job and runner.
export const ENV_DIR = ".github/tool-env";
/// The names a secret step may take from the job's environment as they are, each with its reason,
/// one `NAME: reason` a line; a step passes those of them its scripts read.
export const PASSED_FILE = `${ENV_DIR}/passed.txt`;
/// The pinned environment file of the job `key` (`workflow.yml#job`) on the runner `os`-`arch`,
/// as the runner names them in RUNNER_OS and RUNNER_ARCH.
export const envFile = (key, os = "Linux", arch = "X64") => `${ENV_DIR}/${key.replace(/\.yml#/, ".")}.${os}-${arch}.env`;
/// The OS and architecture, as RUNNER_OS and RUNNER_ARCH name them, of a GitHub-hosted runner
/// label, or null for a label this list does not know.
export function runnerPlatform(label) {
  if (/^ubuntu-[0-9.]+$/.test(label)) return ["Linux", "X64"];
  if (/^ubuntu-[0-9.]+-arm$/.test(label)) return ["Linux", "ARM64"];
  if (/^windows-[0-9]+$/.test(label)) return ["Windows", "X64"];
  return null;
}
/// A line of a pinned file: a name and a literal value no shell word splits or expands. gate-shell.sh
/// holds the same pattern.
export const ENV_LINE = /^([A-Z][A-Z0-9_]*)=([A-Za-z0-9_./:+-]*)$/;
/// The pinned file's text, as [name, value] pairs in its order, or an error naming what is wrong.
export function parseEnvFile(text) {
  const pairs = [];
  for (const line of text.split("\n").filter((l) => l !== "")) {
    const m = ENV_LINE.exec(line);
    if (!m) throw new Error(`the line ${JSON.stringify(line)} is no NAME=value with a literal value`);
    if (!ENV_NAMES.has(m[1])) throw new Error(`${m[1]} is none of the names a job pins (ENV_NAMES)`);
    if (pairs.some(([n]) => n === m[1])) throw new Error(`${m[1]} stands twice`);
    pairs.push([m[1], m[2]]);
  }
  return pairs;
}
/// The passed names' file, as a Map from each name to its reason, or an error.
export function parsePassed(text) {
  const names = new Map();
  for (const line of text.split("\n").filter((l) => l !== "")) {
    const m = /^([A-Z][A-Z0-9_]*): (\S.*)$/.exec(line);
    if (!m) throw new Error(`the line ${JSON.stringify(line)} is no NAME: reason`);
    if (names.has(m[1])) throw new Error(`${m[1]} stands twice`);
    names.set(m[1], m[2]);
  }
  return names;
}
