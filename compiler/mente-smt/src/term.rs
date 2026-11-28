//! The terms of a query: a table of nodes, each made once (two equal nodes are one), which a
//! query writes as one `define-fun` each, children before their parents.
//!
//! The nodes are SMT-LIB's own operations over integers, booleans and arrays indexed by
//! integers. A bit operation is written through bit-vectors, `(bv2nat (bvand ((_ int2bv 8) x)
//! ((_ int2bv 8) y)))`: the operands' two's-complement bits in a width, and the unsigned value of
//! the result. Operations on constants alone are folded where they are made, so that a path no
//! input can take shows as the constant `false`.

use std::collections::HashMap;
use std::fmt::Write;

use crate::num::Big;

/// A node of the table.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct T(pub u32);

/// The sort of a term: an integer, a boolean, or an array from integers to a sort.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Sort {
    Int,
    Bool,
    Array(Box<Sort>),
}

impl Sort {
    /// The sort as SMT-LIB writes it: `Int`, `(Array Int Bool)`.
    pub fn smt(&self) -> String {
        match self {
            Sort::Int => "Int".to_string(),
            Sort::Bool => "Bool".to_string(),
            Sort::Array(e) => format!("(Array Int {})", e.smt()),
        }
    }
}

/// SMT-LIB's names for the conversions between integers and bit-vectors, which a bit operation is
/// written through, each defined once for the terms, the evaluator and [`crate::fragment`].
pub const BV2NAT: &str = "bv2nat";
pub const INT2BV: &str = "int2bv";

/// A bit operation on two's-complement bits.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Bits {
    And,
    Or,
    Xor,
    Not,
}

impl Bits {
    /// Every bit operation, each once.
    pub const ALL: [Bits; 4] = [Bits::And, Bits::Or, Bits::Xor, Bits::Not];

    /// The one name SMT-LIB gives the operation, which the terms write and the evaluator reads
    /// ([`Bits::named`]).
    pub fn name(self) -> &'static str {
        match self {
            Bits::And => "bvand",
            Bits::Or => "bvor",
            Bits::Xor => "bvxor",
            Bits::Not => "bvnot",
        }
    }

    /// The bit operation SMT-LIB names `name`, read from the one table of names.
    pub fn named(name: &str) -> Option<Bits> {
        Bits::ALL.into_iter().find(|b| b.name() == name)
    }
}

/// An operation over terms.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Op {
    Add,
    Sub,
    Mul,
    /// SMT-LIB's `div`, whose remainder is never negative.
    Div,
    /// SMT-LIB's `mod`.
    Mod,
    Le,
    Lt,
    Eq,
    Not,
    And,
    Or,
    Ite,
    Select,
    Store,
    /// The unsigned value of a bit operation on its operands' bits in a width.
    Bits(Bits, u32),
}

impl Op {
    /// Every operation SMT-LIB names by an atom of its own, each once: all but the bit
    /// operations, which are written under `bv2nat` and named by [`Bits`].
    pub const NAMED: [Op; 14] = [
        Op::Add,
        Op::Sub,
        Op::Mul,
        Op::Div,
        Op::Mod,
        Op::Le,
        Op::Lt,
        Op::Eq,
        Op::Not,
        Op::And,
        Op::Or,
        Op::Ite,
        Op::Select,
        Op::Store,
    ];

    /// The one name SMT-LIB gives the operation, which the terms write and the evaluator reads
    /// ([`Op::named`]), so that the two cannot name an operation apart.
    pub fn name(self) -> &'static str {
        match self {
            Op::Add => "+",
            Op::Sub => "-",
            Op::Mul => "*",
            Op::Div => "div",
            Op::Mod => "mod",
            Op::Le => "<=",
            Op::Lt => "<",
            Op::Eq => "=",
            Op::Not => "not",
            Op::And => "and",
            Op::Or => "or",
            Op::Ite => "ite",
            Op::Select => "select",
            Op::Store => "store",
            Op::Bits(b, _) => b.name(),
        }
    }

    /// The operation SMT-LIB names `name`, read from the one table of names; a bit operation is
    /// none, since it is read under `bv2nat` ([`Bits::named`]).
    pub fn named(name: &str) -> Option<Op> {
        Op::NAMED.into_iter().find(|op| op.name() == name)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Node {
    Num(Big),
    Bool(bool),
    /// An input of the query, declared with `declare-const`.
    Input(String, Sort),
    App(Op, Vec<T>),
    /// The array whose every element is the term, of the sort given.
    Const(Sort, T),
}

/// The table of terms of one function's encoding.
#[derive(Clone, Debug, Default)]
pub struct Terms {
    nodes: Vec<Node>,
    sorts: Vec<Sort>,
    index: HashMap<Node, T>,
}

impl Terms {
    pub fn len(&self) -> usize {
        self.nodes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }

    pub fn node(&self, t: T) -> &Node {
        &self.nodes[t.0 as usize]
    }

    pub fn sort(&self, t: T) -> &Sort {
        &self.sorts[t.0 as usize]
    }

    fn make(&mut self, node: Node, sort: Sort) -> T {
        if let Some(&t) = self.index.get(&node) {
            return t;
        }
        let t = T(self.nodes.len() as u32);
        self.nodes.push(node.clone());
        self.sorts.push(sort);
        self.index.insert(node, t);
        t
    }

    pub fn num(&mut self, v: Big) -> T {
        self.make(Node::Num(v), Sort::Int)
    }

    pub fn int(&mut self, v: i128) -> T {
        self.num(Big::from_i128(v))
    }

    pub fn bool(&mut self, b: bool) -> T {
        self.make(Node::Bool(b), Sort::Bool)
    }

    pub fn input(&mut self, name: String, sort: Sort) -> T {
        self.make(Node::Input(name, sort.clone()), sort)
    }

    /// The constant an integer term is, if it is one.
    pub fn as_num(&self, t: T) -> Option<&Big> {
        match self.node(t) {
            Node::Num(v) => Some(v),
            Node::Bool(_) | Node::Input(..) | Node::App(..) | Node::Const(..) => None,
        }
    }

    /// The constant a boolean term is, if it is one.
    pub fn as_bool(&self, t: T) -> Option<bool> {
        match self.node(t) {
            Node::Bool(b) => Some(*b),
            Node::Num(_) | Node::Input(..) | Node::App(..) | Node::Const(..) => None,
        }
    }

    fn app(&mut self, op: Op, args: Vec<T>, sort: Sort) -> T {
        self.make(Node::App(op, args), sort)
    }

    /// An arithmetic operation, folded on constants.
    fn arith(&mut self, op: Op, a: T, b: T) -> T {
        if let (Some(x), Some(y)) = (self.as_num(a), self.as_num(b)) {
            let v = match op {
                Op::Add => Some(x.add(y)),
                Op::Sub => Some(x.sub(y)),
                Op::Mul => Some(x.mul(y)),
                Op::Div => x.div_mod(y).map(|(q, _)| q),
                Op::Mod => x.div_mod(y).map(|(_, r)| r),
                Op::Le
                | Op::Lt
                | Op::Eq
                | Op::Not
                | Op::And
                | Op::Or
                | Op::Ite
                | Op::Select
                | Op::Store
                | Op::Bits(..) => None,
            };
            if let Some(v) = v {
                return self.num(v);
            }
        }
        self.app(op, vec![a, b], Sort::Int)
    }

    pub fn add(&mut self, a: T, b: T) -> T {
        self.arith(Op::Add, a, b)
    }

    pub fn sub(&mut self, a: T, b: T) -> T {
        self.arith(Op::Sub, a, b)
    }

    pub fn mul(&mut self, a: T, b: T) -> T {
        self.arith(Op::Mul, a, b)
    }

    pub fn div(&mut self, a: T, b: T) -> T {
        self.arith(Op::Div, a, b)
    }

    pub fn modulo(&mut self, a: T, b: T) -> T {
        self.arith(Op::Mod, a, b)
    }

    pub fn neg(&mut self, a: T) -> T {
        let zero = self.int(0);
        self.sub(zero, a)
    }

    /// `a <= b`, folded on constants.
    pub fn le(&mut self, a: T, b: T) -> T {
        if let (Some(x), Some(y)) = (self.as_num(a), self.as_num(b)) {
            let v = x <= y;
            return self.bool(v);
        }
        self.app(Op::Le, vec![a, b], Sort::Bool)
    }

    /// `a < b`, folded on constants.
    pub fn lt(&mut self, a: T, b: T) -> T {
        if let (Some(x), Some(y)) = (self.as_num(a), self.as_num(b)) {
            let v = x < y;
            return self.bool(v);
        }
        self.app(Op::Lt, vec![a, b], Sort::Bool)
    }

    /// `a = b` of two terms of one sort, folded on constants and on a term equal to itself.
    pub fn eq(&mut self, a: T, b: T) -> T {
        if a == b {
            return self.bool(true);
        }
        let folded = match (self.node(a), self.node(b)) {
            (Node::Num(x), Node::Num(y)) => Some(x == y),
            (Node::Bool(x), Node::Bool(y)) => Some(x == y),
            _ => None,
        };
        if let Some(v) = folded {
            return self.bool(v);
        }
        self.app(Op::Eq, vec![a, b], Sort::Bool)
    }

    pub fn not(&mut self, a: T) -> T {
        if let Some(b) = self.as_bool(a) {
            return self.bool(!b);
        }
        if let Node::App(Op::Not, args) = self.node(a) {
            return args[0];
        }
        self.app(Op::Not, vec![a], Sort::Bool)
    }

    /// The conjunction of `items`: `true` for none, `false` where one is.
    pub fn and(&mut self, items: &[T]) -> T {
        let mut kept = Vec::new();
        for &t in items {
            match self.as_bool(t) {
                Some(false) => return self.bool(false),
                Some(true) => {}
                None => {
                    if !kept.contains(&t) {
                        kept.push(t);
                    }
                }
            }
        }
        match kept.len() {
            0 => self.bool(true),
            1 => kept[0],
            _ => self.app(Op::And, kept, Sort::Bool),
        }
    }

    /// The disjunction of `items`: `false` for none, `true` where one is.
    pub fn or(&mut self, items: &[T]) -> T {
        let mut kept = Vec::new();
        for &t in items {
            match self.as_bool(t) {
                Some(true) => return self.bool(true),
                Some(false) => {}
                None => {
                    if !kept.contains(&t) {
                        kept.push(t);
                    }
                }
            }
        }
        match kept.len() {
            0 => self.bool(false),
            1 => kept[0],
            _ => self.app(Op::Or, kept, Sort::Bool),
        }
    }

    pub fn and2(&mut self, a: T, b: T) -> T {
        self.and(&[a, b])
    }

    pub fn or2(&mut self, a: T, b: T) -> T {
        self.or(&[a, b])
    }

    /// `if c then a else b`, of two terms of one sort.
    pub fn ite(&mut self, c: T, a: T, b: T) -> T {
        if a == b {
            return a;
        }
        match self.as_bool(c) {
            Some(true) => return a,
            Some(false) => return b,
            None => {}
        }
        let sort = self.sort(a).clone();
        self.app(Op::Ite, vec![c, a, b], sort)
    }

    /// The element `i` of the array `a`.
    pub fn select(&mut self, a: T, i: T) -> T {
        let sort = match self.sort(a) {
            Sort::Array(e) => (**e).clone(),
            Sort::Int | Sort::Bool => Sort::Int,
        };
        self.app(Op::Select, vec![a, i], sort)
    }

    /// The array `a` with its element `i` set to `v`.
    pub fn store(&mut self, a: T, i: T, v: T) -> T {
        let sort = self.sort(a).clone();
        self.app(Op::Store, vec![a, i, v], sort)
    }

    /// The array whose every element is `v`.
    pub fn konst(&mut self, v: T) -> T {
        let elem = self.sort(v).clone();
        let sort = Sort::Array(Box::new(elem.clone()));
        self.make(Node::Const(elem, v), sort)
    }

    /// The unsigned value of the bit operation `b` on the `width`-bit two's-complement bits of
    /// `args`: one for `Not`, two for the others.
    pub fn bits(&mut self, b: Bits, width: u32, args: Vec<T>) -> T {
        self.app(Op::Bits(b, width), args, Sort::Int)
    }

    /// The terms `roots` read, at any depth, in the order of the table, children first.
    pub fn reachable(&self, roots: &[T]) -> Vec<T> {
        let mut seen = vec![false; self.nodes.len()];
        let mut stack: Vec<T> = roots.to_vec();
        while let Some(t) = stack.pop() {
            if std::mem::replace(&mut seen[t.0 as usize], true) {
                continue;
            }
            match self.node(t) {
                Node::App(_, args) => stack.extend(args.iter().copied()),
                Node::Const(_, v) => stack.push(*v),
                Node::Num(_) | Node::Bool(_) | Node::Input(..) => {}
            }
        }
        (0..self.nodes.len() as u32)
            .map(T)
            .filter(|t| seen[t.0 as usize])
            .collect()
    }

    /// How a term stands where another reads it: a constant or an input as itself, any other
    /// term by the name of its definition.
    pub fn atom(&self, t: T) -> String {
        match self.node(t) {
            Node::Num(v) => v.smt(),
            Node::Bool(b) => b.to_string(),
            Node::Input(name, _) => name.clone(),
            Node::App(..) | Node::Const(..) => format!("t{}", t.0),
        }
    }

    /// The body of a term's definition.
    fn body(&self, t: T) -> String {
        match self.node(t) {
            Node::App(Op::Bits(b, width), args) => {
                let bv = |x: &T| format!("((_ {} {}) {})", INT2BV, width, self.atom(*x));
                let inner: Vec<String> = args.iter().map(bv).collect();
                format!("({} ({} {}))", BV2NAT, b.name(), inner.join(" "))
            }
            Node::App(op, args) => {
                let inner: Vec<String> = args.iter().map(|a| self.atom(*a)).collect();
                format!("({} {})", op.name(), inner.join(" "))
            }
            Node::Const(elem, v) => format!(
                "((as const {}) {})",
                Sort::Array(Box::new(elem.clone())).smt(),
                self.atom(*v)
            ),
            Node::Num(_) | Node::Bool(_) | Node::Input(..) => self.atom(t),
        }
    }

    /// The declarations and definitions `roots` need: each input as a `declare-const`, then
    /// each other term they read as a `define-fun`, in order.
    pub fn write(&self, roots: &[T], out: &mut String) {
        let terms = self.reachable(roots);
        for &t in &terms {
            if let Node::Input(name, sort) = self.node(t) {
                let _ = writeln!(out, "(declare-const {} {})", name, sort.smt());
            }
        }
        for &t in &terms {
            match self.node(t) {
                Node::App(..) | Node::Const(..) => {
                    let _ = writeln!(
                        out,
                        "(define-fun t{} () {} {})",
                        t.0,
                        self.sort(t).smt(),
                        self.body(t)
                    );
                }
                Node::Num(_) | Node::Bool(_) | Node::Input(..) => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_terms_are_made_once_and_folded_on_constants() {
        let mut t = Terms::default();
        assert!(t.is_empty());
        let x = t.input("p.x".into(), Sort::Int);
        assert!(!t.is_empty() && t.len() == 1);
        let one = t.int(1);
        let a = t.add(x, one);
        assert_eq!(t.add(x, one), a);
        let two = t.int(2);
        let three = t.add(one, two);
        assert_eq!(t.as_num(three), Some(&Big::from_i128(3)));
        let m = t.mul(two, three);
        assert_eq!(t.as_num(m), Some(&Big::from_i128(6)));
        let d = t.div(three, two);
        assert_eq!(t.as_num(d), Some(&Big::from_i128(1)));
        let r = t.modulo(three, two);
        assert_eq!(t.as_num(r), Some(&Big::from_i128(1)));
        let s = t.sub(one, three);
        assert_eq!(t.as_num(s), Some(&Big::from_i128(-2)));
        let zero = t.int(0);
        let by_zero = t.div(three, zero);
        assert_eq!(t.as_num(by_zero), None);
        let tru = t.bool(true);
        let fals = t.bool(false);
        let le = t.le(one, two);
        assert_eq!(le, tru);
        let lt = t.lt(two, two);
        assert_eq!(lt, fals);
        assert_eq!(t.le(two, two), tru);
        assert_eq!(t.eq(x, x), tru);
        assert_eq!(t.eq(one, two), fals);
        assert_eq!(t.eq(tru, tru), tru);
        // Two boolean constants that differ fold to false, as two numbers do.
        assert_eq!(t.eq(tru, fals), fals);
        assert_eq!(t.eq(fals, tru), fals);
        let c = t.lt(x, two);
        assert_eq!(t.and(&[tru, c, c]), c);
        assert_eq!(t.and(&[c, fals]), fals);
        assert_eq!(t.and(&[]), tru);
        assert_eq!(t.or(&[fals, c]), c);
        assert_eq!(t.or(&[c, tru]), tru);
        assert_eq!(t.or(&[]), fals);
        let nc = t.not(c);
        assert_eq!(t.not(nc), c);
        assert_eq!(t.not(tru), fals);
        assert_eq!(t.ite(tru, x, one), x);
        assert_eq!(t.ite(fals, x, one), one);
        assert_eq!(t.ite(c, x, x), x);
        let both = t.and(&[c, nc]);
        assert_ne!(both, fals);
        let either = t.or(&[c, nc]);
        assert_ne!(either, tru);
    }

    #[test]
    fn test_a_query_declares_its_inputs_and_defines_each_term_once() {
        let mut t = Terms::default();
        let x = t.input("p.x".into(), Sort::Int);
        let a = t.input("p.a.0".into(), Sort::Int);
        let zero = t.int(0);
        let neg = t.int(-5);
        let arr = t.konst(zero);
        let arr = t.store(arr, zero, a);
        let e = t.select(arr, x);
        let sum = t.add(e, neg);
        let bits = t.bits(Bits::And, 8, vec![sum, x]);
        let not = t.bits(Bits::Not, 8, vec![x]);
        let c = t.lt(bits, not);
        let b = t.input("p.b".into(), Sort::Bool);
        let flag = t.konst(b);
        let f0 = t.select(flag, zero);
        let goal = t.and(&[c, f0]);
        let mut out = String::new();
        t.write(&[goal], &mut out);
        assert_eq!(
            out,
            "(declare-const p.x Int)\n\
             (declare-const p.a.0 Int)\n\
             (declare-const p.b Bool)\n\
             (define-fun t4 () (Array Int Int) ((as const (Array Int Int)) 0))\n\
             (define-fun t5 () (Array Int Int) (store t4 0 p.a.0))\n\
             (define-fun t6 () Int (select t5 p.x))\n\
             (define-fun t7 () Int (+ t6 (- 5)))\n\
             (define-fun t8 () Int (bv2nat (bvand ((_ int2bv 8) t7) ((_ int2bv 8) p.x))))\n\
             (define-fun t9 () Int (bv2nat (bvnot ((_ int2bv 8) p.x))))\n\
             (define-fun t10 () Bool (< t8 t9))\n\
             (define-fun t12 () (Array Int Bool) ((as const (Array Int Bool)) p.b))\n\
             (define-fun t13 () Bool (select t12 0))\n\
             (define-fun t14 () Bool (and t10 t13))\n"
        );
        assert_eq!(t.sort(flag), &Sort::Array(Box::new(Sort::Bool)));
        assert_eq!(t.sort(f0), &Sort::Bool);
        // Only what the roots read.
        let mut part = String::new();
        t.write(&[c], &mut part);
        assert!(!part.contains("p.b") && part.ends_with("(define-fun t10 () Bool (< t8 t9))\n"));
    }

    /// Each operation is named as SMT-LIB spells it, written out here from its theories (Core,
    /// Ints, ArraysEx and FixedSizeBitVectors), never read from the table, and its name names it
    /// alone.
    #[test]
    fn test_each_operation_is_named_as_smt_lib_spells_it() {
        // Exhaustive, with no wildcard: a new operation does not build until its spelling is here.
        let spelled = |op: Op| match op {
            Op::Add => "+",
            Op::Sub => "-",
            Op::Mul => "*",
            Op::Div => "div",
            Op::Mod => "mod",
            Op::Le => "<=",
            Op::Lt => "<",
            Op::Eq => "=",
            Op::Not => "not",
            Op::And => "and",
            Op::Or => "or",
            Op::Ite => "ite",
            Op::Select => "select",
            Op::Store => "store",
            Op::Bits(Bits::And, _) => "bvand",
            Op::Bits(Bits::Or, _) => "bvor",
            Op::Bits(Bits::Xor, _) => "bvxor",
            Op::Bits(Bits::Not, _) => "bvnot",
        };
        for op in Op::NAMED {
            assert_eq!(op.name(), spelled(op), "{:?}", op);
            assert_eq!(Op::named(spelled(op)), Some(op), "{:?}", op);
        }
        for b in Bits::ALL {
            assert_eq!(b.name(), spelled(Op::Bits(b, 8)), "{:?}", b);
            assert_eq!(Op::Bits(b, 8).name(), spelled(Op::Bits(b, 8)), "{:?}", b);
            assert_eq!(Bits::named(spelled(Op::Bits(b, 8))), Some(b), "{:?}", b);
        }
        assert_eq!((BV2NAT, INT2BV), ("bv2nat", "int2bv"));
        assert_eq!(Op::named("bvand"), None);
        assert_eq!(Bits::named("+"), None);
        assert_eq!(Op::named("distinct"), None);
    }

    /// A comparison or an operation of two constants folds to its exact value over every pair of
    /// signs at zero and at the limits of `i128`: Rust's own arithmetic on `i128` is the oracle,
    /// Euclid's for `div` and `mod`; a divisor of zero, which SMT-LIB leaves to the model, folds
    /// nothing.
    #[test]
    fn test_constants_fold_exactly_over_every_pair_of_signs() {
        let edges = [i128::MIN, -7, -2, -1, 0, 1, 2, 7, i128::MAX];
        for x in edges {
            for y in edges {
                let mut t = Terms::default();
                let (a, b) = (t.int(x), t.int(y));
                let (le, lt, eq) = (t.le(a, b), t.lt(a, b), t.eq(a, b));
                assert_eq!(
                    [le, lt, eq].map(|c| t.as_bool(c)),
                    [Some(x <= y), Some(x < y), Some(x == y)],
                    "{} and {}",
                    x,
                    y
                );
                let folded = [t.add(a, b), t.sub(a, b), t.mul(a, b)];
                for (f, exact) in
                    folded
                        .into_iter()
                        .zip([x.checked_add(y), x.checked_sub(y), x.checked_mul(y)])
                {
                    if let Some(v) = exact {
                        assert_eq!(t.as_num(f), Some(&Big::from_i128(v)), "{} and {}", x, y);
                    }
                }
                let (div, modulo) = (t.div(a, b), t.modulo(a, b));
                match (x.checked_div_euclid(y), x.checked_rem_euclid(y)) {
                    (Some(q), Some(r)) => {
                        assert_eq!(t.as_num(div), Some(&Big::from_i128(q)), "{} div {}", x, y);
                        assert_eq!(
                            t.as_num(modulo),
                            Some(&Big::from_i128(r)),
                            "{} mod {}",
                            x,
                            y
                        );
                    }
                    _ if y == 0 => assert_eq!([t.as_num(div), t.as_num(modulo)], [None, None]),
                    _ => assert_eq!(t.as_num(div), Some(&Big::pow2(127))),
                }
            }
        }
    }

    /// The terms count each distinct term once, and a comparison of two constants folds to its
    /// value, either way.
    #[test]
    fn test_the_terms_count_each_distinct_term_once_and_fold_a_comparison_of_constants() {
        let mut t = Terms::default();
        let before = t.len();
        let one = t.int(1);
        let two = t.int(2);
        let _ = t.int(1);
        assert_eq!(t.len(), before + 2);
        let less = t.lt(one, two);
        let more = t.lt(two, one);
        let same = t.lt(one, one);
        assert_eq!(
            [less, more, same].map(|c| t.as_bool(c)),
            [Some(true), Some(false), Some(false)]
        );
    }
}
