// The pinned environments of the jobs that run under a built one, one definition read by the
// policy (.github/scripts/policy/) and, for the gate jobs, by .github/scripts/gate-shell.sh, which
// judges the same file in bash, before any node runs, by the same rule and with the same words (the
// gate-classes design, pages C and B1): the run test puts one table of texts through both. This module
// starts no process and reads no file.

/// The names a job's file may pin, each with its reason: those whose value changes what runs. A
/// closed list, which gate-shell.sh holds too (the policy compares its text): no other name stands
/// in a job's file, and none of a passed family or of SHELL_SETS may join the list.
export const ENV_NAMES = new Map([
  ["PATH", "where the programs a step starts by name are found, rustc and node among them"],
  ["HOME", "the runner's user's home, which rustup, git and the sandbox check read"],
  ["CARGO_HOME", "where rustup's proxies are"],
  ["RUSTUP_HOME", "the toolchain the job installed, under the runner's temp"],
  ["CI", "the tools' and the sandbox check's reading of a run in CI"],
]);
/// The names a gate job's file may pin beside ENV_NAMES, each with its reason. A secret job's file may
/// not: no table lists the values there, so a flag of one word, such as RUSTFLAGS=-Awarnings, is a
/// line ENV_LINE takes, and nothing but the name refuses it.
export const GATE_ENV_NAMES = new Map([
  ["RUSTFLAGS", "the flags of every rustc cargo starts: a warning fails the build"],
  ["CARGO_TERM_COLOR", "cargo's colours in the log"],
  ["CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS", "whether a release build checks its own assertions, as the fuzzed mn does"],
]);
/// The families a gate step passes as it has them, each with its reason: where the job's files are
/// and what it runs for. A name passes by its prefix alone; gate-shell.sh fails a step given one, or
/// another value, that the job's first line was not, but for STEP_VARIES and what the step declares.
/// That no tool a gate starts chooses what it runs by such a name is held by review only.
/// gate-shell.sh passes exactly these (the policy compares its text).
export const PASSED_FAMILIES = new Map([
  ["GITHUB_", "the workspace, the event, the token a step maps in its env:, and the files a step writes its outputs to"],
  ["RUNNER_", "the runner's temporary directory, tool cache, OS and architecture"],
  ["GATE_IN_", "what a step maps in its env: for its own line, each name declared (STEP_ENV_FILE); only the line's own script reads one"],
]);
/// The names whose value the runner gives each step anew, each with its reason: gate-shell.sh holds
/// that every step of a job is given what its first line was, of these the name alone (the policy
/// compares its text). A closed list: any other name whose value changes between two steps fails the
/// later one, and joins the list only with the reason why the runner itself changes it.
export const STEP_VARIES = new Map([
  ["GITHUB_ACTION", "the step's own id, or its place among the job's run steps"],
  ["GITHUB_OUTPUT", "a new file for the step's outputs"],
  ["GITHUB_PATH", "a new file for the directories the step adds to the next one's PATH"],
  ["GITHUB_ARTIFACTS_LIST", "a new file, named by the step's own id like the others"],
  ["GITHUB_ARTIFACTS", "the same"],
  ["GITHUB_STATE", "a new file for what an action keeps for its last part"],
  ["GITHUB_ENV", "a new file for the variables the step gives the next ones"],
  ["GITHUB_STEP_SUMMARY", "a new file for the step's part of the job's summary"],
]);
/// The names a step may map in its `env:`, beside every name of STEP_OWN_FAMILY: gate-shell.sh takes
/// one only on a line STEP_ENV_FILE declares it for (the policy compares its text).
export const STEP_OWN = ["GITHUB_TOKEN"];
export const STEP_OWN_FAMILY = "GATE_IN_";
export const isStepOwn = (name) => STEP_OWN.includes(name) || name.startsWith(STEP_OWN_FAMILY);
/// The names gate-shell.sh sets itself, after the job's file and the passed families, by the runner's
/// OS, each with its one value, which no job's file pins. On both: node's flag under which Function
/// and eval throw, for a node that still has it in its environment; a declared line can reset it, held
/// by review only. It stops one route of the reflection policy/starters.mjs states, not the class: a
/// module still reaches `process` by a getter (the run test).
/// On Windows, what a program there reads and no POSIX one does: SYSTEMDRIVE, which cmd and the tests'
/// tools expand; TEMP and TMP, without which a program's temporary directory is Windows' own; COMSPEC
/// and PATHEXT, by which cmd is started and a program found by name; PSMODULEANALYSISCACHEPATH, the
/// image's cache, without which a pwsh reads every module; NODEFAULTCURRENTDIRECTORYINEXEPATH, under
/// which cmd looks up no program in the checkout; and MSYSTEM, which Git's bash.exe sets, so that a
/// later step's value is this one. That each value is the image's is held by review only.
const NODE_FLAG = ["NODE_OPTIONS", "--disallow-code-generation-from-strings"];
export const SHELL_SETS = new Map([
  ["Linux", new Map([NODE_FLAG])],
  [
    "Windows",
    new Map([
      ["SYSTEMDRIVE", "C:"],
      ["TEMP", "C:\\Users\\runneradmin\\AppData\\Local\\Temp"],
      ["TMP", "C:\\Users\\runneradmin\\AppData\\Local\\Temp"],
      ["COMSPEC", "C:\\Windows\\System32\\cmd.exe"],
      ["PATHEXT", ".COM;.EXE;.BAT;.CMD"],
      ["PSMODULEANALYSISCACHEPATH", "C:\\PSModuleAnalysisCachePath\\ModuleAnalysisCache"],
      ["NODEFAULTCURRENTDIRECTORYINEXEPATH", "1"],
      ["MSYSTEM", "UCRT64"],
      NODE_FLAG,
    ]),
  ],
]);
/// What gate-shell.sh sets on Windows through /usr/bin/env, for no shell can set the name: where rustc
/// finds Visual Studio's linker.
export const HOP_SETS = new Map([["ProgramFiles(x86)", "C:\\Program Files (x86)"]]);
/// What msys gives every program it starts on Windows, whatever its environment held.
export const MSYS_GIVES = new Map([
  ["SYSTEMROOT", "C:\\Windows"],
  ["WINDIR", "C:\\Windows"],
]);
/// The directory of the pinned environment files, one per job and runner.
export const ENV_DIR = ".github/tool-env";
/// Every value a gate job's file may pin, by platform, each with its reason (parseAllowed).
export const ALLOWED_FILE = `${ENV_DIR}/allowed.txt`;
/// What each step of a job under the gate shell maps in its `env:` for its line (parseStepEnv).
export const STEP_ENV_FILE = `${ENV_DIR}/step-env.txt`;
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
/// A line of a secret job's pinned file: a name and a literal value no shell word splits or expands.
export const ENV_LINE = /^([A-Z][A-Z0-9_]*)=([A-Za-z0-9_./:+-]*)$/;
/// A line of a gate job's pinned file: a name and any value, which the table of values then holds
/// whole. gate-shell.sh holds the same pattern.
export const GATE_LINE = /^([A-Z][A-Z0-9_]*)=(.*)$/s;
/// A line of the table of values: a platform, and a gate job's line for it. gate-shell.sh holds the
/// same pattern.
export const ALLOWED_LINE = /^[A-Za-z]+-[A-Z0-9]+ [A-Z][A-Z0-9_]*=.*$/s;
/// A line of the table that gives the form node reads the value above it in: msys rewrites a path for a
/// Windows program. gate-shell.sh holds the same pattern, and passes over such a line.
export const NODE_LINE = /^Windows-[A-Z0-9]+ node [A-Z][A-Z0-9_]*=.*$/s;
/// The table's lines of values, without its blank lines, comments and node's forms, or an error: a NUL
/// byte, or a line that is no value of a platform.
export function parseAllowed(text) {
  if (text.includes("\0")) throw new Error("it holds a NUL byte");
  const lines = text.split("\n").filter((l) => l !== "" && !l.startsWith("# ") && !NODE_LINE.test(l));
  for (const line of lines) if (!ALLOWED_LINE.test(line)) throw new Error(`the line ${JSON.stringify(line)} is no value of a platform`);
  return lines;
}
/// The value node reads for each line of the table that has a form of its own there: the line, as
/// `<platform> NAME=value`, to that form, which stands right below it.
export function nodeForms(text) {
  const lines = text.split("\n");
  return new Map(lines.flatMap((l, n) => (NODE_LINE.test(l) ? [[lines[n - 1] ?? "", l.slice(l.indexOf("=") + 1)]] : [])));
}
/// The pinned file's text, as [name, value] pairs in its order, or an error naming what is wrong: a
/// NUL byte, a line that is no NAME=value, a name no such job pins or given twice, or no PATH, or
/// one with an entry that is empty or not absolute, which would be looked up in the checkout. A
/// file without PATH would leave the step to bash's own default, which no list names.
/// A gate job's file is read with `gate`, its platform (`Linux-X64`) and the table's text: it may pin
/// the names of GATE_ENV_NAMES too, and each value is one the table lists for the platform. Without
/// `gate` the file is a secret job's: ENV_NAMES alone, each value of ENV_LINE's characters.
export function parseEnvFile(text, gate = null) {
  if (text.includes("\0")) throw new Error("it holds a NUL byte");
  const allowed = gate ? new Set(parseAllowed(gate.allowed)) : null;
  const pairs = [];
  for (const line of text.split("\n").filter((l) => l !== "")) {
    const m = (gate ? GATE_LINE : ENV_LINE).exec(line);
    if (!m) throw new Error(`the line ${JSON.stringify(line)} is no NAME=value${gate ? "" : " with a literal value"}`);
    if (!ENV_NAMES.has(m[1]) && !(gate && GATE_ENV_NAMES.has(m[1]))) {
      throw new Error(`${m[1]} is none of the names a ${gate ? "gate job pins (ENV_NAMES, GATE_ENV_NAMES)" : "job pins (ENV_NAMES)"}`);
    }
    if (pairs.some(([n]) => n === m[1])) throw new Error(`${m[1]} stands twice`);
    if (m[1] === "PATH" && m[2].split(":").some((e) => !e.startsWith("/"))) throw new Error("PATH has an entry that is empty or not absolute");
    if (gate && !allowed.has(`${gate.platform} ${line}`)) throw new Error(`'${line}' is no value ${ALLOWED_FILE} lists for ${gate.platform}`);
    pairs.push([m[1], m[2]]);
  }
  if (!pairs.some(([n]) => n === "PATH")) throw new Error("it pins no PATH");
  return pairs;
}
/// A line of STEP_ENV_FILE that names a job and a step's line, and one that maps a name below it.
/// gate-shell.sh holds the same patterns.
export const STEP_LINE = /^[a-z0-9-]+\.yml#[a-z0-9-]+: ./s;
export const STEP_NAME = /^[A-Z][A-Z0-9_]*=/;
/// The table of what each step maps, as a Map from `<job>: <line>` to a Map from each name to its
/// `value` and `why`, or an error: a NUL byte, a line that is neither, a line or a name given twice,
/// a line that maps nothing, or a name with no reason in the comment above it. The first two
/// gate-shell.sh refuses with the same words; the rest is the policy's alone.
export function parseStepEnv(text) {
  if (text.includes("\0")) throw new Error("it holds a NUL byte");
  const table = new Map();
  let names = null;
  let why = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("# ")) {
      why += `${why && " "}${line.slice(2)}`;
      continue;
    }
    if (STEP_LINE.test(line)) {
      if (table.has(line)) throw new Error(`the line ${line} stands twice`);
      table.set(line, (names = new Map()));
    } else if (names !== null && STEP_NAME.test(line)) {
      const name = line.slice(0, line.indexOf("="));
      if (names.has(name)) throw new Error(`${name} stands twice`);
      if (why === "") throw new Error(`${name} has no reason in the line above it`);
      names.set(name, { value: line.slice(name.length + 1), why });
    } else if (line !== "") throw new Error(`the line '${line}' is neither a job's line nor a name mapped for one`);
    why = "";
  }
  for (const [line, own] of table) if (own.size === 0) throw new Error(`the line ${line} maps nothing`);
  return table;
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
