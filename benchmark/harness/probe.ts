// The syntax probe of M1's checkpoint (a) (docs/design-review.md, syntax-probe).
//
// Agents write the public M1 solve tasks from the draft language card, one program per run,
// with no repairs and no compiler feedback; `mn check` then reads every program, and the
// diagnostics show which constructs agents get wrong. Nothing is scored.
//
//   node benchmark/harness/probe.ts --broker <socket> [--runs 3] [--budget 5] [--out probe-out]
//   node benchmark/harness/probe.ts --check probe-out --mn target/release/mn
//
// It runs in two jobs (.github/workflows/probe.yml): the first, whose broker holds the API key, has
// the agents write the programs and runs none of them; the second, which holds no secret, runs
// `mn check` on each and records its diagnostics in results.json. Agent-written code never runs
// where the key is.
//
// The writer holds no API key, and refuses to start with one in its environment: the broker at
// --broker (benchmark/harness/broker.ts), the one process that holds the key, sends each call. It
// records the model, its parameters, every prompt and reply and the tokens used, and stops before a call
// that could take its spending past the budget, in US dollars.

import { basename, join, resolve } from "node:path";
import { recordedDiagnostics, runProcess } from "./build.ts";
import {
  extractProgram,
  parseTask,
  systemPrompt,
  userPrompt,
  type Task,
} from "./tasks.ts";
import { API_VERSION, budgetedCall, KNOWN_MODELS, MAX_TOKENS, thinkingCarried, type Budget, type Message, type Post } from "./api.ts";
import { adoptRoot, childDir, createFile, listStep, readStep, removeTree, replaceFile, stepDir } from "./step-fs.ts";
import { connectBroker } from "./step-net.ts";
import { own } from "../own.mjs";

const MODEL = "claude-sonnet-5-5";
// MODEL's prices, in US dollars per million tokens, from broker-limits.json (api.ts).
const PRICES = own(KNOWN_MODELS, MODEL);

/** The arguments after the script's path: the one read of the command line (the workflow policy holds it). */
const ARGS = process.argv.slice(2);

function option(name: string, fallback: string): string {
  const at = ARGS.indexOf(`--${name}`);
  return at >= 0 && at + 1 < ARGS.length ? own(ARGS, at + 1) : fallback;
}

/** The public M1 solve tasks, in the order of their ids. */
function m1Tasks(dir: string): Task[] {
  return listStep(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parseTask(readStep(join(dir, f))))
    .filter((t) => t.milestone === "M1" && t.set === "public" && t.kind === "solve");
}

/**
 * What `mn check --json` reports for a module, one `line:column code message` each, through the
 * harness's one way to start a process, which keeps every secret from it, in the child directory
 * that holds the program (benchmark/harness/step-fs.ts), which it seals first. An mn that prints
 * no report names itself: its status, its signal and what it wrote to stderr, never a parse error
 * of empty output (the probe of 2026-12-08, docs/escapes/probe-check-ran-mn-by-a-relative-path.md).
 */
async function check(mn: string, file: string, cwd: string): Promise<string[]> {
  const run = await runProcess(mn, ["check", "--json", file], { cwd, timeoutMs: 120_000 });
  let doc: { diagnostics?: unknown } | null = null;
  try {
    doc = JSON.parse(run.stdout);
  } catch {
    doc = null;
  }
  if (doc === null || typeof doc !== "object" || !Array.isArray(doc.diagnostics)) {
    throw new Error(`${mn} check printed no report for ${file}: status ${run.status}, signal ${run.signal}${run.timedOut ? ", timed out" : ""}; its stderr: ${run.stderr.slice(0, 4000)}`);
  }
  return doc.diagnostics.map(
    (d: { code: string; message: string; primary: { line: number; column: number } }) =>
      `${d.primary.line}:${d.primary.column} ${d.code} ${d.message}`,
  );
}

/**
 * The second job: `mn check` on every program the first wrote, with no key in reach. Each runs on a
 * copy the step makes in a fresh child directory of `<dir>/work`, removed after it, so that the
 * step writes nothing where `mn` ran (S1 in the gate classes' design).
 */
async function checkPrograms(at: string, mn: string): Promise<void> {
  if (process.env.ANTHROPIC_API_KEY) throw new Error("--check runs agent-written programs: run it without ANTHROPIC_API_KEY");
  const dir = adoptRoot(at);
  const work = stepDir(dir, "work");
  const record = JSON.parse(readStep(join(dir, "results.json")));
  for (const p of record.programs) {
    if (p.stop_reason === "refusal") p.diagnostics = [];
    else {
      const file = basename(String(p.file));
      const cwd = childDir(work, file.replace(/\.mn$/, ""));
      createFile(join(cwd, file), readStep(join(dir, file)));
      p.diagnostics = recordedDiagnostics(await check(mn, join(cwd, file), cwd));
      removeTree(cwd);
    }
    console.log(`${p.file}: ${p.diagnostics.length} diagnostics`);
  }
  removeTree(work);
  replaceFile(join(dir, "results.json"), JSON.stringify(record, null, 2));
}

async function main(): Promise<void> {
  const checkDir = option("check", "");
  // mn runs in a child directory of the record (S1), so its path is made whole here, once: a
  // relative one would name a file under that directory (the probe of 2026-12-08).
  if (checkDir !== "") return checkPrograms(checkDir, resolve(option("mn", "target/release/mn")));
  const runs = Number(option("runs", "3"));
  const budget = Number(option("budget", "5"));
  const out = option("out", "probe-out");
  const plan = ARGS.includes("--plan");
  // The broker holds the key; this process holds none.
  if (process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is set: the harness holds no key, the broker does (benchmark/harness/broker.ts)");
  const brokerAt = option("broker", "");
  if (!plan && brokerAt === "") throw new Error("pass --broker <socket>: the broker sends the calls, with the key");

  const card = readStep("docs/language-card.md").replace(/^---\n[\s\S]*?\n---\n/, "");
  const system = systemPrompt(card);
  const tasks = m1Tasks("benchmark/tasks");
  // A plan: the tasks and runs a run would make, chosen as a run chooses them, then printed, with no
  // broker, no key and no agent code, before anything is written. A harness test makes it on every
  // change, so that this script's path up to its first call runs in CI (run 3 of the plan, on
  // 2026-11-16: the benchmark's choice of tasks threw before any call, with the key in reach, and no
  // test had ever run it).
  if (plan) {
    console.log(JSON.stringify({ plan: "probe", model: MODEL, runs, tasks: tasks.map((t) => t.id), planned_runs: tasks.length * runs }));
    return;
  }
  const broker = await connectBroker(brokerAt);
  const post: Post = (body) => broker.post(body);
  // The records go only into the adopted root (benchmark/harness/step-fs.ts); this job starts no child.
  const root = adoptRoot(out);

  const record = {
    model: MODEL,
    api_version: API_VERSION,
    max_tokens: MAX_TOKENS,
    thinking: "adaptive, the model's default; display omitted",
    effort: "high, the model's default",
    sampling: "the defaults; API version 2026-10-21 accepts no temperature",
    prices_per_million: { input: PRICES.input, output: PRICES.output },
    commit: process.env.GITHUB_SHA ?? "local",
    budget,
    system_prompt: system,
    programs: [] as object[],
    spent: 0,
    stopped_early: false,
    failure: "",
  };
  const spending: Budget = { limit: budget, spent: 0, reserved: 0, stopped: false };

  let failure = "";
  try {
    for (const task of tasks) {
      const user = userPrompt(task);
      for (let run = 1; run <= runs; run++) {
        // One turn: the request carries no reply back, and the record says so, as every harness's does.
        const messages: Message[] = [{ role: "user", content: user }];
        const answered = await budgetedCall(post, spending, { model: MODEL, max_tokens: MAX_TOKENS, system, messages }, PRICES);
        if (!answered) {
          record.stopped_early = true;
          break;
        }
        const { reply, cost } = answered;
        record.spent = spending.spent;
        const name = `${task.id}-${run}`;
        const source = `module probe\n\n${extractProgram(reply.text)}`;
        createFile(join(root, `${name}.mn`), source);
        createFile(join(root, `${name}.reply.md`), reply.text);
        record.programs.push({
          task: task.id,
          run,
          prompt: user,
          answered_by: reply.model,
          stop_reason: reply.stop_reason,
          usage: reply.usage,
          thinking_blocks: thinkingCarried(messages, reply),
          cost,
          file: `${name}.mn`,
          diagnostics: null,
        });
        console.log(`${name}: written, ${cost.toFixed(4)}`);
      }
      if (record.stopped_early) break;
    }
  } catch (e) {
    // A failed call, an answer the broker refused as another model's among them, ends the run, and
    // its record says so: no result stands for a model that did not write it.
    failure = (e as Error).message;
  }
  broker.close();
  record.spent = spending.spent;
  record.failure = failure;
  replaceFile(join(root, "results.json"), JSON.stringify(record, null, 2));
  console.log(
    `${record.programs.length} programs, $${record.spent.toFixed(2)} of $${budget}${failure ? `; stopped by an error: ${failure}` : record.stopped_early ? ", stopped at the budget" : ""}`,
  );
  if (failure) process.exit(1);
}

await main();
