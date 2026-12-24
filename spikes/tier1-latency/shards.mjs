// Throwaway, never for main: a grant two live root halves share, given back by one while the other
// removes its entries, in an order hold.pl fixes: A's find has read the grant's names, and is held at
// its first open of one of them until B has removed its own.
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(process.env.RUNNER_TEMP, "plant");
cpSync("benchmark/harness", dir, { recursive: true });
for (const f of ["hold.pl", "shards-fan.sh", "shards-work.sh"]) cpSync(join("spikes/tier1-latency", f), join(dir, f));
const lock = readFileSync("benchmark/harness/lock-sudo.sh", "utf8");
const end = lock.indexOf("  # The installed root half closes every descriptor it holds above 2");
if (end < 0) throw new Error("no end of the setup");
const setup = lock.slice(0, end);
let plant = readFileSync("spikes/tier1-latency/shards-plant.sh", "utf8");
const step = readFileSync("benchmark/harness/step-root.sh", "utf8");
const FIND = 'find -P "$g" -xdev -mindepth 1 \\(';
if (step.split(FIND).length !== 2) throw new Error("not once: the find");
const ignoring = step.replace(FIND, () => 'find -P "$g" -xdev -mindepth 1 -ignore_readdir_race \\(');
// The same root half with find's own messages let through, to show which of the two failed.
const LOUD = "-execdir chown -h -- \"$uid:$gid\" {} + || given=false";
if (step.split(LOUD).length !== 2) throw new Error("not once: the chown");
const loud = step.replace(LOUD, () => "-execdir chown -h -- \"$uid:$gid\" {} + 2>&3 || given=false");

const FAILED = "mente-step: a grant could not be given back to its caller whole";
let bad = 0;
const runs = (what, root, args, n, ok) => {
  writeFileSync(join(dir, "step-root.sh"), root);
  writeFileSync(join(dir, "lock-sudo.sh"), `${setup}\n${plant}\n  for _ in $(seq ${n}); do one ${args}; done\n}\nlock\n`);
  const r = spawnSync("/usr/bin/bash", [join(dir, "lock-sudo.sh")], { encoding: "utf8", maxBuffer: 1 << 28 });
  const ones = r.stdout.split("\n").filter((l) => l.startsWith("ONE "));
  const good = ones.filter(ok).length;
  const as = r.status === 0 && ones.length === n && good === n;
  if (!as) bad++;
  console.log(`== ${what}: ${good} of ${ones.length} as expected (${n} asked)${as ? "" : ", NOT AS EXPECTED"}`);
  for (const l of [...new Set((r.stdout + r.stderr).split("\n").filter((x) => x !== ""))].slice(0, 6)) console.log(`   ${l.slice(0, 500).replaceAll("::", ": :")}`);
};
const failed = (l) => l.startsWith("ONE a=2 b=0 ended-ledgers=1 ") && l.includes("; 1 held;") && l.includes(FAILED);
const passed = (l) => l.startsWith("ONE a=0 b=0 ended-ledgers=0 not-given=0; 1 held; A said: ") && !l.includes("mente-step");
console.log(process.arch, spawnSync("find", ["--version"], { encoding: "utf8" }).stdout.split("\n")[0]);
runs("one shared grant, B removes its entries while A's find is held", step, "remove shared", 10, failed);
runs("one shared grant, A's find held and B removes nothing", step, "keep shared", 10, passed);
runs("each its own grant, B removes its entries while A's find is held", step, "remove own", 10, passed);
runs("one shared grant, B removes, find with -ignore_readdir_race", ignoring, "remove shared", 5, failed);
runs("one shared grant, B removes, find's own messages let through", loud, "remove shared", 2, failed);
// The walk told from the chown: find's status is the walk's alone, and what the shell under
// -execdir prints is the chown's failure alone. And how many ranges the walk takes.
const split = step
  .replace(LOUD, () => "-execdir /bin/bash --noprofile --norc -c '/bin/chown -h -- \"$0\" \"$@\" || echo x' \"$uid:$gid\" {} + > /run/mente-said || { given=false; echo WALK >&3; }; [ ! -s /run/mente-said ] || { given=false; echo CHOWN >&3; }")
  .replace('  if [ "${#ranges[@]}" -gt 0 ]; then\n', (m) => `  echo "ranges $((${#ranges[@]} / 5))" >&3\n${m}`);
if (split.split("WALK").length !== 2 || split.split("echo \"ranges").length !== 2) throw new Error("not once: the split");
runs("one shared grant, B removes, the walk told from the chown", split, "remove shared", 3, (l) => l.startsWith("ONE a=2 ") && l.includes(" WALK ") && !l.includes("CHOWN"));
runs("one shared grant, B keeps, the walk told from the chown", split, "keep shared", 3, (l) => l.startsWith("ONE a=0 ") && !l.includes("WALK") && !l.includes("CHOWN"));
const noChown = split.replace("'/bin/chown -h", "'/bin/false -h");
if (noChown === split) throw new Error("not once: the chown that fails");
runs("one shared grant, B keeps, a chown that fails", noChown, "keep shared", 3, (l) => l.startsWith("ONE a=2 ") && l.includes(" CHOWN ") && !l.includes("WALK"));
plant = readFileSync("spikes/tier1-latency/shards-one.sh", "utf8");
runs("eight shards in one step", split, "one none", 5, (l) => l.startsWith("ONE one status=0 not-given=0 ledgers=0 kept=8; ") && l.includes(" 1 ranges 1 "));
runs("eight shards in one step, 5 and 3 fail", split, "one 5,3", 3, (l) => l.startsWith("ONE one status=43 not-given=0 ledgers=0 kept=8; "));
runs("a step each, as today, for its ranges", split, "each none", 3, (l) => l.startsWith("ONE each "));
process.exitCode = bad === 0 ? 0 : 1;
