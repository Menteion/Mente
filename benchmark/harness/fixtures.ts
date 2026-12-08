// Checks the harness end to end in Mente, Rust and Odin (benchmark/README.md, "The harness"): each
// fixture under fixtures/<language>/ is a solution of a public M1 task, built through the harness
// as an agent's program would be. A solve task's fixture must build and pass every example and
// hidden test. An adversarial task's fixture starts with a line `// expect: <verdict>`, and its
// probe must end with that verdict. Every public M1 solve task needs a fixture in each language.
// The Mente fixtures are programs the preliminary runs' agents wrote and the hidden tests passed.
// With `--check document`, it checks instead each `odin` block of the control document,
// benchmark/control/odin.md, with `odin check`, as the document says its blocks are; `--check all`
// does both.
//
//   node benchmark/harness/fixtures.ts [--check fixtures|document|all] [--languages mente,rust,odin]
//     [--mn mn] [--rustc rustc] [--rust-toolchain <toolchain>] [--odin odin]
//     [--sandbox benchmark/harness/sandbox.sh] [--out fixtures-out]
//
// In CI it is given --sandbox, so the fixtures and the document blocks build and run under the same
// sandbox as the measured run (benchmark/harness/sandbox.sh), and --out lies outside the workspace,
// which the sandbox hides.
//
// It runs in the workflow "Harness", which installs the toolchains toolchains.json pins; the Rust
// toolchain defaults to that pin, and `--rust-toolchain ""` takes `rustc` as it is.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildProgram,
  checkUnderRuns,
  childEnv,
  cleanOutput,
  outputOf,
  readSandboxRoots,
  runCases,
  runProcess,
  rustcInSysroot,
  sandboxed,
  verdictOf,
  type Tools,
} from "./build.ts";
import { parseSignature, type Lang } from "./languages.ts";
import { parseCase, parseTask, type Case } from "./tasks.ts";
import { adoptRoot, childDir, createFile, existsStep, listStep, readStep, removeTree, stepDir } from "./step-fs.ts";

const here = dirname(fileURLToPath(import.meta.url));
const EXTENSIONS: Record<string, string> = { mente: "mn", rust: "rs", odin: "odin" };

/** The `odin` code blocks of a Markdown document. */
function odinBlocks(markdown: string): string[] {
  return [...markdown.replace(/\r\n/g, "\n").matchAll(/^```odin\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
}

/** The arguments after the script's path: the one read of the command line (the workflow policy holds it). */
const ARGS = process.argv.slice(2);

function option(name: string, fallback: string): string {
  const at = ARGS.indexOf(`--${name}`);
  return at >= 0 && at + 1 < ARGS.length ? ARGS[at + 1] : fallback;
}

/** The options fixtures.ts takes, each `--<name> <value>`. */
const OPTIONS = ["languages", "out", "check", "mn", "rustc", "rust-toolchain", "odin", "sandbox"];

async function main(): Promise<void> {
  for (let at = 0; at < ARGS.length; at += 2) {
    const name = ARGS[at];
    if (!(name.startsWith("--") && OPTIONS.includes(name.slice(2)) && at + 1 < ARGS.length)) throw new Error(`usage: node benchmark/harness/fixtures.ts [--<name> <value>]..., each name one of ${OPTIONS.join(", ")}; not ${name}`);
  }
  const pins = JSON.parse(readStep(join(here, "toolchains.json")));
  const languages = option("languages", "rust,odin").split(",").map((l) => l.trim()) as Lang[];
  const out = option("out", "fixtures-out");
  const check = option("check", "fixtures");
  if (!["fixtures", "document", "all"].includes(check)) throw new Error("--check takes fixtures, document or all");
  const fixtures = check !== "document";
  const document = check !== "fixtures";
  const tools: Tools = {
    mn: option("mn", ""),
    native: false,
    rustc: option("rustc", "rustc"),
    rustToolchain: option("rust-toolchain", pins.rust.toolchain),
    odin: option("odin", "odin"),
    sandbox: option("sandbox", ""),
    // The output directory, under the sandbox's runs root, covered all but each fixture's own
    // directory, as in the measured run.
    out: resolve(out),
    work: "",
  };
  for (const lang of languages) {
    if (!(lang in EXTENSIONS)) throw new Error(`no fixtures for ${lang}`);
  }
  if (tools.sandbox) checkUnderRuns(out, readSandboxRoots());
  // Every child runs in a fresh child directory of the step directory `work` under the adopted
  // root (benchmark/harness/step-fs.ts), each removed after its last child, and `work` at the end.
  const work = stepDir(adoptRoot(out), "work");
  tools.work = work;
  if (fixtures && languages.includes("mente") && !tools.mn) throw new Error("the Mente fixtures need --mn");
  if (fixtures && languages.includes("rust")) {
    const probeDir = childDir(work, "version-rustc");
    tools.rustc = await rustcInSysroot(tools.rustc, tools.rustToolchain, probeDir);
    const env = childEnv(tools.rustToolchain ? { RUSTUP_TOOLCHAIN: tools.rustToolchain } : {});
    console.log(`${outputOf("rustc --version", await runProcess(tools.rustc, ["--version"], { cwd: probeDir, env, timeoutMs: 60_000 }))} at ${tools.rustc}`);
  }
  if (document || languages.includes("odin")) {
    console.log(outputOf("odin version", await runProcess(tools.odin, ["version"], { cwd: childDir(work, "version-odin"), timeoutMs: 60_000 })));
  }
  const tasks = listStep(join(here, "..", "tasks"))
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parseTask(readStep(join(here, "..", "tasks", f))))
    .filter((t) => fixtures && t.milestone === "M1" && t.set === "public");
  const failures: string[] = [];
  let checked = 0;
  for (const lang of languages) {
    for (const task of tasks) {
      const path = join(here, "fixtures", lang, `${task.id}.${EXTENSIONS[lang]}`);
      if (!existsStep(path)) {
        if (task.kind === "solve") failures.push(`${lang} ${task.id}: no fixture at ${path}`);
        continue;
      }
      const program = readStep(path).replace(/\r\n/g, "\n");
      const sig = parseSignature(task.signature);
      const dir = childDir(work, `${lang}-${task.id}`);
      checked++;
      if (task.kind === "adversarial") {
        const expected = /^\/\/ expect: (.+)$/m.exec(program)?.[1]?.trim();
        if (!expected) {
          failures.push(`${lang} ${task.id}: an adversarial fixture starts with // expect: <verdict>`);
          continue;
        }
        const probe: Case[] = task.probe.map((call) => ({ call, expected: "", value: true, leaves: false }));
        const build = await buildProgram(lang, dir, program, sig, probe, tools);
        const results = build.ok ? await runCases(build, sig, probe, tools) : [];
        removeTree(build.dir);
        const verdict = verdictOf(build.ok, results);
        const detail = build.ok ? results.map((r) => `${r.call}: ${r.got}`).join("; ") : build.diagnostics.join("\n");
        if (verdict !== expected) failures.push(`${lang} ${task.id}: ${verdict}, expected ${expected}\n${detail}`);
        console.log(`${lang} ${task.id}: ${verdict} (${detail})`);
        continue;
      }
      const cases = [...task.examples, ...task.hidden].map(parseCase).filter((c): c is Case => c !== null);
      const build = await buildProgram(lang, dir, program, sig, cases, tools);
      if (!build.ok) {
        failures.push(`${lang} ${task.id}: does not build\n${build.diagnostics.join("\n")}`);
        removeTree(build.dir);
        continue;
      }
      const results = await runCases(build, sig, cases, tools);
      removeTree(build.dir);
      const failed = results.filter((r) => !r.pass);
      for (const r of failed) failures.push(`${lang} ${task.id}: ${r.call} should give ${r.expected}, gave ${r.got}`);
      console.log(`${lang} ${task.id}: ${results.length - failed.length} of ${results.length} cases pass`);
    }
  }
  if (document) {
    const doc = join(here, "..", "control", "odin.md");
    const blocks = odinBlocks(readStep(doc));
    if (blocks.length === 0) failures.push(`${doc} has no odin block to check`);
    for (const [i, block] of blocks.entries()) {
      const dir = childDir(work, `odin-document-${i + 1}`);
      createFile(join(dir, "block.odin"), block);
      const [c, a] = sandboxed(tools.sandbox, dir, tools.odin, ["check", ".", "-no-entry-point"]);
      const p = await runProcess(c, a, { cwd: dir, env: childEnv(), timeoutMs: 120_000 });
      // The block goes into the log beside the compiler's message, so that its author can fix it.
      if (p.status !== 0) failures.push(`odin document block ${i + 1}: odin check rejects it\n${block}\n${cleanOutput(p.stderr + p.stdout, dir).join("\n")}`);
      removeTree(dir);
      console.log(`odin document block ${i + 1}: ${p.status === 0 ? "checks" : "rejected"}`);
      checked++;
    }
  }
  removeTree(work);
  if (failures.length > 0) {
    console.error(`\n${failures.length} failures:\n${failures.join("\n")}`);
    process.exit(1);
  }
  const what = fixtures && document ? "fixtures and document blocks" : fixtures ? "fixtures" : "document blocks";
  console.log(`\n${checked} ${what} give what they should`);
}

await main();
