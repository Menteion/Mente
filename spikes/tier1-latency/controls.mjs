// Throwaway, never for main: whether two controls of benchmark/harness/harness.test.ts can be made to
// break in every round, by a signal placed where bash 5.2 breaks and not sent at some time.
//
//   node controls.mjs <rounds>
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";

const ROUNDS = Number(process.argv[2]);
const cutOf = (file, what) => {
  const found = [...readFileSync(join("benchmark", "harness", file), "utf8").matchAll(what)];
  if (found.length !== 1) throw new Error(`${file} holds ${what} ${found.length} times`);
  return found[0][0];
};
const once = (text, from, to) => {
  if (text.split(from).length !== 2) throw new Error(`not once: ${from}`);
  return text.split(from).join(to);
};
const LIVES = cutOf("mounts.sh", /^mente_child_lives\(\) \{\n[\s\S]*?\n\}\n/gm);
const RUNNING = (half) => cutOf(half, /^running\(\) \{ mente_child_lives "\$ns"; \}\n/gm);
const STOP = (half) => cutOf(half, /^stop\(\) \{\n[\s\S]*?\n\}\n/gm);
const LOOP = (half) => cutOf(half, /^while :; do\n  wait -- "\$ns"\n  status=\$\?\n  running \|\| break\ndone\n/gm);
const GIVE = cutOf("sandbox-root.sh", /^give_back\(\) \{\n[\s\S]*?\n\}\n/gm);
const CONTROL = once(GIVE, "  trap '' TERM INT HUP ALRM USR1 USR2 PIPE\n", "  trap '' PIPE\n");
const KICK = '$(kill -TERM "$$")';
const place = (text, word) => once(text, "$(seq 100)", word);

const bash = (script, env = {}, stdio) => {
  const r = spawnSync("/usr/bin/bash", ["--noprofile", "--norc", "-c", script], {
    encoding: "utf8", env: { PATH: "/usr/bin:/bin", ...env }, timeout: 20_000, killSignal: "SIGKILL", stdio,
  });
  const err = r.stderr.split("\n").map((l) => l.replace(/^.*line \d+: /, "").slice(0, 90));
  return `${r.stdout.trim() || `nothing printed (${r.status ?? r.signal})`} | ${err[0]}`;
};
const tally = (what, round) => {
  const seen = new Map();
  const t = Date.now();
  for (let i = 0; i < ROUNDS; i++) {
    const w = round();
    seen.set(w, (seen.get(w) ?? 0) + 1);
  }
  console.log(` ${what} (${((Date.now() - t) / ROUNDS).toFixed(1)} ms a round)`);
  for (const [w, n] of [...seen].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  ${String(n).padStart(5)}  ${w}`);
};

const give = (text, calls) => () =>
  bash(`${LIVES}${RUNNING("sandbox-root.sh")}${STOP("sandbox-root.sh")}${text}ns=""
stopped=false
run_uid=1 uid=2 workdir=/none given_back=0
pgrep() { return 1; }
chown() { given_back=$((given_back + 1)); }
exit() { :; }
for ((i = 0; i < ${calls}; i++)); do
  trap stop TERM INT HUP ALRM USR1 USR2
  give_back
done
echo "given back $given_back of ${calls}, stopped $stopped"`);
const both = (calls, word) => {
  console.log(`== give_back, ${calls} calls, its list written ${word}`);
  tally("control", give(place(CONTROL, word), calls));
  tally("real", give(place(GIVE, word), calls));
};

console.log(spawnSync("/usr/bin/bash", ["--version"], { encoding: "utf8" }).stdout.split("\n")[0], process.arch, `${cpus().length} CPUs`);
both(1, `${KICK}$(seq 100)`);
both(100, `${KICK}$(seq 100)`);
both(100, "$(seq 100)");
both(1, '$(kill -TERM "$$"; seq 100)');

// The twin: waitpid as the kernel gives it back with a signal pending. The blocking call lets the
// child end, takes its exit, and raises SIGTERM before it returns, once.
const work = mkdtempSync(join(tmpdir(), "mente-controls-"));
writeFileSync(join(work, "shim.c"), `#define _GNU_SOURCE
#include <dlfcn.h>
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>
pid_t waitpid(pid_t pid, int *status, int options) {
  static pid_t (*real)(pid_t, int *, int);
  static int done;
  if (!real) real = (pid_t (*)(pid_t, int *, int))dlsym(RTLD_NEXT, "waitpid");
  if (done || (options & WNOHANG)) return real(pid, status, options);
  done = 1;
  if (write(9, "x", 1) != 1) _exit(97);
  pid_t got = real(pid, status, options);
  if (got > 0) raise(SIGTERM);
  return got;
}
`);
const shim = join(work, "shim.so");
const cc = spawnSync("/usr/bin/cc", ["-shared", "-fPIC", "-O1", "-o", shim, join(work, "shim.c"), "-ldl"], { encoding: "utf8" });
if (cc.status !== 0) throw new Error(`cc: ${cc.error ?? cc.stderr}`);
spawnSync("/usr/bin/mkfifo", [join(work, "fifo")]);
const TABLE = `running() {
  local live
  live="$(jobs -rp)"
  [[ $'\\n'"$live"$'\\n' == *$'\\n'"$ns"$'\\n'* ]]
}
`;
const wait = (reader, half, shimmed) => () =>
  bash(`${reader}${STOP(half)}unset LD_PRELOAD
stopped=false
ns=""
exec 9<> ${join(work, "fifo")}
trap stop TERM
/usr/bin/head -c 1 <&9 > /dev/null 2>&1 &
ns=$!
${shimmed ? "" : "printf x >&9\n"}n=0
over=false
${LOOP(half).replace("  running || break\n", '  running || break\n  n=$((n + 1))\n  if [ "$n" -ge 200 ]; then over=true; break; fi\n')}if $over && [ ! -e "/proc/$ns" ]; then echo "lost, stopped $stopped"
elif $over; then echo "stuck, stopped $stopped"
else echo "ended, stopped $stopped, status $status"
fi`, shimmed ? { LD_PRELOAD: shim } : {});
const twin = () => {
  for (const half of ["step-root.sh", "sandbox-root.sh"]) {
    for (const shimmed of [true, false]) {
      console.log(`== the wait loop, ${half}, ${shimmed ? "with the shim" : "no signal"}`);
      tally("control (the job table)", wait(TABLE, half, shimmed));
      tally("real (the kernel)", wait(`${LIVES}${RUNNING(half)}`, half, shimmed));
    }
  }
};
twin();

console.log("\n== all again beside two busy loops for each CPU");
const hogs = cpus().flatMap(() => [0, 1].map(() => spawn("/usr/bin/perl", ["-e", "alarm 900; 1 while 1"], { stdio: "ignore" })));
both(1, `${KICK}$(seq 100)`);
twin();
for (const h of hogs) h.kill("SIGKILL");
