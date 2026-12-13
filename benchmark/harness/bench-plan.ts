// The plan of the agent benchmark's measured runs (benchmark/harness/bench.ts), built one way for
// every process that needs it: each shard of the bench step builds the whole plan and takes its
// share, and the merge step (benchmark/harness/bench-merge.ts) builds it again to check what the
// shards wrote (V1 (ii) of the design of step 3b: the bench step runs in eight processes instead of
// eight workers of one).
//
// The plan is a pure function of the task files, the held-out set at its pinned commit, and the
// line's options: tasks in corpus order, the public ones first, then the held-out ones by their
// place; for each, the models, then the languages; the whole repeated for each run.
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_IN_FLIGHT, parseModels, type Model } from "./api.ts";
import { LANGUAGES, odinProgram, parseSignature, rustProgram, type Lang, type Signature } from "./languages.ts";
import { userPromptFor } from "./prompts.ts";
import { heldOut } from "./report.ts";
import { listStep, readStep } from "./step-fs.ts";
import { benchmarkTasks, heldOutTasks, parseCase, parseTask, type Case, type Task } from "./tasks.ts";

const here = dirname(fileURLToPath(import.meta.url));

/** One run of the plan. */
export interface Spec {
  task: Task;
  /** The run's name in the log and its directory: a held-out task is named by its place. */
  label: string;
  name: string;
  set: "public" | "held-out";
  lang: Lang;
  model: Model;
  run: number;
  sig: Signature;
  examples: Case[];
  scored: Case[];
  probe: Case[];
}

/** The line's options the plan is a function of. */
export interface PlanOptions {
  milestone: string;
  languages: Lang[];
  models: Model[];
  runs: number;
  which: string;
  heldOutDir: string;
}

/** The plan: the tasks of each set, and every run in order. */
export interface Plan {
  publicTasks: Task[];
  heldTasks: Task[];
  specs: Spec[];
}

/** The plan's options, read from the line by `option(name, fallback)`, as bench.ts and the merge both read them. */
export function planOptions(option: (name: string, fallback: string) => string): PlanOptions {
  const languages = option("languages", LANGUAGES.join(","))
    .split(",")
    .map((l) => l.trim()) as Lang[];
  for (const l of languages) if (!LANGUAGES.includes(l)) throw new Error(`no language ${l}`);
  return {
    milestone: option("milestone", "M1"),
    languages,
    models: parseModels(option("models", "claude-sonnet-5-5,claude-haiku-5-5")),
    runs: Number(option("runs", "5")),
    which: option("tasks", "all"),
    heldOutDir: option("held-out", ""),
  };
}

function readTasks(dir: string): Task[] {
  return listStep(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => parseTask(readStep(join(dir, f))));
}

/** The held-out set's tasks of a milestone, each file read through the boundary and named by its place. */
function readHeldOut(dir: string, milestone: string): Task[] {
  const files = heldOut("the held-out set could not be listed", () => listStep(dir).filter((f) => f.endsWith(".md")).sort());
  const tasks = files.map((f, k) => heldOut(`held-out file ${k + 1} could not be read`, () => parseTask(readStep(join(dir, f)))));
  return heldOut("the held-out set could not be chosen from", () => heldOutTasks(tasks, milestone));
}

function checkWritable(spec: Spec): void {
  userPromptFor(spec.task, spec.lang);
  const all = [...spec.scored, ...spec.probe];
  if (spec.lang === "rust") rustProgram(spec.sig, all);
  if (spec.lang === "odin") odinProgram(spec.sig, all);
}

/** The whole plan, in order. */
export function buildPlan(o: PlanOptions): Plan {
  const publicTasks = benchmarkTasks(readTasks(join(here, "..", "tasks")), o.milestone, o.which);
  const heldTasks = o.heldOutDir ? readHeldOut(join(o.heldOutDir, "tasks"), o.milestone) : [];
  const specs: Spec[] = [];
  for (let run = 1; run <= o.runs; run++) {
    const all: [Task, "public" | "held-out", string][] = [
      ...publicTasks.map((t): [Task, "public", string] => [t, "public", t.id]),
      ...heldTasks.map((t, k): [Task, "held-out", string] => [t, "held-out", `held-out-${k + 1}`]),
    ];
    for (const [task, set, label] of all) {
      for (const model of o.models) {
        for (const lang of o.languages) {
          const cases = (lines: string[]) => lines.map(parseCase).filter((c): c is Case => c !== null);
          // The spec, from parsing the signature to the check that the task can be written: a
          // held-out task's goes through the boundary whole, so that no error of it carries its text.
          const specOf = (): Spec => {
            const spec: Spec = {
              task,
              label,
              name: `${label}-${lang}-${model.id}-${run}`,
              set,
              lang,
              model,
              run,
              sig: parseSignature(task.signature),
              examples: cases(task.examples),
              scored: cases([...task.examples, ...task.hidden]),
              probe: task.probe.map((call) => ({ call, expected: "", value: true, leaves: false })),
            };
            checkWritable(spec);
            return spec;
          };
          if (set === "held-out") specs.push(heldOut(`${label} cannot be written in ${lang}`, specOf));
          else {
            try {
              specs.push(specOf());
            } catch (e) {
              throw new Error(`${task.id} in ${lang}: ${(e as Error).message}`);
            }
          }
        }
      }
    }
  }
  return { publicTasks, heldTasks, specs };
}

/** A shard of the plan: `index` of `count`. */
export interface Shard {
  index: number;
  count: number;
}

/**
 * The shard `--shard <i>/<N>` names: N from 1 to MAX_IN_FLIGHT, the most requests the broker sends
 * at once, and i from 0 to N-1, both decimal integers in canonical form.
 */
export function parseShard(text: string): Shard {
  const canonical = /^(0|[1-9][0-9]*)\/([1-9][0-9]*)$/.test(text);
  const [index, count] = canonical ? text.split("/").map(Number) : [NaN, NaN];
  if (!canonical || !(count <= MAX_IN_FLIGHT) || !(index < count)) throw new Error(`--shard ${text}: <i>/<N>, N from 1 to ${MAX_IN_FLIGHT}, the most requests the broker sends at once (broker-limits.json), and i from 0 to N-1`);
  return { index, count };
}

/** The plan indices shard `index` of `count` takes, of a plan of `length` runs: k exactly when k mod count is index. */
export function shareOf(length: number, { index, count }: Shard): number[] {
  const share: number[] = [];
  for (let k = index; k < length; k += count) share.push(k);
  return share;
}

/**
 * The plan's digest: SHA-256 over its runs' names in order, one per line, each held-out run standing
 * as `held-out:<k>`, its plan index alone, so that no held-out name is hashed.
 */
export function planDigest(specs: Spec[]): string {
  const names = specs.map((s, k) => (s.set === "held-out" ? `held-out:${k}` : s.name));
  return createHash("sha256").update(names.join("\n")).digest("hex");
}
