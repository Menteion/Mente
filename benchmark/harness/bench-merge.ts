// The merge of the bench step's shards (V1 (ii) of the design of step 3b): the step runs N
// processes of benchmark/harness/bench.ts, shard i taking the runs whose plan index is i modulo N,
// and each writes `results.shard-<i>.json` and `held-out/results.shard-<i>.json`. This step builds
// the plan again, by the same function (benchmark/harness/bench-plan.ts), checks every shard's files
// against it, and writes `results.json` and `held-out/results.json` in the form one process wrote
// them, so that report.ts and every reader stay as they are.
//
//   node benchmark/harness/bench-merge.ts --shards <N> [the plan's options of
//     bench.ts: --milestone, --languages, --models, --runs, --tasks, --held-out] [--out bench-out]
//
// It refuses, naming shards and plan indices alone, never a held-out task:
//   1. a shard file missing, or one beyond 0..N-1;
//   2. a shard whose shard, plan length or plan digest differs from the merge's own plan, or whose
//      record of the run (milestone, languages, models, runs, toolchains, budget, documents and
//      prompts) differs from the others';
//   3. an index in a shard's plan_indices outside its share, or twice;
//   4. a run record whose plan_index is not in its shard's plan_indices, whose plan run it is not, or
//      that stands in the other set's file, and a listed index with no record;
//   5. a shard whose own record does not end in exactly one of four ways (L1 of the first review of
//      PR 261): its whole share; a stop at its budget; a failure of its own; or a stop by the shard
//      the stop file names, which must be there and name it. So a shard that records no stop and
//      lists less than its share is refused, whatever the others record.
// The merged record's failure is that of the shard the stop file names, or else the first by shard
// index; its spend is the shards' sum; and it is stopped at the budget if any shard was.
import { join } from "node:path";
import { buildPlan, planDigest, planOptions, type Spec } from "./bench-plan.ts";
import { summarize, type RunRecord } from "./report.ts";
import { adoptRoot, existsStep, listStep, readStep, replaceFile, sharedStepDir } from "./step-fs.ts";
import { own } from "../own.mjs";

/** The arguments after the script's path: the one read of the command line (the workflow policy holds it). */
const ARGS = process.argv.slice(2);

function option(name: string, fallback: string): string {
  const at = ARGS.indexOf(`--${name}`);
  return at >= 0 && at + 1 < ARGS.length ? own(ARGS, at + 1) : fallback;
}

/** A run's record as a shard writes it: the run's, and its index in the plan. */
type Indexed = RunRecord & { plan_index: number };

/** A shard's public record, as bench.ts writes it. */
interface ShardRecord {
  [field: string]: unknown;
  spent: number;
  stopped_at_budget: boolean;
  failure: string;
  stopped_by: number | null;
  shard: { index: number; count: number };
  plan_digest: string;
  plan_indices: number[];
  planned_runs: number;
  finished_runs: number;
  build_directories_left: number;
  runs: Indexed[];
}

/** The fields of a shard's record that hold the run as a whole, which every shard records alike. */
export const RUN_FIELDS = [
  "benchmark",
  "commit",
  "milestone",
  "languages",
  "models",
  "runs_per_task",
  "max_repairs",
  "max_tokens",
  "api_version",
  "thinking",
  "sampling",
  "fallback",
  "prompt_caching",
  "toolchains",
  "build_modes",
  "documents",
  "system_prompts",
  "budget",
  "tasks",
];

const isIndex = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Why shard `i`'s public record is not of the form bench.ts writes, or "". */
function shapeProblem(r: unknown): string {
  if (!isObject(r)) return "is no object";
  const shard = own(r, "shard");
  if (!isObject(shard) || !isIndex(own(shard, "index")) || !isIndex(own(shard, "count"))) return "names no shard";
  if (typeof own(r, "spent") !== "number" || typeof own(r, "stopped_at_budget") !== "boolean" || typeof own(r, "failure") !== "string") return "records no spend, budget stop or failure";
  const by = own(r, "stopped_by");
  if (by !== null && !isIndex(by)) return "records a stop by no shard";
  if (typeof own(r, "plan_digest") !== "string" || !isIndex(own(r, "planned_runs"))) return "records no plan";
  const indices = own(r, "plan_indices");
  if (!Array.isArray(indices) || !indices.every(isIndex)) return "lists no plan indices";
  if (own(r, "finished_runs") !== indices.length) return "counts other finished runs than it lists";
  if (!isIndex(own(r, "build_directories_left"))) return "counts no build directories left";
  const runs = own(r, "runs");
  if (!Array.isArray(runs) || !runs.every((x) => isObject(x) && isIndex(own(x, "plan_index")))) return "holds a run with no plan index";
  for (const field of RUN_FIELDS) if (!Object.hasOwn(r, field)) return `records no ${field}`;
  return "";
}

/** Whether a run's record is that of the plan's run it names by its index. */
function isRunOf(r: Indexed, spec: Spec): boolean {
  return r.set === spec.set && r.task === spec.label && r.language === spec.lang && r.model === spec.model.id && r.run === spec.run;
}

/** The checked shards' records and the merged record, or the refusals. */
export interface Merged {
  problems: string[];
  record?: Record<string, unknown>;
  heldOut?: Indexed[];
}

/**
 * Merges shard records read as `read(name)` (the name under the output root, or undefined when it
 * is absent) and the names the root and its held-out directory hold, against the plan.
 */
export function merge(specs: Spec[], count: number, heldOutSet: boolean, names: { root: string[]; heldOut: string[] }, read: (name: string) => unknown, stopFile: string | undefined): Merged {
  const problems: string[] = [];
  const digest = planDigest(specs);
  const P = specs.length;
  // Rule 1: the shard files, all of them and no other.
  const expected = new Set(Array.from({ length: count }, (_, i) => `results.shard-${i}.json`));
  for (const [where, list] of [["", names.root], ["held-out/", heldOutSet ? names.heldOut : []]] as const) {
    for (const name of list) if (/^results\.shard-/.test(name) && !expected.has(name)) problems.push(`${where}${name} is no shard of ${count}`);
  }
  const shards: ShardRecord[] = [];
  const held: Indexed[][] = [];
  for (let i = 0; i < count; i++) {
    const r = read(`results.shard-${i}.json`);
    if (r === undefined) {
      problems.push(`shard ${i} wrote no results.shard-${i}.json`);
      continue;
    }
    const shape = shapeProblem(r);
    if (shape !== "") {
      problems.push(`shard ${i}'s record ${shape}`);
      continue;
    }
    const h = heldOutSet ? read(`held-out/results.shard-${i}.json`) : [];
    if (h === undefined) {
      problems.push(`shard ${i} wrote no held-out/results.shard-${i}.json`);
      continue;
    }
    if (!Array.isArray(h) || !h.every((x) => isObject(x) && isIndex(own(x, "plan_index")))) {
      problems.push(`shard ${i}'s held-out record holds a run with no plan index`);
      continue;
    }
    shards.push(r as ShardRecord);
    held.push(h as Indexed[]);
  }
  if (problems.length > 0) return { problems };
  // The shard the stop file names, read once, or null where there is none; one that names no shard
  // that failed is refused below.
  const stopIndex = stopFile === undefined ? null : /^(0|[1-9][0-9]*)$/.test(stopFile) ? Number(stopFile) : -1;
  const first = shards.at(0) as ShardRecord;
  for (const [i, s] of shards.entries()) {
    // Rule 2: the same plan, and the same run.
    if (s.shard.index !== i || s.shard.count !== count) problems.push(`shard ${i}'s record names shard ${s.shard.index} of ${s.shard.count}`);
    if (s.planned_runs !== P) problems.push(`shard ${i} planned ${s.planned_runs} runs, not the plan's ${P}`);
    if (s.plan_digest !== digest) problems.push(`shard ${i} ran another plan than the merge built`);
    for (const field of RUN_FIELDS) if (JSON.stringify(own(s, field)) !== JSON.stringify(own(first, field))) problems.push(`shard ${i}'s ${field} differs from shard 0's`);
    // Rule 3: each index in its share, once.
    const listed = new Set<number>();
    for (const k of s.plan_indices) {
      if (k >= P || k % count !== i) problems.push(`shard ${i} lists plan index ${k}, outside its share`);
      if (listed.has(k)) problems.push(`shard ${i} lists plan index ${k} twice`);
      listed.add(k);
    }
    // Rule 4: each record listed, of its plan run, in its own set's file; each listed index recorded once.
    const recorded = new Map<number, number>();
    for (const [set, records] of [["public", s.runs], ["held-out", own(held, i) as Indexed[]]] as const) {
      for (const r of records) {
        const k = r.plan_index;
        recorded.set(k, (recorded.get(k) ?? 0) + 1);
        const spec = own(specs, k) as Spec | undefined;
        if (!listed.has(k)) problems.push(`shard ${i} records a ${set} run at plan index ${k}, which it does not list`);
        else if (spec === undefined || spec.set !== set || !isRunOf(r, spec)) problems.push(`shard ${i}'s ${set} record at plan index ${k} is not that plan run's`);
      }
    }
    for (const k of listed) if (recorded.get(k) !== 1) problems.push(`shard ${i} lists plan index ${k}, with ${recorded.get(k) ?? 0} records of it`);
    // Rule 5: one end of four, by the shard's own record.
    const ends = [s.stopped_at_budget, s.failure !== "", s.stopped_by !== null].filter((x) => x).length;
    const share = Array.from({ length: P }, (_, k) => k).filter((k) => k % count === i);
    if (ends > 1) problems.push(`shard ${i} records more than one end: a budget stop, a failure of its own or a stop by another shard`);
    if (ends === 0 && (listed.size !== share.length || !share.every((k) => listed.has(k)))) problems.push(`shard ${i} records no stop, and lists ${listed.size} of its share's ${share.length} runs`);
    if (s.stopped_by !== null && s.stopped_by !== stopIndex) problems.push(`shard ${i} was stopped by shard ${s.stopped_by}, which the stop file does not name`);
  }
  let failure = "";
  if (stopIndex !== null) {
    const by = own(shards, stopIndex) as ShardRecord | undefined;
    if (by === undefined || by.failure === "") problems.push("the stop file names no shard that failed");
    else failure = by.failure;
  } else failure = shards.find((s) => s.failure !== "")?.failure ?? "";
  if (problems.length > 0) return { problems };

  const runs = shards.flatMap((s) => s.runs).sort((a, b) => a.plan_index - b.plan_index);
  const heldOut = held.flat().sort((a, b) => a.plan_index - b.plan_index);
  const all = [...runs, ...heldOut].sort((a, b) => a.plan_index - b.plan_index);
  const constant = Object.fromEntries(RUN_FIELDS.map((f) => [f, own(first, f)]));
  const record = {
    benchmark: constant.benchmark,
    date: new Date().toISOString(),
    commit: constant.commit,
    milestone: constant.milestone,
    languages: constant.languages,
    models: constant.models,
    runs_per_task: constant.runs_per_task,
    max_repairs: constant.max_repairs,
    max_tokens: constant.max_tokens,
    api_version: constant.api_version,
    thinking: constant.thinking,
    sampling: constant.sampling,
    fallback: constant.fallback,
    prompt_caching: constant.prompt_caching,
    toolchains: constant.toolchains,
    build_modes: constant.build_modes,
    documents: constant.documents,
    system_prompts: constant.system_prompts,
    budget: constant.budget,
    spent: shards.reduce((sum, s) => sum + s.spent, 0),
    stopped_at_budget: shards.some((s) => s.stopped_at_budget) && failure === "",
    failure,
    shards: count,
    plan_digest: digest,
    tasks: constant.tasks,
    planned_runs: P,
    finished_runs: all.length,
    build_directories_left: shards.reduce((sum, s) => sum + s.build_directories_left, 0),
    summary: summarize(all, Number(constant.runs_per_task)),
    runs,
  };
  return { problems, record, heldOut };
}

function main(): void {
  const count = Number(option("shards", ""));
  if (!Number.isInteger(count) || count < 1) throw new Error("--shards <N> is required: the shards the bench step ran");
  const options = planOptions(option);
  const { specs, heldTasks } = buildPlan(options);
  const root = adoptRoot(option("out", "bench-out"));
  const heldDir = sharedStepDir(root, "held-out");
  const read = (name: string): unknown => {
    const path = join(root, name);
    return existsStep(path) ? JSON.parse(readStep(path)) : undefined;
  };
  const stop = join(root, "stopped");
  const merged = merge(specs, count, heldTasks.length > 0, { root: listStep(root), heldOut: listStep(heldDir) }, read, existsStep(stop) ? readStep(stop) : undefined);
  if (merged.problems.length > 0 || merged.record === undefined) {
    for (const p of merged.problems) console.log(`bench-merge: ${p}`);
    process.exit(1);
  }
  replaceFile(join(root, "results.json"), JSON.stringify(merged.record, null, 2));
  if (heldTasks.length > 0) replaceFile(join(heldDir, "results.json"), JSON.stringify(merged.heldOut, null, 2));
  console.log(`bench-merge: ${merged.record.finished_runs} of ${merged.record.planned_runs} runs from ${count} shards`);
}

// Run as a script, not when a test imports it.
if (import.meta.main) main();
