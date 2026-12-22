// The workflow policy's launcher, the part the run tests share with policy-judge.mjs: it runs each
// test file in a process of its own under the runtime (lib/policy-runtime.mjs) through node:test's
// run(), and reads the verdict from the runner's events, in this process, which no test reaches. A
// test's text on standard output, its exit listeners and its exit code stay in its own process; the
// events it already sent are counted. What stays held by review: a code-owned gate file that
// deliberately writes the runner's serialized frames to its own standard output, or rewrites
// node:test inside its own process, can forge its own file's events.

import { run } from "node:test";
import { spec } from "node:test/reporters";
import fs from "node:fs";
import path from "node:path";
import { BUILTINS, eventProblems, inside, launcherProblems, runtimeConfig, runtimeEnv, runtimeExecArgv } from "./policy-runtime.mjs";

/// Runs `files` (absolute paths) under the runtime and gives the problems that keep the run from
/// showing every expected test passed (`expected`, a Map from each file to its exact count), the
/// text of every failure and of the processes' standard error (`report`), and the events. `admitted`
/// is the list of files the run may load, as absolute paths under `root` (the real path of the
/// repository), and `config` the file the run's configuration is written to (runtimeConfig): those
/// files, the policy's builtins, no spawner. `temp` is the one directory the run may write, in which
/// no admitted file may lie, since the hooks read a file by the path they judged. `quiet` keeps the
/// readable report off this process's standard error.
export async function launch({ root, temp, reads, preload, files, expected, admitted, config, env, platform, quiet = false }) {
  const problems = launcherProblems(process.execArgv, { ...process.env });
  for (const f of admitted) {
    if (!inside(root, f)) problems.push(`${f} is admitted, but lies outside ${root}`);
    if (inside(temp, f)) problems.push(`${f} is admitted, but lies in ${temp}, which the run may write`);
  }
  if (problems.length > 0) return { problems, report: "", events: [] };
  const json = { files: admitted.map((f) => path.relative(root, f).split(path.sep).join("/")), builtins: [...BUILTINS], spawners: [] };
  runtimeConfig(json);
  fs.writeFileSync(config, JSON.stringify(json));
  const stream = run({
    files,
    cwd: root,
    isolation: "process",
    execArgv: runtimeExecArgv({ root, temp, reads, preload }),
    env: runtimeEnv(env, config, temp, platform),
  });
  const events = [];
  let report = "";
  stream.on("data", (e) => {
    events.push(e);
    if (e.type === "test:stderr") report += e.data.message;
    if (e.type === "test:fail") report += `${e.data.name}: ${e.data.details?.error?.message ?? ""} ${e.data.details?.error?.cause?.message ?? ""}\n`;
  });
  if (!quiet) stream.compose(spec).pipe(process.stderr);
  await new Promise((resolve, reject) => {
    stream.on("end", resolve);
    stream.on("error", reject);
  });
  return { problems: eventProblems(events, expected), report, events };
}
