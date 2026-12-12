// The preliminary runs of the M1 tasks (docs/design-review.md, early-core-benchmark and
// benchmark-difficulty).
//
// Agents write the public M1 solve tasks, the core ones or the others, from the language card,
// with repairs: after each
// program the harness runs `mn check` and, when it passes, the task's examples on the reference
// interpreter, and shows the agent what failed. A run ends when the program checks and passes
// every example, or after 10 repairs. The hidden tests then score the last program. It is a
// preliminary run, not a benchmark result, and it never opens the held-out set.
//
//   node benchmark/harness/prelim.ts --sandbox benchmark/harness/sandbox.sh --mn <mn> --out <dir>
//     --broker <socket> [--tasks core|non-core|<id>,<id>] [--runs 5] [--budget 5]
//
// It holds no API key, and refuses to start with one in its environment: the broker at --broker
// (benchmark/harness/broker.ts), the one process that holds the key, sends each call. Every `mn`
// call on an agent's program runs through the sandbox (benchmark/harness/sandbox.sh), with no secret
// in its environment: agent-written code never runs where the key is. The job proves the sandbox with sandbox-check.ts first
// (.github/workflows/prelim.yml). The sandbox hides the repository, so --mn and --out lie outside it.
//
// Each turn sends the conversation so far as it was, the model's earlier replies unchanged, and the run stops
// before a call that could take its spending past the budget, in US dollars.
import { spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  LOCAL_MN,
  REPOSITORY,
  checkUnderRuns,
  childEnv,
  insideAny,
  mnReport,
  namedCommand,
  readSandboxRoots,
  recordedCases,
  recordedDiagnostics,
  sandboxed,
  spawnEnv,
} from "./build.ts";
import {
  extractProgram,
  feedbackPrompt,
  hasTodo,
  outcome,
  parseCase,
  parseTask,
  preliminaryTasks,
  systemPrompt,
  userPrompt,
  type Case,
  type CaseResult,
  type Task,
} from "./tasks.ts";
import { API_VERSION, budgetedCall, KNOWN_MODELS, MAX_TOKENS, thinkingCarried, type Budget, type Message, type Model, type Post } from "./api.ts";
import { adoptRoot, childDir, createFile, listStep, readStep, removeTree, replaceFile, stepDir } from "./step-fs.ts";
import { connectBroker } from "./step-net.ts";
import { own } from "../own.mjs";

const MAX_REPAIRS = 10;

// The models, a mid tier and a weaker one, with their prices from broker-limits.json (api.ts).
const MODELS = [own(KNOWN_MODELS, "claude-sonnet-5-5"), own(KNOWN_MODELS, "claude-haiku-5-5")];

/** The arguments after the script's path: the one read of the command line (the workflow policy holds it). */
const ARGS = process.argv.slice(2);

function option(name: string, fallback: string): string {
  const at = ARGS.indexOf(`--${name}`);
  return at >= 0 && at + 1 < ARGS.length ? own(ARGS, at + 1) : fallback;
}

/** The public tasks of `dir`, in the order of their ids. */
function readTasks(dir: string): Task[] {
  return listStep(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parseTask(readStep(join(dir, f))));
}

interface Reported {
  code: string;
  line: string;
}

/** How a child starts: node's own in a run, a stand-in in plant 13j of the gate classes' design. */
export type Spawn = (cmd: string, args: string[], options: { encoding: "utf8"; cwd: string; env: NodeJS.ProcessEnv; timeout?: number }) => { status: number | null; stdout: string; stderr: string };

/** What starts `mn`: its path, the sandbox every call runs through, and how a child starts. */
export interface Confined {
  mn: string;
  sandbox: string;
  /** A stand-in for node's spawnSync, in a test alone: a run passes none. */
  spawn?: Spawn;
}

/**
 * Runs `mn` on an agent's program: through the benchmark's own sandbox, the one command this
 * process starts beside the key (`namedCommand`), with no secret in its environment. Its working
 * directory is a child directory of the attempt (benchmark/harness/step-fs.ts), which `sandboxed`
 * seals in every call, so that the step writes nothing more where a program `mn` runs may have
 * planted a link (S1, T2); a directory the step did not make so is refused. It copies every input
 * once, at its entry, and checks and uses only the copy (G3 of the gate classes' design).
 */
function mnSync(confined: Confined, workdir: string, args: readonly string[], timeout?: number) {
  const { mn, sandbox, spawn } = confined;
  const dir: unknown = workdir;
  if (typeof dir !== "string" || !isAbsolute(dir)) throw new Error("mn was given no whole directory to start in");
  const argv: unknown[] = Array.from(args);
  if (!argv.every((a): a is string => typeof a === "string")) throw new Error("mn was given an argument that is not a string");
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout))) throw new Error("mn was given a time limit that is not a finite number");
  if (typeof sandbox !== "string" || sandbox === "" || typeof mn !== "string") throw new Error("an agent's program would run outside the sandbox");
  const [cmd, cmdArgs] = sandboxed(sandbox, dir, mn, argv as string[]);
  if (namedCommand(cmd, cmdArgs) !== "sandbox") throw new Error(`${sandbox} is not the benchmark's sandbox, benchmark/harness/sandbox.sh`);
  // The environment spawnEnv builds, in the call itself, as the policy holds (M1 of the first
  // review of PR 261); a time limit of 0 is none.
  if (spawn !== undefined) return spawn(cmd, cmdArgs, { encoding: "utf8", cwd: dir, env: spawnEnv(Object.entries(childEnv())), timeout: timeout ?? 0 });
  return spawnSync(cmd, cmdArgs, { encoding: "utf8", cwd: dir, env: spawnEnv(Object.entries(childEnv())), timeout: timeout ?? 0 });
}

/** What `mn check --json` reports for a module: each diagnostic's code, and its line with its fixes. */
function check(confined: Confined, file: string): Reported[] {
  const run = mnSync(confined, dirname(file), ["check", "--json", file]);
  return mnReport(run, confined.mn, file).map((d) => ({
      code: d.code,
      line:
        `${d.primary.line}:${d.primary.column} ${d.code} ${d.message}` +
        d.fixes.map((f) => ` (fix: ${f.message})`).join(""),
    }),
  );
}

/** Runs each case on the reference interpreter. */
function runCases(confined: Confined, file: string, cases: Case[]): CaseResult[] {
  return cases.map((c) => {
    const run = mnSync(confined, dirname(file), ["run", file, "--call", c.call], 60_000);
    const got = outcome(c, run.status, run.stdout ?? "", run.stderr ?? "");
    return { ...c, got, pass: got === c.expected };
  });
}

/** The failure class `mn explain` gives a code, asked once per code, in the attempt's own directory. */
const classes = new Map<string, string>();
function failureClass(confined: Confined, workdir: string, code: string): string {
  if (!classes.has(code)) {
    const text = mnSync(confined, workdir, ["explain", code]).stdout ?? "";
    classes.set(code, own(/Failure class: ([^.]+)\./.exec(text), 1) ?? "unknown");
  }
  return classes.get(code) ?? "unknown";
}

/** What a preliminary run is given: the step's directories, adopted and made, and what it asks. */
export interface PrelimRun {
  post: Post;
  confined: Confined;
  /** The adopted output root, a step directory: the records go here and nowhere else. */
  out: string;
  /** The step directory `<out>/work`, in which each attempt and each scoring has a fresh child directory. */
  work: string;
  models: Model[];
  tasks: Task[];
  runs: number;
  budget: number;
  which: string;
  system: string;
}

/**
 * The preliminary run's attempts and scoring, and its record, `results.json`. Each attempt's
 * program is written into a fresh child directory of `work`, in which every `mn` call of the
 * attempt runs, removed after its last; the step's own copy and the reply go into `out`, which no
 * child is given. Exported for plant 13j of the gate classes' design, which runs it with a
 * stand-in `post` and a stand-in `mn` that plants links named like the step's next writes.
 * Returns the failure that ended it, or "".
 */
export async function prelimRun(r: PrelimRun): Promise<string> {
  const { confined, out, work } = r;
  /** A fresh child directory of `work` holding the program alone, as `mn` reads it. */
  const fresh = (dir: string, name: string, text: string) => {
    const at = join(childDir(work, dir), `${name}.mn`);
    createFile(at, text);
    return at;
  };
  const record = {
    models: r.models,
    api_version: API_VERSION,
    max_tokens: MAX_TOKENS,
    max_repairs: MAX_REPAIRS,
    thinking: "adaptive, each model's default; display omitted",
    sampling: "the defaults; API version 2026-10-21 accepts no temperature",
    commit: process.env.GITHUB_SHA ?? "local",
    budget: r.budget,
    tasks: r.which,
    system_prompt: r.system,
    runs: [] as object[],
    build_directories_left: 0,
    spent: 0,
    stopped_early: false,
    failure: "",
  };
  const spending: Budget = { limit: r.budget, spent: 0, reserved: 0, stopped: false };
  /**
   * Removes an attempt's child directory once its last `mn` call is behind it. A failure, such as
   * a directory a program left unwritable, is counted and logged, and the run goes on: the
   * workflow uploads the records alone (copy-records.sh), never `work` (the first review of PR 260,
   * L4).
   */
  const leave = (dir: string) => {
    try {
      removeTree(dir);
    } catch {
      record.build_directories_left++;
      console.log(`${basename(dir)}: its directory could not be removed`);
    }
  };
  let failure = "";
  try {
    outer: for (const model of r.models) {
      for (const task of r.tasks) {
        const examples = task.examples.map(parseCase).filter((c): c is Case => c !== null);
        const hidden = task.hidden.map(parseCase).filter((c): c is Case => c !== null);
        for (let run = 1; run <= r.runs; run++) {
          const messages: Message[] = [{ role: "user", content: userPrompt(task) }];
          const attempts: object[] = [];
          let spent = 0;
          let program = "";
          let source = "";
          let last = "";
          let finished = false;
          for (let attempt = 0; attempt <= MAX_REPAIRS && !finished; attempt++) {
            const answered = await budgetedCall(r.post, spending, { model: model.id, max_tokens: MAX_TOKENS, system: r.system, messages }, model);
            if (!answered) {
              record.stopped_early = true;
              break outer;
            }
            const { reply, cost } = answered;
            record.spent = spending.spent;
            spent += cost;
            // The thinking blocks the request carried back and the reply holds, read before the reply
            // joins the transcript.
            const carried = thinkingCarried(messages, reply);
            // The reply goes back unchanged, so the transcript stays append-only.
            messages.push({ role: "assistant", content: reply.content });
            const name = `${model.id}-${task.id}-${run}-${attempt}`;
            program = extractProgram(reply.text);
            source = `module prelim\n\n${program}`;
            last = name;
            createFile(join(out, `${name}.mn`), source);
            const file = fresh(name, name, source);
            createFile(join(out, `${name}.reply.md`), reply.text);
            const refused = reply.stop_reason === "refusal";
            const reported = refused ? [] : check(confined, file);
            const results = refused || reported.length > 0 ? [] : runCases(confined, file, examples);
            finished = refused || (reported.length === 0 && results.every((x) => x.pass));
            const named = reported.map((d) => failureClass(confined, dirname(file), d.code));
            // The attempt's last `mn` call is behind it.
            leave(dirname(file));
            attempts.push({
              attempt,
              answered_by: reply.model,
              stop_reason: reply.stop_reason,
              usage: reply.usage,
              thinking_blocks: carried,
              cost,
              file: `${name}.mn`,
              diagnostics: recordedDiagnostics(reported.map((d) => d.line)),
              classes: named,
              examples: recordedCases(results),
            });
            if (!finished && attempt < MAX_REPAIRS) {
              messages.push({
                role: "user",
                content: feedbackPrompt(
                  reported.map((d) => d.line),
                  results,
                ),
              });
            }
          }
          // Scored afresh from the program the step kept, in a child directory of its own, never
          // from a file an attempt's runs could have changed.
          const final = last === "" ? "" : fresh(`${last}-scored`, last, source);
          const builds = final !== "" && check(confined, final).length === 0;
          const scored = builds ? runCases(confined, final, [...examples, ...hidden]) : [];
          if (final !== "") leave(dirname(final));
          const solved = builds && !hasTodo(program) && scored.every((x) => x.pass);
          record.runs.push({
            model: model.id,
            task: task.id,
            run,
            solved,
            repairs: Math.max(attempts.length - 1, 0),
            builds,
            failed_cases: recordedCases(scored.filter((x) => !x.pass)),
            cost: spent,
            attempts,
          });
          console.log(
            `${model.id} ${task.id}-${run}: ${solved ? "solved" : "unsolved"} after ${Math.max(attempts.length - 1, 0)} repairs, $${spent.toFixed(4)}`,
          );
        }
      }
    }
  } catch (e) {
    // A failed call, an answer the broker refused as another model's among them, ends the run, and
    // its record says so: no result stands for a model that did not write it.
    failure = (e as Error).message;
  }
  record.spent = spending.spent;
  record.failure = failure;
  replaceFile(join(out, "results.json"), JSON.stringify(record, null, 2));
  console.log(
    `${record.runs.length} runs, $${record.spent.toFixed(2)} of $${r.budget}${failure ? `; stopped by an error: ${failure}` : record.stopped_early ? ", stopped at the budget" : ""}`,
  );
  return failure;
}

async function main(): Promise<void> {
  const mn = option("mn", LOCAL_MN);
  const which = option("tasks", "core");
  const runs = Number(option("runs", "5"));
  const budget = Number(option("budget", "5"));
  const out = resolve(option("out", "prelim-out"));
  const sandbox = option("sandbox", "");
  const plan = ARGS.includes("--plan");
  // The broker holds the key; this process runs agent code through the sandbox, and holds none.
  if (process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is set: the harness holds no key, the broker does (benchmark/harness/broker.ts)");
  const brokerAt = option("broker", "");
  if (!plan && brokerAt === "") throw new Error("pass --broker <socket>: the broker sends the calls, with the key");
  if (!plan && !sandbox) throw new Error("pass --sandbox: the agents' programs run on the machine whose broker holds the API key");
  if (!plan) {
    // --out under the sandbox's runs root, whose cover leaves it alone visible; --mn outside every
    // directory the sandbox covers, or mn could not run there.
    const roots = readSandboxRoots();
    checkUnderRuns(out, roots);
    if (insideAny(mn, [REPOSITORY, ...roots.hide, roots.runs])) throw new Error(`--mn must lie outside ${[...roots.hide, roots.runs].join(" and ")}, which the sandbox covers`);
  }
  const card = readStep("docs/language-card.md").replace(/^---\n[\s\S]*?\n---\n/, "");
  const system = systemPrompt(card);
  const tasks = preliminaryTasks(readTasks("benchmark/tasks"), which);
  // A plan: the tasks and runs a run would make, chosen as a run chooses them, then printed, with no
  // broker, no key and no agent code, before anything is written. A harness test makes it on every
  // change, so that this script's path up to its first call runs in CI (run 3 of the plan, on
  // 2026-11-16: the benchmark's choice of tasks threw before any call, with the key in reach, and no
  // test had ever run it).
  if (plan) {
    console.log(JSON.stringify({ plan: "prelim", models: MODELS.map((m) => m.id), runs, tasks: tasks.map((t) => t.id), planned_runs: MODELS.length * tasks.length * runs }));
    return;
  }
  const broker = await connectBroker(brokerAt);
  // The records go only into the adopted root; every `mn` call runs in a fresh child directory of
  // the step directory `work` (benchmark/harness/step-fs.ts).
  const root = adoptRoot(out);
  const work = stepDir(root, "work");
  const failure = await prelimRun({ post: (body) => broker.post(body), confined: { mn, sandbox }, out: root, work, models: MODELS, tasks, runs, budget, which, system });
  broker.close();
  try {
    removeTree(work);
  } catch {
    console.log("the work directory could not be removed");
  }
  if (failure) process.exit(1);
}

// Run as the step's entry; imported, by plant 13j, it runs nothing.
if (import.meta.main) await main();
