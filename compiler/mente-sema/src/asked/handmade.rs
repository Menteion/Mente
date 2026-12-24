//! Wrong proposals made by hand, each put to the gate as a check would (`spec/diagnostics.md`,
//! item 4). A producer is mended when it proposes a wrong fix; these stay wrong, so each clause
//! of the gate keeps a proposal that only it refuses.

use mente_syntax::diagnostics::{Applicability, Diagnostic, Edit, Proposal};
use mente_syntax::producer::Producer;
use mente_syntax::Span;

use super::*;
use crate::tier1;

/// The span of the one place `text` stands at in `src`, after `after`.
fn at(src: &str, after: &str, text: &str) -> Span {
    let from = src.find(after).expect("what stands before") + after.len();
    let start = from + src[from..].find(text).expect("the text");
    let before = &src[..start];
    let line = before.rfind('\n').map_or(0, |n| n + 1);
    Span {
        start,
        end: start + text.len(),
        line: before.matches('\n').count() as u32 + 1,
        col: (start - line) as u32 + 1,
    }
}

/// A proposal of `producer` that writes each `(after, old, new)` of `edits` into `src`.
fn proposal(src: &str, producer: Producer, edits: &[(&str, &str, &str)]) -> Proposal {
    let edit = |(after, old, new): &(&str, &str, &str)| Edit {
        span: at(src, after, old),
        replacement: String::from(*new),
    };
    Proposal {
        message: "by hand".into(),
        producer,
        edits: edits.iter().map(edit).collect(),
    }
}

/// What is left of the proposals `by_hand`, each made for the first diagnostic of its code in the
/// function `src` holds, a module or that function alone, that has none yet, in place of every proposal of the checks: for each
/// diagnostic, its message after the check's own, and its fixes.
fn shown(src: &str, by_hand: &[(&str, Proposal)]) -> Vec<(String, Vec<(Applicability, String)>)> {
    shown_after(0, src, by_hand)
}

/// The same, where the function was read again `readings` times before, for other questions.
fn shown_after(
    readings: usize,
    src: &str,
    by_hand: &[(&str, Proposal)],
) -> Vec<(String, Vec<(Applicability, String)>)> {
    let alone = mente_syntax::parse_text(src);
    let f = alone.or_else(|| {
        let module = mente_syntax::parse_module(src).ok()?;
        mente_syntax::parse_bodies(src, &module).pop()?.syntax
    });
    let f = f.expect("a function");
    let structs = Structs::default();
    let names = [f.name.clone()];
    let signatures = [Some(Signature::of(&f))];
    let module = Module::of(&names, &signatures, &structs);
    let header = tier1::Header::of(&f);
    let callees = [Some(tier1::Callee::of(&header))];
    let prover = Prover {
        callees: &callees,
        routing: tier1::Routing::of(&[]),
        ask: tier1::Ask::default(),
    };
    let typed = module.types(&f, src);
    let put = |found: &mut Vec<Diagnostic>| {
        found.iter_mut().for_each(|d| d.proposals.clear());
        for (code, p) in by_hand {
            let mut found = found.iter_mut();
            let free = found.find(|d| d.code == *code && d.proposals.is_empty());
            free.unwrap_or_else(|| panic!("no {code} in {src}"))
                .proposals = vec![p.clone()];
        }
    };
    let mut again = Again {
        module: &module,
        f: &f,
        src,
        seen: Seen::default(),
    };
    for k in 1..=readings {
        let spaces = Edit {
            span: at(src, "", "fn"),
            replacement: format!("fn{}", " ".repeat(k)),
        };
        assert!(matches!(again.read(&[spaces], false).0, Some(Some(_))));
    }
    let (messages, shown): (Vec<String>, Vec<Shown>) = if typed.found.is_empty() {
        let function = tier1::Function {
            syntax: &f,
            resolution: &typed.resolution,
            typing: &typed.typing,
            routing: prover.routing,
            structs: &structs,
        };
        let (mut report, _) = tier1::check_with(&function, &callees, src, prover.ask);
        put(&mut report.diagnostics);
        let messages = report.diagnostics.iter().map(|d| d.message.clone());
        let messages = messages.collect();
        let mut told = report.diagnostics.clone();
        let guards = guards::prove(&mut again, prover, &report, &mut told);
        let told = told.into_iter().map(|d| (Stage::Proof, d)).collect();
        let shown = gate::gated(
            told,
            |k, n| guards.get(&(k, n)).copied(),
            &mut |edits, together| again.with(&[], edits, together),
        );
        (messages, shown)
    } else {
        let mut found = typed.found;
        put(&mut found);
        let messages = found.iter().map(|d| d.message.clone()).collect();
        let found = typed.stages.into_iter().zip(found).collect();
        let shown = gate::gated(found, |_, _| None, &mut |edits, together| {
            again.with(&[], edits, together)
        });
        (messages, shown)
    };
    let told = |(was, d): (String, Shown)| {
        let more = d.message.strip_prefix(was.as_str()).expect("more words");
        let fixes = d.fixes.iter();
        let fixes = fixes.map(|f| (f.applicability, f.message.clone()));
        (String::from(more), fixes.collect())
    };
    messages.into_iter().zip(shown).map(told).collect()
}

/// What is left of one proposal, for the first diagnostic of `code`.
fn one(
    src: &str,
    code: &str,
    producer: Producer,
    edits: &[(&str, &str, &str)],
) -> (String, Option<(Applicability, String)>) {
    let mut shown = shown(src, &[(code, proposal(src, producer, edits))]);
    let first = shown.iter().position(|(_, f)| !f.is_empty()).unwrap_or(0);
    let (more, mut fixes) = shown.swap_remove(first);
    (more, fixes.pop())
}

const SUGGESTION: Applicability = Applicability::Suggestion;
const MACHINE: Applicability = Applicability::MachineApplicable;

#[test]
fn test_a_fix_that_leaves_its_own_error_is_not_shown() {
    let names = "fn f(a: u8, c: bool) -> u8 {\n  _ = c\n  a + cuont\n}\n";
    for (src, code, producer, edits) in [
        // It stands where it stood.
        (
            names,
            "E0201",
            Producer::DiscardValue,
            [("", "_ = c", "_ = not c")],
        ),
        // It stands inside what the fix wrote, and not at the start of it.
        (
            names,
            "E0201",
            Producer::RenameBinding,
            [("a + ", "cuont", "(a + cuott)")],
        ),
        // The edited text does not parse, or is two functions.
        (
            names,
            "E0201",
            Producer::RenameBinding,
            [("a + ", "cuont", "a)")],
        ),
        (
            names,
            "E0201",
            Producer::RenameBinding,
            [("a + ", "cuont", "a\n}\nfn g() -> u8 {\n  1")],
        ),
        // Tier 1: a guard that states too little, one of a value that lands after a write, and
        // one whose way out is refused as the end of the function was.
        (
            "fn f(a: u8) -> u8[0..10] = a\n",
            "E0502",
            Producer::InsertGuard,
            [(
                "= ",
                "a",
                "{\n  guard a < 20 else {\n    todo(\"a\")\n  }\n  a\n}",
            )],
        ),
        (
            "fn f(mut a: u8)\n  ensures a > 3\n{\n  a = 4 % 3\n}\n",
            "E0505",
            Producer::InsertGuard,
            [("4 % 3\n", "}", "  guard a > 3 else {\n    return\n  }\n}")],
        ),
    ] {
        let (_, fix) = one(src, code, producer, &edits);
        assert_eq!(fix, None, "{edits:?} in {src}");
    }
}

#[test]
fn test_a_fix_that_leaves_another_error_names_it() {
    let src = "fn f(a: u8, c: bool) -> u8 {\n  _ = c\n  a + cuont\n}\n";
    let other = [("a + ", "cuont", "c")];
    let names_it = "by hand; it leaves `E0203` to mend";
    // The producer is one whose fixes are machine-applicable but for this.
    let (more, fix) = one(src, "E0201", Producer::BindFieldToNothing, &other);
    assert_eq!(
        (more.as_str(), fix),
        ("", Some((SUGGESTION, names_it.into())))
    );
    // Under Same, an error of a later stage was in the program before; one of the stage that
    // refused it was not.
    let (_, fix) = one(src, "E0201", Producer::NameFields, &other);
    assert_eq!(fix, Some((MACHINE, "by hand".into())));
    let twice = [("", "_ = c", "val a = c"), ("a + ", "cuont", "1")];
    let (_, fix) = one(src, "E0201", Producer::NameFields, &twice);
    let names_it = "by hand; it leaves `E0202` to mend";
    assert_eq!(fix, Some((SUGGESTION, names_it.into())));
}

/// An error that stood before the fix is none of the fix's, wherever the fix moves it to.
#[test]
fn test_an_error_that_stood_before_a_fix_is_not_the_fixs() {
    let src = "fn f(a: u8, c: bool) -> u8 {\n  val b: u8 = cuont\n  a + b + other + c\n}\n";
    let edits = [("= ", "cuont", "a + a + a")];
    let (_, fix) = one(src, "E0201", Producer::BindFieldToNothing, &edits);
    assert_eq!(fix, Some((MACHINE, "by hand".into())));
}

#[test]
fn test_a_fix_of_a_header_says_what_its_calls_change_by() {
    let src = "fn f(a: u8) -> u8 {\n  a + cuont\n}\n";
    let mended = ("a + ", "cuont", "1");
    let says = |edit: (&str, &str, &str)| {
        let (_, fix) = one(src, "E0201", Producer::MakeParameterMut, &[edit, mended]);
        fix.expect("a fix").1
    };
    let changed = "by hand; its calls change with it";
    assert_eq!(says(("(", "a", "mut a")), changed);
    assert_eq!(
        says(("a: ", "u8", "bool")),
        "by hand; it leaves `E0203` to mend; its calls change with it"
    );
    assert_eq!(says((") -> ", "u8", "u16")), changed);
    // A call passes its arguments by position, and reads no refinement as its type.
    assert_eq!(says(("(", "a", "a")), "by hand");
}

/// Each different fix is read once, and up to the limit; one past it is not shown, and the
/// diagnostic says why.
#[test]
fn test_a_fix_past_the_limit_is_not_shown() {
    let lines = "  _ = cuont\n".repeat(MOST + 2);
    let src = format!("fn f(a: u8) -> u8 {{\n{lines}  a\n}}\n");
    let whole = proposal(&src, Producer::RenameBinding, &[("", "cuont", "a")]);
    let mut by_hand = Vec::new();
    for (k, (start, _)) in src.match_indices("cuont").enumerate() {
        let mut p = whole.clone();
        // The last asks what the first did.
        if k <= MOST {
            p.edits[0].span.start = start;
            p.edits[0].span.end = start + "cuont".len();
        }
        by_hand.push(("E0201", p));
    }
    let shown = shown(&src, &by_hand);
    let over = "; its fix is not checked, one of more than 16 here, so mend the others first";
    for (k, (more, fixes)) in shown.iter().enumerate().take(MOST + 1) {
        assert_eq!(
            (more.as_str(), fixes.len()),
            if k < MOST { ("", 1) } else { (over, 0) }
        );
    }
    // Its own error stays, so it is not shown, and it was read: nothing is said of a limit.
    let why = "; its fix is not shown, since the program would still be refused there";
    assert_eq!(shown[MOST + 1], (String::from(why), Vec::new()));
}

/// Machine-applicable fixes are applied at once by a tool, so they are read at once too.
#[test]
fn test_fixes_that_fail_together_are_suggestions() {
    let src = "fn f(a: u8) -> u8 {\n  _ = cuont\n  _ = cuott\n  a\n}\n";
    let both = |first: &str, second: &str| -> Vec<Applicability> {
        let fix = |old: &str, new: &str| {
            let p = proposal(src, Producer::NameFields, &[("", old, new)]);
            ("E0201", p)
        };
        let shown = shown(src, &[fix("_ = cuont", first), fix("_ = cuott", second)]);
        shown
            .into_iter()
            .flat_map(|(_, f)| f)
            .map(|(a, _)| a)
            .collect()
    };
    let binds = "val z = a\n  _ = z";
    assert_eq!(both(binds, "_ = a"), [MACHINE, MACHINE]);
    assert_eq!(both(binds, binds), [SUGGESTION, SUGGESTION]);
    // One that is a suggestion alone is not applied with the rest.
    assert_eq!(both("_ = a", "val y = a"), [MACHINE, SUGGESTION]);
    // The reading of them all at once is one more than those of each.
    let lines: String = (0..MOST)
        .map(|k| format!("  val x{k} = a && a\n"))
        .collect();
    let full = crate::check_program(&format!("module m\npub fn f(a: bool) {{\n{lines}}}\n"));
    let full = full.expect_err("a word operator");
    let fixes = full.iter().flat_map(|d| &d.fixes);
    let kinds: Vec<Applicability> = fixes.map(|f| f.applicability).collect();
    assert_eq!(kinds, [MACHINE; MOST]);
    // Two that write over one place are never applied together, so each is as it is alone.
    let src = "fn f(a: u8) -> u8 {\n  _ = cuont + cuott\n  a\n}\n";
    let fix = |old: &str| {
        (
            "E0201",
            proposal(src, Producer::NameFields, &[("", old, "a")]),
        )
    };
    let one = (String::new(), vec![(MACHINE, String::from("by hand"))]);
    let over_one = shown(src, &[fix("cuont + cuott"), fix("cuott")]);
    assert_eq!(over_one, [one.clone(), one.clone()]);
    // Nor are two that insert at one point, where nothing says which comes first.
    let src = "fn f(a: u8) -> u8 {\n  _ = cuont\n  _ = cuott\n  a\n}\n";
    let binds = |old: &str, value: &str| {
        let line = format!("val z = {value}\n  _ = z\n  ");
        let edits = [("{\n  ", "", line.as_str()), ("", old, "a")];
        ("E0201", proposal(src, Producer::NameFields, &edits))
    };
    let at_one = shown(src, &[binds("cuont", "a"), binds("cuott", "1")]);
    assert_eq!(at_one, [one.clone(), one]);
    // Two that leave no text to read together: each takes one side of the `-`.
    let src = "fn f(a: u8) -> u8 {\n  _ = (cuont - cuott)\n  a\n}\n";
    let takes = |old: &str| {
        let p = proposal(src, Producer::NameFields, &[("", old, "")]);
        ("E0201", p)
    };
    let suggested = (String::new(), vec![(SUGGESTION, String::from("by hand"))]);
    let unread = shown(src, &[takes("cuont"), takes("- cuott")]);
    assert_eq!(unread, [suggested.clone(), suggested]);
}

/// A fix that writes above the function is read with the lines it writes on, still as one
/// function.
#[test]
fn test_a_fix_above_a_function_leaves_one_function() {
    let src = "module m\n@checked\nfn f(a: u8) -> u8 {\n  a + cuont\n}\n";
    let fix = |above: &str| {
        let edits = [("", "@checked", above), ("a + ", "cuont", "a")];
        one(src, "E0201", Producer::BindFieldToNothing, &edits).1
    };
    let good = Some((MACHINE, String::from("by hand")));
    assert_eq!(fix("@prove"), good);
    assert_eq!(fix("fn g() -> u8 {\n  1\n}\n@checked"), None);
    assert_eq!(fix("@checked }"), None);
}

/// Every guard of a function that can stand beside the others is proven with them.
#[test]
fn test_guards_are_proven_together() {
    let src = "fn f(a: u8, b: u8) -> u8\n  requires a < 100\n{\n  val x: u8[0..5] = a\n  val y: u8[0..5] = b\n  _ = x\n  _ = y\n  1\n}\n";
    let guard = |line: &str, condition: &str| {
        let new = format!("guard {condition} else {{\n    todo(\"{line}\")\n  }}\n  {line}");
        (
            "E0502",
            proposal(src, Producer::InsertGuard, &[("", line, &new)]),
        )
    };
    let (x, y) = ("val x", "val y");
    let together = "by hand; proven with the other guards offered in this function";
    let fix = |message: &str| vec![(SUGGESTION, String::from(message))];
    let good = (String::new(), fix(together));
    let withheld = |why: &str| (String::from(why), Vec::new());
    let small = "; a `guard` that states it leaves this error, so none is offered";
    let unread = "; its fix is not shown, since it leaves a text this check cannot read";
    for (first, second, expected) in [
        ("a < 5", "b < 5", [good.clone(), good.clone()]),
        // One that is not offered is not in the other's proof either.
        (
            "a < 6",
            "b < 5",
            [withheld(small), (String::new(), fix("by hand"))],
        ),
        // One that only a withheld one proves is withheld with it.
        (
            "a < 6 and b < 5",
            "b < 9",
            [withheld(small), withheld(small)],
        ),
        // One whose condition has no type is left out, and the other is proven alone.
        (
            "a",
            "b < 5",
            [
                (String::new(), fix("by hand; it leaves `E0203` to mend")),
                (String::new(), fix("by hand")),
            ],
        ),
        // An error inside the other guard is the other's.
        (
            "a < 5",
            "b < 5 and f(a + 97, b) > 0",
            [
                good.clone(),
                (String::new(), fix("by hand; it leaves `E0504` to mend")),
            ],
        ),
        // The text with both does not parse, so nothing is said of either.
        ("a <", "b < 5", [withheld(unread), withheld(unread)]),
    ] {
        let shown = shown(src, &[guard(x, first), guard(y, second)]);
        assert_eq!(shown, expected, "{first}, {second}");
    }
    // One that leaves an error outside what it writes, where no guard is told of it: nothing is
    // proven of a function that is refused.
    let line = "val y: u8[0..5] = b";
    let guards = "guard b < 5 else {\n    todo(\"\")\n  }";
    let unbinds = proposal(src, Producer::InsertGuard, &[("", line, guards)]);
    let shown = shown(src, &[guard(x, "a < 5"), ("E0502", unbinds)]);
    let refused = "; its fix is not shown, since the program would still be refused there";
    assert_eq!(shown, [withheld(refused), withheld(refused)]);
}

/// How many of `guards` guards of a function that starts with the lines `more` are proven, where
/// no two can be written together, and the function was read again `readings` times before them;
/// every other says that it is not checked.
fn proven(more: &str, guards: usize, readings: usize) -> usize {
    // What `&` gives is a new value each time, so no guard says anything of another's.
    let call = |k: usize| format!("_ = f(a, a) // {k}.");
    let calls = (0..guards).map(|k| format!("  a = b & 7\n  {}\n", call(k)));
    let calls: String = calls.collect();
    let src = format!("fn f(b: u8, c: u8[0..5]) -> u8 {{\n  var a: u8 = b\n{more}{calls}  c\n}}\n");
    let by_hand = (0..guards).map(|k| {
        let guard = format!("guard a < 5 else {{ todo(\"\") }}\n  {}", call(k));
        let first = format!("{{ // {k}\n");
        let edits = [("u8 ", "{\n", first.as_str()), ("", &call(k), &guard)];
        ("E0502", proposal(&src, Producer::InsertGuard, &edits))
    });
    let shown = shown_after(readings, &src, &by_hand.collect::<Vec<_>>());
    let proven = shown.iter().take_while(|(_, f)| !f.is_empty()).count();
    let over = "; the `guard` for it is not checked, one of too many in this function, so mend the others first";
    for (more, fixes) in &shown[proven..] {
        assert_eq!((more.as_str(), fixes.len()), (over, 0));
    }
    proven
}

#[test]
fn test_guards_past_a_limit_are_not_proven() {
    // The first pass is short, and yet each of a few guards is proven.
    assert_eq!(proven("", 4, 0), 4);
    // Every question about the function reads it, up to the same limit.
    assert_eq!(proven("", 4, MOST - 1), 1);
    assert_eq!(proven("", 4, MOST), 0);
    // Over many variables a pass is long, and the guards may take what two of it do.
    let many = (0..20).map(|k| format!("  val p{k} = b\n  _ = p{k}\n"));
    assert_eq!(proven(&many.collect::<String>(), 5, 0), 3);
}

/// The value whose landing a stated type is read with is the innermost that lands, in a place of
/// its own, of those the error stands in.
#[test]
fn test_a_stated_type_is_read_with_the_innermost_value_that_lands() {
    for (src, lands) in [
        ("fn f(a: u8) -> u8 = f(~3) & 1", "~3"),
        ("fn f(a: u8) -> u8 = 1 & f(~3)", "~3"),
        ("fn f(a: u8) -> u8 = 1 & f(f(~3))", "~3"),
        ("fn f(a: u8) -> u8 = ~3", "~3"),
    ] {
        let f = mente_syntax::parse_text(src).expect(src);
        let structs = Structs::default();
        let (names, signatures) = ([f.name.clone()], [Some(Signature::of(&f))]);
        let typed = Module::of(&names, &signatures, &structs).types(&f, src);
        assert!(typed.found.is_empty(), "{src}: {:?}", typed.found);
        let function = tier1::Function {
            syntax: &f,
            resolution: &typed.resolution,
            typing: &typed.typing,
            routing: tier1::Routing::of(&[]),
            structs: &structs,
        };
        let header = tier1::Header::of(&f);
        let callees = [Some(tier1::Callee::of(&header))];
        let (report, _) = tier1::check_with(&function, &callees, src, tier1::Ask::default());
        let whole = report.proposals.iter().filter_map(|p| match &p.kind {
            Kind::Lands { whole, .. } => {
                let s = f.tree.expr(*whole).span;
                Some(&src[s.start..s.end])
            }
            Kind::RemovesArm
            | Kind::Traps
            | Kind::Moves { .. }
            | Kind::States(_)
            | Kind::MovesBound => None,
        });
        assert_eq!(whole.collect::<Vec<_>>(), [lands], "{src}");
    }
}
