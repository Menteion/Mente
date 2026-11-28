// The local limits, proved on the machine they guard (tools/local-limits.mjs, tools/capped.ps1):
// a process that allocates without end dies alone at its limit; a command past its time ends with
// every process it started; a third build waits while two hold the machine's slots; a slot whose
// holder is killed is free at once; outside a checkout of this repository, menteOnly leaves a
// command untouched; every argument arrives as given; a grandchild started through Windows
// PowerShell stays in the job; the command ends with the process that started its wrapper; and the
// raw-build hook refuses when it cannot read its event. Windows only, but for the hook: elsewhere
// nothing is bounded, and these are skipped.
//
//   node --test tools/local-limits.test.mjs
//
// Each proof runs at small limits, so that it costs the machine little: 1 GB, a few seconds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MESSAGES, SLOT_HELD, acquireSlot, gatesDir, mainCheckout } from "./local-limits.mjs";
import { bootstrapText, mainCheckoutWords } from "./gate-entries/verify.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const skip = process.platform !== "win32" && "the local limits bound processes on Windows alone";
// One of the machine's slots for this file, whose proofs allocate up to the build limits and run
// cargo.mjs: under the quick checks, the slot they hold covers it and every process it starts
// (SLOT_HELD), so none waits for a second one, as the runner's proof did on 2026-11-22; run alone,
// it takes one, as a build does, and the budget holds either way.
acquireSlot("node --test tools/local-limits.test.mjs", { say: () => {} });

/// The environment of a process that takes slots of `dir`, a stand-in's: no claim of this file's.
const standIn = (dir, extra = {}) => {
  const env = { ...process.env, MENTE_SLOTS_DIR: dir, ...extra };
  if (!(SLOT_HELD in extra)) delete env[SLOT_HELD];
  return env;
};

/// Runs `run` through local-limits' runCapped under `limits`, from a node process of its own in
/// `cwd`, as the tools do: its status, output and time; or, with `wait` false, that process.
function viaRunCapped(run, limits, { wait = true, cwd = ROOT, menteOnly = false } = {}) {
  const script = `import(${JSON.stringify(new URL("./local-limits.mjs", import.meta.url).href)}).then((m)=>process.exit(m.runCapped(JSON.parse(process.env.TEST_RUN),JSON.parse(process.env.TEST_LIMITS),{menteOnly:process.env.TEST_MENTE_ONLY==="1"})))`;
  const env = { ...process.env, TEST_RUN: JSON.stringify(run), TEST_LIMITS: JSON.stringify(limits), TEST_MENTE_ONLY: menteOnly ? "1" : "0" };
  if (!wait) return spawn(process.execPath, ["-e", script], { env, cwd, stdio: "ignore" });
  const started = Date.now();
  const r = spawnSync(process.execPath, ["-e", script], { env, cwd, encoding: "utf8", timeout: 120000 });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout, ms: Date.now() - started };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Slots of a directory of their own are for stand-ins alone, which need none: a test file that
// set them for its whole process would run its real work outside the machine's budget, and leave
// the directory behind. The slot its tree holds covers it instead (SLOT_HELD).
test("no test file of the tools takes slots of its own for its whole process", () => {
  const files = fs.readdirSync(HERE).filter((name) => name.endsWith(".test.mjs"));
  assert.ok(files.includes("quick.test.mjs") && files.includes("push.test.mjs"));
  for (const name of files) {
    const text = fs.readFileSync(path.join(HERE, name), "utf8");
    assert.doesNotMatch(text, /^process\.env\.MENTE_SLOTS_DIR\s*=/m, `${name} runs its processes outside the machine's build slots`);
  }
});

test("a process that allocates without end dies alone at its limit, which the wrapper names", { skip }, () => {
  // The loop stops itself at 2 GB, so that a cap that holds nothing fails this proof without
  // taking the machine down (the first design's children were born outside the job: the desktop
  // app's job, which the shell is in, lets them break away).
  const r = viaRunCapped([process.execPath, "-e", "const a=[];let n=0;try{for(;;){if(n*64>=2048){console.log('not refused at 2048 MB');process.exit(8)}a.push(Buffer.alloc(1<<26));n++}}catch(e){console.log(`refused after ${n*64} MB`);process.exit(7)}"], { processGB: 1, jobGB: 2, minutes: 1 });
  assert.equal(r.status, 7, r.out);
  const mb = Number(/refused after (\d+) MB/.exec(r.out)?.[1]);
  assert.ok(mb > 0 && mb < 1024, `allocated ${mb} MB under a limit of 1 GB: ${r.out}`);
  assert.match(r.out, /capped: a process of .* reached its limit of 1 GB committed/);
});

test("a command past its time ends, with every process it started", { skip }, () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "capped-")), "child");
  const r = viaRunCapped([process.execPath, "-e", "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},600000)'],{stdio:'ignore'});require('fs').writeFileSync(process.argv[1],String(c.pid));setTimeout(()=>{},600000)", file], { processGB: 1, jobGB: 2, minutes: 0.05 });
  assert.equal(r.status, 124, r.out);
  assert.ok(r.ms < 30000, `it took ${r.ms} ms to stop a command at 3 s`);
  assert.match(r.out, /capped: stopped .* at its limit of 0.05 minutes/);
  const child = Number(fs.readFileSync(file, "utf8"));
  assert.ok(child > 0 && !alive(child), `the command's child ${child} outlived it`);
});

test("outside a checkout of this repository, menteOnly leaves a command untouched", { skip }, () => {
  const wait = [process.execPath, "-e", "setTimeout(()=>{},4000)"];
  const limits = { processGB: 1, jobGB: 2, minutes: 0.02 };
  assert.equal(viaRunCapped(wait, limits, { menteOnly: true }).status, 124, "menteOnly left a command in the repository unbounded");
  assert.equal(viaRunCapped(wait, limits, { menteOnly: true, cwd: os.tmpdir() }).status, 0, "menteOnly bounded a command outside the repository");
});

/// A process that takes a slot in `dir` and holds it for `ms`, and says "held <slot>" once it has.
function holder(dir, ms) {
  const script = `import(${JSON.stringify(new URL("./local-limits.mjs", import.meta.url).href)}).then((m)=>{const s=m.acquireSlot("test holder");console.log("held "+s.slot);setTimeout(()=>s.release(),${ms})})`;
  const child = spawn(process.execPath, ["-e", script], { env: standIn(dir), stdio: ["ignore", "pipe", "inherit"] });
  const held = new Promise((done) =>
    child.stdout.on("data", (d) => {
      const m = /held (\d)/.exec(String(d));
      if (m) done(Number(m[1]));
    }),
  );
  return { child, held, ended: new Promise((done) => child.on("exit", done)) };
}

/// Takes a slot of `dir` in a process of its own, as a third build would, with `extra` in its
/// environment: the slot it got, how long it took, whether it said it was waiting, and whether the
/// slot of the tree it was started in covered it.
function third(dir, extra = {}) {
  const script = `import(${JSON.stringify(new URL("./local-limits.mjs", import.meta.url).href)}).then((m)=>{const t=Date.now();let waited=false;const s=m.acquireSlot("third",{pollMs:100,say:()=>{waited=true}});console.log(JSON.stringify({slot:s.slot,ms:Date.now()-t,waited,covered:s.covered}))})`;
  const r = spawnSync(process.execPath, ["-e", script], { env: standIn(dir, extra), encoding: "utf8", timeout: 60000 });
  return JSON.parse(r.stdout.trim());
}

test("a third build waits while two hold the machine's slots, and takes the first freed", { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slots-"));
  try {
    const a = holder(dir, 3000);
    const b = holder(dir, 60000);
    await Promise.all([a.held, b.held]);
    const got = third(dir);
    b.child.kill();
    await Promise.all([a.ended, b.ended]);
    assert.equal(got.waited, true, "the third build did not wait");
    assert.ok(got.ms >= 1500, `the third build waited ${got.ms} ms for a slot held 3 s`);
    assert.ok(got.slot === 1 || got.slot === 2, JSON.stringify(got));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("a slot a process holds covers every process it starts, which takes none and waits for none, and only while that slot of the same directory is held", { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slots-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "slots-"));
  try {
    const a = holder(dir, 60000);
    const b = holder(dir, 60000);
    const [sa, sb] = await Promise.all([a.held, b.held]);
    // Started within the holder of sb: covered, while both slots are held.
    const within = third(dir, { [SLOT_HELD]: `${sb} ${dir}` });
    assert.deepEqual([within.covered, within.waited, within.slot], [true, false, sb]);
    a.child.kill();
    await a.ended;
    // A claim of a slot no process holds covers nothing, nor one of another directory: each takes
    // the slot freed, as a build does.
    const free = third(dir, { [SLOT_HELD]: `${sa} ${dir}` });
    assert.deepEqual([free.covered, free.slot], [false, sa]);
    const elsewhere = third(dir, { [SLOT_HELD]: `${sb} ${other}` });
    assert.deepEqual([elsewhere.covered, elsewhere.slot], [false, sa]);
    b.child.kill();
    await b.ended;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    fs.rmSync(other, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test("every argument reaches the command as it was given, whatever PowerShell would make of it", { skip }, () => {
  // The review of 8f03074: through `pwsh -File`, `--skip=mir_run::coverage::` arrived as two
  // arguments, and `-x:` and `--%` vanished, so a check could run another set of tests.
  const args = ["--skip=mir_run::coverage::", "-Clink-arg=/STACK:8000000", "-x:", "--%", "", "a b", 'q"uote', "back\\slash\\", "-ProcessGB", "--", "%PATH%", "$env:PATH"];
  // A script file, after which node reads every argument as the script's.
  const echo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "capped-")), "echo.js");
  fs.writeFileSync(echo, "console.log(JSON.stringify(process.argv.slice(2)))\n");
  const r = viaRunCapped([process.execPath, echo, ...args], { processGB: 1, jobGB: 2, minutes: 1 });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1)), args);
});

test("a grandchild started through Windows PowerShell stays in the job", { skip }, () => {
  // The review of 8f03074: the Store's pwsh, started inside the job, leaves it with every process
  // it starts. Windows PowerShell does not; the grandchild below allocates without end under 1 GB.
  const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const grandchild = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "capped-")), "grow.js");
  fs.writeFileSync(grandchild, "const a=[];let n=0;try{for(;;){if(n*64>=2048){console.log('not refused at 2048 MB');process.exit(8)}a.push(Buffer.alloc(1<<26));n++}}catch(e){console.log(`refused after ${n*64} MB`);process.exit(7)}\n");
  const r = viaRunCapped([powershell, "-NoProfile", "-NonInteractive", "-Command", `& '${process.execPath}' '${grandchild}'; exit $LASTEXITCODE`], { processGB: 1, jobGB: 2, minutes: 1 });
  const mb = Number(/refused after (\d+) MB/.exec(r.out)?.[1]);
  assert.ok(mb > 0 && mb < 1024, `the grandchild allocated ${mb} MB under a limit of 1 GB: ${r.out}`);
});

test("when the process that started the wrapper ends, the command ends with it", { skip }, async () => {
  // The review of 8f03074: a killed slot holder left its wrapper and the build running, its slot
  // already free.
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "capped-")), "pid");
  const parent = viaRunCapped([process.execPath, "-e", "require('fs').writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},600000)", file], { processGB: 1, jobGB: 2, minutes: 10 }, { wait: false });
  for (let k = 0; k < 100 && !fs.existsSync(file); k++) await new Promise((done) => setTimeout(done, 100));
  const command = Number(fs.readFileSync(file, "utf8"));
  assert.ok(command > 0 && alive(command), "the command did not start");
  parent.kill("SIGKILL");
  let gone = false;
  for (let k = 0; k < 100 && !gone; k++) {
    await new Promise((done) => setTimeout(done, 100));
    gone = !alive(command);
  }
  if (!gone) process.kill(command);
  assert.ok(gone, "the command outlived the process that started its wrapper by 10 s");
});

test("a capped command may not be the Store's pwsh, and is told what to run instead", { skip }, () => {
  // Norman, 2026-11-22: the Store's PowerShell 7 stays, and Mente closes its way out of the job.
  const limits = { processGB: 1, jobGB: 2, minutes: 1 };
  const store = path.join(process.env.LOCALAPPDATA ?? "C:\\Users\\x\\AppData\\Local", "Microsoft", "WindowsApps", "pwsh.exe");
  for (const program of ["pwsh", "PWSH.EXE", store, "C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.0.0_x64__8wekyb3d8bbwe\\pwsh.exe"]) {
    const r = viaRunCapped([program, "-NoProfile", "-Command", "exit 0"], limits);
    assert.equal(r.status, 2, `${program}: ${r.out}`);
    assert.match(r.out, /C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe instead/, program);
  }
});

test("a capped child that starts pwsh by name finds none on its PATH", { skip }, () => {
  // The App Execution Alias directory, where the Store's pwsh is found by name, is off the capped
  // PATH: a test that starts `pwsh` cannot take its processes out of the job.
  const r = viaRunCapped([process.execPath, "-e", "const r=require('child_process').spawnSync('pwsh',['-NoProfile','-Command','exit 0']);console.log(r.error?r.error.code:'started '+r.status)"], { processGB: 1, jobGB: 2, minutes: 1 });
  assert.equal(r.status, 0, r.out);
  assert.match(r.stdout, /^ENOENT$/m, `a capped child started pwsh by name: ${r.out}`);
});

test("cargo's runner hands a binary its arguments as given, bounded in this repository and untouched elsewhere", { skip }, () => {
  // tools/capped.mjs, as ~/.cargo/config.toml names it, with no slot: in a checkout of this
  // repository the command runs through capped.ps1, which sets the slot's share of the cores;
  // elsewhere it runs as cargo gave it.
  const echo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "capped-")), "echo.js");
  fs.writeFileSync(echo, "console.log(JSON.stringify([process.env.CARGO_BUILD_JOBS ?? null, ...process.argv.slice(2)]))\n");
  const args = ["--skip=mir_run::coverage::", "-Clink-arg=/STACK:8000000", "--%", ""];
  const env = { ...process.env };
  delete env.CARGO_BUILD_JOBS;
  const runner = (cwd) => {
    const r = spawnSync(process.execPath, [path.join(HERE, "capped.mjs"), "--mente-only", "--", process.execPath, echo, ...args], { cwd, env, encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    return JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1));
  };
  const [jobs, ...inside] = runner(ROOT);
  assert.deepEqual(inside, args);
  assert.ok(Number(jobs) > 0, "cargo's runner left a binary of this repository unbounded");
  assert.deepEqual(runner(os.tmpdir()), [null, ...args], "cargo's runner changed a command outside this repository");
});

test("when a parent that is not node ends, the wrapper ends the command too", { skip }, async () => {
  // node's own children die with it (libuv keeps them in a job of its own), so the test above
  // passes through that alone; here the wrapper's parent is a Windows PowerShell, killed while the
  // test's node, whose job holds the wrapper too, lives on: only the wrapper's watch of its parent
  // ends the command.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capped-"));
  const file = path.join(dir, "pid");
  const sleeper = path.join(dir, "sleep.js");
  fs.writeFileSync(sleeper, "require('fs').writeFileSync(process.argv[2],String(process.pid));setTimeout(()=>{},600000)\n");
  const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const call = `$env:MENTE_CAPPED = (@{ command = @('${process.execPath}', '${sleeper}', '${file}'); processGB = 1; jobGB = 2; minutes = 10; parent = $PID } | ConvertTo-Json -Compress); & '${powershell}' -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '${path.join(HERE, "capped.ps1")}'`;
  const parent = spawn(powershell, ["-NoProfile", "-NonInteractive", "-Command", call], { stdio: "ignore" });
  for (let k = 0; k < 200 && !fs.existsSync(file); k++) await new Promise((done) => setTimeout(done, 100));
  const command = Number(fs.readFileSync(file, "utf8"));
  assert.ok(command > 0 && alive(command), "the command did not start");
  parent.kill("SIGKILL");
  let gone = false;
  for (let k = 0; k < 100 && !gone; k++) {
    await new Promise((done) => setTimeout(done, 100));
    gone = !alive(command);
  }
  if (!gone) process.kill(command);
  assert.ok(gone, "the command outlived the PowerShell that started its wrapper by 10 s");
});

/**
 * Whether a run of cargo.mjs got past cargo's runner: cargo ran, or the tools refused for git's
 * hooks alone (local-limits.mjs, requireHooks), which they read from their own checkout after the
 * runner, so that this proof of the runner holds whatever this machine's hooks are.
 */
/// Whether a copy of main's gates is installed here, which `current` says, not the entries a
/// bootstrap writes first: until one is, the tools keep today's working-tree gates (FALLBACK, until
/// the round's second pull request).
const COPY = fs.existsSync(path.join(gatesDir(ROOT), "current"));
/// The runner the tools require here: the gates' stable runner entry, or with no copy installed
/// the main checkout's tools/capped.mjs.
const ENTRY = (COPY ? path.join(gatesDir(ROOT), "entry", "capped.mjs") : path.join(mainCheckout(ROOT), "tools", "capped.mjs")).replace(/\\/g, "/");
const RUNNER_TAIL = COPY ? String.raw`\/mente-gates\/entry\/capped\.mjs` : String.raw`\/tools\/capped\.mjs`;

const pastRunner = (r) => r.status === 0 || (r.status === 2 && /core\.hooksPath/.test(r.stderr) && !/cargo's runner|_RUNNER is set/.test(r.stderr));

test("the tools refuse to run until cargo's runner is the gates' capped one, or today's while no copy is installed, and name the lines to add", { skip }, () => {
  // The review of round 4: CLAUDE.md called cargo's runner the wall, which nothing set or checked.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cargo-home-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER"));
  const cargo = () => spawnSync(process.execPath, [path.join(HERE, "cargo.mjs"), "--version"], { cwd: ROOT, env: { ...env, CARGO_HOME: home }, encoding: "utf8", timeout: 60000 });
  const none = cargo();
  assert.equal(none.status, 2, `${none.stdout}${none.stderr}`);
  assert.match(none.stderr, new RegExp(String.raw`\[target\.x86_64-pc-windows-msvc\]\nrunner = \["node", ".*${RUNNER_TAIL}", "--mente-only", "--"\]`));
  assert.ok(none.stderr.includes(path.join(home, "config.toml")), none.stderr);
  // A runner of another place set by the file is told the file's line, which names the gates' entry.
  const fileLine = `Norman changes the runner line, under [target.x86_64-pc-windows-msvc] in ${path.join(home, "config.toml")}, to:\n\nrunner = ["node", "${path.join(gatesDir(ROOT), "entry", "capped.mjs").replace(/\\/g, "/")}", "--mente-only", "--"]\n`;
  for (const [runner, what, words, fact] of [
    ['["node", "C:/nowhere/tools/capped.mjs", "--mente-only", "--"]', "a capped.mjs of another place", /cargo's runner names C:\/nowhere\/tools\/capped\.mjs, a runner of another place, not this repository's/, fileLine],
    ['["node", "' + ENTRY + '", "--"]', "no --mente-only", /cargo's runner on this laptop is/],
    ['"wine"', "another runner", /cargo's runner on this laptop is/],
  ]) {
    fs.writeFileSync(path.join(home, "config.toml"), `[build]\njobs = 12\n\n[target.x86_64-pc-windows-msvc]\nrunner = ${runner}\n`);
    const refused = cargo();
    assert.equal(refused.status, 2, `the tools ran with ${what}`);
    assert.match(refused.stderr, words, `the tools refused ${what} for another reason than the runner`);
    if (fact) assert.ok(refused.stderr.includes(fact), `the refusal of ${what} does not name the file's line: ${refused.stderr}`);
  }
  // The capped runner, but for another target: cargo would not use it here.
  fs.writeFileSync(path.join(home, "config.toml"), `[target.aarch64-pc-windows-msvc]\nrunner = ["node", "${ENTRY}", "--mente-only", "--"]\n`);
  const elsewhere = cargo();
  assert.equal(elsewhere.status, 2, "the tools ran with the capped runner set for another target");
  assert.match(elsewhere.stderr, /cargo's runner on this laptop is/, "the tools refused the runner of another target for another reason");
  fs.writeFileSync(path.join(home, "config.toml"), `[build]\njobs = 12\n\n[target.x86_64-pc-windows-msvc]\nrunner = ["node", "${ENTRY}", "--mente-only", "--"]\n`);
  const held = cargo();
  assert.ok(pastRunner(held), `${held.stdout}${held.stderr}`);
  if (held.status === 0) assert.match(held.stdout, /^cargo \d/);
  // The variable cargo reads before every file: the capped runner by it alone is held, and another
  // runner by it is refused whatever the file says, as cargo would run that one.
  const variable = (value, config) => {
    fs.writeFileSync(path.join(home, "config.toml"), config);
    return spawnSync(process.execPath, [path.join(HERE, "cargo.mjs"), "--version"], { cwd: ROOT, env: { ...env, CARGO_HOME: home, CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER: value }, encoding: "utf8", timeout: 60000 });
  };
  const capped = `node ${ENTRY} --mente-only --`;
  assert.ok(pastRunner(variable(capped, "")), "the capped runner set by CARGO_TARGET_..._RUNNER was refused");
  const good = `[target.x86_64-pc-windows-msvc]\nrunner = ["node", "${ENTRY}", "--mente-only", "--"]\n`;
  const over = variable("wine", good);
  assert.equal(over.status, 2, "another runner set by CARGO_TARGET_..._RUNNER passed over a capped one in the file");
  // The refusal names the variable, which is what to change, not the file, which is right (the
  // review of PR 195's last round).
  assert.match(over.stderr, /CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER is set to "wine"/);
  assert.match(over.stderr, new RegExp(String.raw`\nCARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER=node .*${RUNNER_TAIL} --mente-only --\n`));
});

/// The code of a function's source with the text of its strings and template literals left out, so
/// that a test reads its operators, never its words.
function codeOf(source) {
  let i = 0;
  let code = "";
  // Code, to its end or to the "}" that closes a template's expression.
  const readCode = () => {
    let depth = 0;
    while (i < source.length) {
      const c = source[i++];
      if (c === '"' || c === "'") {
        while (i < source.length && source[i] !== c) i += source[i] === "\\" ? 2 : 1;
        i++;
        code += " ";
      } else if (c === "`") readTemplate();
      else if (c === "{") (depth++, (code += c));
      else if (c === "}") {
        if (depth-- === 0) return;
        code += c;
      } else code += c;
    }
  };
  // A template literal's text, skipped, and the code of each of its expressions.
  const readTemplate = () => {
    while (i < source.length) {
      const c = source[i++];
      if (c === "\\") i++;
      else if (c === "`") return void (code += " ");
      else if (c === "$" && source[i] === "{") (i++, (code += " "), readCode());
    }
  };
  readCode();
  return code;
}

// The table of MESSAGES (local-limits.mjs): one row for each entry, the arguments of a case and the
// facts its message states, each written out here, never built by the tools' own words, so that a
// definition that drops a fact, or takes another entry's words, fails. `tells` is the fact that
// tells the entry from every other.
const FORMS_ROOT = path.join(os.tmpdir(), "forms");
const FORMS_MAIN = path.join(FORMS_ROOT, "work");
const FORMS_GATES = path.join(FORMS_MAIN, ".git", "mente-gates");
const slashed = (p) => p.replace(/\\/g, "/");
const REFRESH = path.join(FORMS_GATES, "entry", "refresh.mjs");
const HOOKS = slashed(path.join(FORMS_GATES, "entry", "hooks"));
const TODAY_HOOKS = slashed(path.join(FORMS_MAIN, "tools", "git-hooks"));
const FORMER = "C:/former/.git/mente-gates/entry";
const CONFIG = path.join(FORMS_ROOT, "cargo-home", "config.toml");
const PLACE = `runs the bootstrap from the main checkout, ${FORMS_MAIN}:`;
const SETS_HOOKS = `Norman runs, once, in his own terminal:\n\ngit config core.hooksPath "${HOOKS}"\n`;
const RUNNER_OF_ANOTHER_PLACE = `cargo's runner names ${FORMER}/capped.mjs, a runner of another place, not this repository's`;
const FORMS = {
  refreshEndedWith: { args: [REFRESH, 1, FORMS_GATES], tells: `the refresh entry ${REFRESH} ended with 1, not a refusal of its own: an entry that cannot load`, facts: [PLACE] },
  refreshDidNotStart: { args: [REFRESH, "spawnSync C:\\nowhere\\node.exe ENOENT", FORMS_GATES], tells: `the refresh entry ${REFRESH} did not start: spawnSync C:\\nowhere\\node.exe ENOENT: an entry that cannot load`, facts: [PLACE] },
  copyNotInstalled: { args: [FORMS_GATES], tells: `but no copy of main's gates is installed in ${FORMS_GATES}, so until the bootstrap git finds no hook there and holds no raw push`, facts: [PLACE] },
  refreshEntryMissing: { args: [FORMS_GATES, REFRESH], tells: `but the refresh entry ${REFRESH} is missing, so until the bootstrap git finds no hook there and holds no raw push`, facts: [PLACE] },
  hooksUnsetToday: { args: [HOOKS], tells: "core.hooksPath is not set, not the main checkout's hooks,", facts: [SETS_HOOKS] },
  hooksOtherToday: { args: ["tools/git-hooks", HOOKS], tells: 'core.hooksPath is "tools/git-hooks", not the main checkout\'s hooks,', facts: [SETS_HOOKS] },
  hooksUnsetEntry: { args: [HOOKS], tells: "core.hooksPath is not set, not the gates' stable hook entry,", facts: [SETS_HOOKS] },
  hooksOtherEntry: { args: ["tools/git-hooks", HOOKS], tells: 'core.hooksPath is "tools/git-hooks", not the gates\' stable hook entry,', facts: [SETS_HOOKS] },
  hooksElsewhere: { args: [`${FORMER}/hooks`, HOOKS], tells: `core.hooksPath is "${FORMER}/hooks", the gates' hook entry of another place, not this repository's,`, facts: [SETS_HOOKS] },
  noPrePush: { args: [TODAY_HOOKS, FORMS_GATES], tells: `core.hooksPath names ${TODAY_HOOKS}, which holds no pre-push hook;`, facts: [PLACE] },
  runnerElsewhereVariable: { args: [`${FORMER}/capped.mjs`, FORMS_GATES], tells: `Norman sets the variable cargo reads over every file:\n\nCARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER=node ${slashed(FORMS_GATES)}/entry/capped.mjs --mente-only --\n`, facts: [RUNNER_OF_ANOTHER_PLACE] },
  runnerElsewhereFile: { args: [`${FORMER}/capped.mjs`, CONFIG, FORMS_GATES], tells: `Norman changes the runner line, under [target.x86_64-pc-windows-msvc] in ${CONFIG}, to:\n\nrunner = ["node", "${slashed(FORMS_GATES)}/entry/capped.mjs", "--mente-only", "--"]\n`, facts: [RUNNER_OF_ANOTHER_PLACE] },
};

test("every message is one form with no branch of its own, held by facts written out in the test, one of which no other message states", () => {
  // The review of round 6: a branch inside a definition was held by nothing, since a test built its
  // expectation from the same definition. Each case is its own entry, so a test names the case.
  assert.deepEqual(Object.keys(FORMS).sort(), Object.keys(MESSAGES).sort(), "an entry of MESSAGES has no row here, or a row names no entry");
  const said = Object.fromEntries(Object.entries(FORMS).map(([key, row]) => [key, MESSAGES[key](...row.args)]));
  for (const [key, row] of Object.entries(FORMS)) {
    const code = codeOf(MESSAGES[key].toString());
    assert.doesNotMatch(code, /\?|\|\||&&|\bif\b|\bswitch\b/, `${key} branches inside its definition; each case is its own entry: ${code}`);
    for (const fact of [row.tells, ...row.facts]) assert.ok(said[key].includes(fact), `${key} does not state "${fact}":\n${said[key]}`);
    for (const other of Object.keys(FORMS)) {
      if (other !== key) assert.ok(!said[other].includes(row.tells), `${other} states what tells ${key}: "${row.tells}"`);
    }
  }
});

test("the test of every message reads a branch, wherever its definition writes one", () => {
  // The guard above, against a definition planted with each way of branching.
  for (const branch of ["(a) => `${a ? 1 : 2}`", "(a) => `${a || 1}`", "(a) => `${a && 1}`", "(a) => `${a ?? 1}`", "(a) => `${a?.b}`", "(a) => { if (a) return 1; return 2; }"]) {
    assert.match(codeOf(branch), /\?|\|\||&&|\bif\b|\bswitch\b/, branch);
  }
  // and never in the words of a message, which a branch's characters may stand in.
  assert.doesNotMatch(codeOf("(a) => `is it? ${a} || ${'b && c'} if`"), /\?|\|\||&&|\bif\b|\bswitch\b/);
});

test("each form of the words the messages share is held by facts written out in the test", () => {
  // Where the main checkout is: named where the gates stand in a .git, unnamed elsewhere.
  assert.equal(mainCheckoutWords(FORMS_GATES), `the main checkout, ${FORMS_MAIN}`);
  assert.equal(mainCheckoutWords(path.join(FORMS_ROOT, "bare.git", "mente-gates")), "the main checkout");
  assert.equal(mainCheckoutWords(null), "the main checkout");
  // The bootstrap line: with the URL a gate set declares, and with none.
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "forms-checkout-"));
  try {
    fs.mkdirSync(path.join(checkout, "tools"));
    fs.writeFileSync(path.join(checkout, "tools", "gate-set.json"), JSON.stringify({ url: "https://example.invalid/forms.git" }));
    const line = bootstrapText(null, { checkout });
    assert.ok(line.startsWith("git fetch -q origin; $c = (git ls-remote 'https://example.invalid/forms.git' refs/heads/main).Split()[0]; "), line);
    const none = bootstrapText(null);
    assert.ok(none.startsWith("the bootstrap line, with the https URL main's tools/gate-set.json declares, which no verified copy, no object of the local origin/main and no checkout here could give\n"), none);
    for (const text of [line, none]) assert.ok(text.includes('\n\nIt succeeded only if it ends with "mente-gates: installed main\'s gates at". A line from git beginning "fatal:" before it means'), text);
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

test("the hook's command refuses when the guard cannot load", () => {
  // The review of round 4: a guard that fails to load exits 1, which Claude Code lets pass.
  const command = JSON.parse(fs.readFileSync(path.join(ROOT, ".claude", "settings.json"), "utf8")).hooks.PreToolUse[0].hooks[0].command;
  const nowhere = fs.mkdtempSync(path.join(os.tmpdir(), "no-guard-"));
  const run = (dir, input) => spawnSync("bash", ["-c", command], { env: { ...process.env, CLAUDE_PROJECT_DIR: dir.replace(/\\/g, "/") }, input, encoding: "utf8", timeout: 30000 });
  const event = JSON.stringify({ tool_input: { command: "node tools/cargo.mjs test" } });
  assert.equal(run(nowhere, event).status, 2, "a guard that cannot load let the command through");
  assert.equal(run(ROOT, event).status, 0, "the guard refused a capped command");
  assert.equal(run(ROOT, JSON.stringify({ tool_input: { command: "cargo test" } })).status, 2, "the guard let a raw cargo test through");
});

test("a run longer than the ceiling of minutes is refused before it starts", { skip }, () => {
  const r = spawnSync(process.execPath, [path.join(HERE, "cargo.mjs"), "--minutes", "61", "--version"], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /--minutes takes a number above 0 and at most 60/);
});

test("the raw-build hook refuses when it cannot read its event, rather than let the command through", () => {
  for (const input of ["not json", "", '{"tool_input":{"command":42}}']) {
    const r = spawnSync(process.execPath, [path.join(HERE, "raw-build-guard.mjs")], { input, encoding: "utf8", timeout: 30000 });
    assert.equal(r.status, 2, `${JSON.stringify(input)}: status ${r.status}`);
    assert.match(r.stderr, /the raw-build guard/, JSON.stringify(input));
  }
  const ok = spawnSync(process.execPath, [path.join(HERE, "raw-build-guard.mjs")], { input: JSON.stringify({ tool_input: { command: "node tools/cargo.mjs test" } }), encoding: "utf8", timeout: 30000 });
  assert.equal(ok.status, 0, ok.stderr);
});

test("a slot whose holder is killed is free at once", { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slots-"));
  const a = holder(dir, 60000);
  const b = holder(dir, 60000);
  await Promise.all([a.held, b.held]);
  a.child.kill("SIGKILL");
  await a.ended;
  const got = third(dir);
  b.child.kill();
  await b.ended;
  assert.equal(got.waited, false, `the third build waited ${got.ms} ms for the slot of a killed holder`);
});
