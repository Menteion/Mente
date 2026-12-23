// Throwaway, never for main: the plant of a reused pid of benchmark/harness/lock-sudo.sh, run again and
// again, as main holds it (old-plant.txt) and as this branch does, alone and beside two busy loops for
// each CPU, then with root held up between the caller's end and the next process, and last against a
// root half whose watcher knows its caller by the pid alone, which the plant must find.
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
const nowHeld = swap(now, "my $tid = pack(", "select(undef, undef, undef, 3); my $tid = pack(");
const oldWrite = '      echo "$((c - 1))" > /proc/sys/kernel/ns_last_pid\n';
const oldHeld = swap(old, oldWrite, `      exec {held}<> <(:)\n${oldWrite}      read -r -t 3 -u "$held" || true\n`);
const step = readFileSync("benchmark/harness/step-root.sh", "utf8");
const byPid = swap(step, 'my $in = ""; vec($in, $c, 1) = 1; vec($in, $t, 1) = 1; my $n = select(my $out = $in, undef, undef, undef); next if $n < 0 && $!{EINTR}; if ($n < 0 || (vec($out, $c, 1) && !vec($out, $t, 1)))', 'my $in = ""; vec($in, $t, 1) = 1; my $n = select(my $out = $in, undef, undef, 1); exit 0 if $n > 0; next if -d "/proc/$caller"; if (1)');

let bad = 0;
const runs = (what, plant, root, n, want) => {
  writeFileSync(join(dir, "step-root.sh"), root);
  const text = `${setup}
  local i
  for i in $(seq ${n}); do
    set +e
    ( set -e
${plant}
    )
    echo "RUN $?"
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
  const ok = r.status === 0 && ends.length === n && (want === undefined || passed === want);
  if (!ok) bad++;
  console.log(`== ${what}: ${passed} of ${ends.length} runs passed (${n} asked), ${lost} tries lost the pid, ${Math.round((Date.now() - at) / n)} ms a run${ok ? "" : ", NOT AS EXPECTED"}`);
  const said = [...new Set((r.stdout + r.stderr).split("\n").filter((l) => l && !/^RUN \d+$/.test(l)))];
  for (const l of said.slice(0, 8)) console.log(`   ${l.slice(0, 400).replaceAll("::", ": :")}`);
};
console.log(process.arch, `${cpus().length} CPUs`, spawnSync("uname", ["-r"], { encoding: "utf8" }).stdout.trim());
runs("now, alone", now, step, 100, 100);
runs("before, alone", old, step, 40);
const hogs = cpus().flatMap(() => [0, 1].map(() => spawn("/usr/bin/perl", ["-e", "alarm 2400; 1 while 1"], { stdio: "ignore" })));
runs("now, beside the busy loops", now, step, 100, 100);
runs("before, beside the busy loops", old, step, 40);
for (const h of hogs) h.kill("SIGKILL");
runs("now, root held up for 3 s between", nowHeld, step, 5, 5);
runs("before, root held up between", oldHeld, step, 3, 0);
runs("now, against a watcher that knows its caller by the pid alone", now, byPid, 3, 0);
process.exitCode = bad === 0 ? 0 : 1;
