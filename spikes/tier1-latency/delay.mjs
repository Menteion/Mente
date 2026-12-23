// Throwaway, never for main: the storm of give_back's test with its shell held up right after the
// storm starts, with the handler set before the storm (as it stands) and after it (as it was).
//
//   node delay.mjs <runs of each>
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const FILE = "benchmark/harness/harness.test.ts";
const kept = readFileSync(FILE, "utf8");
const once = (text, from, to) => {
  if (text.split(from).length !== 2) throw new Error(`not once: ${from}`);
  return text.split(from).join(to);
};
const TRAP = "trap stop TERM INT HUP ALRM USR1 USR2\n";
const START = "exit() { :; }\n" + TRAP + "/usr/bin/perl -e 'use Time::HiRes";
const WAIT = "until $stopped; do :; done\n";
const HELD = 'storm=$!\nfor ((d = 0; d < 300000; d++)); do :; done\ndisown "$storm"\n';
const was = once(once(kept, START, START.replace(TRAP, "")), WAIT, `until $stopped; do ${TRAP.trim()}; done\n`);
const held = (text) => once(text, 'storm=$!\ndisown "$storm"\n', HELD);
const NAME = "sandbox-root.sh gives the working directory back though";
const run = (what, text, n, want) => {
  writeFileSync(FILE, text);
  let passed = 0;
  let said = "";
  for (let i = 0; i < n; i++) {
    const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=^${NAME.replace(".", "\\.")}`, FILE], { encoding: "utf8" });
    const ok = r.status === 0 && new RegExp(`^ok \\d+ - ${NAME.replace(".", "\\.")}`, "m").test(r.stdout);
    if (ok) passed++;
    else said ||= r.stdout.split("\n").filter((l) => /none \(|given back|Error/.test(l)).slice(0, 4).join("\n");
  }
  const right = passed === (want ? n : 0);
  console.log(`== ${what}: ${passed} of ${n} runs passed${right ? "" : ", NOT AS EXPECTED"}\n${said}`);
  return right ? 0 : 1;
};
const n = Number(process.argv[2]);
let bad = 0;
try {
  bad += run("the handler after the storm, the shell held up", held(was), n, false);
  bad += run("the handler before the storm, the shell held up", held(kept), n, true);
} finally {
  writeFileSync(FILE, kept);
}
process.exitCode = bad === 0 ? 0 : 1;
