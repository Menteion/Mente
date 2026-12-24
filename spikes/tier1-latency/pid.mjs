// Throwaway, never for main: the plant of a reused pid of benchmark/harness/lock-sudo.sh, run again and
// again: alone, beside two busy loops for each CPU, with root held up at each gap between its steps, and
// against two root halves whose watcher knows its caller by the pid alone, which the plant must find,
// held up at each gap too. old-plant.txt is main's plant, prev-plant.txt dae21436's.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";

const dir = join(process.env.RUNNER_TEMP, "plant");
cpSync("benchmark/harness", dir, { recursive: true });
const lock = readFileSync("benchmark/harness/lock-sudo.sh", "utf8");
const cut = (from, to) => {
  const a = lock.indexOf(from);
  const b = lock.indexOf(to);
  if (a < 0 || b < a) throw new Error(`no text from ${from}`);
  return lock.slice(a, b);
};
const swap = (text, a, b) => {
  if (text.split(a).length !== 2) throw new Error(`not once: ${a}`);
  return text.replace(a, () => b);
};
const setup = lock.slice(0, lock.indexOf("  # The installed root half closes every descriptor it holds above 2"));
const now = cut("  # And a caller's pid that names another process at once", "  # The least the kernel takes");
const old = readFileSync("spikes/tier1-latency/old-plant.txt", "utf8");
const prev = readFileSync("spikes/tier1-latency/prev-plant.txt", "utf8");
const held = (text, at) => swap(text, at, `select(undef, undef, undef, 3); ${at}`);
// Each gap between two of root's steps, by the text of the step after it.
const TAKE = "my $tid = pack(";
const GAPS = [
  ["before it stops the watcher", 'my ($w, $half) = @{$w[0]};'],
  ["before it continues the caller", '@held = ($w); kill("CONT", $c);'],
  ["before it takes the pid", TAKE],
  ["before it reads the pid again", "my (undef, $second) = of($c);"],
  ["before it continues the watcher", '@held = (); kill("CONT", $w)'],
];
const step = readFileSync("benchmark/harness/step-root.sh", "utf8");
const byPid = (every) => swap(step, 'my $in = ""; vec($in, $c, 1) = 1; vec($in, $t, 1) = 1; my $n = select(my $out = $in, undef, undef, undef); next if $n < 0 && $!{EINTR}; if ($n < 0 || (vec($out, $c, 1) && !vec($out, $t, 1)))', `my $in = ""; vec($in, $t, 1) = 1; my $n = select(my $out = $in, undef, undef, ${every}); exit 0 if $n > 0; next if -d "/proc/$caller"; if (1)`);
const FAULTS = [["once a second", byPid("1")], ["every 0.1 s", byPid("0.1")]];

let bad = 0;
const runs = (what, plant, root, n, want, says) => {
  writeFileSync(join(dir, "step-root.sh"), root);
  const text = `${setup}
  local i
  for i in $(seq ${n}); do
    set +e
    ( set -e
${plant}
    )
    echo "RUN $?"
    echo "LEFT $(sudo -n ls -A "$STEP_LEDGERS" | wc -l) $(pgrep -c -f -- "--write $RUNNER_TEMP/runs/reuse" || true)"
    set -e
  done
}
lock
`;
  writeFileSync(join(dir, "lock-sudo.sh"), text);
  const at = Date.now();
  const r = spawnSync("/usr/bin/bash", [join(dir, "lock-sudo.sh")], { encoding: "utf8", maxBuffer: 1 << 28 });
  const ends = r.stdout.split("\n").filter((l) => /^RUN \d+$/.test(l));
  const passed = ends.filter((l) => l === "RUN 0").length;
  const lost = r.stdout.split("\n").filter((l) => l.includes("the pid was taken before the plant took it")).length;
  const left = r.stdout.split("\n").filter((l) => l.startsWith("LEFT ") && l !== "LEFT 0 0").length;
  const told = says === undefined ? n : (r.stdout + r.stderr).split("\n").filter((l) => l.includes(says)).length;
  const ok = r.status === 0 && ends.length === n && passed === want && left === 0 && told === n;
  if (!ok) bad++;
  console.log(`== ${what}: ${passed} of ${ends.length} runs passed (${n} asked), ${says === undefined ? "" : `${told} said ${says}, `}${left} left something, ${lost} tries lost the pid, ${Math.round((Date.now() - at) / n)} ms a run${ok ? "" : ", NOT AS EXPECTED"}`);
  const said = [...new Set((r.stdout + r.stderr).split("\n").filter((l) => l && !/^RUN \d+$/.test(l)))];
  for (const l of said.slice(0, 8)) console.log(`   ${l.slice(0, 400).replaceAll("::", ": :")}`);
};
console.log(process.arch, `${cpus().length} CPUs`, spawnSync("uname", ["-r"], { encoding: "utf8" }).stdout.trim());
runs("the plant, alone", now, step, 100, 100);
const hogs = cpus().flatMap(() => [0, 1].map(() => spawn("/usr/bin/perl", ["-e", "alarm 2400; 1 while 1"], { stdio: "ignore" })));
runs("the plant, beside the busy loops", now, step, 100, 100);
for (const h of hogs) h.kill("SIGKILL");
for (const [where, at] of GAPS) runs(`the plant, root held up 3 s ${where}`, held(now, at), step, at === TAKE ? 10 : 3, at === TAKE ? 10 : 3);
for (const [every, root] of FAULTS) {
  runs(`the plant, against the pid alone ${every}`, now, root, 5, 0, "(taken alive)");
  for (const [where, at] of GAPS) runs(`the plant, against the pid alone ${every}, root held up 3 s ${where}`, held(now, at), root, at === TAKE ? 5 : 2, 0, "(taken alive)");
  runs(`dae21436's plant, against the pid alone ${every}, root held up 3 s before it takes the pid`, held(prev, TAKE), root, 3, 3);
}
runs("main's plant, root held up before it takes the pid", oldHeld, step, 3, 0);
runs("the plant, its process gone at once", swap(now, '"/usr/bin/sleep", "900"', '"/usr/bin/sleep", "0.01"'), step, 3, 0, "(taken-and-lost ended)");
runs("the plant, failing with the caller and the watcher stopped", swap(now, GAPS[1][1], `die "planted\\n"; ${GAPS[1][1]}`), step, 3, 0, "(not-taken ended)");
runs("the plant, failing with the watcher stopped", swap(now, GAPS[4][1], `die "planted\\n"; ${GAPS[4][1]}`), step, 3, 0, "(not-taken ended)");
process.exitCode = bad === 0 ? 0 : 1;
