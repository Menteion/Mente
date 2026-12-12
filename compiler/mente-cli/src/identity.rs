//! The guard of [`check-identity`](../../../../docs/design-review.md#check-identity): a check
//! of the source is named by the node that performs it and its role there (`CheckId`), and the
//! lowering leaves a check out only where Tier 1 recorded the one obligation of its identity and
//! proved it (`mir-and-codegen.md`, item 2). Two escapes keyed a check by where it is reported,
//! and an obligation of another check at the same place proved it away; these tests hold the
//! identities of both sides to each other over the conformance suite, the examples, the kernels,
//! the construct programs and generated programs.

use mente_codegen::lower;
use mente_sema::tier1::ObligationKind;
use mente_syntax::checks::{CheckId, Performer, Role};

use crate::mir_run::generate;
use crate::smt_independent::corpus;

/// The kind of the obligation Tier 1 records of a check of `role`.
fn kind_of(role: Role) -> ObligationKind {
    match role {
        Role::Result | Role::Lands => ObligationKind::Range,
        Role::Divisor => ObligationKind::Divisor,
        Role::Shift => ObligationKind::Shift,
        Role::Index | Role::IndexAgain => ObligationKind::Index,
        Role::Refines | Role::Back => ObligationKind::Refinement,
        Role::Requires(_) => ObligationKind::Requires,
        Role::Ensures(_) => ObligationKind::Ensures,
        Role::Invariant(_) => ObligationKind::Invariant,
        Role::Measure(_) | Role::Smaller => ObligationKind::Decreases,
    }
}

/// The checks of each function of the module `src`, as the lowering emits them with no proof
/// erasing any, by identity, in the order their traps are made; with the function's obligations.
/// None where the module does not check or lower.
#[allow(clippy::type_complexity)]
fn sides(src: &str) -> Option<Vec<(String, Vec<CheckId>, Vec<mente_sema::tier1::Obligation>)>> {
    let proven = mente_sema::check_program(src).ok()?;
    let bare = mente_sema::check_program_without_proofs(src).ok()?;
    let lowered = lower::lower(&bare).ok()?;
    let mut out = Vec::new();
    // The lowering gives each function with a body its function in order, entries after them.
    for (cf, lf) in proven
        .functions
        .iter()
        .flatten()
        .zip(&lowered.module.functions)
    {
        let ids = lf
            .traps
            .iter()
            .filter_map(|t| t.check)
            .map(|w| CheckId::decode(w).expect("a trap's check decodes"))
            .collect();
        out.push((cf.syntax.name.clone(), ids, cf.obligations.clone()));
    }
    Some(out)
}

/// The problems of the module `src`, named `file`: each a check whose identity is not its own,
/// or that does not meet its obligation one to one.
fn problems(file: &str, src: &str) -> Vec<String> {
    let Some(functions) = sides(src) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (name, ids, obligations) in functions {
        let at = |what: String| format!("{}: `{}`: {}", file, name, what);
        // 1. One check, one identity: a check's traps, one for each element of an array it
        //    checks, are made one after another, and no other check's traps carry its identity.
        let mut runs: Vec<CheckId> = Vec::new();
        for &id in &ids {
            if runs.last() != Some(&id) {
                if runs.contains(&id) {
                    out.push(at(format!("two checks are {:?}", id)));
                }
                runs.push(id);
            }
        }
        // Tier 1 records at most one obligation of each identity.
        for (k, o) in obligations.iter().enumerate() {
            if obligations[..k].iter().any(|p| p.id == o.id) {
                out.push(at(format!("two obligations are {:?}", o.id)));
            }
        }
        // 2. Each check has at most the one obligation of its identity, of its own kind, which
        //    alone can erase it. One with none keeps its check: Tier 1 records nothing in code
        //    it knows no run reaches (the arms a known scrutinee passes by, the body of a loop
        //    that never runs, an operand past one that leaves) or of an array of no elements.
        //    That every obligation names a check is held against the independent encoding
        //    (`test_every_obligation_tier1_records_is_a_site_of_the_encoding`): the lowering
        //    makes no check of a narrowing whose machine types already fit, where Tier 1 may still
        //    record one, unproven at 128 bits.
        for id in &runs {
            let kind = kind_of(id.role);
            let of: Vec<_> = obligations.iter().filter(|o| o.id == *id).collect();
            if of.iter().any(|o| o.kind != kind) {
                out.push(at(format!("{:?} has an obligation of another kind", id)));
            }
            if of.len() > 1 {
                out.push(at(format!("{:?} has {} obligations", id, of.len())));
            }
        }
    }
    out
}

/// `f` on a thread of the stack every phase of the compiler runs on, which the test waits for.
fn on_work_stack<T: Send>(f: impl FnOnce() -> T + Send) -> T {
    match mente_threads::alone(Some("identity"), mente_threads::Stack::WORK, f) {
        Ok(Ok(t)) => t,
        Ok(Err(panic)) => std::panic::resume_unwind(panic),
        Err(e) => panic!("the thread did not start: {}", e),
    }
}

/// Each check the lowering makes over the corpus has an identity of its own and at most the one
/// obligation of that identity, of its kind; so a check is erased only by its own proof.
#[test]
fn test_each_check_has_its_own_identity_and_its_one_obligation() {
    // On the stack every phase runs on, one module after another: one thread, so the test needs
    // no group of its own.
    let each: Vec<(bool, Vec<String>)> = on_work_stack(|| {
        corpus()
            .into_iter()
            .map(|(file, src)| (sides(&src).is_some(), problems(&file, &src)))
            .collect()
    });
    let modules = each.iter().filter(|e| e.0).count();
    let found: Vec<String> = each.into_iter().flat_map(|e| e.1).collect();
    assert!(modules > 150, "only {} modules check and lower", modules);
    assert!(
        found.is_empty(),
        "{} problems:\n{}",
        found.len(),
        found
            .iter()
            .take(60)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    );
}

/// The same over generated programs, whose operators, compounds and places the corpus does not
/// combine every way.
#[test]
fn test_each_generated_check_has_its_own_identity_and_its_one_obligation() {
    let found: Vec<String> = on_work_stack(|| {
        (0..120)
            .flat_map(|seed: u64| {
                let program = generate::program(seed);
                problems(&format!("seed {}", seed), &program.text)
            })
            .collect()
    });
    assert!(
        found.is_empty(),
        "{} problems:\n{}",
        found.len(),
        found
            .iter()
            .take(60)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    );
}

/// The escape the guard is for (`docs/escapes/compound-check-hidden-by-its-right-side.md`): `y -= x + w`
/// and `y += (a + b) >> k` with Tier 1's record of the compound taken away keep the compound's
/// check, though another check at its place, the right side's own, is proven. Keyed by place,
/// that proof erased the compound's check (PR 264).
#[test]
fn test_a_compound_whose_obligation_is_taken_away_keeps_its_check() {
    let programs = [
        "module m\npub fn f(x: u16) -> u8 {\n  var y: u8 = 1\n  val w: u128 = x\n  y -= x + w\n  y\n}\n",
        "module m\npub fn g(x: u16, k: u8) -> u8 {\n  var y: u8 = 1\n  val w: u128 = x\n  y += (x + w) >> k\n  y\n}\n",
    ];
    for src in programs {
        let mut m = mente_sema::check_program(src).unwrap();
        let cf = m.functions[0].as_mut().unwrap();
        let compound = |o: &mente_sema::tier1::Obligation| matches!(o.id.by, Performer::Stmt(_));
        let place = cf.obligations.iter().find(|o| compound(o)).unwrap().span;
        // A proof at the compound's place that is not the compound's: the thief, keyed by place.
        assert!(
            cf.obligations
                .iter()
                .any(|o| !compound(o) && o.span == place && o.proven),
            "{}",
            src
        );
        cf.obligations.retain(|o| !compound(o));
        let lowered = lower::lower(&m).unwrap();
        let kept = lowered.module.functions[0]
            .traps
            .iter()
            .filter_map(|t| t.check)
            .filter_map(CheckId::decode)
            .any(|id| matches!(id.by, Performer::Stmt(_)));
        assert!(kept, "the compound's check is erased in {}", src);
    }
}
