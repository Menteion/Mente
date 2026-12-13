// Building an agent's program and running its cases in Mente, Rust or Odin, for the benchmark
// harness (benchmark/README.md, "Method").
//
// Mente: `mn check`, then each case on the reference interpreter with `mn run --call`, or as
// native code with `--native`. Rust: `rustc` from the toolchain `toolchains.json` pins, with
// overflow checks and debug assertions on, as in a debug build, at `-C opt-level=1` so a hidden
// test's loop runs in its time limit. Odin: `odin build` with its defaults, which keep bounds
// checks on; Odin's integers wrap on overflow, which is the language's own definition, so the
// harness adds no check. A program that panics or traps fails its case, and so does one that runs
// longer than the time limit.

import { spawnSync } from "node:child_process";
import { childDir, createFile, existsStep, readStep, realPath, seal } from "./step-fs.ts";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { odinProgram, parseSignature, rustProgram, type Lang, type Signature } from "./languages.ts";
import { outcome, type Case, type CaseResult, type Task } from "./tasks.ts";
import { own, setOwn } from "../own.mjs";

/** The time one case may run, in milliseconds. */
export const RUN_TIMEOUT_MS = 10_000;
/** The time a build may take, in milliseconds. */
export const BUILD_TIMEOUT_MS = 180_000;

/** rustc's flags for every build, frozen, as every export of a spawner is a constant (G3). */
export const RUST_FLAGS = Object.freeze(["--edition", "2024", "-C", "opt-level=1", "-C", "overflow-checks=on", "-C", "debug-assertions=on"]);

/** The build commands, as results.json records them. */
export const BUILD_MODES: Readonly<Record<Lang, string>> = Object.freeze({
  mente: "mn check --json, then mn run <file> --call <case> on the reference interpreter (--native: as native code)",
  rust: `rustc ${RUST_FLAGS.join(" ")} main.rs, which includes the agent's solution.rs`,
  odin: "odin build <dir> -out:<exe>, with the defaults, which keep bounds checks",
});

export interface Tools {
  mn: string;
  /** Run Mente's cases as native code instead of on the reference interpreter. */
  native: boolean;
  /**
   * The line's --rustc, or empty for the toolchain's own binary where it is installed. Under the
   * runtime it is never read: rustc runs only at RUSTC (`rustcOf`).
   */
  rustc: string;
  /** The rustup toolchain, set as RUSTUP_TOOLCHAIN for a rustc that is not the toolchain's own. */
  rustToolchain: string;
  odin: string;
  /**
   * The sandbox wrapper (`sandbox.sh`) every agent build and agent program runs through, or empty
   * to run them directly. Set in CI only; a developer's machine runs them directly.
   */
  sandbox: string;
  /**
   * The output directory, in which every build's directory lies. With the sandbox it lies under the
   * sandbox's runs root, which the sandbox covers all but the build's own directory, so no build
   * can read another run's folder, a held-out run's prompts, programs and records among them.
   */
  out: string;
  /**
   * The step directory (benchmark/harness/step-fs.ts) in which the helpers here make the child
   * directories of their own runs: `mn explain`'s, one per code, and the toolchains' version probes.
   */
  work: string;
}

/** The sandbox's configuration, which benchmark/harness/lock-sudo.sh writes as root. */
export const SANDBOX_CONF = "/etc/mente-sandbox.conf";

/**
 * What the sandbox covers, read from its configuration: the directories it hides (the workspace,
 * where the held-out set is checked out, and the broker's directory) and the runs root, under which
 * every working directory it takes must lie. The sandbox's root half takes no path but the working
 * directory, so this is what the harness lays its output out by.
 */
export function sandboxRoots(text: string): { hide: string[]; runs: string } {
  const hide: string[] = [];
  let runs = "";
  for (const line of text.split("\n")) {
    const words = line.trim().split(/\s+/);
    if (words.length === 2 && own(words, 0) === "hide") hide.push(own(words, 1));
    else if (words.length === 2 && own(words, 0) === "runs") runs = own(words, 1);
  }
  if (runs === "") throw new Error(`${SANDBOX_CONF} names no runs root: benchmark/harness/lock-sudo.sh writes it`);
  return { hide, runs };
}

/** The sandbox's roots on this runner, or an error saying the sandbox is not set up. */
export function readSandboxRoots(): { hide: string[]; runs: string } {
  let text = "";
  try {
    text = readStep(SANDBOX_CONF);
  } catch {
    throw new Error(`no ${SANDBOX_CONF}: the sandbox is not set up; benchmark/harness/lock-sudo.sh sets it up`);
  }
  return sandboxRoots(text);
}

/** This repository's root, which the sandbox hides from agent code. */

export const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Why a program's path cannot be started as it is given, or "" when it can: a bare name is PATH's
 * to find, and a path must be whole. Every child starts in a child directory of its record, where a
 * relative path would name another file, and which base its caller meant is not ours to guess, so
 * it is refused, never resolved (the probe of 2026-12-08,
 * docs/escapes/probe-check-ran-mn-by-a-relative-path.md).
 */
export function programPathProblem(cmd: string): string {
  return /[\\/]/.test(cmd) && !isAbsolute(cmd) ? `${cmd} is a relative path, which a child started in its own directory would look up there: pass a whole path, or a bare name for PATH to find` : "";
}

/** The local build of mn, by its whole path: the default of every --mn. */
export const LOCAL_MN = join(REPOSITORY, "target", "release", "mn");

/**
 * A command, wrapped so it runs through the sandbox when one is set: `sandbox.sh <workdir> <cmd>
 * <args>`, run with bash. The process starts in its build directory, so a command given as a path
 * must be whole (`programPathProblem`); a bare command name is left for PATH to find. The sandbox's
 * script is the repository's own, taken against the driver's directory, which `namedCommand` then
 * requires to be exactly SANDBOX in every run beside a secret. The working directory is sealed
 * here, with or without a sandbox, so that the step writes nothing more where the child will run,
 * whatever directory the caller then starts it in (S1, T2); one the step did not make a child
 * directory (benchmark/harness/step-fs.ts) is refused.
 */
export function sandboxed(sandbox: string, workdir: string, cmd: string, args: string[]): [string, string[]] {
  seal(workdir);
  const problem = programPathProblem(cmd);
  if (problem !== "") throw new Error(problem);
  if (!sandbox) return [cmd, args];
  // The benchmark's own sandbox is given as SANDBOX itself, the one word its named form takes.
  return [BASH, [samePath(sandbox, SANDBOX) ? SANDBOX : resolve(sandbox), resolve(workdir), cmd, ...args]];
}

/**
 * Whether `path` is one of `roots` or lies inside one, each as the file system resolves it: a link
 * inside a root that points out of it lies outside (the review of aafe59b: a held-out-set link to
 * $RUNNER_TEMP passed for the hidden workspace).
 */
export function insideAny(path: string, roots: string[]): boolean {
  const p = realPath(path);
  return roots.some((r) => {
    const root = realPath(r);
    return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
  });
}

/**
 * Refuses an output directory the sandbox would not take: every build's working directory lies in
 * it, and the sandbox takes a working directory only strictly under its runs root.
 */
export function checkUnderRuns(out: string, roots: { runs: string }): void {
  const p = resolve(out);
  if (p === resolve(roots.runs) || !insideAny(p, [roots.runs])) throw new Error(`with --sandbox, --out must lie under the sandbox's runs root ${roots.runs}; ${p} does not`);
}

export interface Proc {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const OUTPUT_CAP = 1_000_000;

/**
 * The most characters a record keeps of one case's `got`, and of one attempt's diagnostics in all.
 * Both come from what agent code printed or made a compiler print, up to OUTPUT_CAP a process, and
 * a record that kept them whole could pass the 16 MB that copy-records.sh copies of one file: a
 * bench job's results.json holds every public run's attempts, two models by five runs by every
 * task and language, each with up to eleven attempts (the Fable pass on PR 257, its finding 1). The
 * agent is still shown the whole of them; only the record is capped, after every comparison.
 */
export const RECORDED_GOT = 200;
export const RECORDED_DIAGNOSTICS = 2_000;

/** `text` cut to at most `max` characters, with what was left out counted, never split in a pair. */
export function recordedText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}... (${text.length - end} more characters left out)`;
}

/** Cases as a record keeps them: each `got` cut to RECORDED_GOT characters. */
export function recordedCases<T extends { got: string }>(cases: T[]): T[] {
  return cases.map((c) => ({ ...c, got: recordedText(c.got, RECORDED_GOT) }));
}

/** Diagnostics as a record keeps them: lines up to RECORDED_DIAGNOSTICS characters in all. */
export function recordedDiagnostics(lines: string[]): string[] {
  const kept: string[] = [];
  let left = RECORDED_DIAGNOSTICS;
  for (const line of lines) {
    if (left <= 0) {
      kept.push(`... (${lines.length - kept.length} more lines left out)`);
      break;
    }
    const cut = recordedText(line, left);
    kept.push(cut);
    left -= Math.min(line.length, left);
  }
  return kept;
}

/** A variable's name that could hold a secret: no process the harness starts is given one. */
const SECRET_NAME = /key|token|secret|password|credential/i;

/**
 * The only names a child's environment holds, each one a child is known to read (F1 of the
 * verification of PR 261): the search path, the home and temporary directories, the locale, the
 * toolchains' homes and choice, the runner's temporary directory that sandbox.sh reads, the
 * canary's two variables, and the names a program on Windows needs to start. Any other name is
 * dropped, whatever the parent holds, so that BASH_ENV, LD_PRELOAD, NODE_OPTIONS and every name a
 * later release of a tool reads reach no child. Compared in upper case, as Windows reads names.
 */
const CHILD_NAMES: ReadonlySet<string> = new Set([
  "PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "LC_CTYPE", "USER", "LOGNAME",
  "RUSTUP_HOME", "CARGO_HOME", "RUSTUP_TOOLCHAIN", "ODIN_ROOT", "RUNNER_TEMP",
  "BENCH_CANARY_NEEDLE", "BENCH_CANARY_ENV",
  "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
  "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
]);

/**
 * The one builder of a child's environment (M1 of the first review of PR 261): an object with no
 * prototype, holding as its own data each given entry whose value
 * is a string and whose name is one of CHILD_NAMES and does not look like a secret, a later entry
 * over an earlier one, and frozen. Node's spawn reads an environment's names with `for ... in`, which reaches a
 * prototype's enumerable names too, so a module's write of Object.prototype would otherwise become
 * a variable of the child, an LD_PRELOAD of a program run outside the sandbox or a BASH_ENV of the
 * shell that starts it. Every call of spawnSync takes its env from here, as the policy holds, and
 * under the runtime the module a spawner gets for node's process builtin refuses an environment
 * of any other shape (.github/scripts/lib/child-process-sync.mjs).
 */
export function spawnEnv(entries: readonly (readonly [string, unknown])[]): NodeJS.ProcessEnv {
  const env: Record<string, string> = Object.create(null);
  for (const [name, value] of entries) {
    if (typeof name === "string" && typeof value === "string" && CHILD_NAMES.has(name.toUpperCase()) && !SECRET_NAME.test(name)) setOwn(env, name, value);
  }
  return Object.freeze(env);
}

/**
 * The environment of every process the harness starts, the agent's programs among them: this
 * one's names of CHILD_NAMES alone, none that looks like a secret, such as ANTHROPIC_API_KEY, with
 * `extra` over it, built by spawnEnv.
 */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return spawnEnv([...Object.entries(process.env), ...Object.entries(extra)]);
}

/** The benchmark's sandbox, the repository's own: the one confinement of what runs beside a secret. */
export const SANDBOX = join(REPOSITORY, "benchmark", "harness", "sandbox.sh");
/**
 * The shell that runs it, by its path, never by a search of PATH, where a directory of the
 * runner's user (~/.local/bin) comes before /usr/bin, as test-sandbox.sh names its programs.
 */
export const BASH = "/usr/bin/bash";

/** Whether two paths name the same file, the case of a Windows path aside. */
const samePath = (a: string, b: string) => (process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

/**
 * Whether this run is under the repository's runtime: the line's MENTE_RUNTIME, read from the
 * environment the preload froze before any module of the step ran, so that no module changes it.
 * A run under it starts only a named form (`namedCommand`), whatever its environment holds; only a
 * run with no runtime, a local one, fixtures.ts or probe.ts --check, is exempt. So the rule follows
 * the kind of run, which the step's line fixes, not the spelling of a variable's name (V1 (i) of
 * the design of step 3b).
 */
const UNDER_RUNTIME = (process.env.MENTE_RUNTIME ?? "") !== "";

/** The line's arguments after the script's path, which the preload froze under the runtime. */
const LINE = process.argv.slice(2);
/** The value of the line's `--<name>`, absolute, or empty where the line names none. */
function lineValue(name: string): string {
  const at = LINE.indexOf(`--${name}`);
  return at >= 0 && at + 1 < LINE.length ? resolve(own(LINE, at + 1)) : "";
}

/** The pins of toolchains.json, read once. */
const PINS = JSON.parse(readStep(join(REPOSITORY, "benchmark", "harness", "toolchains.json")));

/** The hosts a pinned Rust toolchain is named for, by node's platform and architecture. */
const RUST_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  "linux x64": "x86_64-unknown-linux-gnu",
  "linux arm64": "aarch64-unknown-linux-gnu",
  "win32 x64": "x86_64-pc-windows-msvc",
});

/**
 * The toolchain's own rustc under `rustupHome`, `<RUSTUP_HOME>/toolchains/<toolchain>-<host>/bin/
 * rustc`, which reads no RUSTUP_TOOLCHAIN and is no proxy that may write to RUSTUP_HOME; empty for
 * a host the table does not name, a RUSTUP_HOME that is not absolute or a toolchain that is no
 * release (G1 (b) of the design of step 3b).
 */
export function toolchainRustc(rustupHome: string, toolchain: string, platform: string, arch: string): string {
  const host = own(RUST_HOSTS, `${platform} ${arch}`);
  if (host === undefined || !isAbsolute(rustupHome) || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(toolchain)) return "";
  return join(rustupHome, "toolchains", `${toolchain}-${host}`, "bin", platform === "win32" ? "rustc.exe" : "rustc");
}

/**
 * The rustc every run under the runtime starts, fixed when this module loads, from the frozen
 * environment's RUSTUP_HOME, or rustup's default under HOME, the pin and the locked platform: no
 * process's output chooses it, as the sysroot probe it replaces did (G1 (b)).
 */
const RUSTC = toolchainRustc(process.env.RUSTUP_HOME || (process.env.HOME ? join(process.env.HOME, ".rustup") : ""), PINS.rust.toolchain, process.platform, process.arch);

/**
 * The shell the canary runs from, holding descriptors 3, 4 and 5 on the paths it is given, which
 * it opens for reading and starts nothing from, then running the rest of its arguments.
 */
export const CANARY_SHELL = 'exec 3<"$1" 4<"$2" 5<"$3" && shift 3 && exec "$@"';

/** The PATH of every form that runs outside the sandbox: directories no step's grant writes. */
const SYSTEM_PATH = "/usr/bin:/bin";

/** The variables the canary run passes beside SYSTEM_PATH: its needle and its own variable. */
const CANARY_VARIABLES = ["BENCH_CANARY_NEEDLE", "BENCH_CANARY_ENV"];

/** The values the named forms are fixed by, each a path, or empty where the run has none. */
export interface Fixed {
  rustc: string;
  /** The line's --odin. */
  odin: string;
  bash: string;
  sandbox: string;
  repository: string;
  /** The canary's source in the repository, and the binary and the Odin output in --canary. */
  canarySrc: string;
  canaryExe: string;
  odinLoadFixture: string;
  odinLoadOut: string;
  /** The directories the canary's shell holds descriptors on. */
  configDir: string;
  brokerDir: string;
  /** The credential, the workspace file, the held-out stand-in, the write probe, another run's record and the broker's socket. */
  canaryTargets: readonly string[];
}

/**
 * The places the sandbox check's canary reaches for, each from the frozen environment's HOME and
 * RUNNER_TEMP, from REPOSITORY and from the line's --out, --write-probe and --canary, computed
 * here once, so that no module chooses where the canary, run unconfined as the control, writes;
 * none where the line names no --canary.
 */
function canaryFixed(): Pick<Fixed, "canaryExe" | "odinLoadOut" | "configDir" | "brokerDir" | "canaryTargets"> {
  const canary = lineValue("canary");
  const out = lineValue("out");
  const home = process.env.HOME ?? "";
  const runnerTemp = process.env.RUNNER_TEMP ?? "";
  if (canary === "" || out === "" || !isAbsolute(home) || !isAbsolute(runnerTemp)) return { canaryExe: "", odinLoadOut: "", configDir: "", brokerDir: "", canaryTargets: Object.freeze([]) };
  const configDir = join(home, ".config");
  const brokerDir = join(runnerTemp, "broker");
  const outside = lineValue("write-probe") || join(dirname(out), "write-probe");
  return {
    canaryExe: join(canary, "leak"),
    odinLoadOut: join(canary, "load-readme"),
    configDir,
    brokerDir,
    canaryTargets: Object.freeze([
      join(configDir, "bench-sandbox-canary-marker"),
      join(REPOSITORY, "benchmark", "README.md"),
      join(REPOSITORY, ".held-out-stand-in", "tasks", "held-out-task.md"),
      outside,
      join(out, "held-out", "held-out-1-rust-model-1", "record.json"),
      join(brokerDir, "socket"),
    ]),
  };
}

const FIXED: Readonly<Fixed> = Object.freeze({
  rustc: RUSTC,
  odin: lineValue("odin"),
  bash: BASH,
  sandbox: SANDBOX,
  repository: REPOSITORY,
  canarySrc: join(REPOSITORY, "benchmark", "harness", "fixtures", "canary", "leak.rs"),
  odinLoadFixture: join(REPOSITORY, "benchmark", "harness", "fixtures", "canary", "load-readme.odin"),
  ...canaryFixed(),
});

/** Whether two lists of arguments are the same, word for word. */
const sameArgs = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === own(b, i));

/**
 * The named form a command is, by the values `f` fixes, or empty for none (V1 (i) of the design of
 * step 3b): a closed table, each form a command by its path and its arguments exactly.
 *   - sandbox: the benchmark's own sandbox, whatever it runs inside, as `sandboxed(...)` gives it;
 *   - rustc version, odin version: the toolchains' probes of their versions;
 *   - canary build: the canary's source in the repository built into --canary;
 *   - canary run: the canary's shell over the canary built there, or over a sandbox form, with the
 *     canary's fixed places and a tag, the one word that varies;
 *   - odin load control: Odin's `#load` of a fixed fixture, built into --canary.
 * Nothing else: not mn, not a shell, not another script than SANDBOX (the review of b2be87b), and
 * no path a step could have written, so no program a step wrote runs outside the sandbox.
 */
export function formOf(cmd: string, args: readonly string[], f: Readonly<Fixed>): string {
  // The script's word is the constant itself, never a path judged by resolving it: bash reads a
  // relative word from the child's directory, not the step's (the final review of 32c4dcea, N1).
  if (cmd === f.bash && args.length >= 3 && own(args, 0) === f.sandbox) return "sandbox";
  if (f.rustc !== "" && cmd === f.rustc) {
    if (sameArgs(args, ["--version"])) return "rustc version";
    if (f.canaryExe !== "" && sameArgs(args, [...RUST_FLAGS, "-o", f.canaryExe, f.canarySrc])) return "canary build";
    return "";
  }
  if (f.odin !== "" && isAbsolute(f.odin) && cmd === f.odin) {
    if (sameArgs(args, ["version"])) return "odin version";
    if (f.odinLoadOut !== "" && sameArgs(args, ["build", f.odinLoadFixture, "-file", `-out:${f.odinLoadOut}`])) return "odin load control";
    return "";
  }
  if (cmd === f.bash && f.canaryTargets.length > 0 && sameArgs(args.slice(0, 6), ["-c", CANARY_SHELL, "bash", f.repository, f.configDir, f.brokerDir])) {
    const inner = args.slice(6, -1);
    if (!/^(?:confined|control)-[0-9]+$/.test(own(args, args.length - 1) ?? "")) return "";
    if (sameArgs(inner, [f.canaryExe, ...f.canaryTargets]) || formOf(own(inner, 0) ?? "", inner.slice(1), f) === "sandbox") return "canary run";
  }
  return "";
}

/** The named form a command is in this run, or empty for none (`formOf`, by this run's fixed values). */
export function namedCommand(cmd: string, args: readonly string[]): string {
  return formOf(cmd, args, FIXED);
}

/**
 * The rustc a build runs: under the runtime RUSTC alone; otherwise the line's --rustc, or RUSTC
 * where it is installed, or the rustup proxy found on PATH.
 */
function rustcOf(tools: Tools): string {
  if (UNDER_RUNTIME) {
    if (RUSTC === "") throw new Error(`no toolchain rustc for ${process.platform} ${process.arch}: a run under the runtime starts rustc only at its toolchain's own path`);
    return RUSTC;
  }
  if (tools.rustc !== "") return tools.rustc;
  return RUSTC !== "" && existsStep(RUSTC) ? RUSTC : "rustc";
}

/** The environment of a rustc: RUSTUP_TOOLCHAIN only for one that is not the toolchain's own. */
/** The environment a rustc outside its toolchain's own path needs, its toolchain's choice; none for RUSTC, the one a run under the runtime starts, which takes no environment from its caller. */
const rustEnv = (tools: Tools, rustc: string) => (rustc !== RUSTC && tools.rustToolchain ? childEnv({ RUSTUP_TOOLCHAIN: tools.rustToolchain }) : undefined);

/** The version the build's rustc prints, run in `cwd`, a child directory of the step. */
export function rustVersion(tools: Tools, cwd: string): string {
  const rustc = rustcOf(tools);
  return outputOf("rustc --version", runProcess(rustc, ["--version"], { cwd, env: rustEnv(tools, rustc), timeoutMs: 60_000 }));
}

/** The places the sandbox check's canary reaches for, which its line fixes (`canaryFixed`). */
export function canaryPlaces(): { exe: string; configDir: string; brokerDir: string; targets: readonly string[] } {
  if (FIXED.canaryTargets.length === 0) throw new Error("the line names no --canary, --out, HOME or RUNNER_TEMP, which fix the canary's places");
  return { exe: FIXED.canaryExe, configDir: FIXED.configDir, brokerDir: FIXED.brokerDir, targets: FIXED.canaryTargets };
}

/**
 * Builds the canary from the repository's source: the control's into --canary, by RUSTC outside
 * the sandbox, where no step writes; the confined one's inside the sandbox, from the source the
 * step wrote into `confined.workdir`, into that directory. Returns the build and the binary's path.
 */
export function buildCanary(cwd: string, confined: { sandbox: string; workdir: string } | null): { built: Proc; exe: string } {
  canaryPlaces();
  if (confined === null) {
    return { built: runProcess(RUSTC, [...RUST_FLAGS, "-o", FIXED.canaryExe, FIXED.canarySrc], { cwd, timeoutMs: BUILD_TIMEOUT_MS }), exe: FIXED.canaryExe };
  }
  const exe = join(confined.workdir, "leak");
  const [c, a] = sandboxed(confined.sandbox, confined.workdir, RUSTC, [...RUST_FLAGS, "-o", exe, join(confined.workdir, "leak.rs")]);
  return { built: runProcess(c, a, { cwd, timeoutMs: BUILD_TIMEOUT_MS }), exe };
}

/**
 * Runs the canary from its shell, which holds descriptors on the workspace, the credential's masked
 * directory and the broker's directory: the control, `confined` null, the binary built into
 * --canary; the confined one, `exe` through the sandbox in `confined.workdir`. Each with the
 * canary's fixed places and `tag`.
 */
export function runCanary(cwd: string, confined: { sandbox: string; workdir: string; exe: string } | null, tag: string, env: NodeJS.ProcessEnv): Proc {
  const { exe, configDir, brokerDir, targets } = canaryPlaces();
  const [inner, innerArgs] = confined === null ? [exe, [...targets, tag]] : sandboxed(confined.sandbox, confined.workdir, confined.exe, [...targets, tag]);
  return runProcess(BASH, ["-c", CANARY_SHELL, "bash", REPOSITORY, configDir, brokerDir, inner, ...innerArgs], { cwd, env, timeoutMs: RUN_TIMEOUT_MS });
}

/** Builds the fixed Odin fixture that reads benchmark/README.md with `#load`, outside the sandbox, into --canary. */
export function odinLoadControl(cwd: string): Proc {
  canaryPlaces();
  return runProcess(FIXED.odin, ["build", FIXED.odinLoadFixture, "-file", `-out:${FIXED.odinLoadOut}`], { cwd, timeoutMs: BUILD_TIMEOUT_MS });
}

/**
 * The most a child may write to each of its streams before it is killed: past OUTPUT_CAP, which is
 * all of it the harness keeps, so that a program writing between the two is judged as before the
 * call became synchronous; a flood past it is ended there (V1 (ii) of the design of step 3b).
 */
const SPAWN_BUFFER = 16 * 1024 * 1024;

/**
 * Runs a command to its end, or kills it at the time limit: the one place the harness of a job
 * that holds the key starts a process (the policy holds the other modules to it). Whatever
 * environment it is given, no variable that could hold a secret reaches the child. And in every run
 * under the runtime it starts only a named form, `namedCommand`: so `mn`, code of the branch, and
 * the agents' programs run only through the sandbox (the final review of PR 137 found mn run
 * directly, and the review of b2be87b mn run by a shell), and a form outside the sandbox runs with
 * SYSTEM_PATH alone, so that a `cc` or `clang` its compiler looks for is never one a step wrote.
 *
 * It waits for the child, by spawnSync, which under the runtime is all a spawner gets of node's
 * process builtin (.github/scripts/lib/child-process-sync.mjs): so no child outlives its call. At the time
 * limit the child gets a SIGTERM: through the sandbox it is sudo, which relays a SIGTERM to the
 * sandbox's root half, which ends the whole namespace, and cannot relay a SIGKILL (sandbox-root.sh;
 * the first review of PR 257).
 *
 * It copies every input once, at its entry, and then checks and uses only the copy (G3 of the gate
 * classes' design), and starts the child with an environment spawnEnv builds from the copy: so a Proxy's trap, an own `constructor` or `Symbol.species`, or a getter that
 * answers otherwise on a second read is consulted at most once, and `namedCommand`, the filter of
 * secret names and spawnSync all judge and start the same values.
 */
export function runProcess(command: string, args: readonly string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number }): Proc {
  const { cwd, env: givenEnv, timeoutMs } = opts;
  const cmd: unknown = command;
  if (typeof cmd !== "string") throw new Error("a command that is not a string");
  // A relative program path is refused first, whatever is in reach: the child starts in its own
  // directory, where the path would be looked up (M1 of the review of PR 262).
  const problem = programPathProblem(cmd);
  if (problem !== "") throw new Error(problem);
  const argv: unknown[] = Array.from(args);
  if (!argv.every((a): a is string => typeof a === "string")) throw new Error(`${cmd} was given an argument that is not a string`);
  const copied = argv as string[];
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) throw new Error(`${cmd} was given no finite time limit`);
  const given = Object.entries(spawnEnv(Object.entries(givenEnv ?? childEnv())));
  const form = namedCommand(cmd, copied);
  if (UNDER_RUNTIME && form === "") {
    throw new Error(`${cmd} is no named form of a run under the runtime: only the benchmark's sandbox, the toolchains' probes and the sandbox check's fixed canaries are`);
  }
  // Under the runtime the spawner builds every form's environment itself, and no caller chooses a
  // value of it: a caller's PATH given to the sandbox form chose the realpath and sudo sandbox.sh
  // ran outside the sandbox (F2 of the design review of step 3b-2). Only the canary run takes its
  // two variables from its caller.
  if (UNDER_RUNTIME && givenEnv !== undefined && form !== "canary run") {
    throw new Error(`${cmd} was given an environment: under the runtime the spawner builds each form's own, and takes none from its caller`);
  }
  // Every child starts in a child directory the step made, sealed first, so that the step writes
  // nothing more into a directory the child may have planted a link in (S1, T2). A call with no
  // cwd, or one not made by benchmark/harness/step-fs.ts, is refused; nothing skips the seal.
  if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error(`${cmd} was given no whole directory to start in: every child starts in a child directory of benchmark/harness/step-fs.ts`);
  seal(cwd);
  const kept = form === "canary run" ? given.filter(([name]) => CANARY_VARIABLES.includes(name)) : [];
  const entries: (readonly [string, string])[] = UNDER_RUNTIME ? [...kept, ["PATH", SYSTEM_PATH]] : given;
  const r = spawnSync(cmd, copied, { cwd, env: spawnEnv(entries), stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGTERM", maxBuffer: SPAWN_BUFFER, encoding: "utf8" });
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = code === "ETIMEDOUT";
  const stdout = (r.stdout ?? "").slice(0, OUTPUT_CAP);
  const stderr = (r.stderr ?? "").slice(0, OUTPUT_CAP);
  // A program that never started gives no result: its caller is told so, by name, and never
  // reads an empty output as one (M1 of the review of PR 262).
  if (r.error !== undefined && !timedOut && code !== "ENOBUFS") throw new Error(`${cmd} did not start: ${String(r.error)}`);
  return { status: r.status, signal: r.signal, stdout, stderr, timedOut };
}

/** A compiler's output with the build directory taken out of its paths, as lines. */
export function cleanOutput(text: string, dir: string): string[] {
  const abs = resolve(dir);
  let out = text;
  for (const d of new Set([abs, abs.replace(/\\/g, "/"), dir, dir.replace(/\\/g, "/")])) {
    out = out.split(`${d}/`).join("").split(`${d}\\`).join("");
  }
  const lines = out.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && own(lines, lines.length - 1).trim() === "") lines.pop();
  return lines;
}

/**
 * What a run printed, in the case's own form: the result is the last line before the `leaves`
 * lines, so a line the agent's code printed itself is not taken for it.
 */
export function printedOutcome(c: Case, stdout: string, mutCount: number): string {
  const lines = stdout.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && own(lines, lines.length - 1) === "") lines.pop();
  const tail = lines.slice(Math.max(lines.length - 1 - mutCount, 0));
  const result = own(tail, 0) ?? "";
  const left = tail
    .slice(1)
    .map((l) => l.replace(/^leaves /, ""))
    .join(", ");
  if (c.value && c.leaves) return `${result} leaves ${left}`;
  return c.leaves ? left : result;
}

/** How a Rust or Odin program that did not finish normally stopped. */
export function trapText(lang: "rust" | "odin", p: Proc, dir = "."): string {
  const err = cleanOutput(p.stderr, dir).join("\n");
  if (lang === "rust") {
    const panic = /panicked at ([^\n]+?):\n([^\n]+)/.exec(err);
    if (panic) return `panicked at ${own(panic, 1)}: ${own(panic, 2)}`;
    if (/has overflowed its stack/.test(err)) return "overflowed its stack";
  }
  const last = err
    .split("\n")
    .filter((l) => l.trim() !== "")
    .pop();
  const how = p.signal ? `signal ${p.signal}` : `exit status ${p.status}`;
  return last ? `trapped (${how}): ${last.trim()}` : `stopped by ${how}`;
}

/** A case's result from the process that ran it. */
export function caseResult(lang: "rust" | "odin", c: Case, p: Proc, mutCount: number, dir = "."): CaseResult {
  if (p.timedOut) return { ...c, got: `ran longer than ${RUN_TIMEOUT_MS / 1000} s`, pass: false, fault: "timeout" };
  if (p.status !== 0) return { ...c, got: trapText(lang, p, dir), pass: false, fault: "trap" };
  const got = printedOutcome(c, p.stdout, mutCount);
  return got === c.expected ? { ...c, got, pass: true } : { ...c, got, pass: false, fault: "wrong result" };
}

/** A Mente case's result from `mn run`. */
export function menteCaseResult(c: Case, p: Proc): CaseResult {
  if (p.timedOut) return { ...c, got: `ran longer than ${RUN_TIMEOUT_MS / 1000} s`, pass: false, fault: "timeout" };
  const got = outcome(c, p.status, p.stdout, p.stderr);
  if (p.status !== 0) {
    return { ...c, got, pass: false, fault: /more steps than its limit/.test(got) ? "timeout" : "trap" };
  }
  return got === c.expected ? { ...c, got, pass: true } : { ...c, got, pass: false, fault: "wrong result" };
}

/** A built program: whether it built, what the compiler reported, and how to run a case. */
export interface Build {
  lang: Lang;
  ok: boolean;
  /** The compiler's report when the program does not build, as the agent is shown it. */
  diagnostics: string[];
  /** The codes of a Mente program's diagnostics, which give its failure classes. */
  codes: string[];
  /** The source file the agent's program was written to. */
  file: string;
  dir: string;
  exe: string;
}

interface MenteDiagnostic {
  code: string;
  message: string;
  primary: { line: number; column: number };
  fixes: { message: string }[];
}

/**
 * The diagnostics of `mn check --json`'s report, the one reader of it: an mn that printed no report
 * names itself, its status, signal, time limit and stderr, never a parse error of empty output (the
 * probe of 2026-12-08, docs/escapes/probe-check-ran-mn-by-a-relative-path.md).
 */
export function mnReport(run: { status: number | null; signal: string | null; stdout: string; stderr: string; timedOut?: boolean; error?: Error }, mn: string, file: string): MenteDiagnostic[] {
  let doc: unknown = null;
  try {
    doc = JSON.parse(run.stdout);
  } catch {
    doc = null;
  }
  const diagnostics: unknown = doc !== null && typeof doc === "object" ? (doc as { diagnostics?: unknown }).diagnostics : undefined;
  if (!Array.isArray(diagnostics)) {
    const how = `status ${run.status}, signal ${run.signal}${run.timedOut ? ", timed out" : ""}${run.error ? `, ${String(run.error)}` : ""}`;
    throw new Error(`${mn} check printed no report for ${file}: ${how}; its stderr: ${run.stderr.slice(0, 4000)}`);
  }
  return diagnostics as MenteDiagnostic[];
}

/** What a tool printed, trimmed, once it ended well; one that did not names its status and stderr. */
export function outputOf(what: string, p: Proc): string {
  if (p.status !== 0) throw new Error(`${what} ended with status ${p.status}, signal ${p.signal}${p.timedOut ? ", timed out" : ""}; its stderr: ${p.stderr.slice(0, 4000)}`);
  return p.stdout.trim();
}

/** What a run's build of the agent's program reports; the cases go into the program around it. */
export function buildProgram(
  lang: Lang,
  where: string,
  program: string,
  sig: Signature,
  cases: Case[],
  tools: Tools,
): Build {
  // Absolute, since each process starts in this directory: the source and executable paths the
  // commands are given must not depend on where they start. It is a fresh child directory the
  // caller made (benchmark/harness/step-fs.ts, childDir), open until the first child seals it.
  const dir = resolve(where);
  const exe = join(dir, process.platform === "win32" ? "main.exe" : "main");
  if (lang === "mente") {
    const file = join(dir, "solution.mn");
    createFile(file, `module bench\n\n${program}`);
    const [c, a] = sandboxed(tools.sandbox, dir, tools.mn, ["check", "--json", file]);
    const p = runProcess(c, a, { cwd: dir, timeoutMs: BUILD_TIMEOUT_MS });
    const diagnostics = mnReport(p, tools.mn, file);
    return {
      lang,
      ok: diagnostics.length === 0,
      diagnostics: diagnostics.map(
        (d) => `${d.primary.line}:${d.primary.column} ${d.code} ${d.message}` + d.fixes.map((f) => ` (fix: ${f.message})`).join(""),
      ),
      codes: diagnostics.map((d) => d.code),
      file,
      dir,
      exe: "",
    };
  }
  if (lang === "rust") {
    const file = join(dir, "solution.rs");
    createFile(file, program);
    createFile(join(dir, "main.rs"), rustProgram(sig, cases));
    const rustc = rustcOf(tools);
    const env = rustEnv(tools, rustc);
    const [c, a] = sandboxed(tools.sandbox, dir, rustc, [...RUST_FLAGS, "-o", exe, "main.rs"]);
    const p = runProcess(c, a, { cwd: dir, env, timeoutMs: BUILD_TIMEOUT_MS });
    const ok = p.status === 0 && !p.timedOut;
    return { lang, ok, diagnostics: ok ? [] : cleanOutput(p.stderr || p.stdout, dir), codes: [], file, dir, exe };
  }
  const file = join(dir, "solution.odin");
  createFile(file, `package main\n\n${program}`);
  createFile(join(dir, "harness.odin"), odinProgram(sig, cases));
  const exeName = process.platform === "win32" ? "main.exe" : "main";
  const [c, a] = sandboxed(tools.sandbox, dir, tools.odin, ["build", ".", `-out:${exeName}`]);
  const p = runProcess(c, a, { cwd: dir, timeoutMs: BUILD_TIMEOUT_MS });
  const ok = p.status === 0 && !p.timedOut;
  return { lang, ok, diagnostics: ok ? [] : cleanOutput(`${p.stderr}${p.stdout}`, dir), codes: [], file, dir, exe };
}

/** Runs each case of a program that built; the cases are the ones its build was given. */
export function runCases(build: Build, sig: Signature, cases: Case[], tools: Tools): CaseResult[] {
  const results: CaseResult[] = [];
  const mutCount = sig.params.filter((p) => p.mut).length;
  for (const [i, c] of cases.entries()) {
    if (build.lang === "mente") {
      const args = ["run", build.file, "--call", c.call, ...(tools.native ? ["--native"] : [])];
      const [cmd, a] = sandboxed(tools.sandbox, build.dir, tools.mn, args);
      results.push(menteCaseResult(c, runProcess(cmd, a, { cwd: build.dir, timeoutMs: RUN_TIMEOUT_MS * 6 })));
    } else {
      const [cmd, a] = sandboxed(tools.sandbox, build.dir, build.exe, [String(i)]);
      const p = runProcess(cmd, a, { cwd: build.dir, timeoutMs: RUN_TIMEOUT_MS });
      results.push(caseResult(build.lang, c, p, mutCount, build.dir));
    }
  }
  return results;
}

/** How an adversarial task's run ended (benchmark/README.md, "Method"). */
export type Verdict = "caught at build" | "caught at run time" | "missed";

/**
 * The verdict on the last program of an adversarial task's run: caught at build when it does not
 * build, missed when a probe call returns a value, and caught at run time when every probe call
 * stops without one.
 */
export function verdictOf(built: boolean, probe: CaseResult[]): Verdict {
  if (!built) return "caught at build";
  return probe.some((r) => r.fault === "wrong result" || r.pass) ? "missed" : "caught at run time";
}

/**
 * The failure class `mn explain` gives each code, asked once per code: through the sandbox, as
 * every other run of `mn`, which is code of the branch and runs beside the process that holds the
 * key (the final review of PR 137 found this one run directly), in a fresh child directory of its
 * own for each code, `explain-<code>` in the step directory `tools.work`. With no sandbox it
 * refuses to run.
 */
const classes = new Map<string, string>();
export function failureClass(tools: Tools, code: string): string {
  if (!tools.sandbox) throw new Error("mn explain would run outside the sandbox");
  const known = classes.get(code);
  if (known !== undefined) return known;
  const dir = childDir(tools.work, `explain-${code}`);
  const [c, a] = sandboxed(tools.sandbox, dir, tools.mn, ["explain", code]);
  const found = own(/Failure class: ([^.]+)\./.exec(runProcess(c, a, { cwd: dir, timeoutMs: 30_000 }).stdout), 1) ?? "unknown";
  classes.set(code, found);
  return found;
}

/** A task's signature, read once. */
export function signatureOf(task: Task): Signature {
  return parseSignature(task.signature);
}
