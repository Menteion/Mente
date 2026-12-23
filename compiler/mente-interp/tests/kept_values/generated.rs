//! Generated programs around the fixes that take away, move or retype what gave a literal its
//! type: E0230's removed arm, E0508's `unreachable`, E0232's transition and E0233's suffix.
//!
//! A refused program does not run, so each stands beside a twin: a program that is accepted,
//! holds the same literals beside the same types, and does what the refused one means. What a
//! chain of fixes leads to must give what the twin gives, in every call. Nothing here reads what
//! the checker says of a type, so the comparison that decides about a fix is not its own judge.
//!
//! | code | the twin |
//! |---|---|
//! | E0230 | the arm no value reaches has a pattern of its own, a variant no call passes |
//! | E0232 | the `match` reads a copy of the place, so its arms may assign the place |
//! | E0508 | the divisor `0` is a parameter, which every call gives as 0 |
//! | E0233 | each literal has its type written on it, and the one no type holds is compared in `i64` |
//!
//! For E0230, E0232 and E0233 each program is also made with a name of it misspelled, an error
//! that hides a type from the checker: in the part a fix takes away or moves, behind a branch
//! beside a literal, or elsewhere. Its fix is one of the chain, and a chain may then end in a
//! program still refused. E0508 has no such program, since Tier 1 runs beside no other error.
//!
//! Not generated: a dead arm of an integer, of `_` or in a nested pattern, a trap other than a
//! division, a place that is an element or a field, programs with errors of two producers, and a
//! second error other than the misspelled name, one in a declaration among them.

use std::collections::BTreeMap;

use mente_sema::check_program;

use super::{outcome_in, repaired, MOST};

/// The programs of one producer.
const PROGRAMS: usize = 160;

/// What the refusal of a fix that changes a type says.
const WITHHELD: &str = "would change how another expression is typed";

/// What the refusal of a fix says that is not asked about beside another error.
const UNTYPED: &str = "is not checked while another error stands";

/// Every call: a variant, a condition, a `u8`, an `i16`, a shift's amount and the place's first
/// value. The divisors are 0.
const CALLS: &[(&str, bool, u8, i16, u8, u8)] = &[
    ("A", true, 1, -2, 0, 0),
    ("A", false, 253, 300, 3, 1),
    ("B", true, 0, 7, 7, 2),
    ("B", false, 250, -129, 1, 0),
    ("A", false, 5, 0, 7, 0),
    ("B", true, 255, 255, 2, 1),
];

/// xorshift64, and whether the names of the program being generated are of `i16` and not of
/// `u8`: a `val` of integers of different types is refused.
struct Rng {
    state: u64,
    wide: bool,
}

impl Rng {
    fn of<V: Copy>(&mut self, of: &[V]) -> V {
        self.state ^= self.state << 13;
        self.state ^= self.state >> 7;
        self.state ^= self.state << 17;
        of[usize::try_from((self.state >> 33) % of.len() as u64).expect("below a usize")]
    }

    /// An expression a name or a suffix gives its type.
    fn typed(&mut self) -> &'static str {
        if self.wide {
            self.of(&[
                "w",
                "~w",
                "w - 1",
                "w / 3",
                "7_i16",
                "w & 15",
                "(if d { w } else { 1 })",
            ])
        } else {
            self.of(&[
                "b",
                "~b",
                "b + 1",
                "b ^ 3",
                "7_u8",
                "b % 9",
                "(if d { b } else { 1 })",
            ])
        }
    }

    /// One of literals alone, each that takes its type from its neighbours with `suffix` on it.
    /// The first few give the same number in every type, the others do not.
    fn literals(&mut self, suffix: &str) -> String {
        let of = self.of(&[
            "5@",
            "-7@ % 4@ + 6@",
            "100@ + 20@",
            "~3@",
            "1@ << n",
            "~9@ % 7@ + 5@",
            "6@ | ~8@",
            "[~3@, 1@][0]",
            "(if d { ~3@ } else { 1@ })",
            "(1@ << 3) - 1@",
        ]);
        of.replace('@', suffix)
    }

    fn value(&mut self) -> String {
        if self.of(&[true, false]) {
            self.typed().to_string()
        } else {
            self.literals("")
        }
    }

    /// What reads `r` last, which most often tells its types apart.
    fn read(&mut self, r: &str) -> String {
        self.of(&[
            "@",
            "~@",
            "~@",
            "@ + 0",
            "@ | 96",
            "@ << 1",
            "if @ < ~3 { 1 } else { 0 }",
            "(@ / 2) ^ 9",
        ])
        .replace('@', r)
    }

    /// A `match` whose last or middle arm no value reaches, alone or in a branch.
    fn dead_arm(&mut self) -> String {
        let leaves = self.of(&[false, false, false, true]);
        let value = |rng: &mut Rng| {
            if leaves {
                format!("{{ return {} }}", rng.of(&["1", "2"]))
            } else {
                rng.value()
            }
        };
        let (a, b) = (value(self), value(self));
        let dead = if leaves {
            "{}".to_string()
        } else {
            self.value()
        };
        let mut arms = vec![format!("L.A => {a}"), format!("L.B => {b}")];
        match self.of(&["L.A", "L.B", "middle"]) {
            "middle" => arms.insert(1, format!("$L.A$L.D$ => {dead}")),
            pattern => arms.push(format!("${pattern}$L.D$ => {dead}")),
        }
        let read = self.read("r");
        let whole = format!("match l {{\n{}\n}}", arms.join("\n"));
        if leaves {
            let (after, other) = (self.typed(), self.value());
            return format!("val r = if c {{\n{whole}\n{after}\n}} else {{ {other} }}\n{read}");
        }
        if self.of(&[true, false]) {
            return format!("val r = {whole}\n{read}");
        }
        let other = self.value();
        format!("val r = if c {{\n{whole}\n}} else {{ {other} }}\n{read}")
    }

    /// Arms that assign the place the `match` reads.
    fn assigned(&mut self) -> String {
        let place = self.of(&["u8", "i16", "i64"]);
        let arm = |rng: &mut Rng, always: bool| {
            if always || rng.of(&[true, false]) {
                // The twin would be refused for a negative constant assigned to a `u8`.
                let value = match rng.value() {
                    negative if place == "u8" && ["~3", "6 | ~8"].contains(&negative.as_str()) => {
                        "1 << n".to_string()
                    }
                    value => value,
                };
                format!("{{\nx = {value}\n}}")
            } else {
                "{}".to_string()
            }
        };
        let (zero, one, rest) = (arm(self, true), arm(self, false), arm(self, false));
        let read = self.read("x");
        format!(
            "var x: {place} = m\n$$val k = x\n$match $x$k$ {{\n0 => {zero}\n1 => {one}\n_ => {rest}\n}}\n{read}"
        )
    }

    /// A division by 0 in a branch, an arm or two of them.
    fn traps(&mut self) -> String {
        let trap = |rng: &mut Rng, q: &str| {
            let (of, by, ty) = if rng.wide {
                ("w", "y", "i16")
            } else {
                ("b", "z", "u8")
            };
            let op = rng.of(&["/", "%"]);
            rng.of(&[
                "T",
                "T",
                "T + 1",
                "{\nval Q = T\nQ\n}",
                "{\nval Q: # = T\nQ\n}",
                "{\n_ = T\nN\n}",
            ])
            .replace('N', of)
            .replace('Q', q)
            .replace('#', ty)
            .replace('T', &format!("{of} {op} $0${by}$"))
        };
        let (first, second) = (trap(self, "p"), trap(self, "q"));
        let (other, last, read) = (self.value(), self.value(), self.read("r"));
        let whole = self.of(&[
            "if c { 1 } else { 3 }",
            "if c { 3 } else { 1 }",
            "match l {\nL.A => 1\nL.B => 3\n}",
            "match l {\nL.A => 1\nL.B => if c { 2 } else { 3 }\n}",
            "if c { 1 } else if d { 3 } else { 4 }",
        ]);
        let whole = whole
            .replace('1', "FIRST")
            .replace('2', "SECOND")
            .replace('3', "OTHER")
            .replace('4', "LAST")
            .replace("FIRST", &first)
            .replace("SECOND", &second)
            .replace("OTHER", &other)
            .replace("LAST", &last)
            .replace("{ {", "{")
            .replace("} }", "}");
        format!("val r = {whole}\n{read}")
    }

    /// A comparison with a literal the other side's type does not hold, in a branch of an
    /// operand whose other branch is of literals too.
    fn unheld(&mut self) -> String {
        let (side, ty, literal) = self.of(&[
            ("b", "u8", "300"),
            ("b + 1", "u8", "256"),
            ("b", "u8", "-1"),
            ("w", "i16", "70000"),
            ("w + b", "i16", "33000"),
        ]);
        let op = self.of(&["<", ">", "<=", ">=", "==", "!="]);
        let state = self.state;
        let plain = self.literals("");
        self.state = state;
        let stated = self.literals(&format!("_{ty}"));
        let compare = |r: &str, turned: bool| {
            if turned {
                format!("{r} {op} {side}")
            } else {
                format!("{side} {op} {r}")
            }
        };
        let turned = self.of(&[true, false]);
        let refused = compare(
            &format!("(if c {{ {literal} }} else {{ {plain} }})"),
            turned,
        );
        let (l, r) = if turned {
            (literal, "t")
        } else {
            ("t", literal)
        };
        let twin = format!(
            "if c {{\nval t: i64 = {side}\n{l} {op} {r}\n}} else {{ {} }}",
            compare(&format!("({stated})"), turned)
        );
        format!("val r = ${refused}${twin}$\nif r {{ 1 }} else {{ 0 }}")
    }
}

/// The refused program and its twin, of a body in which `$refused$twin$` is each one's own text,
/// and in the twin's `L` the variant that `spare` declares.
fn both(body: &str, spare: &str) -> (String, String) {
    let (mut refused, mut twin) = (String::new(), String::new());
    for (at, text) in body.split('$').enumerate() {
        if at % 3 != 2 {
            refused.push_str(text);
        }
        if at % 3 != 1 {
            twin.push_str(text);
        }
    }
    let whole = |variant: &str, body: &str| {
        format!(
            "module kept\npub enum L {{\nA\nB\n{variant}}}\npub fn f(l: L, c: bool, d: bool, b: u8, w: i16, n: u8[0..=7], m: u8, z: u8, y: i16) -> i64 {{\n{body}\n}}\n"
        )
    };
    (whole("", &refused), whole(spare, &twin))
}

/// `src` with its `b` and `w` under longer names, one use of which, that `rng` chooses, is
/// misspelled so that the checker names the one meant; none where the body uses neither.
fn misspelled(src: &str, rng: &mut Rng) -> Option<String> {
    let (head, body) = src.split_once("-> i64 {").expect("a body");
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let alone = |text: &str, at: usize| {
        !text[..at].ends_with(is_word) && !text[at + 1..].starts_with(is_word)
    };
    let uses: Vec<usize> = body
        .char_indices()
        .filter(|&(at, c)| (c == 'b' || c == 'w') && alone(body, at))
        .map(|(at, _)| at)
        .collect();
    if uses.is_empty() {
        return None;
    }
    let wrong = rng.of(&uses);
    let mut out = head
        .replace("b: u8", "byte: u8")
        .replace("w: i16", "word: i16");
    out.push_str("-> i64 {");
    for (at, c) in body.char_indices() {
        match (uses.contains(&at), c == 'b', at == wrong) {
            (false, _, _) => out.push(c),
            (true, true, false) => out.push_str("byte"),
            (true, true, true) => out.push_str("byet"),
            (true, false, false) => out.push_str("word"),
            (true, false, true) => out.push_str("wrod"),
        }
    }
    Some(out)
}

/// What stands in a program beside the errors of its producer.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Beside {
    Nothing,
    /// A misspelled name ([`misspelled`]).
    Misspelled,
}

/// Follows every chain of the fixes of `code` in each program `next` makes, and fails where one
/// gives what its twin does not, and where too few programs had a fix, or had it withheld.
fn keeps_what_the_twin_means(
    code: &str,
    next: fn(&mut Rng) -> String,
    beside: Beside,
    [shown, withheld]: [usize; 2],
) {
    let mut rng = Rng {
        state: 0x9E37_79B9,
        wide: false,
    };
    let mut problems = Vec::new();
    let mut counted = BTreeMap::from([("shown", 0), ("withheld", 0)]);
    for _ in 0..PROGRAMS {
        rng.wide = rng.of(&[true, false]);
        let (src, twin) = both(&next(&mut rng), if code == "E0230" { "D\n" } else { "" });
        let src = match beside {
            Beside::Nothing => src,
            Beside::Misspelled => match misspelled(&src, &mut rng) {
                Some(src) => src,
                None => continue,
            },
        };
        let Err(found) = check_program(&src) else {
            problems.push(format!("{code} is not refused, in\n{src}"));
            continue;
        };
        let other = match beside {
            Beside::Nothing => code,
            Beside::Misspelled => "E0201",
        };
        if let Some(d) = found.iter().find(|d| ![code, other].contains(&d.code)) {
            problems.push(format!("{} beside {code}, in\n{src}", d.message));
            continue;
        }
        let meant = match check_program(&twin) {
            Ok(meant) => meant,
            Err(errors) => {
                problems.push(format!("{errors:?}, in\n{twin}"));
                continue;
            }
        };
        let mut ends = Vec::new();
        let all = repaired(&src, &found, MOST, &mut ends);
        if beside == Beside::Nothing {
            problems.append(&mut ends);
        }
        if !all.is_empty() {
            *counted.entry("shown").or_default() += 1;
        }
        let why = match beside {
            Beside::Nothing => WITHHELD,
            Beside::Misspelled => UNTYPED,
        };
        if found.iter().any(|d| d.message.contains(why)) {
            *counted.entry("withheld").or_default() += 1;
        }
        for &(l, c, b, w, n, m) in CALLS {
            for d in [true, false] {
                let call = format!("f(L.{l}, {c}, {d}, {b}, {w}, {n}, {m}, 0, 0)");
                let want = outcome_in(&meant, &call);
                for (next, module) in &all {
                    let got = outcome_in(module, &call);
                    if got != want {
                        problems.push(format!("`{call}` gives {got}, and not {want}, in\n{next}"));
                    }
                }
            }
        }
    }
    let few = counted["shown"] < shown || counted["withheld"] < withheld;
    assert!(
        problems.is_empty() && !few,
        "{counted:?} of {PROGRAMS}, {} problems, first\n{}",
        problems.len(),
        problems
            .iter()
            .take(5)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    );
}

#[test]
fn test_removing_an_arm_keeps_what_a_generated_program_means() {
    keeps_what_the_twin_means("E0230", Rng::dead_arm, Beside::Nothing, [70, 20]);
}

#[test]
fn test_a_transition_keeps_what_a_generated_program_means() {
    keeps_what_the_twin_means("E0232", Rng::assigned, Beside::Nothing, [60, 30]);
}

#[test]
fn test_unreachable_in_place_of_a_trap_keeps_what_a_generated_program_means() {
    keeps_what_the_twin_means("E0508", Rng::traps, Beside::Nothing, [30, 40]);
}

#[test]
fn test_a_suffix_on_a_compared_literal_keeps_what_a_generated_program_means() {
    keeps_what_the_twin_means("E0233", Rng::unheld, Beside::Nothing, [10, 25]);
}

#[test]
fn test_a_fix_beside_a_misspelled_name_keeps_what_a_generated_program_means() {
    keeps_what_the_twin_means("E0230", Rng::dead_arm, Beside::Misspelled, [70, 90]);
    keeps_what_the_twin_means("E0232", Rng::assigned, Beside::Misspelled, [40, 60]);
    keeps_what_the_twin_means("E0233", Rng::unheld, Beside::Misspelled, [15, 20]);
}
