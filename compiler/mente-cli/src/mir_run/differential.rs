//! The three execution paths compared on generated programs and on the conformance suite, and
//! soundness by execution (`docs/design-brief.md`, "The quality system", and exit criteria 4 and
//! 5 of "Every milestone ends when").
//!
//! Every call runs four ways: on the reference interpreter, which checks every obligation at run
//! time; on MIR lowered with every check kept, from the module checked without Tier 1; on MIR
//! from which the lowering leaves out each check Tier 1 proves; and as native code built from
//! that MIR. All four must print the same, traps included. The reference interpreter against
//! the MIR with every check finds a lowering bug, and MIR against native code a code-generation
//! bug. Where the reference interpreter and the MIR with every check trap alike but the MIR
//! without the proven checks does not, a check Tier 1 proved was reached and failed: a wrong
//! proof, which the report names with the obligations Tier 1 proved at that place.
//!
//! The unit tests run a few programs; CI runs many more in release, from a range of seeds the
//! environment gives, which a failure's report names so that it can be replayed:
//!
//! ```text
//! MENTE_GEN_FIRST_SEED=1234 MENTE_GEN_PROGRAMS=1 cargo test --release -p mente-cli -- --ignored --nocapture generated_programs_run_alike
//! ```

mod order;

use std::collections::BTreeMap;
use std::fs;
use std::panic::{self, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use mente_threads::parallel;

use mente_codegen::lower;
use mente_interp::{Limits, Stop};
use mente_sema::tier1::ObligationKind;
use mente_sema::CheckedModule;

use super::generate::{self, CallPlan, Mode};
use super::{containment, coverage};
use super::{native_within, reference_within, run_lowered, CallArgs, Printed, Referenced};

/// The reference interpreter's limits in a comparison, and in the coverage test's runs of the
/// calls the comparison makes (`coverage::reached_routed_runs`): a generated call does a few
/// thousand steps at most, far below MIR's own limit. The stack is no limit of these: item
/// 25's budget bounds every run alike.
pub(super) const STEPS: Limits = Limits {
    max_steps: 1_000_000,
    max_array: 1 << 24,
};

/// The calls a comparison makes of each public function unless `MENTE_GEN_CALLS` and
/// `MENTE_GEN_EXHAUSTIVE` say otherwise, and the coverage test's runs of routed clauses make
/// (`coverage::reached_routed_runs`): every combination of arguments where at most 256 exist, and
/// otherwise 12 calls, the extremes first.
pub(super) const PLAN: CallPlan = CallPlan {
    random: 12,
    exhaustive: 256,
};

/// How long native code may take on a call the reference interpreter finished within [`STEPS`],
/// which takes milliseconds: a call that runs longer is a code-generation bug.
const NATIVE_TIME: std::time::Duration = std::time::Duration::from_secs(20);

/// What a difference between the paths means.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Kind {
    /// The reference interpreter gave no outcome (`mente_interp::Failure`): it reached a state the
    /// checks rule out, panicked or did not start, so the interpreter, the checks or the harness is
    /// at fault, not the paths it is compared with.
    Reference,
    /// The reference interpreter trapped at a check Tier 1 proved, which the lowering left out.
    WrongProof,
    /// Leaving out the checks Tier 1 proved changed a result without the reference
    /// interpreter trapping.
    Erasure,
    /// The reference interpreter reached a value outside Tier 1's state at that point, or a
    /// point Tier 1 holds empty or unreachable, whether or not a check it proved failed there
    /// (`containment`).
    Containment,
    /// The MIR with every check differs from the reference interpreter, or did not lower.
    Lowering,
    /// Native code differs from the MIR it was built from, or did not build.
    Codegen,
    /// A phase panicked, or a module checked with Tier 1 and not without it.
    Crash,
}

#[derive(Clone, Debug)]
struct Finding {
    kind: Kind,
    call: String,
    detail: String,
}

/// What comparing one program gave.
#[derive(Clone, Debug, Default)]
struct Outcome {
    calls: u64,
    traps: u64,
    /// The calls that trap, by the trap's kind as the reference interpreter names it, each alike
    /// on the three paths where the call shows no finding.
    trapped: BTreeMap<String, u64>,
    /// Calls left out because they did not end within the reference interpreter's steps.
    unfinished: u64,
    proven: u64,
    unproven: u64,
    /// The points and the values of expressions the containment oracle held against Tier 1's
    /// claims.
    contained: (u64, u64),
    /// How long MIR and native code took, and the reference interpreter's traced runs with the
    /// containment oracle and Tier 1's claims it reads.
    timing: (std::time::Duration, std::time::Duration),
    findings: Vec<Finding>,
}

/// A call as `mn run` reads it.
fn show_call(f: &str, args: &[(bool, mente_interp::Value)]) -> String {
    let args: Vec<String> = args
        .iter()
        .map(|(m, v)| format!("{}{}", if *m { "mut " } else { "" }, v))
        .collect();
    format!("{}({})", f, args.join(", "))
}

fn show(p: &Printed) -> String {
    match p {
        Ok(lines) => lines.join("; "),
        Err(e) => format!("stops: {}", e),
    }
}

/// The kind, line and column of the trap a path printed, from `trap[kind] at line:col: ...`.
fn trap_at(p: &Printed) -> Option<(String, u32, u32)> {
    let rest = p.as_ref().err()?.strip_prefix("trap[")?;
    let (kind, rest) = rest.split_once("] at ")?;
    let (place, _) = rest.split_once(": ")?;
    let (line, col) = place.split_once(':')?;
    Some((kind.to_string(), line.parse().ok()?, col.parse().ok()?))
}

/// The obligation Tier 1 records for a run-time check of a trap's kind.
fn obligation_kind(trap: &str) -> Option<ObligationKind> {
    Some(match trap {
        "narrowing" => ObligationKind::Range,
        "refinement" => ObligationKind::Refinement,
        "division-by-zero" => ObligationKind::Divisor,
        "index-out-of-bounds" => ObligationKind::Index,
        "shift-amount" => ObligationKind::Shift,
        "requires" => ObligationKind::Requires,
        "ensures" => ObligationKind::Ensures,
        "invariant" => ObligationKind::Invariant,
        "decreases" => ObligationKind::Decreases,
        _ => return None,
    })
}

/// The obligations of a trap's kind Tier 1 proved on the trap's line: the proofs that left the
/// check out.
fn proofs_behind(module: &CheckedModule, trap: &str, line: u32) -> String {
    let Some(kind) = obligation_kind(trap) else {
        return format!("no obligation records a `{}` trap", trap);
    };
    let found: Vec<String> = module
        .functions
        .iter()
        .flatten()
        .flat_map(|f| &f.obligations)
        .filter(|o| o.kind == kind && o.span.line == line && o.proven)
        .map(|o| {
            format!(
                "{:?} at {}:{}{}",
                o.kind,
                o.span.line,
                o.span.col,
                if o.detail.is_empty() {
                    String::new()
                } else {
                    format!(" ({})", o.detail)
                }
            )
        })
        .collect();
    if found.is_empty() {
        format!("Tier 1 proved no {:?} obligation on line {}", kind, line)
    } else {
        format!("Tier 1 proved {}", found.join(", "))
    }
}

/// Compares every call on the four paths and reports each difference. `proved` is the module
/// as Tier 1 checked it, whose proofs the lowering uses; `kept`, the same module checked without
/// Tier 1, whose lowering keeps every check. `expected` holds each call's outcome on the
/// reference interpreter, from the run the containment oracle traces (`containment::check`),
/// so that each call runs there once. Native code is built in `scratch` when one is given.
fn compare_module(
    proved: &CheckedModule,
    kept: &CheckedModule,
    calls: &[CallArgs],
    expected: Vec<Referenced>,
    scratch: Option<&Path>,
) -> Outcome {
    let mut out = Outcome::default();
    for o in proved
        .functions
        .iter()
        .flatten()
        .flat_map(|f| &f.obligations)
    {
        if o.proven {
            out.proven += 1;
        } else {
            out.unproven += 1;
        }
    }
    let mut finding = |kind: Kind, call: &str, detail: String| {
        out.findings.push(Finding {
            kind,
            call: call.to_string(),
            detail,
        })
    };
    let lowered = match lower::lower(proved) {
        Ok(l) => l,
        Err(e) => {
            finding(Kind::Lowering, "", format!("not lowered: {}", e));
            return out;
        }
    };
    let every = match lower::lower(kept) {
        Ok(l) => l,
        Err(e) => {
            finding(
                Kind::Lowering,
                "",
                format!("not lowered without Tier 1: {}", e),
            );
            return out;
        }
    };
    // A call that does not end within the reference interpreter's steps, such as a loop that
    // never ends on its arguments, is left out: the paths count steps differently and native
    // code has no limit. A reference run the interpreter fails in is no outcome to compare with,
    // whatever MIR prints. Every other stop is compared as it prints.
    let mut calls_run = 0;
    let mut finished: Vec<(&CallArgs, Printed)> = Vec::new();
    for (c, expected) in calls.iter().zip(expected) {
        match expected {
            Ok(Ok(printed)) => finished.push((c, Ok(printed))),
            Ok(Err(Stop::OutOfSteps)) => out.unfinished += 1,
            Ok(Err(
                stop @ (Stop::Trap(_)
                | Stop::TooLarge(_)
                | Stop::NoFunction(_)
                | Stop::BadArguments(_)),
            )) => finished.push((c, Err(stop.to_string()))),
            Err(failure) => {
                calls_run += 1;
                finding(
                    Kind::Reference,
                    &show_call(&c.0, &c.1),
                    format!("the reference run fails: {}", failure),
                );
            }
        }
    }
    // A call the reference interpreter ends at the stack budget is compared on MIR, and not run
    // natively: native code counts no frame yet, and its stack ends at the system's guard page
    // (`core-calculus.md`, item 25, what the paths do not do yet).
    let native: Vec<usize> = (0..finished.len())
        .filter(|&k| trap_at(&finished[k].1).is_none_or(|(kind, _, _)| kind != "stack-overflow"))
        .collect();
    let natively = match scratch {
        Some(dir) if !native.is_empty() => {
            let list: Vec<CallArgs> = native.iter().map(|&k| finished[k].0.clone()).collect();
            match native_within(&lowered, &list, dir, "program", Some(NATIVE_TIME)) {
                Ok(all) => Some(all),
                Err(e) => {
                    finding(Kind::Codegen, "", format!("not built: {}", e));
                    None
                }
            }
        }
        _ => None,
    };
    let mut traps = 0;
    let mut trapped: BTreeMap<String, u64> = BTreeMap::new();
    for (k, ((f, args), expected)) in finished.into_iter().enumerate() {
        let call = show_call(f, args);
        let checked = run_lowered(&every, f, args.clone());
        let got = run_lowered(&lowered, f, args.clone());
        calls_run += 1;
        if let Some((kind, _, _)) = trap_at(&expected) {
            traps += 1;
            *trapped.entry(kind).or_default() += 1;
        }
        if checked != expected {
            finding(
                Kind::Lowering,
                &call,
                format!(
                    "the reference interpreter prints {}, MIR with every check {}",
                    show(&expected),
                    show(&checked)
                ),
            );
        } else if got != expected {
            match trap_at(&expected) {
                Some((trap, line, _)) => finding(
                    Kind::WrongProof,
                    &call,
                    format!(
                        "the reference interpreter and MIR with every check stop: {}; MIR \
                         without the checks Tier 1 proved prints {}; {}",
                        show(&expected),
                        show(&got),
                        proofs_behind(proved, &trap, line)
                    ),
                ),
                None => finding(
                    Kind::Erasure,
                    &call,
                    format!(
                        "the reference interpreter prints {}, MIR without the checks Tier 1 \
                         proved {}",
                        show(&expected),
                        show(&got)
                    ),
                ),
            }
        }
        let natively = natively
            .as_ref()
            .zip(native.iter().position(|&n| n == k))
            .map(|(all, j)| &all[j]);
        if let Some(printed) = natively {
            if *printed != got {
                finding(
                    Kind::Codegen,
                    &call,
                    format!("MIR prints {}, native code {}", show(&got), show(printed)),
                );
            }
        }
    }
    out.calls = calls_run;
    out.traps = traps;
    out.trapped = trapped;
    out
}

/// Runs `f` and turns a panic into a finding.
fn guarded(f: impl FnOnce() -> Outcome) -> Outcome {
    match panic::catch_unwind(AssertUnwindSafe(f)) {
        Ok(o) => o,
        Err(e) => {
            let message = mente_interp::panic_message(&*e);
            Outcome {
                findings: vec![Finding {
                    kind: Kind::Crash,
                    call: String::new(),
                    detail: format!("panicked: {}", message),
                }],
                ..Outcome::default()
            }
        }
    }
}

/// Checks `src` with Tier 1 and without, makes the calls `plan` gives with `seed`, and compares
/// them; `Err` with the first code of each diagnostic when the program does not check.
fn compare_source(
    src: &str,
    seed: u64,
    plan: CallPlan,
    scratch: Option<&Path>,
) -> Result<Outcome, Vec<String>> {
    let checked = panic::catch_unwind(|| mente_sema::check_program(src));
    let proved = match checked {
        Ok(Ok(m)) => m,
        Ok(Err(diagnostics)) => {
            return Err(diagnostics.iter().map(|d| d.code.to_string()).collect());
        }
        Err(_) => {
            return Ok(Outcome {
                findings: vec![Finding {
                    kind: Kind::Crash,
                    call: String::new(),
                    detail: "the checker panicked".into(),
                }],
                ..Outcome::default()
            })
        }
    };
    Ok(compare_proved(src, &proved, seed, plan, scratch))
}

/// [`compare_source`] for a program that passes every check, whose checked module is `proved`.
fn compare_proved(
    src: &str,
    proved: &CheckedModule,
    seed: u64,
    plan: CallPlan,
    scratch: Option<&Path>,
) -> Outcome {
    guarded(|| {
        let kept = match mente_sema::check_program_without_proofs(src) {
            Ok(m) => m,
            Err(d) => {
                return Outcome {
                    findings: vec![Finding {
                        kind: Kind::Crash,
                        call: String::new(),
                        detail: format!("checks with Tier 1 but not without it: {:?}", d),
                    }],
                    ..Outcome::default()
                }
            }
        };
        let calls = generate::calls(src, proved, seed, plan);
        // Each call runs once on the reference interpreter, traced: the oracle holds its points
        // against Tier 1's states, and its outcome is the one the other paths are compared with.
        let started = std::time::Instant::now();
        let held = containment::check(src, proved, &calls, STEPS);
        let referenced = started.elapsed();
        let mut out = compare_module(proved, &kept, &calls, held.printed, scratch);
        out.contained = (held.points, held.values);
        out.timing = (started.elapsed() - referenced, referenced);
        for (k, detail) in held.problems {
            let call = calls.get(k).map_or(String::new(), |(f, a)| show_call(f, a));
            out.findings.push(Finding {
                kind: Kind::Containment,
                call,
                detail,
            });
        }
        out
    })
}

/// A folder of its own for each comparison, since tests run side by side in one process.
fn scratch(tag: &str) -> PathBuf {
    static RUNS: AtomicUsize = AtomicUsize::new(0);
    let run = RUNS.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("mente-{}-{}-{}", tag, std::process::id(), run));
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// What a run over many programs found.
#[derive(Debug, Default)]
struct Report {
    programs: u64,
    accepted: BTreeMap<String, (u64, u64)>,
    rejected: BTreeMap<String, u64>,
    calls: u64,
    traps: u64,
    /// The calls that trap, by kind (`Outcome::trapped`), and the programs with a call that
    /// does.
    trapped: BTreeMap<String, (u64, u64)>,
    unfinished: u64,
    /// The programs with calls left out unfinished, with how many.
    unfinished_in: BTreeMap<String, u64>,
    proven: u64,
    unproven: u64,
    /// The points and the values of expressions the containment oracle checked.
    contained: (u64, u64),
    /// How long MIR and native code took together, and the reference interpreter's traced runs
    /// with the containment oracle.
    timing: (std::time::Duration, std::time::Duration),
    /// Each program with findings: its name, its text and what was found.
    failures: Vec<(String, String, Vec<Finding>)>,
    /// The functions written and generated again, by why (`generate::Regenerated`), and each
    /// narrowing Tier 1 proved always traps (`E0508`) with its seed and what the reference
    /// interpreter saw of it.
    regenerated: generate::Regenerated,
    claims: Vec<(u64, generate::AlwaysTraps)>,
    /// What no generated program may show (`generate::Checked::problems`).
    problems: Vec<String>,
    /// The most expressions and statements a generated function held, and which function
    /// (`generate::Checked::largest`).
    largest: (usize, String),
}

impl Report {
    fn add(&mut self, name: String, group: &str, src: &str, r: Result<Outcome, Vec<String>>) {
        self.programs += 1;
        let entry = self.accepted.entry(group.to_string()).or_default();
        entry.1 += 1;
        match r {
            Err(codes) => {
                let mut codes = codes;
                codes.dedup();
                *self.rejected.entry(codes.join(" ")).or_default() += 1;
            }
            Ok(o) => {
                entry.0 += 1;
                self.calls += o.calls;
                self.traps += o.traps;
                for (kind, n) in o.trapped {
                    let e = self.trapped.entry(kind).or_default();
                    e.0 += n;
                    e.1 += 1;
                }
                self.unfinished += o.unfinished;
                if o.unfinished > 0 {
                    self.unfinished_in.insert(name.clone(), o.unfinished);
                }
                self.proven += o.proven;
                self.unproven += o.unproven;
                self.contained.0 += o.contained.0;
                self.contained.1 += o.contained.1;
                self.timing.0 += o.timing.0;
                self.timing.1 += o.timing.1;
                if !o.findings.is_empty() {
                    self.failures.push((name, src.to_string(), o.findings));
                }
            }
        }
    }

    fn accepted(&self) -> u64 {
        self.accepted.values().map(|a| a.0).sum()
    }

    fn summary(&self) -> String {
        let mut s = format!(
            "{} programs, {} pass every check, Tier 1 included:",
            self.programs,
            self.accepted()
        );
        for (group, (ok, all)) in &self.accepted {
            s.push_str(&format!(
                " {} {}/{} ({}%)",
                group,
                ok,
                all,
                if *all == 0 { 0 } else { ok * 100 / all }
            ));
        }
        if !self.rejected.is_empty() {
            let rejected: Vec<String> = self
                .rejected
                .iter()
                .map(|(codes, n)| format!("{} x{}", codes, n))
                .collect();
            s.push_str(&format!(
                "\ndiscarded by their diagnostics: {}",
                rejected.join(", ")
            ));
        }
        if self.regenerated.written() > 0 {
            s.push('\n');
            s.push_str(&generate::claims_summary(&self.regenerated, &self.claims));
        }
        if self.largest.0 > 0 {
            s.push_str(&format!(
                "\nthe largest generated function holds {} expressions and statements: {}",
                self.largest.0, self.largest.1
            ));
        }
        for p in &self.problems {
            s.push_str(&format!("\nproblem: {}", p));
        }
        s.push_str(&format!(
            "\n{} calls compared on the reference interpreter, MIR with every check, MIR without \
             the checks Tier 1 proved, and native code; {} of them trap ({}); {} more left out, \
             unfinished within the reference interpreter's steps\n{} obligations proven by Tier \
             1, {} left to run time\n{} points and {} values of expressions the reference \
             interpreter reached, held against Tier 1's states there, in {:.1} s of traced \
             reference runs beside MIR's and native code's {:.1} s\n{} programs with \
             differences",
            self.calls,
            self.traps,
            self.trapped
                .iter()
                .map(|(kind, (calls, programs))| format!(
                    "{} {} in {} programs",
                    kind, calls, programs
                ))
                .collect::<Vec<_>>()
                .join(", "),
            self.unfinished,
            self.proven,
            self.unproven,
            self.contained.0,
            self.contained.1,
            self.timing.1.as_secs_f64(),
            self.timing.0.as_secs_f64(),
            self.failures.len()
        ));
        if !self.unfinished_in.is_empty() {
            let left: Vec<String> = self
                .unfinished_in
                .iter()
                .map(|(name, n)| format!("{} x{}", name, n))
                .collect();
            s.push_str(&format!(
                "
unfinished calls left out of: {}",
                left.join(", ")
            ));
        }
        s
    }

    /// The first programs with differences, `MENTE_GEN_SHOW` (5) of them, each with its text and
    /// its differences.
    fn failures(&self) -> String {
        let mut s = String::new();
        let shown = env_or("MENTE_GEN_SHOW", 5) as usize;
        for (name, src, findings) in self.failures.iter().take(shown) {
            s.push_str(&format!("\n=== {}\n{}\n", name, src));
            for f in findings.iter().take(10) {
                s.push_str(&format!("{:?} {}: {}\n", f.kind, f.call, f.detail));
            }
        }
        s
    }
}

fn group(mode: Mode) -> &'static str {
    match mode {
        Mode::Plain => "plain",
        Mode::Guarded => "guarded",
        Mode::Refined => "refined",
    }
}

/// Where the seeds the comparison checks without running begin, beyond those any run of it runs
/// (`generated_programs_run_alike_on_the_three_paths`), far below it.
const CHECKED_SEEDS: u64 = 1 << 40;

/// The first seed checked without running after a run of `count` seeds from `first` that
/// checks `checked` more: the run's place among runs of its size, `first / count`, times
/// `checked`, from [`CHECKED_SEEDS`]. A nightly run's first seed is the day's number times its
/// programs, so each night checks a range of its own, which the next night's does not meet
/// whatever its size; a pull request's run, from 0, checks the first.
fn first_checked(first: u64, count: u64, checked: u64) -> u64 {
    CHECKED_SEEDS + first / count.max(1) * checked
}

/// The programs of the `count` seeds from `first`, generated and checked, Tier 1 included, but
/// not run: a line of what they show, and what no generated program may show
/// (`generate::Checked::problems`), with the bars of every run of `count` programs.
fn check_generated(first: u64, count: u64) -> (String, Vec<String>) {
    let outcomes = parallel((first..first + count).collect(), generate::checked);
    let (mut accepted, mut regenerated) = (0, generate::Regenerated::default());
    let mut claims = Vec::new();
    let mut problems = Vec::new();
    let mut largest = (0, String::new());
    for c in outcomes {
        let seed = c.program.seed;
        accepted += usize::from(c.module.is_some());
        regenerated += c.regenerated;
        if c.largest.0 > largest.0 {
            largest = c.largest.clone();
        }
        problems.extend(c.problems);
        claims.extend(c.claims.into_iter().map(|a| (seed, a)));
    }
    problems.extend(generate::beyond_the_bars(&regenerated, &claims));
    let line = format!(
        "{} more programs generated and checked, not run, seeds {} ..= {}: {} pass every check; \
         {}: {}; the largest function holds {} expressions and statements: {}",
        count,
        first,
        (first + count).saturating_sub(1),
        accepted,
        regenerated,
        generate::claims_counted(&claims),
        largest.0,
        largest.1
    );
    (line, problems)
}

/// Generates the programs of seeds `first .. first + count`, each made to pass every check
/// (`generate::checked`), and compares each, building native code when `natively`.
fn run_generated(first: u64, count: u64, plan: CallPlan, natively: bool) -> Report {
    let dir = natively.then(|| scratch("generated"));
    let outcomes = parallel((first..first + count).collect(), |seed| {
        let c = generate::checked(seed);
        let own = dir.as_ref().map(|d| d.join(format!("g{}", seed)));
        if let Some(d) = &own {
            fs::create_dir_all(d).unwrap();
        }
        let text = &c.program.text;
        let r = match &c.module {
            Some(proved) => Ok(compare_proved(text, proved, seed, plan, own.as_deref())),
            // A program the checker still refuses is counted with its codes.
            None => compare_source(text, seed, plan, own.as_deref()),
        };
        if let Some(d) = &own {
            fs::remove_dir_all(d).ok();
        }
        (c, r)
    });
    if let Some(d) = &dir {
        fs::remove_dir_all(d).ok();
    }
    let mut report = Report::default();
    for (c, r) in outcomes {
        let p = &c.program;
        let name = format!("seed {} ({})", p.seed, group(p.mode));
        report.add(name, group(p.mode), &p.text, r);
        report.regenerated += c.regenerated;
        report.problems.extend(c.problems);
        if c.largest.0 > report.largest.0 {
            report.largest = c.largest.clone();
        }
        report
            .claims
            .extend(c.claims.into_iter().map(|a| (p.seed, a)));
    }
    // Whatever its size, a run is held to the bars of its claims, and to the floor of each trap
    // an operation makes at run time.
    let beyond = generate::beyond_the_bars(&report.regenerated, &report.claims);
    report.problems.extend(beyond);
    report
        .problems
        .extend(below_the_floors(count, &report.trapped));
    report
}

/// The traps of an operation at run time each run of generated programs must reach, each alike on
/// the three paths, by the reference interpreter's name of it, and the least programs with a call
/// that makes it for every hundred programs: a division or a remainder by zero, a shift past its
/// width and an index past its array. Programs are counted, not calls, so that the floor holds
/// whatever calls a program is given. Tier 1 refuses each of them where it proves the operation always traps
/// (`typed-operations-that-always-trap`), and the program generator writes again a function it
/// refuses, so the traps a run reaches are those of operands Tier 1 cannot prove, which the
/// generator might stop writing without any other check failing. Over seeds 0 to 15999 on
/// runners, with pull request 222's leaf arms, of every 4000 programs 464 to 476 reached a
/// division or a remainder by zero, 218 to 265 an index past its array and 161 to 182 a shift past
/// its width: 1,875, 947 and 688 of 16,000, 11.7, 5.9 and 4.3 in a hundred. Each floor stands a
/// quarter below its rate, rounded down.
pub const TRAP_FLOORS: [(&str, u64); 3] = [
    ("division-by-zero", 8),
    ("shift-amount", 3),
    ("index-out-of-bounds", 4),
];

/// How many fewer programs than its share a run of few programs may have reach each trap.
const TRAP_ROOM: u64 = 3;

/// What the traps of a run of `programs` generated programs, by kind, with the calls and then the
/// programs that reach each, show that none may: fewer programs reaching a trap of
/// [`TRAP_FLOORS`] than its floor, less the few any run may lack.
fn below_the_floors(programs: u64, trapped: &BTreeMap<String, (u64, u64)>) -> Vec<String> {
    TRAP_FLOORS
        .iter()
        .filter_map(|&(kind, per_hundred)| {
            let least = (per_hundred * programs / 100).saturating_sub(TRAP_ROOM);
            let got = trapped.get(kind).map_or(0, |&(_, reaching)| reaching);
            (got < least).then(|| {
                format!(
                    "{} programs trapped on {}, below the {} of {} programs that must: the \
                     generator writes fewer of the operations that trap at run time",
                    got, kind, least, programs
                )
            })
        })
        .collect()
}

/// Every conformance program marked `// expect: pass`, by its path under `conformance/`.
fn conformance_programs() -> Vec<(String, String)> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../conformance");
    let mut out = Vec::new();
    let mut dirs = vec![root.clone()];
    while let Some(d) = dirs.pop() {
        for entry in fs::read_dir(&d).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                dirs.push(path);
            } else if path.extension().is_some_and(|e| e == "mn") {
                let src = fs::read_to_string(&path).unwrap();
                if src
                    .lines()
                    .next()
                    .is_some_and(|l| l.trim() == "// expect: pass")
                {
                    let name = path
                        .strip_prefix(&root)
                        .unwrap_or(&path)
                        .to_string_lossy()
                        .replace('\\', "/");
                    out.push((name, src));
                }
            }
        }
    }
    out.sort();
    out
}

/// Compares every conformance program that must pass, with generated arguments for its public
/// functions; the seed of each program's arguments is the length of its name and text, so that
/// a run is the same everywhere.
/// The parts the conformance suite's test is split into, so that none holds most of its time
/// limit (`.config/nextest.toml`).
const PARTS: usize = 5;

/// The conformance programs that cost far more than the rest in the unit tests' build, in groups
/// that run side by side in one part, each group with the cost it is declared at, in programs of
/// the rest. Group `g` takes part `g`, which holds no other group; the rest, in the order of their
/// names, each join the part least loaded so far, the first of those on a tie. When the report of
/// the tests' times (`.github/scripts/lib/test-times.mjs`) shows a part past its share, the
/// program that put it there joins this list, rather than two heavy programs meeting in a part
/// by the order of their names.
const HEAVY: &[(&[&str], usize)] = &[
    // MIR and native code copy their arguments, values up to 4 GiB, whole: each costs as much
    // as many programs together, and side by side they cost one of them (the brief
    // `values-within-four-gib-cost`).
    (
        &[
            "core-calculus/array_within_4_gib.mn",
            "core-calculus/enum_within_4_gib.mn",
            "core-calculus/struct_within_4_gib.mn",
        ],
        30,
    ),
    // Their `countdown` calls loop to the reference interpreter's step limit, and the oracle
    // holds every point of them against Tier 1's states.
    (&["core-calculus/frames_of_clauses.mn"], 30),
    (&["core-calculus/frames_of_statements.mn"], 30),
];

/// The conformance programs that must pass, in their parts, by the rule of [`HEAVY`].
fn conformance_parts() -> Vec<Vec<(String, String)>> {
    let mut parts: Vec<Vec<(String, String)>> = vec![Vec::new(); PARTS];
    let mut load = [0; PARTS];
    for (g, (_, cost)) in HEAVY.iter().enumerate() {
        load[g] = *cost;
    }
    for (name, src) in conformance_programs() {
        let k = match HEAVY
            .iter()
            .position(|(group, _)| group.contains(&name.as_str()))
        {
            Some(g) => g,
            None => {
                let k = (0..PARTS).min_by_key(|&k| (load[k], k)).unwrap_or(0);
                load[k] += 1;
                k
            }
        };
        parts[k].push((name, src));
    }
    parts
}

/// Part `k` of the conformance programs that must pass.
fn conformance_part(k: usize) -> Vec<(String, String)> {
    conformance_parts().swap_remove(k)
}

fn run_conformance(plan: CallPlan, natively: bool) -> Report {
    run_programs(conformance_programs(), plan, natively)
}

fn run_programs(programs: Vec<(String, String)>, plan: CallPlan, natively: bool) -> Report {
    let dir = natively.then(|| scratch("conformance"));
    let outcomes = parallel(programs, |(name, src)| {
        let seed = (name.len() * 7919 + src.len()) as u64;
        let own = dir.as_ref().map(|d| {
            let d = d.join(name.replace(['/', '.'], "_"));
            fs::create_dir_all(&d).unwrap();
            d
        });
        let r = compare_source(&src, seed, plan, own.as_deref());
        (name, src, r)
    });
    if let Some(d) = &dir {
        fs::remove_dir_all(d).ok();
    }
    let mut report = Report::default();
    for (name, src, r) in outcomes {
        let group = name.split('/').next().unwrap_or("").to_string();
        report.add(name, &group, &src, r);
    }
    report
}

/// The shortest program, by whole lines left out, that is still `interesting`: chunks of lines
/// are dropped while the rest keeps the property, halving the chunk when none can go.
fn reduce(src: &str, interesting: impl Fn(&str) -> bool) -> String {
    let join = |lines: &[&str]| lines.join("\n") + "\n";
    let mut lines: Vec<&str> = src.lines().collect();
    let mut chunk = (lines.len() / 2).max(1);
    loop {
        let mut i = 0;
        let mut dropped = false;
        while i < lines.len() {
            let end = (i + chunk).min(lines.len());
            let candidate: Vec<&str> = lines[..i].iter().chain(&lines[end..]).copied().collect();
            if interesting(&join(&candidate)) {
                lines = candidate;
                dropped = true;
            } else {
                i += chunk;
            }
        }
        if !dropped {
            if chunk == 1 {
                break;
            }
            chunk /= 2;
        }
    }
    join(&lines)
}

/// [`PLAN`], or the calls `MENTE_GEN_CALLS` and `MENTE_GEN_EXHAUSTIVE` ask for.
fn plan_from_env() -> CallPlan {
    CallPlan {
        random: env_or("MENTE_GEN_CALLS", PLAN.random as u64) as usize,
        exhaustive: u128::from(env_or("MENTE_GEN_EXHAUSTIVE", PLAN.exhaustive as u64)),
    }
}

fn env_or(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use mente_interp::{Int, TrapKind, Value};
    use mente_sema::checked::{self, Check};
    use mente_syntax::checks::Performer;
    use mente_syntax::tree::{AssignOp, BinaryOp, ExprId, ExprKind, StmtId, StmtKind, UnaryOp};

    use super::*;

    /// Each call's outcome on the reference interpreter, for a test that compares a module it
    /// builds by hand, without the oracle's traced runs.
    fn references(m: &CheckedModule, calls: &[CallArgs]) -> Vec<Referenced> {
        calls
            .iter()
            .map(|(f, args)| reference_within(m, f, args.clone(), STEPS))
            .collect()
    }

    const FEW: CallPlan = CallPlan {
        random: 6,
        exhaustive: 64,
    };

    /// The programs of `seeds`, the first of each mode: each seed gives the same text every
    /// time, a program with a function generated again the same one from its seed and the
    /// attempt each function is at, every one passes every check, Tier 1 included, and together
    /// they are held to the bars of every run. The first ninety seeds are checked in three parts
    /// of thirty, ten of each mode, so that each part stays within half a test's time limit on
    /// the slowest runner: a seed whose function Tier 1 refuses is checked twice, and a few take
    /// a second or more in a debug build. That some seed has a function generated again, and so
    /// a program replayed from its attempts, the coverage test asserts over its own seeds.
    fn well_typed_and_replayable(seeds: std::ops::Range<u64>) {
        // Each seed on its own, on as many threads as the machine has: the program that checks,
        // what Tier 1 proves of it, and whether the same text comes of the seed again.
        let programs = parallel(seeds.collect(), |seed| {
            let c = generate::checked(seed);
            let first = generate::program(seed).text;
            assert_eq!(first, generate::program(seed).text, "seed {}", seed);
            if c.regenerated.total() > 0 {
                let text = &c.program.text;
                assert_eq!(
                    *text,
                    generate::generated(seed, &c.attempts).text,
                    "seed {}",
                    seed
                );
                assert_ne!(*text, first, "seed {}", seed);
            }
            assert!(c.problems.is_empty(), "seed {}: {:?}", seed, c.problems);
            let Some(m) = &c.module else {
                panic!("seed {} does not check", seed);
            };
            // Every program keeps within the allowance of the interpreter's host memory.
            assert!(
                super::super::within_host_allowance(mente_interp::host_bound_of(m)),
                "seed {} passes the host allowance: {} bytes",
                seed,
                mente_interp::host_bound_of(m)
            );
            let proven = m
                .functions
                .iter()
                .flatten()
                .flat_map(|f| &f.obligations)
                .filter(|o| o.proven)
                .count();
            (c.program.seed, proven, c.regenerated, c.claims)
        });
        let mut proven = 0;
        let mut regenerated = generate::Regenerated::default();
        let mut claims = Vec::new();
        for (seed, proved, again, claimed) in programs {
            proven += proved;
            regenerated += again;
            claims.extend(claimed.into_iter().map(|c| (seed, c)));
        }
        // These programs are held to the bars of every run.
        assert_eq!(
            generate::beyond_the_bars(&regenerated, &claims),
            Vec::<String>::new()
        );
        assert!(proven >= 100, "Tier 1 proves only {} obligations", proven);
    }

    /// The allowance every program a harness generates or mutates keeps its bound on the reference
    /// interpreter's host memory within (`mente_interp::host_bound_of`) fits CI's limits, with a
    /// quarter of what a process may reserve kept as headroom, which is read where
    /// `.github/scripts/limits.sh` sets it for Linux and for Windows. Both processes that run
    /// generated or mutated programs fit: the comparison's, with an interpreter on each of CI's
    /// cores, and fuzz's worker, with one interpreter beside the two stacks of `mn`'s work and
    /// its phase thread. A function of the narrowest frame nests 10 levels within it, one of a
    /// wide frame 22; a bound of the allowance keeps within it, and a byte more does not.
    #[test]
    fn test_the_host_allowance_fits_ci_memory() {
        use super::super::{
            deepest_at, within_host_allowance, CI_ARENAS, CI_HEADROOM, CI_PROCESS_BYTES,
            CI_PROGRAM, CI_THREADS, HOST_ALLOWANCE,
        };
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.github/scripts/limits.sh");
        let limits = fs::read_to_string(script).unwrap();
        for set in [
            format!("ulimit -v {} ", CI_PROCESS_BYTES >> 10),
            format!("-ProcessBytes {} ", CI_PROCESS_BYTES),
        ] {
            assert!(limits.contains(&set), "limits.sh no longer sets {:?}", set);
        }
        // A quarter of what a process may reserve is headroom, which no bound counts on.
        assert_eq!(CI_HEADROOM, CI_PROCESS_BYTES / 4);
        let usable = CI_PROCESS_BYTES / 4 * 3;
        let fuzz_stacks = 2 * mente_threads::WORK_STACK as u128;
        // The workers that run the phases beside the interpreters take the work stack each, from
        // the program's share.
        assert!(CI_THREADS * mente_threads::WORK_STACK as u128 <= CI_PROGRAM);
        let compared = CI_THREADS * HOST_ALLOWANCE + CI_ARENAS + CI_PROGRAM;
        let fuzzed = HOST_ALLOWANCE + fuzz_stacks + CI_ARENAS + CI_PROGRAM;
        let (narrow, wide) = (deepest_at(64 + 4), deepest_at(64 + 4 + 5 * 16));
        println!(
            "{} bytes an interpreter: {} for the comparison's process, {} for fuzz's worker, of {} \
             usable; at a frame of 68 bytes a function nests at most {} levels, at 148 {}",
            HOST_ALLOWANCE, compared, fuzzed, usable, narrow, wide
        );
        assert!(compared <= usable && fuzzed <= usable);
        assert!(CI_THREADS * (HOST_ALLOWANCE + CI_THREADS) + CI_ARENAS + CI_PROGRAM > usable);
        assert_eq!((narrow, wide), (10, 22));
        assert!(within_host_allowance(HOST_ALLOWANCE));
        assert!(!within_host_allowance(HOST_ALLOWANCE + 1));
    }

    #[test]
    fn test_generated_programs_of_seeds_0_to_29_are_well_typed_and_replayable() {
        well_typed_and_replayable(0..30);
    }

    #[test]
    fn test_generated_programs_of_seeds_30_to_59_are_well_typed_and_replayable() {
        well_typed_and_replayable(30..60);
    }

    #[test]
    fn test_generated_programs_of_seeds_60_to_89_are_well_typed_and_replayable() {
        well_typed_and_replayable(60..90);
    }

    /// Together the first programs of seeds 0 to 89, thirty of each mode, reach what each mode
    /// adds: a plain program its statements and operators, a refined one its contracts and
    /// refinements, which no plain program has. Generating them takes a fraction of a second.
    #[test]
    fn test_generated_programs_of_each_mode_hold_what_it_adds() {
        let mut text = BTreeMap::<&str, String>::new();
        for seed in 0..90 {
            let p = generate::program(seed);
            text.entry(group(p.mode)).or_default().push_str(&p.text);
        }
        for word in [
            "while ", "guard ", "break", "continue", "mut ", "if ", "[", "<<", "%",
        ] {
            assert!(
                text["plain"].contains(word),
                "no plain program has `{}`",
                word
            );
        }
        for word in ["requires ", "ensures ", "decreases ", "invariant ", "..="] {
            assert!(
                text["refined"].contains(word),
                "no refined program has `{}`",
                word
            );
            assert!(
                !text["plain"].contains(word),
                "a plain program has `{}`",
                word
            );
        }
    }

    /// Arguments fit their parameters' types and refinements, small domains are called
    /// exhaustively, larger ones start with their extremes, and only public functions are
    /// called.
    #[test]
    fn test_arguments_fit_their_parameters_and_include_the_extremes() {
        let src = "module m\npub fn small(x: u8, b: bool) -> u8 = x\npub fn refined(n: usize[0..xs.len], xs: [3]i8, k: i16[-5..=5], mut m: u64) -> u8 = 0\nfn hidden(x: u8) -> u8 = x\n";
        let module = mente_sema::check_program(src).unwrap();
        let int = |v: &Value| match v {
            Value::Int(i) => {
                let m = i128::try_from(i.magnitude()).unwrap();
                if i.is_negative() {
                    -m
                } else {
                    m
                }
            }
            _ => panic!("not an integer: {}", v),
        };
        let calls = generate::calls(
            src,
            &module,
            7,
            CallPlan {
                random: 12,
                exhaustive: 512,
            },
        );
        let small: Vec<&CallArgs> = calls.iter().filter(|c| c.0 == "small").collect();
        assert_eq!(small.len(), 512, "every u8 with every bool");
        let distinct: std::collections::BTreeSet<String> =
            small.iter().map(|c| show_call(&c.0, &c.1)).collect();
        assert_eq!(distinct.len(), 512);
        assert!(calls.iter().all(|c| c.0 != "hidden"));
        let refined: Vec<&CallArgs> = calls.iter().filter(|c| c.0 == "refined").collect();
        assert_eq!(refined.len(), 12);
        for (_, args) in &refined {
            assert!((0..3).contains(&int(&args[0].1)));
            assert!((-5..=5).contains(&int(&args[2].1)));
            assert_eq!(
                args.iter().map(|a| a.0).collect::<Vec<_>>(),
                [false, false, false, true]
            );
            let Value::Array(xs) = &args[1].1 else {
                panic!("not an array")
            };
            assert!(xs.iter().all(|x| (-128..=127).contains(&int(x))));
        }
        assert_eq!(int(&refined[0].1[3].1), 0);
        assert_eq!(int(&refined[1].1[3].1), i128::from(u64::MAX));
        assert_eq!(int(&refined[0].1[2].1), -5);
        assert_eq!(int(&refined[1].1[0].1), 2);
        let fewer = generate::calls(src, &module, 7, FEW);
        assert_eq!(fewer.iter().filter(|c| c.0 == "small").count(), 6);
    }

    /// A function whose arguments the reference interpreter could not hold, more values than
    /// a literal of its may have, is not called: here 2^32 empty arrays, and an array just past
    /// the limit inside a struct; one at the limit is.
    #[test]
    fn test_calls_leave_out_arguments_too_large_to_hold() {
        let called = |src: &str, most: Option<u128>| {
            let module = mente_sema::check_program(src).unwrap();
            let calls = match most {
                Some(m) => generate::calls_within(src, &module, 7, FEW, m),
                None => generate::calls(src, &module, 7, FEW),
            };
            calls
                .into_iter()
                .map(|c| c.0)
                .collect::<std::collections::BTreeSet<String>>()
        };
        let names = |n: &[&str]| n.iter().map(|s| s.to_string()).collect();
        // Within a limit of 64 values: an array of 63 and the array itself are 64, a struct
        // holding an array of 64 more.
        let src = "module m\npub struct S {\n  xs: [64]u8\n}\npub fn held(s: S) -> u8 = 0\npub fn at(xs: [63]u8) -> u8 = 0\npub fn small(x: u8) -> u8 = x\n";
        assert_eq!(called(src, Some(64)), names(&["at", "small"]));
        // The reference interpreter's own limit leaves out 2^32 empty arrays.
        let src = "module m\npub fn empty(xs: [4294967295][0]u8) -> u8 = 0\npub fn small(x: u8) -> u8 = x\n";
        assert_eq!(called(src, None), names(&["small"]));
    }

    /// Generated programs of every mode, each call on the four paths: the reference
    /// interpreter, MIR with every check, MIR without the checks Tier 1 proved, and native code
    /// print the same.
    #[test]
    fn test_three_paths_agree_on_generated_programs() {
        let report = run_generated(0, 9, FEW, true);
        println!("{}", report.summary());
        assert!(report.failures.is_empty(), "{}", report.failures());
        assert!(report.problems.is_empty(), "{}", report.summary());
        assert_eq!(report.accepted(), report.programs, "{}", report.summary());
        assert!(report.calls >= 60, "{}", report.summary());
        assert!(report.contained.0 > 0, "{}", report.summary());
    }

    /// Among the seeds the comparison above runs, the generator ends some programs in a recursion
    /// the stack budget ends, through nested `if`s, `match`es and operators
    /// (`generate::deep_recursion`): on each, the reference interpreter and MIR grow their host
    /// stacks through those shapes and trap at the same call, item 25's (`core-calculus.md`). A
    /// thread sized per call ran out of host stack on such a recursion before the budget did.
    #[test]
    fn test_generated_recursions_run_to_the_budget_on_both_interpreters() {
        let mut deep = 0;
        for seed in 0..9 {
            let c = generate::checked(seed);
            let Some(m) = &c.module else {
                continue;
            };
            // The recursion's entry, which a program may hold before the functions that end it.
            let Some((name, _, _)) = c.program.functions.iter().find(|(_, at, kind)| {
                *kind == generate::Written::Deep
                    && c.program.text[at.clone()].contains("(4294967295)")
            }) else {
                continue;
            };
            let reference = reference_within(m, name, Vec::new(), STEPS)
                .unwrap()
                .map_err(|stop| stop.to_string());
            let mir = match lower::lower(m) {
                Ok(l) => run_lowered(&l, name, Vec::new()),
                Err(e) => panic!("seed {}: not lowered: {}", seed, e),
            };
            assert!(
                trap_at(&reference).is_some_and(|(kind, _, _)| kind == "stack-overflow"),
                "seed {}: {:?}",
                seed,
                reference
            );
            assert_eq!(reference, mir, "seed {}", seed);
            deep += 1;
        }
        assert!(deep > 0, "no program of seeds 0 to 8 holds a recursion");
    }

    /// Every conformance program that must pass of part `k`, with generated arguments for its
    /// public functions, prints the same on the four paths, and the reference interpreter's
    /// runs lie within Tier 1's states (`containment`): the oracle saw points and values.
    fn conformance_part_agrees(k: usize) {
        let report = run_programs(conformance_part(k), FEW, true);
        println!("{}", report.summary());
        assert!(report.failures.is_empty(), "{}", report.failures());
        assert!(report.rejected.is_empty(), "{}", report.summary());
        assert!(report.calls >= 10, "{}", report.summary());
        assert!(report.contained.0 > 0, "{}", report.summary());
        assert!(report.contained.1 > 0, "{}", report.summary());
    }

    #[test]
    fn test_three_paths_agree_on_the_conformance_suite_part_1_of_5() {
        conformance_part_agrees(0);
    }

    #[test]
    fn test_three_paths_agree_on_the_conformance_suite_part_2_of_5() {
        conformance_part_agrees(1);
    }

    #[test]
    fn test_three_paths_agree_on_the_conformance_suite_part_3_of_5() {
        conformance_part_agrees(2);
    }

    #[test]
    fn test_three_paths_agree_on_the_conformance_suite_part_4_of_5() {
        conformance_part_agrees(3);
    }

    #[test]
    fn test_three_paths_agree_on_the_conformance_suite_part_5_of_5() {
        conformance_part_agrees(4);
    }

    /// The parts hold every conformance program that must pass, each once, a program in no part
    /// running on no path; each heavy group sits in its own part, with no other group's program;
    /// and every program [`HEAVY`] names is one of the suite's, so that a stale name cannot leave
    /// a heavy program to fall in with another.
    #[test]
    fn test_the_conformance_suite_parts_hold_every_program_once() {
        let parts = conformance_parts();
        assert_eq!(parts.len(), PARTS);
        assert_eq!(PARTS, 5, "the tests above name five parts");
        let mut held: Vec<&str> = parts.iter().flatten().map(|(n, _)| n.as_str()).collect();
        held.sort();
        let all: Vec<String> = conformance_programs()
            .into_iter()
            .map(|(name, _)| name)
            .collect();
        assert!(!all.is_empty());
        assert_eq!(held, all.iter().map(String::as_str).collect::<Vec<_>>());
        // Group `g` is in part `g`, whole, and the groups' parts differ, so none meets another.
        assert!(HEAVY.len() <= PARTS);
        let part_of = |name: &str| parts.iter().position(|p| p.iter().any(|(n, _)| n == name));
        for (g, (group, _)) in HEAVY.iter().enumerate() {
            for name in *group {
                assert!(
                    all.iter().any(|n| n == name),
                    "{} is no conformance program that must pass",
                    name
                );
                assert_eq!(
                    part_of(name),
                    Some(g),
                    "{} is not in its group's part",
                    name
                );
            }
        }
        // Every part holds programs of the rest too: none is left to a group alone, idle.
        assert!(
            parts.iter().all(|p| p.len() > 3),
            "{:?}",
            parts.iter().map(Vec::len).collect::<Vec<_>>()
        );
    }

    /// The parts of the sweep below, one test each, so that each stays within a test's time.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Part {
        Alone,
        Left,
        Right,
    }

    impl Part {
        /// The part that holds the programs of `place`: every kind of place has one.
        fn of(place: &coverage::OperandPlace) -> Part {
            match place {
                coverage::OperandPlace::Under(_) | coverage::OperandPlace::Assigned(_) => {
                    Part::Alone
                }
                coverage::OperandPlace::Left(_) => Part::Left,
                coverage::OperandPlace::Right(_) => Part::Right,
            }
        }
    }

    /// An operand of no type, a `todo`, an `unreachable` or an `if` that leaves both ways, under
    /// every operator, on each side of a binary one and as the value of every compound assignment,
    /// beside a variable, a literal and another operand of no type: the operator has nothing to
    /// work on and no type to work in, so the four paths trap alike where the operand does. The
    /// places are the grammar's (`coverage::operand_places`), and each program holds the operand
    /// in the place it is named for. The lowering refused `~todo("")`, whose type it asked for
    /// before it lowered the operand (the nightly fuzz run of 2026-12-22).
    fn ends_the_call(part: Part) {
        let mut problems = Vec::new();
        let programs: Vec<_> = coverage::operand_programs()
            .into_iter()
            .filter(|(place, _, _)| Part::of(place) == part)
            .collect();
        assert!(!programs.is_empty(), "{:?} holds no program", part);
        for (place, src, functions) in programs {
            let dir = scratch("operands");
            let outcome = compare_source(&src, 0, FEW, Some(&dir));
            fs::remove_dir_all(&dir).ok();
            let held = mente_sema::check_program(&src).is_ok_and(|m| {
                m.functions.iter().flatten().all(|f| {
                    let mut seen = std::collections::BTreeSet::new();
                    coverage::reached_operands(f, &mut seen);
                    seen.contains(&place.row())
                })
            });
            // Every call ends at the operand, but where `and` or `or` never evaluates its right one.
            let always = !matches!(place, coverage::OperandPlace::Right("and" | "or"));
            let alike = outcome.as_ref().is_ok_and(|o| {
                o.findings.is_empty()
                    && o.trapped.keys().eq(["todo", "unreachable"])
                    && o.calls == 2 * functions as u64
                    && (o.traps == o.calls) == always
            });
            if !held || !alike {
                problems.push(format!("{}: {:?}\n{}", place.row(), outcome, src));
            }
        }
        assert!(problems.is_empty(), "{}", problems.join("\n"));
    }

    #[test]
    fn test_an_operand_of_no_type_ends_the_call_alone_under_an_operator() {
        ends_the_call(Part::Alone);
    }

    #[test]
    fn test_an_operand_of_no_type_ends_the_call_on_the_left_of_an_operator() {
        ends_the_call(Part::Left);
    }

    #[test]
    fn test_an_operand_of_no_type_ends_the_call_on_the_right_of_an_operator() {
        ends_the_call(Part::Right);
    }

    /// What stands before the operand that leaves is done as if nothing left after it: an array
    /// literal whose elements have one type narrows each before it evaluates the next
    /// (`core-calculus.md`, item 4), so its trap comes first, and a struct or a variant narrows
    /// each field before the next. A call narrows nothing until its last argument is evaluated,
    /// nor does a literal whose elements no one standard type holds, and the later one leaves. A
    /// mix that a standard type holds, as `[k + k, 1_i32]`, is narrowed into that type on every
    /// path, which `k + k` always fits (question 1 of
    /// `briefs/array-literal-landing-one-definition.md`).
    /// `k + k` fits `u8` for half the calls. MIR and native code once evaluated the elements of
    /// a literal that gives no value and narrowed none, so `[[v, 0], [151, 2], [return ..]]`
    /// returned where the interpreter trapped (the nightly run of 2026-12-24).
    #[test]
    fn test_what_stands_before_an_operand_that_leaves_is_narrowed_on_every_path() {
        // Each statement, and how many of its function's 4 calls trap on a narrowing before
        // `LEAVE` is evaluated: the half where `k + k` is past `u8`, all, or none.
        const HALF: usize = 2;
        const ALL: usize = 4;
        let statements = [
            ("_ = [k + k, LEAVE]", HALF),
            ("_ = [k, k + k, LEAVE, k]", HALF),
            ("_ = [LEAVE, k + k]", 0),
            ("_ = [[k + k, k], [k, k], [LEAVE, k]]", HALF),
            ("_ = [[k, k], [LEAVE, k], [k + k, k]]", 0),
            ("_ = [[k + k; 2], [k, LEAVE]]", HALF),
            ("_ = [[k, 0], [300, 2], [LEAVE, 1]]", ALL),
            ("_ = [[[k, 1]], [[300, 2]], [[LEAVE, 1]]]", ALL),
            ("_ = [[k, 0], [300; 2], [LEAVE; 2]]", ALL),
            ("_ = [k + k, 1_i32, LEAVE]", 0),
            ("_ = [[k, k + k], [1_i32, LEAVE]]", HALF),
            ("_ = [[k, 1_i32], [300, LEAVE]]", 0),
            ("_ = [k + k, LEAVE][0]", HALF),
            ("_ = 1 + [k + k, LEAVE][0]", HALF),
            ("val a: [2]u16 = [k + k, LEAVE]\n  _ = a", HALF),
            // The one place where Tier 1 judges the narrowing of a row of literals alone, and so
            // where a proof made after the last row would erase a check a run needs.
            (
                "val a: [3][2]u8 = [[k, 0], [if q { 300 } else { 3 }, 2], [LEAVE, 1]]\n  _ = a",
                HALF,
            ),
            ("_ = array([k + k, LEAVE])", HALF),
            ("_ = both([k + k, k], LEAVE)", HALF),
            ("_ = both([k, k], [k + k, LEAVE][0])", HALF),
            ("_ = two(k + k, LEAVE)", 0),
            ("_ = P(xs: [k + k, k], y: LEAVE)", HALF),
            ("_ = P(xs: [k + k, LEAVE], y: k)", HALF),
            ("_ = Q(a: k + k, b: LEAVE)", HALF),
            ("_ = Q(a: LEAVE, b: k + k)", 0),
            ("_ = E.V(a: k + k, b: LEAVE)", HALF),
            ("_ = [k + k, -1_i8, 1_u128, LEAVE]", 0),
        ];
        for leave in [
            "if q { return 1 } else { return 2 }",
            "todo(\"t\")",
            "(0 + todo(\"t\"))",
        ] {
            let mut src = String::from(
                "module m\n\nstruct P {\n  xs: [2]u8\n  y: u8\n}\n\n\
                 struct Q {\n  a: u8\n  b: u8\n}\n\n\
                 enum E {\n  V(a: u8, b: u8)\n}\n\n\
                 fn array(xs: [2]u8) -> u8 = xs[0]\n\
                 fn both(xs: [2]u8, y: u8) -> u8 = y\n\
                 fn two(x: u8, y: u8) -> u8 = y\n",
            );
            for (n, (statement, _)) in statements.iter().enumerate() {
                src += &format!(
                    "\npub fn f{}(k: u8[127..=128], q: bool) -> i32 {{\n  {}\n  0\n}}\n",
                    n,
                    statement.replace("LEAVE", leave)
                );
            }
            let m = mente_sema::check_program(&src).unwrap_or_else(|d| panic!("{d:?}\n{src}"));
            let calls = generate::calls(&src, &m, 0, FEW);
            let mut narrowed = BTreeMap::new();
            for ((f, _), outcome) in calls.iter().zip(references(&m, &calls)) {
                let early =
                    matches!(outcome, Ok(Err(Stop::Trap(t))) if t.kind.name() == "narrowing");
                let (count, of) = narrowed.entry(f.clone()).or_insert((0, 0));
                *count += usize::from(early);
                *of += 1;
            }
            let wanted: BTreeMap<String, (usize, usize)> = statements
                .iter()
                .enumerate()
                .map(|(n, (_, early))| (format!("f{}", n), (*early, ALL)))
                .collect();
            assert_eq!(narrowed, wanted, "{}", src);
            let dir = scratch("leaving");
            let outcome = compare_source(&src, 0, FEW, Some(&dir)).unwrap();
            fs::remove_dir_all(&dir).ok();
            assert!(outcome.findings.is_empty(), "{:?}\n{}", outcome, src);
            assert_eq!(outcome.calls as usize, ALL * statements.len());
        }
    }

    /// The tracer only observes: the reference interpreter's traced run, whose outcome the other
    /// paths are compared with, prints what a run nobody traces prints, value, trap or what a
    /// `mut` argument leaves, on every fourth conformance program and a few generated ones. A
    /// tracer that changed what a run does would otherwise move the reference itself, and no
    /// comparison would see it.
    #[test]
    fn test_a_traced_run_prints_what_an_untraced_one_does() {
        let mut programs: Vec<(String, CheckedModule, u64)> = conformance_programs()
            .into_iter()
            .step_by(4)
            .filter_map(|(name, src)| {
                let m = mente_sema::check_program(&src).ok()?;
                Some((src, m, name.len() as u64))
            })
            .collect();
        for seed in 0..6 {
            let c = generate::checked(seed);
            if let Some(m) = c.module {
                programs.push((c.program.text, m, seed));
            }
        }
        assert!(programs.len() > 25, "{}", programs.len());
        let mut calls_seen = 0;
        let mut traps = 0;
        for (src, m, seed) in &programs {
            // A few calls a function: the run's outcome, not its coverage, is what is compared.
            let plan = CallPlan {
                random: 3,
                exhaustive: 8,
            };
            let calls = generate::calls(src, m, *seed, plan);
            let traced = containment::traced_outcomes(m, &calls, STEPS);
            let untraced = references(m, &calls);
            assert_eq!(traced, untraced, "{}", src);
            assert!(untraced.iter().all(Result::is_ok), "{:?}", untraced);
            calls_seen += calls.len();
            traps += untraced
                .iter()
                .filter(|p| matches!(p, Ok(Err(Stop::Trap(_)))))
                .count();
        }
        // The runs compared hold traps as well as values.
        assert!(
            calls_seen > 100 && traps > 0,
            "{} calls, {} traps",
            calls_seen,
            traps
        );
    }

    /// A check Tier 1 did not prove, marked proven by hand, is left out of MIR; the call that
    /// reaches it traps on the reference interpreter and not on that MIR, and the comparison
    /// reports a wrong proof with the obligation behind it.
    #[test]
    fn test_a_wrong_proof_is_reported_as_a_soundness_failure() {
        let src =
            "module m\npub fn get(xs: [4]u8, i: usize) -> u8 {\n  val k: u8 = xs[i] + 1\n  k\n}\n";
        let kept = mente_sema::check_program_without_proofs(src).unwrap();
        let honest = mente_sema::check_program(src).unwrap();
        let call = |i: u128| {
            let xs = Value::Array((1..=4).map(|v| Value::Int(Int::from_u128(v))).collect());
            (
                "get".to_string(),
                vec![(false, xs), (false, Value::Int(Int::from_u128(i)))],
            )
        };
        let calls = vec![call(2), call(9)];
        let fine = compare_module(&honest, &kept, &calls, references(&honest, &calls), None);
        assert!(fine.findings.is_empty(), "{:?}", fine.findings);
        assert_eq!((fine.calls, fine.traps), (2, 1));
        let mut wrong = honest.clone();
        for f in wrong.functions.iter_mut().flatten() {
            for o in &mut f.obligations {
                if o.kind == ObligationKind::Index {
                    assert!(!o.proven, "Tier 1 cannot prove i < 4 here");
                    o.proven = true;
                }
            }
        }
        let found = compare_module(&wrong, &kept, &calls, references(&wrong, &calls), None);
        assert_eq!(found.findings.len(), 1, "{:?}", found.findings);
        let f = &found.findings[0];
        assert_eq!(f.kind, Kind::WrongProof);
        assert_eq!(f.call, "get([1, 2, 3, 4], 9)");
        assert!(f.detail.contains("index-out-of-bounds"), "{}", f.detail);
        assert!(
            f.detail.contains("Tier 1 proved Index at 3:"),
            "{}",
            f.detail
        );
    }

    /// The variants `listed`, once `named` has named each: `named` matches with no wildcard, so a
    /// variant the enum gains does not compile until it is named there, beside the list.
    fn every<T: Copy, const N: usize>(listed: [T; N], named: fn(T)) -> [T; N] {
        listed.iter().copied().for_each(named);
        listed
    }

    /// Where the operand of an operation checked at its operator lies, against the type the
    /// operation is checked against (`core-calculus.md`, item 4). The lowering once took an
    /// operand by its type alone, and native code wrapped where the operand left that type
    /// (`docs/escapes/negation-operand-cast-by-its-type.md`).
    #[derive(Clone, Copy, Debug)]
    enum Placement {
        /// Within the type, as a mix of narrower types.
        Within,
        /// Exactly the type's largest value.
        AtMax,
        /// Beyond the type's largest value: 2^127, 2^127 + 1 and `u64::MAX` squared plus 3, and
        /// `u128::MAX` as a mix no type holds.
        AboveMax,
        /// Exactly the type's least value.
        AtMin,
        /// Below the type's least value: -2^127 - 1, which leaves `u128` too, so that no
        /// operation takes it.
        BelowMin,
        /// A negative operand of a signed type beside an unsigned check type.
        SignedBesideUnsigned,
        /// An operand of a narrower static type whose exact range reaches past 2^127.
        NarrowNear,
    }

    /// Where `E0222` refuses an operand, by the type that holds its static range.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Refused {
        /// Nowhere: it is taken as the type it is checked against.
        Nowhere,
        /// Under a negation: it is taken as no 128-bit type, as a narrower type's or a mix no
        /// type holds, so its negation is computed exactly, and leaves both types. Beside a
        /// 128-bit operand the operation is checked against that operand's type.
        UnderNegation,
        /// Everywhere: neither `i128` nor `u128` holds it.
        Everywhere,
    }

    /// An operand at a placement: the type of the operation's other operand and of its result,
    /// the operand's parameters, its text, the arguments of each call, and where it is refused.
    struct Operand {
        ty: &'static str,
        params: &'static str,
        text: &'static str,
        args: &'static [&'static str],
        refused: Refused,
    }

    const I128_MAX: &str = "170141183460469231731687303715884105727";

    /// The operands written at each placement.
    fn operands(p: Placement) -> &'static [Operand] {
        // From 2^127 - 5 to 2^127 + 4, and from -2^127 to -2^127 + 4: the literal is
        // `i128::MAX`, and a mix of a `u64` and an `i64` is taken as an `i128`.
        const ABOVE: &str = "170141183460469231731687303715884105727 - x + q";
        const BELOW: &str = "q - 170141183460469231731687303715884105727 - x";
        const NEAR_MAX: &str = "x: u64[0..8], q: i64[3..6]";
        match p {
            Placement::Within => &[
                Operand {
                    ty: "i128",
                    params: "x: u64, q: i64",
                    text: "x + q",
                    args: &["18446744073709551615, 9223372036854775807"],
                    refused: Refused::Nowhere,
                },
                Operand {
                    ty: "u128",
                    params: "x: u8, w: i8",
                    text: "x + w",
                    args: &["5, 3"],
                    refused: Refused::Nowhere,
                },
                Operand {
                    ty: "u128",
                    params: "w: u128, x: u8",
                    text: "w - x",
                    args: &["6, 5"],
                    refused: Refused::Nowhere,
                },
            ],
            Placement::AtMax => &[
                Operand {
                    ty: "i128",
                    params: NEAR_MAX,
                    text: ABOVE,
                    args: &["3, 3"],
                    refused: Refused::Nowhere,
                },
                Operand {
                    ty: "u128",
                    params: "w: u128, x: u8",
                    text: "w - x",
                    args: &["340282366920938463463374607431768211455, 0"],
                    refused: Refused::Nowhere,
                },
            ],
            Placement::AboveMax => &[
                Operand {
                    ty: "i128",
                    params: NEAR_MAX,
                    text: ABOVE,
                    args: &["3, 4", "3, 5"],
                    refused: Refused::Nowhere,
                },
                Operand {
                    ty: "i128",
                    params: "x: u64, q: i64[3..6]",
                    text: "x * x + q",
                    args: &["18446744073709551615, 3"],
                    refused: Refused::Nowhere,
                },
                Operand {
                    ty: "i128",
                    params: "w: u128, v: i8",
                    text: "w + v",
                    args: &["340282366920938463463374607431768211452, 3"],
                    refused: Refused::UnderNegation,
                },
            ],
            Placement::AtMin => &[
                Operand {
                    ty: "i128",
                    params: "q: i64[0..=3], x: u64[0..2]",
                    text: BELOW,
                    args: &["0, 1"],
                    refused: Refused::Nowhere,
                },
                Operand {
                    ty: "u128",
                    params: "x: u8, w: i8",
                    text: "x + w",
                    args: &["5, -5"],
                    refused: Refused::Nowhere,
                },
            ],
            Placement::BelowMin => &[Operand {
                ty: "i128",
                // Down to -2^127 - 1.
                params: "q: i64[0..=3], x: u64[0..3]",
                text: BELOW,
                args: &["0, 2"],
                refused: Refused::Everywhere,
            }],
            Placement::SignedBesideUnsigned => &[Operand {
                ty: "u128",
                params: "x: u8, w: i8",
                text: "x + w",
                args: &["0, -128", "3, -5"],
                refused: Refused::Nowhere,
            }],
            // The largest `x` whose square is at most 2^127, and the next.
            Placement::NarrowNear => &[
                Operand {
                    ty: "i128",
                    params: "x: u64",
                    text: "x * x",
                    args: &["13043817825332782212", "13043817825332782213"],
                    refused: Refused::UnderNegation,
                },
                Operand {
                    ty: "i128",
                    params: "x: u64, q: i64[0..1]",
                    text: "x * x + q",
                    args: &["13043817825332782212, 0", "13043817825332782213, 0"],
                    refused: Refused::Nowhere,
                },
                Operand {
                    ty: "u128",
                    params: "x: u64",
                    text: "x * x",
                    args: &["18446744073709551615"],
                    refused: Refused::UnderNegation,
                },
            ],
        }
    }

    /// The other operand's values: 0, 1 and each type's ends, and -1 for a signed one.
    fn others(ty: &str) -> &'static [&'static str] {
        match ty {
            "i128" => &[
                "0",
                "1",
                "-1",
                I128_MAX,
                "-170141183460469231731687303715884105728",
            ],
            "i64" => &[
                "0",
                "1",
                "-1",
                "9223372036854775807",
                "-9223372036854775808",
            ],
            _ => &["0", "1", "340282366920938463463374607431768211455"],
        }
    }

    /// An operation of the language that may be checked at its operator.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Operator {
        Unary(UnaryOp),
        Binary(BinaryOp),
        Assign(AssignOp),
    }

    /// How `op` is written before its operand, or between its two.
    fn spelling(op: Operator) -> String {
        match op {
            Operator::Unary(UnaryOp::Neg) => "-".into(),
            Operator::Unary(UnaryOp::BitNot) => "~".into(),
            Operator::Unary(UnaryOp::Not) => "not ".into(),
            Operator::Binary(op) => op.symbol().into(),
            Operator::Assign(AssignOp::Set) => "=".into(),
            Operator::Assign(AssignOp::Compound(op)) => format!("{}=", op.symbol()),
        }
    }

    /// Every operator `checked::at_operator` checks at its operator, of operands of a 128-bit
    /// type: each operation of the language, of either type, is checked, and asked of at every
    /// node. An operator the language gains that is checked there joins the list by itself.
    fn checked_operators() -> Vec<Operator> {
        let unaries = every(
            [UnaryOp::Neg, UnaryOp::BitNot, UnaryOp::Not],
            |op| match op {
                UnaryOp::Neg | UnaryOp::BitNot | UnaryOp::Not => {}
            },
        );
        let binaries = every(
            [
                BinaryOp::Or,
                BinaryOp::And,
                BinaryOp::Eq,
                BinaryOp::Ne,
                BinaryOp::Lt,
                BinaryOp::Le,
                BinaryOp::Gt,
                BinaryOp::Ge,
                BinaryOp::BitOr,
                BinaryOp::BitXor,
                BinaryOp::BitAnd,
                BinaryOp::Shl,
                BinaryOp::Shr,
                BinaryOp::Add,
                BinaryOp::Sub,
                BinaryOp::Mul,
                BinaryOp::Div,
                BinaryOp::Rem,
            ],
            |op| match op {
                BinaryOp::Or
                | BinaryOp::And
                | BinaryOp::Eq
                | BinaryOp::Ne
                | BinaryOp::Lt
                | BinaryOp::Le
                | BinaryOp::Gt
                | BinaryOp::Ge
                | BinaryOp::BitOr
                | BinaryOp::BitXor
                | BinaryOp::BitAnd
                | BinaryOp::Shl
                | BinaryOp::Shr
                | BinaryOp::Add
                | BinaryOp::Sub
                | BinaryOp::Mul
                | BinaryOp::Div
                | BinaryOp::Rem => {}
            },
        );
        let assigns = std::iter::once(AssignOp::Set).chain(binaries.map(AssignOp::Compound));
        let mut probes = Vec::new();
        for ty in ["i128", "u128"] {
            for op in unaries {
                let s = spelling(Operator::Unary(op));
                probes.push(format!("pub fn f(a: {ty}) {{\n  _ = {s}a\n}}"));
            }
            for op in binaries {
                let s = spelling(Operator::Binary(op));
                probes.push(format!("pub fn f(a: {ty}, b: {ty}) {{\n  _ = a {s} b\n}}"));
            }
            for op in assigns.clone() {
                let s = spelling(Operator::Assign(op));
                probes.push(format!(
                    "pub fn f(a: {ty}, b: {ty}) -> {ty} {{\n  var y: {ty} = a\n  y {s} b\n  y\n}}"
                ));
            }
        }
        let mut found = Vec::new();
        for probe in probes {
            // An operation the language refuses on these operands is checked nowhere.
            let Ok(m) = mente_sema::check_program(&format!("module m\n{}\n", probe)) else {
                continue;
            };
            for f in m.functions.iter().flatten() {
                let tree = &f.syntax.tree;
                let at = |by| matches!(checked::at_operator(tree, &f.typing, by), Check::At(_));
                for (k, e) in tree.exprs.iter().enumerate() {
                    let op = match &e.kind {
                        ExprKind::Unary { op, .. } => Operator::Unary(*op),
                        ExprKind::Binary { op, .. } => Operator::Binary(*op),
                        _ => continue,
                    };
                    if at(Performer::Expr(ExprId(k as u32))) && !found.contains(&op) {
                        found.push(op);
                    }
                }
                for (k, s) in tree.stmts.iter().enumerate() {
                    let StmtKind::Assign { op, .. } = &s.kind else {
                        continue;
                    };
                    let op = Operator::Assign(*op);
                    if at(Performer::Stmt(StmtId(k as u32))) && !found.contains(&op) {
                        found.push(op);
                    }
                }
            }
        }
        found
    }

    /// A function around one operation on an operand of a placement: its text after its name; the
    /// type of the other operand, its first parameter `a`, if it has one; and whether a 128-bit
    /// operand stands beside the operand of the placement.
    struct Form {
        text: String,
        other: Option<&'static str>,
        beside: bool,
    }

    /// The functions an operation stands in.
    struct Forms {
        /// Its result lands in the type it is checked against, which shows its value; the place
        /// narrows it too, so a missing check at the operator does not show.
        landing: Vec<Form>,
        /// No place narrows its result into that type, so that a value outside it traps there only
        /// by the check at the operator.
        bare: Vec<Form>,
    }

    /// The functions `op` stands in on the operand `o`: the one place that writes them, for
    /// every operator both kinds. A comparison takes the bare result of a unary or a binary
    /// operator. A compound assignment's always lands in its place, so the bare one's place is an
    /// `i64`, into which a value outside the 128-bit type is another trap, or none.
    fn forms(op: Operator, o: &Operand) -> Forms {
        let (ty, params, x, s) = (o.ty, o.params, o.text, spelling(op));
        let form = |text: String, other: Option<&'static str>| Form {
            text,
            other,
            beside: other.is_some_and(|t| t == ty),
        };
        let assigned = |place: &'static str| {
            let text = format!(
                "(a: {place}, {params}) -> {place} {{\n  var y: {place} = a\n  y {s} {x}\n  y\n}}"
            );
            form(text, Some(place))
        };
        match op {
            Operator::Unary(_) => Forms {
                landing: vec![form(format!("({params}) -> {ty} = {s}({x})"), None)],
                bare: vec![form(format!("({params}) -> bool = ({s}({x})) < 0"), None)],
            },
            Operator::Binary(_) => {
                let both = [format!("a {s} ({x})"), format!("({x}) {s} a")];
                let each = |to: &str, value: &dyn Fn(&str) -> String| {
                    both.iter()
                        .map(|e| {
                            form(
                                format!("(a: {ty}, {params}) -> {to} = {}", value(e)),
                                Some(ty),
                            )
                        })
                        .collect()
                };
                Forms {
                    landing: each(ty, &|e| e.to_string()),
                    bare: each("bool", &|e| format!("({e}) < 0")),
                }
            }
            Operator::Assign(_) => Forms {
                landing: vec![assigned(ty)],
                bare: vec![assigned("i64")],
            },
        }
    }

    /// A call of a placement's function: its text, the operator it runs, the type the operator
    /// is checked against, and whether no place narrows its result into that type.
    struct PlacedCall {
        text: String,
        op: Operator,
        ty: &'static str,
        bare: bool,
    }

    /// The module that holds every function of `operators` on the operands of `placements`, its
    /// calls, and how many functions `E0222` refused, each checked alone and left out.
    fn placed(
        operators: &[Operator],
        placements: &[Placement],
    ) -> (String, Vec<PlacedCall>, usize) {
        let mut src = String::from("module m\n");
        let mut calls = Vec::new();
        let mut refusals = 0;
        for o in placements.iter().flat_map(|&p| operands(p)) {
            for &op in operators {
                let Forms { landing, bare } = forms(op, o);
                assert!(!landing.is_empty() && !bare.is_empty(), "{op:?}");
                let landing = landing.into_iter().map(|f| (f, false));
                for (form, bare) in landing.chain(bare.into_iter().map(|f| (f, true))) {
                    let name = format!("f{}", src.lines().count());
                    let function = format!("pub fn {name}{}\n", form.text);
                    let refused = match o.refused {
                        Refused::Nowhere => false,
                        // Beside a narrower operand it is not checked against `o.ty` at all.
                        Refused::UnderNegation if !form.beside && form.other.is_some() => continue,
                        Refused::UnderNegation => !form.beside,
                        Refused::Everywhere => true,
                    };
                    if refused {
                        // No operation of any type takes it.
                        let codes = mente_sema::check_program(&format!("module m\n{function}"))
                            .err()
                            .map(|d| d.iter().map(|d| d.code.to_string()).collect::<Vec<_>>());
                        assert_eq!(codes, Some(vec!["E0222".to_string()]), "{function}");
                        refusals += 1;
                        continue;
                    }
                    src.push_str(&function);
                    let firsts: Vec<String> = match form.other {
                        Some(ty) => others(ty).iter().map(|a| format!("{a}, ")).collect(),
                        None => vec![String::new()],
                    };
                    for a in &firsts {
                        for args in o.args {
                            calls.push(PlacedCall {
                                text: format!("{name}({a}{args})"),
                                op,
                                ty: o.ty,
                                bare,
                            });
                        }
                    }
                }
            }
        }
        (src, calls, refusals)
    }

    /// Every placement.
    fn placements() -> Vec<Placement> {
        every(
            [
                Placement::Within,
                Placement::AtMax,
                Placement::AboveMax,
                Placement::AtMin,
                Placement::BelowMin,
                Placement::SignedBesideUnsigned,
                Placement::NarrowNear,
            ],
            |p| match p {
                Placement::Within
                | Placement::AtMax
                | Placement::AboveMax
                | Placement::AtMin
                | Placement::BelowMin
                | Placement::SignedBesideUnsigned
                | Placement::NarrowNear => {}
            },
        )
        .to_vec()
    }

    /// The parts the placements' test is split into, so that none holds most of its time limit
    /// (`.config/nextest.toml`): native code runs each call in a process of its own.
    const PLACEMENT_PARTS: usize = 5;

    /// The part of the placements' test that runs `p`, by the calls its operands cost.
    fn placement_part(p: Placement) -> usize {
        match p {
            Placement::Within => 0,
            Placement::AtMax | Placement::SignedBesideUnsigned => 1,
            Placement::AboveMax => 2,
            Placement::AtMin | Placement::BelowMin => 3,
            Placement::NarrowNear => 4,
        }
    }

    /// Every operator checked at its operator takes its operand at every placement of part `k`
    /// of [`Placement`] exactly, and checks only its result (`core-calculus.md`, item 4): each
    /// call prints on MIR, with every check and without the checks Tier 1 proved, and as native
    /// code, the value or the trap the reference interpreter prints, and an operand no operation
    /// takes there is refused with `E0222`. Each operator stands both where its result lands in
    /// the type and where no place narrows it into the type ([`forms`]). The operators come from
    /// `checked::at_operator` itself, so an operator checked there that the language gains is run
    /// here too, on either side of a binary operator and as a compound assignment's value
    /// (`docs/escapes/negation-operand-cast-by-its-type.md`).
    fn placements_agree(k: usize) {
        let operators = checked_operators();
        let arithmetic = [
            BinaryOp::Add,
            BinaryOp::Sub,
            BinaryOp::Mul,
            BinaryOp::Div,
            BinaryOp::Rem,
        ];
        let least = std::iter::once(Operator::Unary(UnaryOp::Neg))
            .chain(arithmetic.map(Operator::Binary))
            .chain(arithmetic.map(|op| Operator::Assign(AssignOp::Compound(op))));
        for op in least {
            assert!(
                operators.contains(&op),
                "{:?} is not checked: {:?}",
                op,
                operators
            );
        }
        let all = placements();
        assert!(all.iter().all(|&p| placement_part(p) < PLACEMENT_PARTS));
        let placements: Vec<Placement> = all
            .into_iter()
            .filter(|&p| placement_part(p) == k)
            .collect();
        let (src, calls, refusals) = placed(&operators, &placements);
        let refusing = placements
            .iter()
            .flat_map(|&p| operands(p))
            .any(|o| o.refused != Refused::Nowhere);
        assert_eq!(refusals > 0, refusing, "{refusals} refused");
        let proved = mente_sema::check_program(&src).unwrap_or_else(|d| panic!("{d:?}\n{src}"));
        let kept = mente_sema::check_program_without_proofs(&src).unwrap();
        let calls: Vec<CallArgs> = calls
            .iter()
            .map(|c| mente_interp::parse_call_modes(&c.text).expect("a call"))
            .collect();
        let dir = scratch("placements");
        let out = compare_module(
            &proved,
            &kept,
            &calls,
            references(&proved, &calls),
            Some(&dir),
        );
        fs::remove_dir_all(&dir).ok();
        assert!(out.findings.is_empty(), "{:#?}", out.findings);
        assert_eq!(out.calls, calls.len() as u64);
        assert!(
            0 < out.traps && out.traps < out.calls,
            "{} of {}",
            out.traps,
            out.calls
        );
    }

    #[test]
    fn test_every_checked_operator_takes_every_operand_placement_as_the_interpreter_does_part_1_of_5(
    ) {
        placements_agree(0);
    }

    #[test]
    fn test_every_checked_operator_takes_every_operand_placement_as_the_interpreter_does_part_2_of_5(
    ) {
        placements_agree(1);
    }

    #[test]
    fn test_every_checked_operator_takes_every_operand_placement_as_the_interpreter_does_part_3_of_5(
    ) {
        placements_agree(2);
    }

    #[test]
    fn test_every_checked_operator_takes_every_operand_placement_as_the_interpreter_does_part_4_of_5(
    ) {
        placements_agree(3);
    }

    #[test]
    fn test_every_checked_operator_takes_every_operand_placement_as_the_interpreter_does_part_5_of_5(
    ) {
        placements_agree(4);
    }

    /// A check at the operator that is missing shows in the placements' test: each operator has a
    /// call that traps for its value outside the type it is checked against and into which no place
    /// narrows it, so that the call gives a value, or another trap, without the check. The landing
    /// functions alone passed with no check of a negation in the interpreter (the review of pull
    /// request 282).
    #[test]
    fn test_every_checked_operator_has_a_call_only_its_own_check_traps() {
        let operators = checked_operators();
        let (src, calls, _) = placed(&operators, &placements());
        let module = mente_sema::check_program(&src).unwrap();
        for op in operators {
            let traps = calls.iter().filter(|c| c.bare && c.op == op).any(|c| {
                let (name, args) = mente_interp::parse_call(&c.text).unwrap();
                match mente_interp::call(&module, &name, args, Limits::default()) {
                    Ok(Err(Stop::Trap(t))) => {
                        matches!(t.kind, TrapKind::Narrowing { into, .. } if into == c.ty)
                    }
                    Ok(
                        Ok(_)
                        | Err(
                            Stop::OutOfSteps
                            | Stop::TooLarge(_)
                            | Stop::NoFunction(_)
                            | Stop::BadArguments(_),
                        ),
                    ) => false,
                    Err(failure) => panic!("{}: {failure}", c.text),
                }
            });
            assert!(traps, "{op:?}: no call tells whether it is checked");
        }
    }

    /// A reference interpreter that reaches a state the checks rule out is the finding, not
    /// the lowering that MIR then disagrees with: here a binding's declared refined type is made
    /// a `bool` by hand, which the lowering reads as no refinement to check, and the
    /// interpreter as a value of another shape.
    #[test]
    fn test_a_broken_reference_run_blames_the_interpreter() {
        let src = "module m\npub fn f(x: u8[0..5]) -> u8 {\n  val y: u8[0..9] = x\n  y\n}\n";
        let module = mente_sema::check_program(src).unwrap();
        let calls = vec![(
            "f".to_string(),
            vec![(false, Value::Int(Int::from_u128(3)))],
        )];
        let fine = compare_module(&module, &module, &calls, references(&module, &calls), None);
        assert!(fine.findings.is_empty(), "{:?}", fine.findings);
        let mut broken = module.clone();
        for f in broken.functions.iter_mut().flatten() {
            // The binding's declared type, the last refined one; the parameter's stays.
            let y = f.syntax.tree.types.iter().rposition(|t| {
                matches!(
                    t.kind,
                    mente_syntax::tree::TypeKind::Int {
                        refinement: Some(_),
                        ..
                    }
                )
            });
            if let Some(y) = y {
                f.syntax.tree.types[y].kind = mente_syntax::tree::TypeKind::Bool;
            }
        }
        let found = compare_module(&broken, &broken, &calls, references(&broken, &calls), None);
        assert_eq!(found.findings.len(), 1, "{:?}", found.findings);
        assert_eq!(
            found.findings[0].kind,
            Kind::Reference,
            "{:?}",
            found.findings
        );
        assert!(
            found.findings[0]
                .detail
                .contains("another shape than its declared type"),
            "{}",
            found.findings[0].detail
        );
    }

    /// A reference interpreter that panics is the finding, not the lowering, which has nothing to
    /// be compared with: here the function the interpreter runs has lost its bindings by hand,
    /// and the one MIR runs has them.
    #[test]
    fn test_a_panicked_reference_run_blames_the_interpreter() {
        let src = "module m\npub fn f(x: u8) -> u8 = x\n";
        let module = mente_sema::check_program(src).unwrap();
        let mut bare = module.clone();
        for f in bare.functions.iter_mut().flatten() {
            f.resolution.bindings.clear();
        }
        let x = Value::Int(Int::from_u128(3));
        let calls = vec![("f".to_string(), vec![(false, x)])];
        let found = compare_module(&module, &module, &calls, references(&bare, &calls), None);
        let kinds: Vec<Kind> = found.findings.iter().map(|f| f.kind).collect();
        assert_eq!(kinds, [Kind::Reference], "{:?}", found.findings);
        assert!(
            found.findings[0]
                .detail
                .contains("the interpreter panicked: index out of bounds"),
            "{}",
            found.findings[0].detail
        );
        assert_eq!(found.calls, 1);
    }

    /// A call of native code that runs past its limit is stopped and reported, and the calls
    /// after it still run, each its own.
    #[test]
    fn test_native_calls_stop_at_their_time_limit() {
        let src = "module m\npub fn spin(n: u32) -> u32 {\n  while n > 0 {\n  }\n  n\n}\n";
        let module = mente_sema::check_program(src).unwrap();
        let lowered = lower::lower(&module).unwrap();
        let call = |n: u128| {
            (
                "spin".to_string(),
                vec![(false, Value::Int(Int::from_u128(n)))],
            )
        };
        let dir = scratch("limit");
        let limit = std::time::Duration::from_millis(300);
        let got = native_within(&lowered, &[call(1), call(0)], &dir, "spin", Some(limit));
        fs::remove_dir_all(&dir).ok();
        assert_eq!(
            got,
            Ok(vec![
                Err("the program ran for more than 300 ms".to_string()),
                Ok(vec!["0".to_string()]),
            ])
        );
    }

    /// Many generated programs, from the seeds `MENTE_GEN_FIRST_SEED` (0) to
    /// `MENTE_GEN_PROGRAMS` (300) later, each public function called `MENTE_GEN_CALLS` (12)
    /// times, or exhaustively where at most `MENTE_GEN_EXHAUSTIVE` (256) calls cover it; native
    /// code unless `MENTE_GEN_NATIVE` is 0. Then `MENTE_GEN_CHECKED` seeds of a range of their
    /// own (`CHECKED_SEEDS`), ten times as many and at most 4000 unless it says otherwise,
    /// generated and checked but not run; 0 checks none, as a replay of one seed wants.
    #[test]
    #[ignore = "generates and runs many programs; CI runs it in release (generated.yml)"]
    fn generated_programs_run_alike_on_the_three_paths() {
        // The figures the nesting the generator keeps to rests on hold in this build too, as a
        // test holds them in a build without optimisation (`mente_interp::host_bound`).
        if let Err(over) = super::super::host_shapes::figures_hold() {
            panic!("{}", over);
        }
        let first = env_or("MENTE_GEN_FIRST_SEED", 0);
        let count = env_or("MENTE_GEN_PROGRAMS", 300);
        let plan = plan_from_env();
        let natively = env_or("MENTE_GEN_NATIVE", 1) != 0;
        println!(
            "seeds {} ..= {}, {} random calls a function, exhaustive up to {}, native code {}",
            first,
            first + count - 1,
            plan.random,
            plan.exhaustive,
            if natively { "on" } else { "off" }
        );
        let start = std::time::Instant::now();
        let report = run_generated(first, count, plan, natively);
        println!("{}\nin {:.1?}", report.summary(), start.elapsed());
        // Then seeds of a range of their own, ten times as many and at most 4000, generated and
        // checked but not run: the generator's and Tier 1's self-test at a volume the comparison cannot
        // afford. Pull request 197 merged checking 400 programs, and Tier 1 stopped the compile
        // on one generated program in about 220 (the compound remainder by a site value); from
        // 2026-11-16 the nightly met a program the checker refused in one of 250 to 500.
        let wide = env_or("MENTE_GEN_CHECKED", (10 * count).min(4000));
        let (checked, wrong) = if wide == 0 {
            ("no programs checked beyond them".to_string(), Vec::new())
        } else {
            let start = std::time::Instant::now();
            let (line, wrong) = check_generated(first_checked(first, count, wide), wide);
            (format!("{}\nin {:.1?}", line, start.elapsed()), wrong)
        };
        println!("{}", checked);
        // Each part is shown whichever fails: a run that differs and a program that does not
        // check are each one's own finding.
        assert!(
            report.failures.is_empty() && wrong.is_empty(),
            "replay one with MENTE_GEN_FIRST_SEED=<seed> MENTE_GEN_PROGRAMS=1 MENTE_GEN_CHECKED=0\n{}{}",
            report.failures(),
            if wrong.is_empty() {
                String::new()
            } else {
                format!("\na generated program does not check:\n{}", wrong.join("\n"))
            }
        );
        // No program is left out: each passes every check, a function Tier 1 refused for a
        // narrowing that always traps having been generated again, and nothing else refuses
        // one.
        assert!(
            report.problems.is_empty() && report.accepted() == report.programs,
            "a generated program does not check, or a run contradicts a claim of Tier 1:\n{}",
            report.summary()
        );
        // The containment oracle ran: the reference runs reached points it held against Tier 1.
        assert!(report.contained.0 > 0, "{}", report.summary());
    }

    /// One program, the file `MENTE_GEN_FILE` names, compared like a generated one, with the
    /// arguments `MENTE_GEN_FIRST_SEED` (0) gives: for reproducing and reducing a difference.
    #[test]
    #[ignore = "reads the program MENTE_GEN_FILE names"]
    fn a_file_runs_alike_on_the_three_paths() {
        let Ok(path) = std::env::var("MENTE_GEN_FILE") else {
            return;
        };
        let src = fs::read_to_string(&path).unwrap();
        let plan = plan_from_env();
        let dir = (env_or("MENTE_GEN_NATIVE", 1) != 0).then(|| scratch("file"));
        let seed = env_or("MENTE_GEN_FIRST_SEED", 0);
        let mut report = Report::default();
        report.add(
            path,
            "file",
            &src,
            compare_source(&src, seed, plan, dir.as_deref()),
        );
        if let Some(d) = &dir {
            fs::remove_dir_all(d).ok();
        }
        println!("{}", report.summary());
        assert!(report.failures.is_empty(), "{}", report.failures());
        assert!(report.rejected.is_empty(), "{}", report.summary());
    }

    /// The programs of seeds `MENTE_GEN_FIRST_SEED` (0) to `MENTE_GEN_PROGRAMS` (1) later, each
    /// with what checking it reports.
    #[test]
    #[ignore = "prints the programs of the seeds the environment names"]
    fn print_generated_programs() {
        let first = env_or("MENTE_GEN_FIRST_SEED", 0);
        for seed in first..first + env_or("MENTE_GEN_PROGRAMS", 1) {
            let p = generate::program(seed);
            println!("=== seed {} ({})\n{}", seed, group(p.mode), p.text);
            match panic::catch_unwind(|| mente_sema::check_program(&p.text)) {
                Ok(Ok(_)) => {}
                Ok(Err(diagnostics)) => {
                    for d in diagnostics {
                        let at = d.primary;
                        println!("{} at {}:{}: {}", d.code, at.line, at.col, d.message);
                    }
                }
                Err(_) => println!("the checker panicked"),
            }
        }
    }

    /// The program `MENTE_GEN_FILE` names, or that seed `MENTE_GEN_FIRST_SEED` generates,
    /// reduced line by line while it still shows a difference of the kind it first shows, on
    /// MIR alone unless that kind needs native code.
    #[test]
    #[ignore = "reduces the program MENTE_GEN_FILE or MENTE_GEN_FIRST_SEED names"]
    fn reduce_a_difference() {
        let seed = env_or("MENTE_GEN_FIRST_SEED", 0);
        let src = match std::env::var("MENTE_GEN_FILE") {
            Ok(path) => fs::read_to_string(path).unwrap(),
            Err(_) => generate::checked(seed).program.text,
        };
        let plan = plan_from_env();
        let dir = scratch("reduce");
        let kinds = |src: &str, natively: bool| -> Vec<Kind> {
            match compare_source(src, seed, plan, natively.then_some(dir.as_path())) {
                Ok(o) => o.findings.iter().map(|f| f.kind).collect(),
                Err(_) => Vec::new(),
            }
        };
        let hook = panic::take_hook();
        panic::set_hook(Box::new(|_| {}));
        let first = kinds(&src, true);
        let reduced = first.first().map(|&kind| {
            let natively = kind == Kind::Codegen;
            reduce(&src, |s| kinds(s, natively).contains(&kind))
        });
        panic::set_hook(hook);
        fs::remove_dir_all(&dir).ok();
        match reduced {
            Some(r) => println!("{:?}:\n{}", first[0], r),
            None => println!("no difference to reduce"),
        }
    }

    /// Each floor of a run-time trap is the figure its derivation names, a quarter below the share
    /// of programs measured on runners that reach it, rounded down, under the name the reference
    /// interpreter gives the trap: a floor moved off its derivation, or a kind misspelled so that
    /// no run counts it, fails here.
    #[test]
    fn test_each_floor_of_a_trap_is_its_derivation() {
        use mente_interp::Int;
        let quarter_below = |programs: u64, of: u64| programs * 100 * 3 / (of * 4);
        assert_eq!(
            TRAP_FLOORS,
            [
                ("division-by-zero", quarter_below(1_875, 16_000)),
                ("shift-amount", quarter_below(688, 16_000)),
                ("index-out-of-bounds", quarter_below(947, 16_000)),
            ]
        );
        assert_eq!(
            TRAP_FLOORS,
            [
                ("division-by-zero", 8),
                ("shift-amount", 3),
                ("index-out-of-bounds", 4)
            ]
        );
        let named = [
            TrapKind::DivisionByZero,
            TrapKind::ShiftAmount {
                amount: Int::ZERO,
                width: 8,
            },
            TrapKind::IndexOutOfBounds {
                index: Int::ZERO,
                len: 0,
            },
        ];
        for ((kind, _), trap) in TRAP_FLOORS.iter().zip(&named) {
            assert_eq!(*kind, trap.name());
        }
    }

    /// A run of generated programs reaches each run-time trap of an operation at least at its
    /// floor (`TRAP_FLOORS`), less the few any run may lack: one program fewer reaching a trap
    /// is a problem that names it, however many calls trap, and a run of few programs needs no
    /// program to reach any.
    #[test]
    fn test_a_run_reaches_each_trap_of_an_operation_at_its_floor() {
        let programs = 4000;
        let at_the_floor: BTreeMap<String, (u64, u64)> = TRAP_FLOORS
            .iter()
            .map(|&(kind, per_hundred)| {
                let least = (per_hundred * programs / 100).saturating_sub(TRAP_ROOM);
                (kind.to_string(), (least, least))
            })
            .collect();
        assert_eq!(
            below_the_floors(programs, &at_the_floor),
            Vec::<String>::new()
        );
        for &(kind, _) in &TRAP_FLOORS {
            let mut short = at_the_floor.clone();
            if let Some((calls, reaching)) = short.get_mut(kind) {
                *calls += 1000;
                *reaching -= 1;
            }
            let found = below_the_floors(programs, &short);
            assert_eq!(found.len(), 1, "{:?}", found);
            assert!(found[0].contains(kind), "{}", found[0]);
        }
        assert_eq!(below_the_floors(10, &BTreeMap::new()), Vec::<String>::new());
    }

    /// A program exactly at the nesting limit, `conformance/grammar/chain_within_the_limit.mn`,
    /// runs through every phase, the incremental session and `mn dump --tree` among them, and on
    /// every execution path, native code included, on a thread of exactly the measured stack
    /// (`mente_threads::MEASURED_STACK`), the nesting limit times the costliest phase's measured
    /// stack per level with no margin, in the build the tests run in, on each platform CI builds.
    /// The work stack users run with is four times it, so a phase whose cost per level outgrows
    /// the measure overflows here before it eats that margin.
    #[test]
    fn test_a_program_at_the_nesting_limit_runs_on_the_measured_stack() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../conformance/grammar/chain_within_the_limit.mn");
        let src = fs::read_to_string(path).unwrap();
        let dir = scratch("at-the-limit");
        let outcome = mente_threads::alone(None, mente_threads::Stack::MEASURED, || {
            let module = mente_syntax::parse_module(&src).unwrap();
            let parsed = mente_syntax::parse_bodies(&src, &module);
            assert!(parsed.iter().all(|p| p.errors.is_empty()));
            assert!(!mente_syntax::dump_tree(&src).contains("error"));
            let session = mente_sema::incremental::Session::new(&src);
            assert_eq!(session.diagnostics(), []);
            compare_source(
                &src,
                0,
                CallPlan {
                    random: 4,
                    exhaustive: 16,
                },
                Some(&dir),
            )
        });
        fs::remove_dir_all(&dir).ok();
        let outcome = outcome.unwrap().unwrap().unwrap();
        assert!(outcome.calls > 0, "no call compared");
        assert!(outcome.findings.is_empty(), "{:?}", outcome.findings);
    }

    /// The conformance suite with more calls a function: `MENTE_GEN_CALLS` (64), or exhaustive
    /// up to `MENTE_GEN_EXHAUSTIVE` (65536).
    #[test]
    #[ignore = "many calls a program; CI runs it in release (generated.yml)"]
    fn conformance_programs_run_alike_on_the_three_paths() {
        let plan = CallPlan {
            random: env_or("MENTE_GEN_CALLS", 64) as usize,
            exhaustive: u128::from(env_or("MENTE_GEN_EXHAUSTIVE", 65536)),
        };
        let report = run_conformance(plan, env_or("MENTE_GEN_NATIVE", 1) != 0);
        println!("{}", report.summary());
        assert!(report.failures.is_empty(), "{}", report.failures());
        assert!(report.rejected.is_empty(), "{}", report.summary());
        assert!(report.contained.0 > 0, "{}", report.summary());
    }
}
