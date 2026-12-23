// Which programs a gate starts, where each is found, and the environment each gets: the pure half
// of lib/programs.mjs, which starts them, so that the policy's runtime tests it (mutation.test.mjs)
// and policy/starters.mjs reads PROGRAMS without importing a module that starts a process (the
// design review of 274's redesign, F6).

import path from "node:path";
import { gitEnv } from "./git-isolation.mjs";

/// Every program a gate module starts, by lib/programs.mjs alone.
export const PROGRAMS = Object.freeze(["git", "cargo"]);

const known = (program) => {
  if (typeof program !== "string" || !PROGRAMS.includes(program)) throw new Error(`no program a gate starts: ${JSON.stringify(program)}`);
  return program;
};

/// The absolute path of `name` in the first directory of `pathValue` that holds it, read as
/// `platform` reads PATH: never the working directory, and never a directory written relative to
/// it, the empty entry and `.` included, which a bare name's search would try (on Windows libuv
/// tries the working directory first; the verification of cdeee7d5, N3). On Windows only an entry
/// that starts with a drive letter and a separator stands, so neither `\tools`, rooted on the
/// current drive, nor `C:tools`, relative to that drive's directory; and only `<name>.exe` is
/// tried, never a `.com`, a `.cmd` or a `.bat`, which runs through a shell. On POSIX only a regular
/// file with an execute bit, as execvp would take. `statOf(file)` gives a file's stat, or
/// undefined.
export function locate(name, pathValue, platform, statOf) {
  known(name);
  const windows = platform === "win32";
  const flavour = windows ? path.win32 : path.posix;
  const dirs = typeof pathValue === "string" ? pathValue.split(flavour.delimiter) : [];
  for (const dir of dirs) {
    if (windows ? !/^[A-Za-z]:[\\/]/.test(dir) : !flavour.isAbsolute(dir)) continue;
    const file = flavour.join(dir, windows ? `${name}.exe` : name);
    const stat = statOf(file);
    if (stat !== undefined && stat.isFile() && (windows || (stat.mode & 0o111) !== 0)) return file;
  }
  throw new Error(`no ${name} in an absolute directory of PATH`);
}

/// The environment `program` runs with, from `env`, the process's: git's isolated (gitEnv); cargo's
/// the process's own, which the job sets (the gate shell builds it from an empty one).
export function envFor(program, env) {
  if (known(program) === "git") return gitEnv({ ...env });
  if (program === "cargo") return { ...env };
  throw new Error(`no environment for ${program}`);
}

/// git's environment for a read outside any repository, run in `dir`, a directory made empty for
/// it: git looks for no repository above it, and asks no terminal for a credential (the design
/// review of 274's redesign, F2).
export const gitEnvOutside = (env, dir) => ({ ...envFor("git", env), GIT_CEILING_DIRECTORIES: path.dirname(dir), GIT_TERMINAL_PROMPT: "0" });

/// What cargo reports of the workspace, with every feature on, so that no optional dependency is
/// left out, and with the lock as it stands. cargo reads the manifests and fetches the crates the
/// lock names; it compiles nothing and runs no build script.
export const CARGO_METADATA = Object.freeze(["metadata", "--format-version", "1", "--locked", "--all-features"]);
