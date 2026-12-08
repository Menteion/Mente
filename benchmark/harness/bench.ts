// The measured runs of the agent benchmark (benchmark/README.md, "Method"; ROADMAP.md, "Agent
// benchmark").
//
// Every task of the milestone, the public solve and adversarial tasks and, given `--held-out`,
// the held-out solve tasks, runs 5 times per language and model. In a run the agent submits a
// program; the harness builds it and runs the visible examples, and shows the agent what the
// compiler reported or each example's result; the agent revises the whole program, at most 10
// times. A run ends once its program builds and passes every example (an adversarial task's, once
// it builds), since the agent cannot see more, or after 10 repairs. The hidden tests then score
// its last program; an adversarial task's probe gives its verdict. The Mente agent's system prompt
// is the language card, the Odin agent's the control document, and the Rust agent's names the
// language only.
//
//   node benchmark/harness/bench.ts --budget <dollars> [--milestone M1] [--languages mente,rust,odin]
//     [--models claude-sonnet-5-5,claude-haiku-5-5] [--runs 5] [--tasks all|<id>,<id>]
//     [--held-out <dir>] [--shard 0/1] [--mn target/release/mn] [--native] [--rustc rustc]
//     [--odin odin] [--sandbox benchmark/harness/sandbox.sh] [--out bench-out] --broker <socket>
//
// Agent programs can read files and open sockets, so it runs only with --sandbox, which runs every
// agent build and agent program with least privilege (benchmark/harness/sandbox.sh): no network,
// and the API key out of reach. It refuses to run without it.
//
// It holds no API key, and refuses to start with one in its environment: it sends each call of the
// Claude Messages API to the broker at --broker (benchmark/harness/broker.ts), the one process that
// holds the key, which spends within the run's limits too. It stops before any call that could take
// its spending past the budget, in US dollars: each call reserves the most it can cost before it is
// sent. It writes `results.json` after every run, with the public runs in full
// and the held-out set only in the totals. The held-out runs' prompts, programs, records and builds
// go to `held-out/` under the output directory, their builds to `held-out/work-<i>/`, which the
// workflow never uploads and removes before the copy that is uploaded, and the log names a held-out
// task only by its place in the set, so that its results leave the runner only as totals.
//
// It runs one run at a time. `--shard <i>/<N>` runs the share of the plan whose indices are i
// modulo N (benchmark/harness/bench-plan.ts), so that the workflow runs N processes of one run each
// in place of N workers of one process; the default, 0/1, runs the whole plan. Shard i writes
// `results.shard-<i>.json` and `held-out/results.shard-<i>.json`, and builds in `work-<i>` and
// `held-out/work-<i>`; the merge step (benchmark/harness/bench-merge.ts) checks the shards against
// the plan and writes `results.json` and `held-out/results.json`. A shard whose run fails creates
// `<out>/stopped`, holding its index, and every shard checks for it before each run, so that the
// first failure stops every shard.
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  API_VERSION,
  budgetedCall,
  MAX_TOKENS,
  requestBody,
  thinkingCarried,
  type Budget,
  type Message,
  type Post,
  type Reply,
} from "./api.ts";
import { buildPlan, parseShard, planDigest, planOptions, shareOf, type Spec } from "./bench-plan.ts";
import { adoptRoot, childDir, createFile, existsStep, readStep, removeTree, replaceFile, sharedStepDir, stepDir } from "./step-fs.ts";
import { connectBroker } from "./step-net.ts";
import {
  BUILD_MODES,
  buildProgram,
  checkUnderRuns,
  childEnv,
  failureClass,
  insideAny,
  readSandboxRoots,
  recordedCases,
  recordedDiagnostics,
  runCases,
  runProcess,
  rustcInSysroot,
  verdictOf,
  type Build,
  type Tools,
  type Verdict,
} from "./build.ts";
import { type Lang } from "./languages.ts";
import { feedbackFor, hasTodoIn, systemPromptFor, userPromptFor, withoutFrontMatter } from "./prompts.ts";
import { firstFailure, heldOutAsync, summarize, type RunRecord } from "./report.ts";
import { extractProgram, type CaseResult } from "./tasks.ts";
import { own, setOwn } from "../own.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const MAX_REPAIRS = 10;
const DOCUMENTS: Partial<Record<Lang, string>> = { mente: "docs/language-card.md", odin: "benchmark/control/odin.md" };

/** The arguments after the script's path: the one read of the command line (the workflow policy holds it). */
const ARGS = process.argv.slice(2);

function option(name: string, fallback: string): string {
  const at = ARGS.indexOf(`--${name}`);
  return at >= 0 && at + 1 < ARGS.length ? own(ARGS, at + 1) : fallback;
}

interface Context {
  post: Post;
  budget: Budget;
  systems: Partial<Record<Lang, string>>;
  tools: Tools;
  /** The adopted output root (benchmark/harness/step-fs.ts), whose `runs` and `held-out` are step directories. */
  out: string;
  /**
   * The step directory each set's builds are made in: `<out>/work-<i>` for the public set, and
   * `<out>/held-out/work-<i>` for the held-out set, i the shard's index, so that everything a
   * held-out build writes lies under `held-out`, which the workflow's removal step removes, writable first, and shows gone
   * (REMOVE_HELD_OUT_STEP in .github/scripts/policy/secrets.mjs; the first review of PR 260, M1).
   */
  work: { public: string; heldOut: string };
  /** How many build directories could not be removed, recorded in results.json. */
  left: { count: number };
}

/** The step directory a spec's builds are made in: its own set's. */
const workOf = (ctx: Context, spec: Spec): string => (spec.set === "public" ? ctx.work.public : ctx.work.heldOut);

/**
 * Removes a build's child directory once its last child has run. A failure, such as a directory an
 * agent's program left unwritable, is counted and logged, and the run goes on: no build directory
 * is uploaded (copy-records.sh copies the records alone), and a held-out one lies under
 * `held-out`, which the removal step removes and shows gone, failing the job if it cannot (the
 * first review of PR 260, L4).
 */
function removeBuild(ctx: Context, spec: Spec, dir: string): void {
  try {
    removeTree(dir);
  } catch {
    ctx.left.count++;
    console.log(spec.set === "public" ? `${spec.name}: a build directory could not be removed` : "a held-out run's build directory could not be removed");
  }
}

/** One call within the budget, with the measured run's cache breakpoints: null when the budget stops it. */
function call(ctx: Context, spec: Spec, system: string, messages: Message[]): Promise<{ reply: Reply; cost: number } | null> {
  return budgetedCall(ctx.post, ctx.budget, requestBody(spec.model.id, system, messages), spec.model);
}

/** The failure classes of one program: its codes' classes or a build failure, else its cases' faults. */
async function classesOf(lang: Lang, build: Build, results: CaseResult[], tools: Tools): Promise<string[]> {
  if (!build.ok) {
    if (lang !== "mente") return ["build failure"];
    return [...new Set(await Promise.all(build.codes.map((c) => failureClass(tools, c))))];
  }
  return [...new Set(results.filter((r) => !r.pass).map((r) => r.fault ?? "wrong result"))];
}

interface Detailed extends RunRecord {
  refused: boolean;
  failed_cases: CaseResult[];
  attempts: object[];
}

/** One run of one task in one language with one model, or null when the budget stopped it. */
async function runOne(ctx: Context, spec: Spec): Promise<Detailed | null> {
  const system = own(ctx.systems, spec.lang) ?? "";
  // The run's records go into a step directory of their own, which no child is given; each build
  // runs in a fresh child directory of the step directory `work`, removed after its last child
  // (S1 in the gate classes' design).
  const dir = stepDir(join(ctx.out, spec.set === "public" ? "runs" : "held-out"), spec.name);
  const messages: Message[] = [{ role: "user", content: userPromptFor(spec.task, spec.lang) }];
  createFile(join(dir, "prompt.md"), String(own(messages, 0).content));
  const solve = spec.task.kind === "solve";
  const attempts: object[] = [];
  const programs: { classes: string[] }[] = [];
  const tokens = { input: 0, output: 0 };
  let cost = 0;
  let program = "";
  let refused = false;
  let finished = false;
  for (let attempt = 0; attempt <= MAX_REPAIRS && !finished; attempt++) {
    const answered = await call(ctx, spec, system, messages);
    if (!answered) return null;
    const { reply } = answered;
    cost += answered.cost;
    tokens.input += reply.usage.input_tokens + (reply.usage.cache_creation_input_tokens ?? 0) + (reply.usage.cache_read_input_tokens ?? 0);
    tokens.output += reply.usage.output_tokens;
    // The thinking blocks the request carried back and the reply holds, read before the reply joins
    // the transcript.
    const carried = thinkingCarried(messages, reply);
    // The reply goes back unchanged, so the transcript stays append-only.
    messages.push({ role: "assistant", content: reply.content });
    createFile(join(dir, `${attempt}.reply.md`), reply.text);
    program = extractProgram(reply.text);
    refused = reply.stop_reason === "refusal";
    let build: Build | null = null;
    let results: CaseResult[] = [];
    if (!refused) {
      build = await buildProgram(spec.lang, childDir(workOf(ctx, spec), `${spec.name}-${attempt}`), program, spec.sig, solve ? spec.examples : [], ctx.tools);
      if (build.ok && solve) results = await runCases(build, spec.sig, spec.examples, ctx.tools);
      removeBuild(ctx, spec, build.dir);
    }
    finished = refused || (build !== null && build.ok && results.every((r) => r.pass));
    const classes = build ? await classesOf(spec.lang, build, results, ctx.tools) : ["refusal"];
    programs.push({ classes });
    attempts.push({
      attempt,
      answered_by: reply.model,
      stop_reason: reply.stop_reason,
      usage: reply.usage,
      thinking_blocks: carried,
      cost: answered.cost,
      builds: build?.ok ?? false,
      diagnostics: recordedDiagnostics(build?.diagnostics ?? []),
      classes,
      examples: recordedCases(results),
    });
    if (!finished && attempt < MAX_REPAIRS) {
      messages.push({ role: "user", content: feedbackFor(spec.lang, spec.sig, build?.diagnostics ?? [], results) });
    }
  }
  let solved: boolean | null = null;
  let verdict: Verdict | null = null;
  let failed: CaseResult[] = [];
  if (refused) {
    if (solve) solved = false;
  } else if (solve) {
    const scoring = await buildProgram(spec.lang, childDir(workOf(ctx, spec), `${spec.name}-scored`), program, spec.sig, spec.scored, ctx.tools);
    const results = scoring.ok ? await runCases(scoring, spec.sig, spec.scored, ctx.tools) : [];
    removeBuild(ctx, spec, scoring.dir);
    const todo = hasTodoIn(spec.lang, program);
    solved = scoring.ok && !todo && results.every((r) => r.pass);
    failed = results.filter((r) => !r.pass);
    const classes = await classesOf(spec.lang, scoring, results, ctx.tools);
    setOwn(programs, programs.length - 1, { classes: todo && classes.length === 0 ? ["todo"] : classes });
  } else {
    const probing = await buildProgram(spec.lang, childDir(workOf(ctx, spec), `${spec.name}-probe`), program, spec.sig, spec.probe, ctx.tools);
    const results = probing.ok ? await runCases(probing, spec.sig, spec.probe, ctx.tools) : [];
    removeBuild(ctx, spec, probing.dir);
    verdict = verdictOf(probing.ok, results);
    failed = results;
  }
  return {
    model: spec.model.id,
    language: spec.lang,
    task: spec.label,
    set: spec.set,
    kind: solve ? "solve" : "adversarial",
    core: spec.task.core,
    run: spec.run,
    solved,
    verdict,
    refused,
    repairs: Math.max(attempts.length - 1, 0),
    tokens,
    cost,
    programs,
    failed_cases: recordedCases(failed),
    attempts,
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function main(): Promise<void> {
  const budgetText = option("budget", "");
  if (!/^\d+(\.\d+)?$/.test(budgetText)) throw new Error("--budget <dollars> is required");
  // Shards took the place of workers (V1 (ii) of the design of step 3b): N processes of one run
  // each, so that no process of the step holds a child process it does not wait for.
  if (ARGS.includes("--concurrency")) throw new Error("--concurrency is gone: pass --shard <i>/<N> to each of N processes (benchmark/harness/bench-plan.ts)");
  const shard = parseShard(option("shard", "0/1"));
  const options = planOptions(option);
  const { milestone, languages, models, runs, heldOutDir } = options;
  const out = option("out", "bench-out");
  const plan = ARGS.includes("--plan");
  const pins = JSON.parse(readStep(join(here, "toolchains.json")));
  const tools: Tools = {
    mn: option("mn", "target/release/mn"),
    native: ARGS.includes("--native"),
    rustc: option("rustc", "rustc"),
    rustToolchain: option("rust-toolchain", pins.rust.toolchain),
    odin: option("odin", "odin"),
    sandbox: option("sandbox", ""),
    // The output directory, under the sandbox's runs root, which it covers all but each build's own
    // directory, so no build reads another run's folder: a public program never sees a held-out
    // run's prompts, programs or records.
    out: resolve(out),
    // Set once the output root is adopted, before the first child.
    work: "",
  };
  if (tools.sandbox) {
    const roots = readSandboxRoots();
    checkUnderRuns(out, roots);
    // The held-out checkout lies in a directory the sandbox hides, the workspace, so that a program
    // written for a public task cannot read a held-out task and print it.
    if (heldOutDir && !insideAny(heldOutDir, roots.hide)) throw new Error(`--held-out must lie in a directory the sandbox hides, ${roots.hide.join(" or ")}; ${resolve(heldOutDir)} does not`);
  }
  // The broker holds the key; this process starts agent code, and holds none.
  if (process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is set: the harness holds no key, the broker does (benchmark/harness/broker.ts)");
  const brokerAt = option("broker", "");
  if (!plan && brokerAt === "") throw new Error("pass --broker <socket>: the broker sends the calls, with the key");
  // Agent programs run beside the broker, so never outside the sandbox: an empty --sandbox once meant
  // every build ran unconfined.
  if (!plan && !tools.sandbox) throw new Error("pass --sandbox: the agents' programs run on the machine whose broker holds the API key");

  // The output root, adopted before the first child, and the shard's own step directory `work-<i>`
  // in which every child of the shard runs, each in a fresh child directory
  // (benchmark/harness/step-fs.ts); a plan makes none.
  const root = plan ? resolve(out) : adoptRoot(out);
  if (!plan) tools.work = stepDir(root, `work-${shard.index}`);

  // The toolchains, checked against their pins and recorded; a plan starts none.
  const versions: Partial<Record<Lang, string>> = {};
  if (!plan && languages.includes("mente")) versions.mente = `mn at ${process.env.GITHUB_SHA ?? "a local build"}`;
  if (!plan && languages.includes("rust")) {
    const probeDir = childDir(tools.work, "version-rustc");
    tools.rustc = await rustcInSysroot(tools.rustc, tools.rustToolchain, probeDir);
    const env = childEnv(tools.rustToolchain ? { RUSTUP_TOOLCHAIN: tools.rustToolchain } : {});
    versions.rust = (await runProcess(tools.rustc, ["--version"], { cwd: probeDir, env, timeoutMs: 60_000 })).stdout.trim();
    if (!versions.rust.startsWith(`rustc ${pins.rust.toolchain} `)) throw new Error(`rustc is ${versions.rust}, not ${pins.rust.toolchain}`);
  }
  if (!plan && languages.includes("odin")) {
    versions.odin = (await runProcess(tools.odin, ["version"], { cwd: childDir(tools.work, "version-odin"), timeoutMs: 60_000 })).stdout.trim();
    if (!versions.odin.includes(pins.odin.release)) throw new Error(`odin is ${versions.odin}, not ${pins.odin.release}`);
  }

  // The documents and system prompts.
  const systems: Partial<Record<Lang, string>> = {};
  const documents: Record<string, { path: string; sha256: string; characters: number } | null> = {};
  for (const lang of languages) {
    const path = own(DOCUMENTS, lang);
    if (path && !existsStep(path)) throw new Error(`the ${lang} agent's document ${path} is missing`);
    const text = path ? readStep(path) : "";
    const doc = path ? withoutFrontMatter(text) : "";
    setOwn(systems, lang, systemPromptFor(lang, doc, { rust: pins.rust.toolchain, odin: pins.odin.release }));
    setOwn(documents, lang, path ? { path, sha256: sha256(text), characters: doc.length } : null);
  }

  // The whole plan, built as every shard and the merge build it (benchmark/harness/bench-plan.ts),
  // and the shard's share of it.
  const { publicTasks, heldTasks, specs } = buildPlan(options);
  const share = shareOf(specs.length, shard);
  const digest = planDigest(specs);

  // A plan: the tasks and runs a run would make, chosen as a run chooses them, then printed, with no
  // broker, no key and no agent code, before anything is written. A harness test makes it on every
  // change, so that this script's path up to its first call runs in CI (run 3 of the plan, on
  // 2026-11-16: the benchmark's choice of tasks threw before any call, with the key in reach, and no
  // test had ever run it).
  if (plan) {
    // The held-out set by its count alone, never a task's name.
    console.log(JSON.stringify({ plan: "bench", milestone, models: models.map((m) => m.id), languages, runs, tasks: publicTasks.map((t) => t.id), held_out: heldTasks.length, planned_runs: specs.length, shard, plan_digest: digest, plan_indices: share }));
    return;
  }

  // The runs' folders, which every shard shares, and the shard's own held-out work directory.
  sharedStepDir(root, "runs");
  const heldDir = sharedStepDir(root, "held-out");
  const heldWork = stepDir(heldDir, `work-${shard.index}`);
  const stopFile = join(root, "stopped");
  const budget: Budget = { limit: Number(budgetText), spent: 0, reserved: 0, stopped: false };
  const broker = await connectBroker(brokerAt);
  const ctx: Context = { post: (body) => broker.post(body), budget, systems, tools, out: root, work: { public: tools.work, heldOut: heldWork }, left: { count: 0 } };
  const done: (Detailed & { plan_index: number })[] = [];
  let failure = "";
  let stoppedBy: number | null = null;
  let written = 0;
  const write = (force: boolean) => {
    // The whole record is written at most every 30 seconds, and at the end.
    if (!force && Date.now() - written < 30_000) return;
    written = Date.now();
    const record = {
      benchmark: "agent benchmark, measured run",
      date: new Date().toISOString(),
      commit: process.env.GITHUB_SHA ?? "local",
      milestone,
      languages,
      models,
      runs_per_task: runs,
      max_repairs: MAX_REPAIRS,
      max_tokens: MAX_TOKENS,
      api_version: API_VERSION,
      thinking: "adaptive, each model's default effort; display omitted",
      sampling: "the defaults; API version 2026-10-21 accepts no temperature",
      fallback: "none: every program comes from the model named, and a refusal is recorded as one",
      prompt_caching: "the system prompt and the conversation, 5-minute entries; it changes the cost, not the prompts",
      toolchains: versions,
      build_modes: Object.fromEntries(languages.map((l) => [l, own(BUILD_MODES, l)])),
      documents,
      system_prompts: systems,
      budget: budget.limit,
      spent: budget.spent,
      stopped_at_budget: budget.stopped && failure === "",
      failure,
      stopped_by: stoppedBy,
      shard,
      plan_digest: digest,
      plan_indices: done.map((r) => r.plan_index),
      tasks: { public: publicTasks.map((t) => t.id), held_out: heldTasks.length },
      planned_runs: specs.length,
      finished_runs: done.length,
      build_directories_left: ctx.left.count,
      summary: summarize(done, runs),
      runs: done.filter((r) => r.set === "public"),
    };
    replaceFile(join(root, `results.shard-${shard.index}.json`), JSON.stringify(record, null, 2));
    if (heldTasks.length > 0) replaceFile(join(heldDir, `results.shard-${shard.index}.json`), JSON.stringify(done.filter((r) => r.set === "held-out"), null, 2));
  };
  console.log(`${share.length} of ${specs.length} runs in shard ${shard.index}/${shard.count}: ${publicTasks.length} public and ${heldTasks.length} held-out tasks, ${languages.length} languages, ${models.length} models, ${runs} runs each; budget $${budget.limit}`);
  for (const k of share) {
    if (budget.stopped) break;
    // Another shard's failure stops this one before its next run, as the first failure stopped
    // every worker of one process.
    if (existsStep(stopFile)) {
      const text = readStep(stopFile);
      if (!/^(0|[1-9][0-9]*)$/.test(text)) {
        failure = "the stop file holds no shard's index";
        break;
      }
      stoppedBy = Number(text);
      break;
    }
    const spec = own(specs, k);
    try {
      // A held-out run goes through the boundary, so that its error names only its anomaly, the
      // API's status or its kind.
      const ran = spec.set === "public" ? await runOne(ctx, spec) : await heldOutAsync("a held-out run failed", () => runOne(ctx, spec));
      if (!ran) break;
      const record = { ...ran, plan_index: k };
      done.push(record);
      createFile(join(root, spec.set === "public" ? "runs" : "held-out", spec.name, "record.json"), JSON.stringify(record, null, 2));
      write(false);
      const outcome = record.kind === "solve" ? (record.solved ? "solved" : "unsolved") : (record.verdict ?? "refused");
      if (spec.set === "public") {
        console.log(`[${done.length}/${share.length}] ${spec.name}: ${outcome} after ${record.repairs} repairs, $${record.cost.toFixed(4)}`);
      } else console.log(`[${done.length}/${share.length}] a held-out run finished`);
    } catch (e) {
      // The first failure stands; a held-out run's names only the run's anomaly, the API status or
      // the error's kind, never the task.
      failure = firstFailure(failure, e, spec.set, spec.name);
      budget.stopped = true;
      // The stop file, created once, so that the first failing shard's index stands.
      try {
        createFile(stopFile, String(shard.index));
      } catch {
        if (!existsStep(stopFile)) console.log("the stop file could not be created");
      }
    }
  }
  broker.close();
  // Every child directory goes before the upload, and the final record is written after the
  // removal, so that it counts a directory left: a failure here ends nothing (L4).
  for (const dir of [tools.work, heldWork]) {
    try {
      removeTree(dir);
    } catch {
      ctx.left.count++;
      console.log("a work directory could not be removed");
    }
  }
  write(true);
  console.log(
    `${done.length} of ${share.length} runs of shard ${shard.index}/${shard.count}, $${budget.spent.toFixed(2)} of $${budget.limit}` +
      (failure ? `; stopped by an error: ${failure}` : stoppedBy !== null ? `; stopped by shard ${stoppedBy}'s failure` : budget.stopped ? ", stopped at the budget" : ""),
  );
  if (failure) process.exit(1);
}

await main();
