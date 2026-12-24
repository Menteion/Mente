//! Lowering a checked module into MIR (`spec/mir-and-codegen.md` item 2).
//!
//! Each function with a body becomes a MIR function, and each also gets an entry, which takes
//! arguments from outside the program, each already narrowed into its parameter's type by
//! whoever calls the entry ([`crate::native::refusal`]), checks the rest as a call does, and
//! then calls it. The lowering follows
//! the reference interpreter (`compiler/mente-interp`) step for step, so that the MIR
//! interpreter and native code trap where it does and say what it says:
//!
//! - integer arithmetic is exact, each operation in a machine type wide enough for its static
//!   range (`core-calculus.md` item 4), and an operation with an `i128` or `u128` operand is
//!   checked at the operator;
//! - a value is narrowed, and checked against its refinement, where it lands;
//! - at a call, the caller narrows the arguments at their own positions, checks the
//!   parameters' refinements, the callee's `requires` at the call, and its `decreases` measure,
//!   because those traps are located in the caller; the callee checks its `ensures` at each
//!   return;
//! - a `var`, every array and every struct live in memory, a struct's fields where the layout of
//!   `mente_sema::structs` places them, and a `mut` argument is the address of its place.
//!
//! Every check is kept: erasing those Tier 1 proves is a separate step.

use std::collections::HashMap;
use std::sync::Arc;

use mente_mir::cfg::{
    self, ArithOp, BitOp, BlockId, Builder, CmpOp, Fact, FuncId, IntTy, Loc, Mem, MemId, Mems, Num,
    Op, Term, Ty,
};
use mente_mir::NodeId;
use mente_sema::checked::{self, AtOperator, Check};
use mente_sema::ends::{self, Gives};
use mente_sema::names::BindingKind;
use mente_sema::structs::Structs;
use mente_sema::tier1::{Obligation, ObligationKind};
use mente_sema::types::{IntTy as SemaIntTy, Ty as SemaTy};
use mente_sema::wide::{self, Interval};
use mente_sema::{CheckedFn, CheckedModule};
use mente_syntax::checks::{CheckId, Performer, Point, Role};
use mente_syntax::tree::{
    Arm, ArmBody, AssignOp, BinaryOp, BlockId as AstBlock, Body, Bound, ContractKind, Else, ExprId,
    ExprKind, PatternKind, Payload, Refinement, StmtId, StmtKind, Tree, TypeId, TypeKind, UnaryOp,
};
use mente_syntax::Span;

/// The kind and the text of the trap of a call that runs out of the stack budget
/// (`core-calculus.md`, item 25).
pub const RAN_OUT: [&str; 2] = ["stack-overflow", "the call stack ran out"];

/// A lowered module: its MIR, and for each function with a body its entry.
#[derive(Clone, Debug)]
pub struct Lowered {
    pub module: cfg::Module,
    pub entries: Vec<Entry>,
}

/// What calling a function from outside the program takes: its entry, and the shapes of its
/// parameters, each with whether it is `mut`, and of its result.
#[derive(Clone, Debug)]
pub struct Entry {
    pub name: String,
    pub func: FuncId,
    /// The function the entry calls, whose call is the run's first.
    pub callee: FuncId,
    pub params: Vec<(bool, Shape)>,
    pub result: Shape,
    /// The function's name in the source, where a call from outside the program reports an
    /// argument its parameter's type cannot hold.
    pub at: Loc,
}

/// The shape of a value: an integer of a type, a boolean, an array, a struct, or nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Shape {
    Int(SemaIntTy),
    Bool,
    Array(u32, Box<Shape>),
    /// A struct, its fields where its layout places them.
    Struct(Arc<StructShape>),
    /// An enum, its tag first and each variant's payload where its layout places it.
    Enum(Arc<EnumShape>),
    Unit,
}

/// A struct as memory holds it: its fields in the order of its declaration, each at the offset
/// its layout gives it, and its size and alignment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StructShape {
    pub name: String,
    pub fields: Vec<FieldShape>,
    pub size: u32,
    pub align: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FieldShape {
    pub name: String,
    pub offset: u32,
    pub shape: Shape,
}

/// An enum as memory holds it: its tag at offset 0, of the smallest unsigned type that numbers
/// its variants, and each variant's payload fields at the offsets its layout gives them, from the
/// start of the value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnumShape {
    pub name: String,
    pub tag: SemaIntTy,
    pub variants: Vec<VariantShape>,
    pub size: u32,
    pub align: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VariantShape {
    pub name: String,
    pub fields: Vec<FieldShape>,
}

impl EnumShape {
    /// The variant named `name`, with its index in the declaration, which is its tag.
    pub fn variant(&self, name: &str) -> Option<(usize, &VariantShape)> {
        self.variants
            .iter()
            .enumerate()
            .find(|(_, v)| v.name == name)
    }
}

impl VariantShape {
    /// The field named `name`, with its index in the payload.
    pub fn field(&self, name: &str) -> Option<(usize, &FieldShape)> {
        self.fields.iter().enumerate().find(|(_, f)| f.name == name)
    }
}

impl StructShape {
    /// The field named `name`, with its index in the declaration.
    pub fn field(&self, name: &str) -> Option<(usize, &FieldShape)> {
        self.fields.iter().enumerate().find(|(_, f)| f.name == name)
    }
}

/// The shape of each struct and enum of a module, made from the layouts the checker gives them
/// (`mente_sema::structs`), which is the one place a layout is defined.
#[derive(Clone, Debug, Default)]
pub struct Shapes(
    HashMap<String, Arc<StructShape>>,
    HashMap<String, Arc<EnumShape>>,
);

impl Shapes {
    pub fn of(structs: &Structs) -> Result<Shapes, String> {
        let mut shapes = Shapes::default();
        for d in &structs.defs {
            shapes.add(structs, &d.name)?;
        }
        for e in &structs.enums {
            shapes.add_enum(structs, &e.name)?;
        }
        Ok(shapes)
    }

    fn add(&mut self, structs: &Structs, name: &str) -> Result<Arc<StructShape>, String> {
        if let Some(s) = self.0.get(name) {
            return Ok(s.clone());
        }
        let def = structs
            .get(name)
            .ok_or_else(|| format!("no struct `{}`", name))?;
        let layout = def
            .layout
            .as_ref()
            .ok_or_else(|| format!("a struct `{}` without a layout", name))?;
        let bytes = |n: u128| u32::try_from(n).map_err(|_| format!("a struct of {} bytes", n));
        let mut fields = Vec::new();
        for (f, &offset) in def.fields.iter().zip(&layout.offsets) {
            let shape = self.shape_of(structs, &f.ty)?;
            fields.push(FieldShape {
                name: f.name.clone(),
                offset: bytes(offset)?,
                shape,
            });
        }
        let s = Arc::new(StructShape {
            name: name.to_string(),
            fields,
            size: bytes(layout.size)?,
            align: bytes(layout.align)?,
        });
        self.0.insert(name.to_string(), s.clone());
        Ok(s)
    }

    fn add_enum(&mut self, structs: &Structs, name: &str) -> Result<Arc<EnumShape>, String> {
        if let Some(e) = self.1.get(name) {
            return Ok(e.clone());
        }
        let def = structs
            .get_enum(name)
            .ok_or_else(|| format!("no enum `{}`", name))?;
        let layout = def
            .layout
            .as_ref()
            .ok_or_else(|| format!("an enum `{}` without a layout", name))?;
        let bytes = |n: u128| u32::try_from(n).map_err(|_| format!("an enum of {} bytes", n));
        let tag = SemaIntTy::named(match layout.tag {
            1 => "u8",
            2 => "u16",
            _ => "u32",
        })
        .ok_or("a tag of no integer type")?;
        let mut variants = Vec::new();
        for (v, offsets) in def.variants.iter().zip(&layout.offsets) {
            let mut fields = Vec::new();
            for (f, &offset) in v.fields.iter().zip(offsets) {
                let shape = self.shape_of(structs, &f.ty)?;
                fields.push(FieldShape {
                    name: f.name.clone(),
                    offset: bytes(offset)?,
                    shape,
                });
            }
            variants.push(VariantShape {
                name: v.name.clone(),
                fields,
            });
        }
        let e = Arc::new(EnumShape {
            name: name.to_string(),
            tag,
            variants,
            size: bytes(layout.size)?,
            align: bytes(layout.align)?,
        });
        self.1.insert(name.to_string(), e.clone());
        Ok(e)
    }

    /// The shape of `t`, adding the shapes of the structs and enums it holds first.
    fn shape_of(&mut self, structs: &Structs, t: &SemaTy) -> Result<Shape, String> {
        match t {
            SemaTy::Struct(n) => Ok(Shape::Struct(self.add(structs, n)?)),
            SemaTy::Enum(n) => Ok(Shape::Enum(self.add_enum(structs, n)?)),
            SemaTy::Array(n, e) => Ok(Shape::Array(
                u32::try_from(*n).map_err(|_| format!("an array of {} elements", n))?,
                Box::new(self.shape_of(structs, e)?),
            )),
            other @ (SemaTy::Int(_) | SemaTy::Bool | SemaTy::Unit | SemaTy::Any) => {
                Shape::of(other, self)
            }
        }
    }
}

impl Shape {
    /// The struct this shape is, or `what`'s error.
    fn as_struct(&self, what: &str) -> Result<&Arc<StructShape>, String> {
        match self {
            Shape::Struct(s) => Ok(s),
            Shape::Int(_) | Shape::Bool | Shape::Array(..) | Shape::Enum(_) | Shape::Unit => {
                Err(format!("{} that is not a struct", what))
            }
        }
    }

    /// The enum this shape is, or `what`'s error.
    fn as_enum(&self, what: &str) -> Result<&Arc<EnumShape>, String> {
        match self {
            Shape::Enum(e) => Ok(e),
            Shape::Int(_) | Shape::Bool | Shape::Array(..) | Shape::Struct(_) | Shape::Unit => {
                Err(format!("{} that is not an enum", what))
            }
        }
    }

    /// The length and element shape of the array this shape is, or `what`'s error.
    fn as_array(&self, what: &str) -> Result<(u32, &Shape), String> {
        match self {
            Shape::Array(n, e) => Ok((*n, e)),
            Shape::Int(_) | Shape::Bool | Shape::Struct(_) | Shape::Enum(_) | Shape::Unit => {
                Err(format!("{} that is not an array", what))
            }
        }
    }

    pub fn of(t: &SemaTy, shapes: &Shapes) -> Result<Shape, String> {
        Ok(match t {
            // Literals alone take `i64` where nothing gives them a type (`Ty::settled`); integers
            // of no one type stay exact only in a value whose shape their hull gives
            // (`Lower::shape`), never in one their type would give.
            SemaTy::Int(i) => Shape::Int(
                i.holder()
                    .ok_or("integers of no one type outside a value that keeps them exact")?,
            ),
            SemaTy::Bool => Shape::Bool,
            SemaTy::Array(n, e) => Shape::Array(
                u32::try_from(*n).map_err(|_| format!("an array of {} elements", n))?,
                // An array of no element holds none, so its elements need no shape: an empty
                // literal's have no type, nor have those of a repeat of no copies of a value
                // that gives none.
                Box::new(match *n {
                    0 => Shape::of(e, shapes).unwrap_or(Shape::Unit),
                    _ => Shape::of(e, shapes)?,
                }),
            ),
            SemaTy::Struct(n) => Shape::Struct(
                shapes
                    .0
                    .get(n)
                    .cloned()
                    .ok_or_else(|| format!("a struct `{}` without a shape", n))?,
            ),
            SemaTy::Enum(n) => Shape::Enum(
                shapes
                    .1
                    .get(n)
                    .cloned()
                    .ok_or_else(|| format!("an enum `{}` without a shape", n))?,
            ),
            SemaTy::Unit => Shape::Unit,
            SemaTy::Any => return Err("a value of no type".into()),
        })
    }

    /// Bytes in memory.
    pub fn size(&self) -> u32 {
        match self {
            Shape::Int(t) => t.byte_size(),
            Shape::Bool => 1,
            Shape::Array(n, e) => n * e.size(),
            Shape::Struct(s) => s.size,
            Shape::Enum(e) => e.size,
            Shape::Unit => 0,
        }
    }

    /// Whether a value of this shape lives in memory, passed and returned by its address: an
    /// array or a struct.
    pub fn in_memory(&self) -> bool {
        matches!(self, Shape::Array(..) | Shape::Struct(_) | Shape::Enum(_))
    }

    /// The MIR type of a value of this shape: an array, a struct or an enum is its address,
    /// of memory of the shape.
    pub fn ty(&self, mems: &mut Mems) -> Ty {
        match self {
            Shape::Int(t) => Ty::Int(mir(*t)),
            Shape::Bool => Ty::Bool,
            Shape::Array(..) | Shape::Struct(_) | Shape::Enum(_) => Ty::Addr(self.mem(mems)),
            Shape::Unit => Ty::Unit,
        }
    }

    /// The memory a value of this shape takes, which every slot, element, field and address of
    /// it names (`cfg::Mem`): the MIR verifier holds each access to it, so a value is read in
    /// the shape it was built in.
    pub fn mem(&self, mems: &mut Mems) -> MemId {
        let fields = |fields: &[FieldShape], mems: &mut Mems| -> Vec<(u32, MemId)> {
            fields
                .iter()
                .map(|f| (f.offset, f.shape.mem(mems)))
                .collect()
        };
        let m = match self {
            Shape::Int(t) => Mem::Int(mir(*t)),
            Shape::Bool => Mem::Bool,
            Shape::Unit => Mem::Empty,
            Shape::Array(len, elem) => Mem::Array {
                len: *len,
                elem: elem.mem(mems),
            },
            Shape::Struct(s) => Mem::Record {
                size: s.size,
                fields: fields(&s.fields, mems),
            },
            Shape::Enum(e) => {
                let mut all = vec![(0, Shape::Int(e.tag).mem(mems))];
                for v in &e.variants {
                    all.extend(fields(&v.fields, mems));
                }
                Mem::Record {
                    size: e.size,
                    fields: all,
                }
            }
        };
        mems.of(m)
    }
}

const USIZE: IntTy = IntTy::new(64, false);
/// The type a loop keeps its measure in, which is never negative there.
const MEASURE: IntTy = IntTy::new(128, false);

/// The MIR type of an integer type.
pub fn mir(t: SemaIntTy) -> IntTy {
    IntTy::new(t.machine_bits(), t.signed)
}

/// The narrowest of `i64`, `u64`, `i128` and `u128` that holds every value from `lo` to `hi`.
/// The shape of the array type `t`, its integers at every depth of type `leaf`.
fn with_leaf(t: &SemaTy, leaf: SemaIntTy) -> Result<Shape, String> {
    match t {
        SemaTy::Array(n, elem) => {
            let n = u32::try_from(*n).map_err(|_| format!("an array of {} elements", n))?;
            Ok(Shape::Array(n, Box::new(with_leaf(elem, leaf)?)))
        }
        SemaTy::Int(_) => Ok(Shape::Int(leaf)),
        SemaTy::Bool | SemaTy::Struct(_) | SemaTy::Enum(_) | SemaTy::Unit | SemaTy::Any => {
            Err("an array literal whose elements are no integers".into())
        }
    }
}

/// The integer type of the checker that is the machine type `m`.
fn named(m: IntTy) -> Result<SemaIntTy, String> {
    let name = m.to_string();
    SemaIntTy::named(&name).ok_or_else(|| format!("a machine type `{}` without a name", name))
}

fn machine(lo: Num, hi: Num) -> Option<IntTy> {
    [
        IntTy::new(64, true),
        IntTy::new(64, false),
        IntTy::new(128, true),
        IntTy::new(128, false),
    ]
    .into_iter()
    .find(|t| t.holds(lo) && t.holds(hi))
}

/// Whether `t` holds every value of the static range `r`.
fn holds(t: IntTy, r: Interval) -> bool {
    t.holds(Num::new(r.lo.0, r.lo.1)) && t.holds(Num::new(r.hi.0, r.hi.1))
}

/// What holds that a value fits the type a cast takes it into, where that type does not hold
/// the value's own (`Lower::cast`). There is no other support: the checker's types alone,
/// which a cast once took as one, let a negation's operand of machine type `u128` be cast into
/// the `i128` it was checked against, under an assumption MIR held false (`core-calculus.md`,
/// item 4).
#[derive(Clone, Copy, Debug)]
enum Support {
    /// None: the target type holds the value's type.
    Common,
    /// A guard or an assumption before the cast, which states that the value fits
    /// (`cfg::Fact`): a check that traps where it does not, a proof of Tier 1, or a branch
    /// that leaves only such values.
    Fact,
    /// The static range `wide.rs` gives the value, or the value it is part of, which must lie
    /// within the target type: the cast assumes the value fits where nothing states it yet.
    Hull(Option<Interval>),
}

/// How an array literal keeps its integers (`Lower::keep`).
#[derive(Clone, Copy, Debug)]
enum Keep {
    /// Each narrowed into the literal's element type.
    Narrowed,
    /// Exact, in the machine type that holds the literal's static range, given here.
    Exact(Option<Interval>),
}

/// Whether a branch of an `if` or a `match` reached the join (`Lower::meet`): one that leaves
/// does not. A type of its own, so that the lint refuses a caller that drops the answer after
/// `?`, as it would not a `bool`'s.
#[must_use]
struct Reached(bool);

/// A lowered value.
#[derive(Clone, Copy, Debug)]
enum V {
    Int(NodeId, IntTy),
    Bool(NodeId),
    /// An array or a struct, in memory: its address.
    Mem(NodeId),
    Unit,
    /// Control left: a trap, a return, a `break` or a `continue`.
    Never,
}

impl V {
    /// Whether control left where this value would be.
    fn never(&self) -> bool {
        match self {
            V::Never => true,
            V::Int(..) | V::Bool(_) | V::Mem(_) | V::Unit => false,
        }
    }

    /// The node of a `bool`, none where control left; any other value is a lowering bug.
    fn bool_node(self, what: &str) -> Result<Option<NodeId>, String> {
        match self {
            V::Bool(n) => Ok(Some(n)),
            V::Never => Ok(None),
            V::Int(..) | V::Mem(_) | V::Unit => Err(format!("{} that is not a bool", what)),
        }
    }

    /// The address of a value in memory, none where control left; any other value is a
    /// lowering bug.
    fn mem_node(self, what: &str) -> Result<Option<NodeId>, String> {
        match self {
            V::Mem(a) => Ok(Some(a)),
            V::Never => Ok(None),
            V::Int(..) | V::Bool(_) | V::Unit => Err(format!("{} that is not in memory", what)),
        }
    }

    /// The node and type of an integer, none where control left; any other value is a
    /// lowering bug.
    fn int_node(self, what: &str) -> Result<Option<(NodeId, IntTy)>, String> {
        match self {
            V::Int(n, t) => Ok(Some((n, t))),
            V::Never => Ok(None),
            V::Bool(_) | V::Mem(_) | V::Unit => Err(format!("{} that is not an integer", what)),
        }
    }
}

/// An operand of an operator on integers, lowered and given.
mod operand {
    use super::{ExprId, IntTy, NodeId, V};

    /// An integer an operator takes: control reached the end of its expression. Only
    /// [`Given::of`] builds one, from the value the expression lowered to. The functions that
    /// choose the type an operator works in (`Lower::worked_in`, `Lower::binary`) take these
    /// alone, so neither can choose one for an operand that leaves, such as a `todo`, which has
    /// none (`core-calculus.md`, item 6). The questions they are made of still take a bare
    /// expression, and that no arm asks one before it lowers its operands is held by the sweep of
    /// every operator, the tests `test_an_operand_of_no_type_ends_the_call_*` in mente-cli.
    #[derive(Clone, Copy, Debug)]
    pub(super) struct Given {
        node: NodeId,
        ty: IntTy,
        expr: ExprId,
    }

    impl Given {
        /// The operand `expr`, which lowered to `v`: none where control left there; any other
        /// value than an integer is a lowering bug.
        pub(super) fn of(v: V, expr: ExprId, what: &str) -> Result<Option<Given>, String> {
            let given = v.int_node(what)?;
            Ok(given.map(|(node, ty)| Given { node, ty, expr }))
        }

        /// The value and the machine type it is in.
        pub(super) fn int(&self) -> (NodeId, IntTy) {
            (self.node, self.ty)
        }

        pub(super) fn expr(&self) -> ExprId {
            self.expr
        }
    }
}

use operand::Given;

/// Where a binding's value is: an SSA value, or memory of a shape.
#[derive(Clone, Debug)]
enum Local {
    Value(V),
    Place(NodeId, Shape),
}

/// How a function is called: its MIR function, its parameters as `(mut, shape)`, and its
/// result.
#[derive(Clone, Debug)]
struct Sig {
    func: FuncId,
    params: Vec<(bool, Shape)>,
    result: Shape,
}

/// A declared type: a type node in the tree it lives in, a function's or a struct's.
type Declared<'t> = Option<(&'t Tree, TypeId)>;

/// An argument of a call: a value with where it is narrowed and its expression's shape, or for
/// a `mut` parameter the address of a place, with its declared type.
#[derive(Clone, Debug)]
enum Arg<'t> {
    Value(V, ArgAt, Shape),
    Place(NodeId, Shape, Declared<'t>, ArgAt),
}

/// Where an argument is checked: its span, and its expression, which performs its checks; none
/// in an entry, whose arguments come from outside the program, or in a callee's scope.
type ArgAt = (Span, Option<ExprId>);

/// The signature of each function of `m` that has a body, numbered in order.
fn signatures(m: &CheckedModule, shapes: &Shapes) -> Result<Vec<Option<Sig>>, String> {
    let mut sigs = Vec::new();
    let mut count = 0u32;
    for f in &m.functions {
        sigs.push(match f {
            Some(f) => {
                let tree = &f.syntax.tree;
                let params = f
                    .syntax
                    .params
                    .iter()
                    .map(|p| Ok((p.is_mut, Shape::of(&SemaTy::of(tree, p.ty), shapes)?)))
                    .collect::<Result<Vec<_>, String>>()?;
                let result = match f.syntax.result {
                    Some(t) => Shape::of(&SemaTy::of(tree, t), shapes)?,
                    None => Shape::Unit,
                };
                count += 1;
                Some(Sig {
                    func: FuncId(count - 1),
                    params,
                    result,
                })
            }
            None => None,
        });
    }
    Ok(sigs)
}

/// Lowers every function of `m` that has a body, and gives each its entry.
pub fn lower(m: &CheckedModule) -> Result<Lowered, String> {
    let shapes = Shapes::of(&m.structs)?;
    let sigs = signatures(m, &shapes)?;
    // The budget and each function's frame are the checker's (`core-calculus.md`, item 25); an
    // entry, which no program calls, counts none.
    let mut module = cfg::Module {
        functions: Vec::new(),
        budget: mente_sema::frames::BUDGET,
        mems: Mems::default(),
    };
    // Each function's lowering holds the module's shapes of memory, and gives them back.
    let mut mems = Mems::default();
    for (i, f) in m.functions.iter().enumerate() {
        if let Some(f) = f {
            let (mut lowered, kept) = Lower::new(m, &sigs, &shapes, mems, i, false)?
                .function()
                .map_err(|e| format!("fn {}: {}", f.syntax.name, e))?;
            mems = kept;
            lowered.frame = m.frames.get(i).copied().flatten().map_or(0, |f| f.bytes);
            module.functions.push(lowered);
        }
    }
    let mut entries = Vec::new();
    for (i, f) in m.functions.iter().enumerate() {
        if let (Some(f), Some(sig)) = (f, &sigs[i]) {
            let func = FuncId(module.functions.len() as u32);
            let (entry, kept) = Lower::new(m, &sigs, &shapes, mems, i, true)?
                .entry()
                .map_err(|e| format!("entry of {}: {}", f.syntax.name, e))?;
            mems = kept;
            module.functions.push(entry);
            entries.push(Entry {
                name: f.syntax.name.clone(),
                func,
                callee: sig.func,
                params: sig.params.clone(),
                result: sig.result.clone(),
                at: Loc {
                    line: f.syntax.name_span.line,
                    col: f.syntax.name_span.col,
                },
            });
        }
    }
    module.mems = mems;
    cfg::verify(&module)?;
    Ok(Lowered { module, entries })
}

/// The MIR parameters of a function of `sig`: the address of a result in memory first, then
/// each parameter, a `mut` one or one in memory as an address; and its MIR result. The builder
/// adds the latest effect before the call last (`cfg::Chain`).
fn mir_params(sig: &Sig, mems: &mut Mems) -> (Vec<Ty>, Option<Ty>) {
    let mut params = Vec::new();
    if sig.result.in_memory() {
        params.push(Ty::Addr(sig.result.mem(mems)));
    }
    for (is_mut, shape) in &sig.params {
        params.push(if *is_mut {
            Ty::Addr(shape.mem(mems))
        } else {
            shape.ty(mems)
        });
    }
    let result = match &sig.result {
        Shape::Int(_) | Shape::Bool => Some(sig.result.ty(mems)),
        Shape::Array(..) | Shape::Struct(_) | Shape::Enum(_) | Shape::Unit => None,
    };
    (params, result)
}

/// The context expressions are lowered in: a function's syntax, the static ranges of its
/// expressions and where its bindings are. A callee's contract clauses are lowered in the
/// callee's context, its parameters bound to the call's arguments.
#[derive(Clone)]
struct Scope<'a> {
    index: usize,
    f: &'a CheckedFn,
    iv: Vec<Option<Interval>>,
    locals: Vec<Option<Local>>,
}

impl<'a> Scope<'a> {
    fn new(m: &'a CheckedModule, index: usize) -> Result<Scope<'a>, String> {
        let f = m.functions[index]
            .as_ref()
            .ok_or("a call of a function without a body")?;
        Ok(Scope {
            index,
            f,
            iv: wide::intervals(&f.syntax, &f.resolution, &f.typing),
            locals: vec![None; f.resolution.bindings.len()],
        })
    }
}

/// A step of a place from its root binding: an index, with its value, the span of its indexing,
/// where it traps, and the index's expression, which performs its check; or a field, by its
/// index in the struct's declaration.
#[derive(Clone, Copy, Debug)]
enum Step {
    Index(V, Span, ExprId),
    Field(usize),
}

/// Whether a place's steps end in an index of no value, after which the place is never reached.
fn reaches_never(steps: &[Step]) -> bool {
    steps
        .last()
        .is_some_and(|s| matches!(s, Step::Index(V::Never, _, _)))
}

/// One function's lowering.
struct Lower<'a> {
    m: &'a CheckedModule,
    sigs: &'a [Option<Sig>],
    shapes: &'a Shapes,
    /// The shapes of memory the module's addresses point at, which it gives back when done.
    mems: Mems,
    /// Whether this is an entry, whose arguments come from outside the program: a struct's
    /// fields are checked against their refinements there, which a value made inside the
    /// program always holds.
    entry: bool,
    s: Scope<'a>,
    b: Builder,
    /// Whether each block has its terminator; one that never gets one is unreachable.
    ended: Vec<bool>,
    /// The enclosing loops being lowered, innermost last: each by its statement, with its head
    /// and its exit.
    loops: Vec<(StmtId, BlockId, BlockId)>,
    /// Where an array result goes.
    sret: Option<NodeId>,
    /// This function's `decreases` measure on entry, for its recursive calls.
    measure: Option<Vec<V>>,
    /// What Tier 1 recorded in the function, which tells the checks it proves; nothing for an
    /// entry, whose arguments come from outside the program.
    obligations: &'a [Obligation],
    /// Whether the lowering is making a call's checks in its callee's scope, whose checks are
    /// never left out.
    in_callee: bool,
    /// The evaluation being lowered, where the node it lowers is lowered at several points
    /// (`CheckId::at`): an `ensures` clause at a return.
    point: Option<Point>,
}

impl<'a> Lower<'a> {
    fn new(
        m: &'a CheckedModule,
        sigs: &'a [Option<Sig>],
        shapes: &'a Shapes,
        mut mems: Mems,
        index: usize,
        entry: bool,
    ) -> Result<Lower<'a>, String> {
        let s = Scope::new(m, index)?;
        let sig = sigs[index]
            .as_ref()
            .ok_or("a function without a signature")?;
        let (params, result) = mir_params(sig, &mut mems);
        let obligations: &'a [Obligation] = if entry { &[] } else { &s.f.obligations };
        let decl = s.f.syntax.name_span;
        let b = Builder::declared_at(
            &s.f.syntax.name,
            &params,
            result,
            Loc {
                line: decl.line,
                col: decl.col,
            },
        );
        Ok(Lower {
            m,
            sigs,
            shapes,
            mems,
            entry,
            s,
            b,
            ended: vec![false],
            loops: Vec::new(),
            sret: None,
            measure: None,
            obligations,
            in_callee: false,
            point: None,
        })
    }

    /// Whether Tier 1 proves the check `id` of `kind`: exactly one obligation has its identity,
    /// of that kind, and it is proven (`check-identity`). A check of no identity, one made in a
    /// callee's scope, is never proven; in an entry, which has no obligations, none is.
    fn proven(&self, kind: ObligationKind, id: Option<CheckId>) -> bool {
        let Some(id) = id else {
            return false;
        };
        let mut found = self.obligations.iter().filter(|o| o.id == id);
        matches!((found.next(), found.next()), (Some(o), None) if o.kind == kind && o.proven)
    }

    /// The identity of the check `by` performs in `role`, at the evaluation being lowered; none
    /// in a callee's scope, whose expressions are the callee's and whose checks Tier 1 does not
    /// record in the caller.
    fn id(&self, by: Performer, role: Role) -> Option<CheckId> {
        (!self.in_callee).then(|| CheckId::new(by, role, self.point))
    }

    fn id_of(&self, e: ExprId, role: Role) -> Option<CheckId> {
        self.id(Performer::Expr(e), role)
    }

    /// `e`, where it is a node of the function being lowered: none in a callee's scope.
    fn here(&self, e: ExprId) -> Option<ExprId> {
        (!self.in_callee).then_some(e)
    }

    /// The identity of a call's own check, made in its callee's scope but recorded in the
    /// caller's at the call `by`, or an argument of it; none where there is no such node, in an
    /// entry, whose call is made from outside the program.
    fn own(&self, by: Option<ExprId>, role: Role) -> Option<CheckId> {
        by.map(|e| CheckId::new(Performer::Expr(e), role, self.point))
    }

    fn sig_of(&self, index: usize) -> Result<&'a Sig, String> {
        self.sigs[index]
            .as_ref()
            .ok_or_else(|| "a call of a function without a body".to_string())
    }

    fn tree(&self) -> &'a Tree {
        &self.s.f.syntax.tree
    }

    fn at(&mut self, span: Span) {
        self.b.at(span.line, span.col);
    }

    /// A new block taking `params`; the builder adds the latest effect where it begins.
    fn block(&mut self, params: &[Ty]) -> BlockId {
        let id = self.b.block(params);
        self.ended.push(false);
        id
    }

    /// Marks the current block ended.
    fn ended_here(&mut self) {
        self.ended[self.b.current().0 as usize] = true;
    }

    /// Ends the current block in a jump or a branch, which the builder has pass on the latest
    /// effect; a return and a trap take it (`Lower::end_return`, `Lower::end_trap`).
    fn end(&mut self, term: Term) {
        self.ended_here();
        match term {
            Term::Jump(t, args) => self.b.jump(t, args),
            Term::Branch {
                cond,
                then,
                otherwise,
            } => self.b.branch(cond, then, otherwise),
            Term::Return(v, _) => self.b.ret(v),
            Term::Trap(site, _) => self.b.trap(site),
        }
    }

    /// Ends the current block in a return of `v`, if any, after the latest effect.
    fn end_return(&mut self, v: Option<NodeId>) {
        self.ended_here();
        self.b.ret(v);
    }

    /// Ends the current block in a trap at `site`, after the latest effect.
    fn end_trap(&mut self, site: cfg::TrapId) {
        self.ended_here();
        self.b.trap(site);
    }

    /// Continues in block `b`.
    fn switch(&mut self, b: BlockId) {
        self.b.switch(b);
    }

    /// Continues in a new block nothing jumps to, after control has left.
    fn dead(&mut self) -> V {
        let dead = self.block(&[]);
        self.switch(dead);
        V::Never
    }

    /// Ends the current block in a trap at `span`.
    fn trap(&mut self, kind: &str, text: &str, span: Span) -> V {
        self.at(span);
        let site = self.b.trap_site(kind, &[text]);
        self.end_trap(site);
        self.dead()
    }

    fn jump(&mut self, to: BlockId, args: Vec<NodeId>) {
        self.end(Term::Jump(to, args));
    }

    fn int(&mut self, t: IntTy, n: Num) -> NodeId {
        self.b.int(t, n)
    }

    /// An instruction; the builder threads the chain of effects through it (`cfg::Chain`).
    fn inst(&mut self, op: Op, ty: Ty, args: &[NodeId]) -> NodeId {
        self.b.inst(op, ty, args)
    }

    fn bool(&mut self, b: bool) -> NodeId {
        self.inst(Op::Bool(b), Ty::Bool, &[])
    }

    /// Traps at `span` with the pieces of `text` around `values` unless `cond` holds; the trap
    /// site names the check `id`.
    fn check(
        &mut self,
        cond: NodeId,
        (kind, text): (&str, &[&str]),
        values: &[NodeId],
        (span, id): (Span, Option<CheckId>),
    ) {
        self.at(span);
        let site = self.b.check_site(kind, text, id.map(CheckId::encode));
        let mut args = vec![cond];
        args.extend_from_slice(values);
        self.inst(Op::Check { trap: site }, Ty::Unit, &args);
    }

    /// The integer `guarded`, of type `t`, let through where `cond` holds, of which `fact` then
    /// holds: elsewhere it traps at `span` with the pieces of `text` around `values`. A partial
    /// operation takes what this yields (`cfg::Fact`).
    fn guard(
        &mut self,
        cond: NodeId,
        (kind, text): (&str, &[&str]),
        values: &[NodeId],
        (guarded, t): (NodeId, IntTy),
        fact: Fact,
        (span, id): (Span, Option<CheckId>),
    ) -> NodeId {
        self.at(span);
        let site = self.b.check_site(kind, text, id.map(CheckId::encode));
        let mut args = vec![cond];
        args.extend_from_slice(values);
        args.push(guarded);
        let fact = self.b.fact_site(fact);
        self.inst(Op::Guard { trap: site, fact }, Ty::Int(t), &args)
    }

    /// The integer `v`, of type `t`, of which `fact` holds where it stands: what Tier 1 proved,
    /// or what a type gives, which costs nothing at run time.
    fn assume(&mut self, v: NodeId, t: IntTy, fact: Fact) -> NodeId {
        let fact = self.b.fact_site(fact);
        self.inst(Op::Assume(fact), Ty::Int(t), &[v])
    }

    fn finish(mut self) -> (cfg::Function, Mems) {
        let unreachable = self.b.trap_site(
            "unreachable",
            &["unreachable reached: control left the code the checker allows"],
        );
        for i in 0..self.ended.len() {
            if !self.ended[i] {
                self.b.switch(BlockId(i as u32));
                self.b.trap(unreachable);
            }
        }
        (self.b.finish(), self.mems)
    }

    // -- functions -------------------------------------------------------------------------

    fn function(mut self) -> Result<(cfg::Function, Mems), String> {
        let sig = self.sig_of(self.s.index)?;
        let mut params = self.b.params(BlockId(0)).into_iter();
        if sig.result.in_memory() {
            self.sret = params.next();
        }
        for (i, (is_mut, shape)) in sig.params.iter().enumerate() {
            let p = params.next().ok_or("too few parameters")?;
            self.s.locals[i] = Some(match (is_mut, shape) {
                (false, Shape::Int(t)) => Local::Value(V::Int(p, mir(*t))),
                (false, Shape::Bool) => Local::Value(V::Bool(p)),
                (_, shape) => Local::Place(p, shape.clone()),
            });
        }
        // The measure on entry, unchecked: the caller checked it.
        let clauses = self.clauses(ContractKind::Decreases);
        if !clauses.is_empty() {
            let mut values = Vec::new();
            for c in clauses {
                values.push(self.expr(c)?);
            }
            self.measure = Some(values);
        }
        let tree = self.tree();
        match self.s.f.syntax.body {
            Some(Body::Expr(e)) => {
                let v = self.expr(e)?;
                let shape = self.shape(e)?;
                self.ret(v, shape, (tree.expr(e).span, Some(e), None))?;
            }
            Some(Body::Block(b)) => {
                let block = tree.block(b);
                let span = block
                    .stmts
                    .last()
                    .map_or(block.span, |&s| tree.stmt(s).span);
                let tail = match block.stmts.last().map(|&s| &tree.stmt(s).kind) {
                    Some(StmtKind::Expr(e)) => Some(*e),
                    _ => None,
                };
                let shape = match tail {
                    Some(e) => self.shape(e)?,
                    None => Shape::Unit,
                };
                let v = self.body(b)?;
                self.ret(v, shape, (span, tail, None))?;
            }
            None => {
                let span = self.s.f.syntax.name_span;
                self.ret(V::Unit, Shape::Unit, (span, None, None))?;
            }
        }
        Ok(self.finish())
    }

    fn clauses(&self, kind: ContractKind) -> Vec<ExprId> {
        self.clauses_of(kind).into_iter().map(|(_, c)| c).collect()
    }

    /// The clauses of `kind` of the current scope, each with its index among all its function's
    /// clauses (`Role::Requires`, `Role::Ensures`).
    fn clauses_of(&self, kind: ContractKind) -> Vec<(u16, ExprId)> {
        self.s
            .f
            .syntax
            .contracts
            .iter()
            .enumerate()
            .filter(|(_, c)| c.kind == kind)
            .map(|(n, c)| (u16::try_from(n).unwrap_or(u16::MAX), c.expr))
            .collect()
    }

    /// The entry: a function taking what the lowered one takes, each argument already in its
    /// parameter's type, which checks the rest as a call does, at the function's name, and calls
    /// it.
    fn entry(mut self) -> Result<(cfg::Function, Mems), String> {
        let span = self.s.f.syntax.name_span;
        let sig = self.sig_of(self.s.index)?;
        let mut params = self.b.params(BlockId(0)).into_iter();
        let sret = if sig.result.in_memory() {
            params.next()
        } else {
            None
        };
        let mut args = Vec::new();
        for (i, (is_mut, shape)) in sig.params.iter().enumerate() {
            let p = params.next().ok_or("too few parameters")?;
            let declared = Some((self.tree(), self.s.f.syntax.params[i].ty));
            // Each parameter holds its argument here too, as in the body, so that a refinement
            // bound naming one reads the value passed for it.
            self.s.locals[i] = Some(match (is_mut, shape) {
                (false, Shape::Int(t)) => Local::Value(V::Int(p, mir(*t))),
                (false, Shape::Bool) => Local::Value(V::Bool(p)),
                (_, shape) => Local::Place(p, shape.clone()),
            });
            args.push(match (is_mut, shape) {
                (false, Shape::Int(t)) => {
                    Arg::Value(V::Int(p, mir(*t)), (span, None), shape.clone())
                }
                (false, Shape::Bool) => Arg::Value(V::Bool(p), (span, None), shape.clone()),
                (false, _) => Arg::Value(V::Mem(p), (span, None), shape.clone()),
                (true, shape) => Arg::Place(p, shape.clone(), declared, (span, None)),
            });
        }
        let v = self.call(self.s.index, args, (span, None), sret, false)?;
        let value = match v {
            V::Int(n, _) | V::Bool(n) => Some(n),
            V::Mem(_) | V::Unit | V::Never => None,
        };
        self.end_return(value);
        let (mut f, mems) = self.finish();
        f.name = format!("enter {}", f.name);
        Ok((f, mems))
    }

    /// Returns `v`, whose expression `value` has `shape`, from this function at the `return`
    /// `at`, or at the end of its body: narrowed into the result type at `span`, checked
    /// against its refinement, and against each `ensures` at `span`, whose checks belong to this
    /// return (`CheckId::at`).
    fn ret(
        &mut self,
        v: V,
        shape: Shape,
        (span, value, at): (Span, Option<ExprId>, Option<StmtId>),
    ) -> Result<(), String> {
        if v.never() {
            return Ok(());
        }
        let result = self.sig_of(self.s.index)?.result.clone();
        let declared = self.s.f.syntax.result.map(|t| (self.tree(), t));
        let v = self.land(
            v,
            &shape,
            &result,
            declared,
            (span, value.map(Performer::Expr)),
        )?;
        let tree = self.tree();
        let (by, point) = match at {
            Some(r) => (Performer::Stmt(r), Point::Return(r)),
            None => (Performer::End, Point::End),
        };
        let outer = self.point.replace(point);
        for (n, c) in self.clauses_of(ContractKind::Ensures) {
            // Each `ensures` clause has its own `result` binding, declared at the clause.
            let clause = tree.expr(c).span;
            if let Some(id) = self
                .s
                .f
                .resolution
                .bindings
                .iter()
                .position(|b| b.kind == BindingKind::Result && b.span == clause)
            {
                self.s.locals[id] = Some(match v {
                    V::Mem(a) => Local::Place(a, result.clone()),
                    v @ (V::Int(..) | V::Bool(_) | V::Unit | V::Never) => Local::Value(v),
                });
            }
            let text = format!("`ensures {}` is false at this return", tree.render_expr(c));
            // The return performs the clause's check; the checks inside it belong to the return.
            let id = Some(CheckId::new(by, Role::Ensures(n), None));
            let clause = self.clause(c, ("ensures", ObligationKind::Ensures), &text, (span, id));
            if clause.is_err() {
                self.point = outer;
            }
            clause?;
        }
        self.point = outer;
        match v {
            V::Int(n, _) | V::Bool(n) => self.end_return(Some(n)),
            V::Mem(a) => {
                let to = self.sret.ok_or("an array result with nowhere to go")?;
                self.at(span);
                self.inst(
                    Op::Copy {
                        bytes: result.size(),
                    },
                    Ty::Unit,
                    &[to, a],
                );
                self.end_return(None);
            }
            V::Unit | V::Never => self.end_return(None),
        }
        self.dead();
        Ok(())
    }

    /// Traps at `span` with `text` unless the clause `c`, of the current scope, holds, or
    /// Tier 1 proves its check `id`. The clause is evaluated either way, so that a trap inside
    /// it stays where the reference interpreter has it.
    fn clause(
        &mut self,
        c: ExprId,
        (kind, obligation): (&str, ObligationKind),
        text: &str,
        (span, id): (Span, Option<CheckId>),
    ) -> Result<(), String> {
        if let Some(cond) = self.expr(c)?.bool_node("a clause")? {
            if !self.proven(obligation, id) {
                self.check(cond, (kind, &[text]), &[], (span, id));
            }
        }
        Ok(())
    }

    // -- statements ------------------------------------------------------------------------

    /// The value of a block: its last statement's, when that is an expression. Checked against
    /// the checker's verdict on whether control reaches its end, as an expression's is.
    fn body(&mut self, b: AstBlock) -> Result<V, String> {
        let v = self.body_here(b)?;
        self.agrees(
            v.never(),
            self.s.f.typing.block_ends(b),
            ("block", self.tree().block(b).span),
        )?;
        Ok(v)
    }

    fn body_here(&mut self, b: AstBlock) -> Result<V, String> {
        let tree = self.tree();
        let stmts = &tree.block(b).stmts;
        let mut last = V::Unit;
        for (i, &s) in stmts.iter().enumerate() {
            last = self.stmt(s, i + 1 == stmts.len())?;
            if last.never() {
                return Ok(V::Never);
            }
        }
        Ok(last)
    }

    fn stmt(&mut self, s: StmtId, last: bool) -> Result<V, String> {
        let tree = self.tree();
        let span = tree.stmt(s).span;
        self.at(span);
        match &tree.stmt(s).kind {
            StmtKind::Expr(e) => {
                let v = self.expr(*e)?;
                return Ok(if last || v.never() { v } else { V::Unit });
            }
            StmtKind::Discard(e) => {
                if self.expr(*e)?.never() {
                    return Ok(V::Never);
                }
            }
            StmtKind::Binding { ty, init, .. } => {
                let Some(id) = self.s.f.resolution.stmts[s.0 as usize] else {
                    return Ok(V::Unit);
                };
                let id = id.0 as usize;
                let v = self.expr(*init)?;
                // An initializer that leaves, of no type when every branch of it does, gives
                // the binding nothing to hold (`core-calculus.md`, item 6).
                if v.never() {
                    return Ok(V::Never);
                }
                let shape = Shape::of(&self.s.f.typing.bindings[id], self.shapes)?;
                let from = self.shape(*init)?;
                let declared = ty.map(|t| (tree, t));
                let at = (tree.expr(*init).span, Some(Performer::Expr(*init)));
                let v = self.land(v, &from, &shape, declared, at)?;
                if v.never() {
                    return Ok(V::Never);
                }
                let is_var = self.s.f.resolution.bindings[id].kind == BindingKind::Var;
                let local = match (v, is_var) {
                    (V::Mem(a), _) => Local::Place(self.copy(a, &shape), shape),
                    (v, false) => Local::Value(v),
                    (v, true) => {
                        let slot = self.slot(&shape);
                        self.store_shaped(slot, v, &shape);
                        Local::Place(slot, shape)
                    }
                };
                self.s.locals[id] = Some(local);
            }
            StmtKind::Assign { place, op, value } => return self.assign(s, *place, *op, *value),
            StmtKind::While {
                cond,
                invariants,
                decreases,
                body,
            } => return self.while_loop(s, *cond, (invariants, decreases), *body),
            StmtKind::Guard { cond, otherwise } => {
                let Some(c) = self.expr(*cond)?.bool_node("a condition")? else {
                    return Ok(V::Never);
                };
                let pass = self.block(&[]);
                let fail = self.block(&[]);
                self.end(Term::Branch {
                    cond: c,
                    then: (pass, vec![]),
                    otherwise: (fail, vec![]),
                });
                self.switch(fail);
                // The `else` leaves, so its end is never reached.
                self.body(*otherwise)?;
                self.switch(pass);
            }
            StmtKind::Return(value) => {
                match value {
                    Some(e) => {
                        let v = self.expr(*e)?;
                        let shape = self.shape(*e)?;
                        self.ret(v, shape, (tree.expr(*e).span, Some(*e), Some(s)))?;
                    }
                    None => self.ret(V::Unit, Shape::Unit, (span, None, Some(s)))?,
                }
                return Ok(V::Never);
            }
            StmtKind::Break | StmtKind::Continue => {
                let target = self.s.f.resolution.targets[s.0 as usize];
                let (_, head, exit) = *self
                    .loops
                    .iter()
                    .rev()
                    .find(|l| Some(l.0) == target)
                    .ok_or("a jump to no loop being lowered")?;
                let to = if matches!(tree.stmt(s).kind, StmtKind::Break) {
                    exit
                } else {
                    head
                };
                self.jump(to, vec![]);
                return Ok(self.dead());
            }
        }
        Ok(V::Unit)
    }

    fn while_loop(
        &mut self,
        s: StmtId,
        cond: ExprId,
        (invariants, decreases): (&[ExprId], &[ExprId]),
        body: AstBlock,
    ) -> Result<V, String> {
        let tree = self.tree();
        // The measure of the round before, in memory, and whether there was one.
        let before = if decreases.is_empty() {
            None
        } else {
            let seen = self.slot(&Shape::Bool);
            let no = self.bool(false);
            self.inst(Op::Store, Ty::Unit, &[seen, no]);
            let slots: Vec<NodeId> = decreases
                .iter()
                .map(|_| {
                    let measure = self.mems.of(Mem::Int(MEASURE));
                    self.slot_of(measure)
                })
                .collect();
            Some((seen, slots))
        };
        let head = self.block(&[]);
        let round = self.block(&[]);
        let exit = self.block(&[]);
        self.jump(head, vec![]);
        self.switch(head);
        // Each written invariant is checked once, at the head, which serves the loop's entry
        // and each round alike (`Role::Invariant`).
        for (n, &i) in invariants.iter().enumerate() {
            let text = format!(
                "`invariant {}` is false at the loop head",
                tree.render_expr(i)
            );
            let n = u16::try_from(n).unwrap_or(u16::MAX);
            let at = (
                tree.expr(i).span,
                self.id(Performer::Stmt(s), Role::Invariant(n)),
            );
            self.clause(i, ("invariant", ObligationKind::Invariant), &text, at)?;
        }
        let Some(c) = self.expr(cond)?.bool_node("a condition")? else {
            return Ok(V::Never);
        };
        self.end(Term::Branch {
            cond: c,
            then: (round, vec![]),
            otherwise: (exit, vec![]),
        });
        self.switch(round);
        if let (Some((seen, slots)), Some(&first)) = (before, decreases.first()) {
            let now = self.measure(decreases, &|l, role| l.id(Performer::Stmt(s), role))?;
            // A measure of any integer type fits u128 once it is not negative.
            let prev: Vec<V> = slots
                .iter()
                .map(|s| V::Int(self.inst(Op::Load, Ty::Int(MEASURE), &[*s]), MEASURE))
                .collect();
            let smaller = self.lex_less(&now, &prev)?;
            let had = self.inst(Op::Load, Ty::Bool, &[seen]);
            let first_round = self.inst(Op::Not, Ty::Bool, &[had]);
            let ok = self.inst(Op::Bits(BitOp::Or), Ty::Bool, &[first_round, smaller]);
            let text = format!(
                "`decreases {}` is negative or did not decrease",
                tree.render_expr(first)
            );
            let fspan = tree.expr(first).span;
            let id = self.id(Performer::Stmt(s), Role::Smaller);
            if !self.proven(ObligationKind::Decreases, id) {
                self.check(ok, ("decreases", &[&text]), &[], (fspan, id));
            }
            let yes = self.bool(true);
            self.inst(Op::Store, Ty::Unit, &[seen, yes]);
            for (v, s) in now.iter().zip(&slots) {
                if let Some((n, t)) = v.int_node("a measure")? {
                    // `measure` checked the value is not negative, unless Tier 1 proved it is
                    // not: so it fits the `u128` it is kept in.
                    let n = match t.signed {
                        true => self.assume(n, t, Fact::Within(MEASURE.min(), MEASURE.max())),
                        false => n,
                    };
                    let w = self.cast(n, t, MEASURE, Support::Fact)?;
                    self.inst(Op::Store, Ty::Unit, &[*s, w]);
                }
            }
        }
        self.loops.push((s, head, exit));
        let v = self.body(body)?;
        self.loops.pop();
        if !v.never() {
            self.jump(head, vec![]);
        }
        self.switch(exit);
        Ok(V::Unit)
    }

    /// The values of a measure, each checked not to be negative at its clause, unless Tier 1
    /// proves it: `id` gives each check's identity from its role, performed by the loop for its
    /// own measure, by the call for a callee's, whose own check it is, made in its callee's
    /// scope.
    fn measure(
        &mut self,
        exprs: &[ExprId],
        id: &dyn Fn(&Self, Role) -> Option<CheckId>,
    ) -> Result<Vec<V>, String> {
        let tree = self.tree();
        let mut values = Vec::new();
        for (k, &e) in exprs.iter().enumerate() {
            let v = self.expr(e)?;
            let id = id(self, Role::Measure(u16::try_from(k).unwrap_or(u16::MAX)));
            let proven = self.proven(ObligationKind::Decreases, id);
            if let (Some((n, t)), false) = (v.int_node("a measure")?, proven) {
                let zero = self.int(t, Num::ZERO);
                let ok = self.inst(Op::Cmp(CmpOp::Ge), Ty::Bool, &[n, zero]);
                let text = format!(
                    "`decreases {}` is negative or did not decrease",
                    tree.render_expr(e)
                );
                self.check(ok, ("decreases", &[&text]), &[], (tree.expr(e).span, id));
            }
            values.push(v);
        }
        Ok(values)
    }

    /// Whether `a` is smaller than `b` in lexicographic order, both of one length.
    fn lex_less(&mut self, a: &[V], b: &[V]) -> Result<NodeId, String> {
        let mut result = self.bool(false);
        // A part that gave no value left where it was evaluated, by a trap (`core-calculus.md`,
        // item 9), so the comparison stands in a block nothing reaches.
        if a.iter().chain(b).any(V::never) {
            return Ok(result);
        }
        // From the last part back: a < b when a0 < b0, or a0 == b0 and the rest is smaller.
        for (x, y) in a.iter().zip(b).rev() {
            let measure = |v: &V| {
                (*v).int_node("a measure")?
                    .ok_or_else(|| "a measure of no value".to_string())
            };
            let ((x, tx), (y, ty)) = (measure(x)?, measure(y)?);
            let lt = self.compare(CmpOp::Lt, (x, tx), (y, ty))?;
            let eq = self.compare(CmpOp::Eq, (x, tx), (y, ty))?;
            let rest = self.inst(Op::Bits(BitOp::And), Ty::Bool, &[eq, result]);
            result = self.inst(Op::Bits(BitOp::Or), Ty::Bool, &[lt, rest]);
        }
        Ok(result)
    }

    /// The assignment `s` of `value` to `place`. A compound one performs its operation and its
    /// landing itself (`Performer::Stmt`), and checks its place's indexes again where it stores
    /// its result (`Role::IndexAgain`).
    fn assign(
        &mut self,
        s: StmtId,
        place: ExprId,
        op: AssignOp,
        value: ExprId,
    ) -> Result<V, String> {
        let tree = self.tree();
        let span = tree.expr(value).span;
        let (root, steps) = self.place_path(place)?;
        if reaches_never(&steps) {
            return Ok(V::Never);
        }
        let shape = self.shape(place)?;
        let declared = self.place_type(root, &steps)?;
        let (new, from) = match op {
            AssignOp::Set => (self.expr(value)?, self.shape(value)?),
            AssignOp::Compound(op) => {
                let at = self.address(root, &steps, Role::Index)?;
                let what = format!("an operand of `{}`", op.symbol());
                let current = Given::of(self.load(at, &shape), place, &what)?;
                let (Some(l), Some(r)) = (current, self.given(value, &what)?) else {
                    return Ok(V::Never);
                };
                let iv = self.interval(place);
                let viv = self.interval(value);
                let combined = match (iv, viv) {
                    (Some(a), Some(b)) => wide::combine(op, a, b),
                    _ => None,
                };
                let at = (span, Performer::Stmt(s));
                let v = self.binary(op, (l, iv), (r, viv), combined, at)?;
                (v, shape.clone())
            }
        };
        let (by, again) = match op {
            AssignOp::Set => (Performer::Expr(value), Role::Index),
            AssignOp::Compound(_) => (Performer::Stmt(s), Role::IndexAgain),
        };
        let new = self.land(new, &from, &shape, declared, (span, Some(by)))?;
        if new.never() {
            return Ok(V::Never);
        }
        let at = self.address(root, &steps, again)?;
        self.store_shaped(at, new, &shape);
        Ok(V::Unit)
    }

    /// The root binding of a place and its steps, its indexes evaluated left to right, each
    /// with the span of its indexing and of the index itself. An index of no value, such as a
    /// `todo`, ends them: nothing after it is reached ([`reaches_never`]).
    fn place_path(&mut self, e: ExprId) -> Result<(usize, Vec<Step>), String> {
        let tree = self.tree();
        match &tree.expr(e).kind {
            ExprKind::Index { base, index } => {
                let (root, mut steps) = self.place_path(*base)?;
                if reaches_never(&steps) {
                    return Ok((root, steps));
                }
                let i = self.expr(*index)?;
                steps.push(Step::Index(i, tree.expr(e).span, *index));
                Ok((root, steps))
            }
            ExprKind::Field { base, name } => {
                let (root, mut steps) = self.place_path(*base)?;
                if reaches_never(&steps) {
                    return Ok((root, steps));
                }
                let shape = self.shape(*base)?;
                let s = shape.as_struct("a field of a value")?;
                let (k, _) = s.field(name).ok_or("a field the struct lacks")?;
                steps.push(Step::Field(k));
                Ok((root, steps))
            }
            ExprKind::Name(_) => Ok((
                self.s.f.resolution.names[e.0 as usize]
                    .map(|b| b.0 as usize)
                    .ok_or("a place without a binding")?,
                Vec::new(),
            )),
            // The checker passes as a place only a binding, an element, or a field of a struct
            // (`E0205`, `E0206`).
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Binary { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => Err("a place that is not a binding, an element or a field".into()),
        }
    }

    /// The declared type of a place: its root binding's, when it states one, down its indexes;
    /// a field's, in its struct's declaration, whatever its root states.
    fn place_type(&self, root: usize, steps: &[Step]) -> Result<Declared<'a>, String> {
        let f = self.s.f;
        let binding = f
            .resolution
            .bindings
            .get(root)
            .ok_or("a place without its binding")?;
        let mut declared = binding.ty.map(|t| (self.tree(), t));
        let mut ty = f
            .typing
            .bindings
            .get(root)
            .ok_or("a place without its binding's type")?
            .clone();
        for step in steps {
            match step {
                Step::Index(..) => {
                    let elem = match ty {
                        SemaTy::Array(_, elem) => *elem,
                        SemaTy::Int(_)
                        | SemaTy::Bool
                        | SemaTy::Struct(_)
                        | SemaTy::Enum(_)
                        | SemaTy::Unit
                        | SemaTy::Any => {
                            return Err("an element of a place that is not an array".into())
                        }
                    };
                    // A binding declared without a type has none down its elements either.
                    declared = match declared {
                        None => None,
                        Some((tree, t)) => match &tree.ty(t).kind {
                            TypeKind::Array { elem, .. } => Some((tree, *elem)),
                            TypeKind::Int { .. }
                            | TypeKind::Bool
                            | TypeKind::Named(_)
                            | TypeKind::Enum(_)
                            | TypeKind::Error => {
                                return Err("an array place declared of another type".into())
                            }
                        },
                    };
                    ty = elem;
                }
                Step::Field(k) => {
                    let s = match ty {
                        SemaTy::Struct(s) => s,
                        SemaTy::Int(_)
                        | SemaTy::Bool
                        | SemaTy::Array(..)
                        | SemaTy::Enum(_)
                        | SemaTy::Unit
                        | SemaTy::Any => {
                            return Err("a field of a place that is not a struct".into())
                        }
                    };
                    let def = self
                        .m
                        .structs
                        .get(&s)
                        .ok_or("a struct without a declaration")?;
                    let field = def.fields.get(*k).ok_or("a field the struct lacks")?;
                    declared = Some((def.tree(), field.decl));
                    ty = field.ty.clone();
                }
            }
        }
        Ok(declared)
    }

    /// The address of a place, each index checked against its array's length, in `role`: its
    /// first check, or a compound assignment's again where it stores.
    fn address(&mut self, root: usize, steps: &[Step], role: Role) -> Result<NodeId, String> {
        let local = self.s.locals[root].clone().ok_or("a place never bound")?;
        let (mut at, mut shape) = match local {
            Local::Place(at, shape) => (at, shape),
            Local::Value(_) => return Err("a place that is not in memory".into()),
        };
        for step in steps {
            match (step, shape) {
                (Step::Index(i, span, index), Shape::Array(len, elem)) => {
                    let id = self.id_of(*index, role);
                    at = self.element(at, len, &elem, *i, (*span, id))?;
                    shape = *elem;
                }
                (Step::Field(k), Shape::Struct(s)) => {
                    let f = s.fields.get(*k).ok_or("a field the struct lacks")?;
                    at = self.field_addr(at, f);
                    shape = f.shape.clone();
                }
                _ => return Err("a step into a value that has no such part".into()),
            }
        }
        Ok(at)
    }

    /// The address of the field `f` of the struct or enum at `base`, its offset past it, of
    /// memory of its shape; one at offset 0 too, whose address is the value's but whose memory
    /// is the field's.
    fn field_addr(&mut self, base: NodeId, f: &FieldShape) -> NodeId {
        let k = self.int(USIZE, Num::new(false, u128::from(f.offset)));
        let ty = self.addr(&f.shape);
        self.inst(Op::Elem { stride: 1 }, ty, &[base, k])
    }

    /// The address of the tag of the enum of shape `e` at `base`, at offset 0.
    fn tag_addr(&mut self, base: NodeId, e: &EnumShape) -> NodeId {
        let tag = FieldShape {
            name: String::new(),
            offset: 0,
            shape: Shape::Int(e.tag),
        };
        self.field_addr(base, &tag)
    }

    /// The MIR type of a value of `shape`.
    fn ty(&mut self, shape: &Shape) -> Ty {
        shape.ty(&mut self.mems)
    }

    /// The type of an address of memory of `shape`.
    fn addr(&mut self, shape: &Shape) -> Ty {
        Ty::Addr(shape.mem(&mut self.mems))
    }

    /// A new slot of memory of `shape`.
    fn slot(&mut self, shape: &Shape) -> NodeId {
        let m = shape.mem(&mut self.mems);
        self.slot_of(m)
    }

    /// A new slot of memory of the shape `m`, its bytes the shape's.
    fn slot_of(&mut self, m: MemId) -> NodeId {
        let bytes = self.mems.size(m).unwrap_or(0);
        self.inst(Op::Slot { bytes }, Ty::Addr(m), &[])
    }

    /// The address of element `i` of an array of elements of `elem` at `base`, which `i` lies
    /// within.
    fn elem_addr(&mut self, base: NodeId, i: NodeId, elem: &Shape) -> NodeId {
        let ty = self.addr(elem);
        self.inst(
            Op::Elem {
                stride: elem.size(),
            },
            ty,
            &[base, i],
        )
    }

    /// The address of element `i` of an array of `len` elements of `elem` at `base`; an index
    /// outside it traps at `span`, unless Tier 1 proves its check `id`, that it lies inside.
    fn element(
        &mut self,
        base: NodeId,
        len: u32,
        elem: &Shape,
        i: V,
        (span, id): (Span, Option<CheckId>),
    ) -> Result<NodeId, String> {
        let (i, t) = i.int_node("an index")?.ok_or("an index of no value")?;
        self.at(span);
        // The element's address takes the index a guard lets through, or one Tier 1 proved lies
        // inside: 0 to the last element, or to the type's largest value, if smaller.
        let last = Num::new(len == 0, u128::from(len).abs_diff(1));
        let inside = Fact::Within(Num::ZERO, last.min(t.max()));
        let i = if self.proven(ObligationKind::Index, id) {
            self.assume(i, t, inside)
        } else {
            let zero = self.int(t, Num::ZERO);
            let ge = self.inst(Op::Cmp(CmpOp::Ge), Ty::Bool, &[i, zero]);
            let n = Num::new(false, u128::from(len));
            let below = if t.holds(n) {
                let n = self.int(t, n);
                self.inst(Op::Cmp(CmpOp::Lt), Ty::Bool, &[i, n])
            } else {
                self.bool(true)
            };
            let ok = self.inst(Op::Bits(BitOp::And), Ty::Bool, &[ge, below]);
            let after = format!(" is outside an array of length {}", len);
            self.guard(
                ok,
                ("index-out-of-bounds", &["index ", &after]),
                &[i],
                (i, t),
                inside,
                (span, id),
            )
        };
        let index = self.cast(i, t, USIZE, Support::Fact)?;
        Ok(self.elem_addr(base, index, elem))
    }

    // -- memory ----------------------------------------------------------------------------

    fn load(&mut self, at: NodeId, shape: &Shape) -> V {
        match shape {
            Shape::Int(t) => V::Int(self.inst(Op::Load, Ty::Int(mir(*t)), &[at]), mir(*t)),
            Shape::Bool => V::Bool(self.inst(Op::Load, Ty::Bool, &[at])),
            Shape::Array(..) | Shape::Struct(_) | Shape::Enum(_) => V::Mem(at),
            Shape::Unit => V::Unit,
        }
    }

    fn store_shaped(&mut self, at: NodeId, v: V, shape: &Shape) {
        match v {
            V::Mem(a) => {
                self.inst(
                    Op::Copy {
                        bytes: shape.size(),
                    },
                    Ty::Unit,
                    &[at, a],
                );
            }
            V::Int(n, _) | V::Bool(n) => {
                self.inst(Op::Store, Ty::Unit, &[at, n]);
            }
            // `()` has no bytes, and no value never reaches a store.
            V::Unit | V::Never => {}
        }
    }

    /// A new slot holding a copy of the array or struct at `a`.
    fn copy(&mut self, a: NodeId, shape: &Shape) -> NodeId {
        let slot = self.slot(shape);
        self.inst(
            Op::Copy {
                bytes: shape.size(),
            },
            Ty::Unit,
            &[slot, a],
        );
        slot
    }

    /// Runs `each` on every index of an array of `len` elements, in a loop.
    fn each(
        &mut self,
        len: u32,
        each: &mut dyn FnMut(&mut Lower<'a>, NodeId) -> Result<(), String>,
    ) -> Result<(), String> {
        let head = self.block(&[Ty::Int(USIZE)]);
        let round = self.block(&[]);
        let exit = self.block(&[]);
        let zero = self.int(USIZE, Num::ZERO);
        self.jump(head, vec![zero]);
        self.switch(head);
        let i = self.b.params(head)[0];
        let n = self.int(USIZE, Num::new(false, u128::from(len)));
        let more = self.inst(Op::Cmp(CmpOp::Lt), Ty::Bool, &[i, n]);
        self.end(Term::Branch {
            cond: more,
            then: (round, vec![]),
            otherwise: (exit, vec![]),
        });
        self.switch(round);
        // The round runs where the index is below the length, the loop's condition.
        let last = Num::new(len == 0, u128::from(len).abs_diff(1));
        let inside = self.assume(i, USIZE, Fact::Within(Num::ZERO, last));
        each(self, inside)?;
        let one = self.int(USIZE, Num::new(false, 1));
        let next = self.inst(
            Op::Arith {
                op: ArithOp::Add,
                trap: None,
            },
            Ty::Int(USIZE),
            &[i, one],
        );
        self.jump(head, vec![next]);
        self.switch(exit);
        Ok(())
    }

    // -- landing ---------------------------------------------------------------------------

    /// A value, whose expression has shape `from`, landing in a place of shape `to` whose
    /// declared type is `declared`: narrowed into the place's integer types, then checked
    /// against the declared type's refinements, both at `span`, both performed by `by`
    /// (`Role::Lands`, `Role::Refines`), the value's expression or the statement that lands it.
    fn land(
        &mut self,
        v: V,
        from: &Shape,
        to: &Shape,
        declared: Declared<'a>,
        (span, by): (Span, Option<Performer>),
    ) -> Result<V, String> {
        let id = |l: &Self, role| by.and_then(|by| l.id(by, role));
        let v = self.narrow(v, from, to, span, id(self, Role::Lands))?;
        if let Some(d) = declared {
            self.refined(v, to, d, span, id(self, Role::Refines))?;
        }
        Ok(v)
    }

    /// A value of shape `from` narrowed into `to`, elementwise for an array, trapping at
    /// `span`: one check, `id`.
    fn narrow(
        &mut self,
        v: V,
        from: &Shape,
        to: &Shape,
        span: Span,
        id: Option<CheckId>,
    ) -> Result<V, String> {
        Ok(match (v, from, to) {
            (V::Int(n, t), _, Shape::Int(into)) => {
                V::Int(self.narrow_int(n, t, *into, span, id)?, mir(*into))
            }
            (V::Mem(a), Shape::Array(_, fe), Shape::Array(len, te)) => {
                // Elements of the same type stay where they are; of another type, they are
                // narrowed into a new array.
                if fe == te {
                    return Ok(V::Mem(a));
                }
                let slot = self.slot(to);
                let (fe, te, len) = ((**fe).clone(), (**te).clone(), *len);
                self.each(len, &mut |l, i| {
                    let src = l.elem_addr(a, i, &fe);
                    let dst = l.elem_addr(slot, i, &te);
                    let x = l.load(src, &fe);
                    let x = l.narrow(x, &fe, &te, span, id)?;
                    l.store_shaped(dst, x, &te);
                    Ok(())
                })?;
                V::Mem(slot)
            }
            (v, _, _) => v,
        })
    }

    /// `n` of type `from` narrowed into `to`: a check that it fits, where it may not and Tier 1
    /// does not prove its check `id`, then a cast.
    fn narrow_int(
        &mut self,
        n: NodeId,
        from: IntTy,
        to: SemaIntTy,
        span: Span,
        id: Option<CheckId>,
    ) -> Result<NodeId, String> {
        let into = mir(to);
        let proven = self.proven(ObligationKind::Range, id);
        let (lo, hi) = (into.min(), into.max());
        if from == into || (into.holds(from.min()) && into.holds(from.max())) {
            return self.cast(n, from, into, Support::Common);
        }
        // Narrowing: the cast takes the value a guard lets through, or one Tier 1 proved fits,
        // which a constant's own value may already say.
        if proven {
            let n = self.assume(n, from, Fact::Within(lo, hi));
            return self.cast(n, from, into, Support::Fact);
        }
        let mut parts = Vec::new();
        // A bound needs a check where the source type reaches past it.
        if !into.holds(from.min()) {
            let c = self.int(from, lo);
            parts.push(self.inst(Op::Cmp(CmpOp::Ge), Ty::Bool, &[n, c]));
        }
        if !into.holds(from.max()) {
            let c = self.int(from, hi);
            parts.push(self.inst(Op::Cmp(CmpOp::Le), Ty::Bool, &[n, c]));
        }
        let first = parts
            .first()
            .copied()
            .ok_or("a narrowing with no bound to check")?;
        let ok = parts[1..].iter().fold(first, |a, b| {
            self.inst(Op::Bits(BitOp::And), Ty::Bool, &[a, *b])
        });
        let after = format!(" does not fit in `{}`", to.name);
        let n = self.guard(
            ok,
            ("narrowing", &["", &after]),
            &[n],
            (n, from),
            Fact::Within(lo, hi),
            (span, id),
        );
        self.cast(n, from, into, Support::Fact)
    }

    /// `n` of type `from` in type `to`. Where `to` does not hold `from`, the cast takes a value
    /// that `support` holds fits `to`, and refuses any other ([`Support`]): one of which a guard
    /// or an assumption states it already (`cfg::Fact`), or one whose static range lies within
    /// `to`, which it assumes where nothing states it yet.
    fn cast(
        &mut self,
        n: NodeId,
        from: IntTy,
        to: IntTy,
        support: Support,
    ) -> Result<NodeId, String> {
        if from == to {
            return Ok(n);
        }
        let fits = Fact::Within(to.min(), to.max());
        let held = to.holds(from.min()) && to.holds(from.max());
        let stated = self.b.fact(n).is_some_and(|f| f.implies(fits));
        let n = match (held, support) {
            (true, Support::Common | Support::Fact | Support::Hull(_)) => n,
            (false, Support::Fact) if stated => n,
            (false, Support::Hull(Some(r))) if holds(to, r) => match stated {
                true => n,
                false => self.assume(n, from, fits),
            },
            (false, Support::Common | Support::Fact | Support::Hull(_)) => {
                return Err(format!(
                    "a cast from `{from}` into `{to}` whose support, {support:?}, does not hold \
                     that the value fits"
                ))
            }
        };
        Ok(self.inst(Op::Cast, Ty::Int(to), &[n]))
    }

    /// Checks a value of `shape` against the refinements of the declared type `d`, elementwise
    /// for an array, trapping at `span`, unless Tier 1 proves its check `id`, that it fits
    /// them; in an entry, fieldwise for a struct too.
    fn refined(
        &mut self,
        v: V,
        shape: &Shape,
        (tree, d): (&'a Tree, TypeId),
        span: Span,
        id: Option<CheckId>,
    ) -> Result<(), String> {
        // What is checked is defined once, by `refines`.
        if self.proven(ObligationKind::Refinement, id) || !self.refines(tree, d) {
            return Ok(());
        }
        let kind = &tree.ty(d).kind;
        // A value of no type is never checked: control left before it was given.
        match kind {
            TypeKind::Int {
                refinement: Some(r),
                ..
            } => match v.int_node("a refined integer")? {
                Some((x, t)) => self.in_range(x, t, r, (span, id)),
                None => Ok(()),
            },
            TypeKind::Array { elem, .. } => {
                let Some(a) = v.mem_node("a refined array")? else {
                    return Ok(());
                };
                let (len, es) = shape.as_array("a refined array")?;
                let (elem, es) = (*elem, es.clone());
                self.each(len, &mut |l, i| {
                    let at = l.elem_addr(a, i, &es);
                    let x = l.load(at, &es);
                    l.refined(x, &es, (tree, elem), span, id)
                })
            }
            TypeKind::Named(name) => {
                let Some(a) = v.mem_node("a struct with refined fields")? else {
                    return Ok(());
                };
                let s = shape.as_struct("a struct with refined fields")?.clone();
                let def = self
                    .m
                    .structs
                    .get(name)
                    .ok_or("a struct without a declaration")?;
                for (fs, fd) in s.fields.iter().zip(&def.fields) {
                    if !self.refines(def.tree(), fd.decl) {
                        continue;
                    }
                    let at = self.field_addr(a, fs);
                    let x = self.load(at, &fs.shape);
                    self.refined(x, &fs.shape, (def.tree(), fd.decl), span, id)?;
                }
                Ok(())
            }
            TypeKind::Enum(name) => {
                let Some(a) = v.mem_node("an enum with refined payload fields")? else {
                    return Ok(());
                };
                let s = shape
                    .as_enum("an enum with refined payload fields")?
                    .clone();
                self.refined_payload(a, name, &s, (span, id))
            }
            // `refines` finds nothing to check in these.
            TypeKind::Int {
                refinement: None, ..
            }
            | TypeKind::Bool
            | TypeKind::Error => Ok(()),
        }
    }

    /// Whether a value of the declared type `t` has a refinement [`Self::refined`] checks: at the
    /// bottom of its arrays, or, in an entry, in its structs' fields.
    fn refines(&self, tree: &Tree, t: TypeId) -> bool {
        match &tree.ty(t).kind {
            TypeKind::Int { refinement, .. } => refinement.is_some(),
            TypeKind::Array { elem, .. } => self.refines(tree, *elem),
            TypeKind::Named(name) if self.entry => self
                .m
                .structs
                .get(name)
                .is_some_and(|d| d.fields.iter().any(|f| self.refines(d.tree(), f.decl))),
            TypeKind::Enum(name) if self.entry => self.m.structs.get_enum(name).is_some_and(|d| {
                d.variants
                    .iter()
                    .any(|v| v.fields.iter().any(|f| self.refines(d.tree(), f.decl)))
            }),
            TypeKind::Bool | TypeKind::Named(_) | TypeKind::Enum(_) | TypeKind::Error => false,
        }
    }

    /// In an entry, checks the refinements of the payload of the variant an enum at `a` holds,
    /// which a value from outside the program may not hold.
    fn refined_payload(
        &mut self,
        a: NodeId,
        name: &str,
        s: &EnumShape,
        (span, id): (Span, Option<CheckId>),
    ) -> Result<(), String> {
        let def = self
            .m
            .structs
            .get_enum(name)
            .ok_or("an enum without a declaration")?;
        let t = mir(s.tag);
        let at = self.tag_addr(a, s);
        let tag = self.inst(Op::Load, Ty::Int(t), &[at]);
        for (k, (vs, vd)) in s.variants.iter().zip(&def.variants).enumerate() {
            if !vd.fields.iter().any(|f| self.refines(def.tree(), f.decl)) {
                continue;
            }
            let n = self.int(t, Num::new(false, k as u128));
            let is = self.inst(Op::Cmp(CmpOp::Eq), Ty::Bool, &[tag, n]);
            let check = self.block(&[]);
            let after = self.block(&[]);
            self.end(Term::Branch {
                cond: is,
                then: (check, vec![]),
                otherwise: (after, vec![]),
            });
            self.switch(check);
            for (fs, fd) in vs.fields.iter().zip(&vd.fields) {
                if !self.refines(def.tree(), fd.decl) {
                    continue;
                }
                let at = self.field_addr(a, fs);
                let x = self.load(at, &fs.shape);
                self.refined(x, &fs.shape, (def.tree(), fd.decl), span, id)?;
            }
            self.jump(after, vec![]);
            self.switch(after);
        }
        Ok(())
    }

    fn in_range(
        &mut self,
        x: NodeId,
        t: IntTy,
        r: &Refinement,
        (span, id): (Span, Option<CheckId>),
    ) -> Result<(), String> {
        let lo = self.bound(&r.lo)?;
        let hi = self.bound(&r.hi)?;
        let ge = self.compare(CmpOp::Ge, (x, t), lo)?;
        let below = self.compare(if r.inclusive { CmpOp::Le } else { CmpOp::Lt }, (x, t), hi)?;
        let ok = self.inst(Op::Bits(BitOp::And), Ty::Bool, &[ge, below]);
        let dots = if r.inclusive { "..=" } else { ".." };
        self.check(
            ok,
            (
                "refinement",
                &["", " lies outside the refinement `[", dots, "]`"],
            ),
            &[x, lo.0, hi.0],
            (span, id),
        );
        Ok(())
    }

    /// The value of a refinement bound in the current scope.
    fn bound(&mut self, b: &Bound) -> Result<(NodeId, IntTy), String> {
        let slot = |l: &Lower, name: &str| {
            l.s.f
                .resolution
                .bindings
                .iter()
                .position(|binding| binding.name == name)
        };
        Ok(match b {
            Bound::Int { negative, value } => {
                let n = Num::new(*negative, *value);
                let t = machine(n, n).ok_or("a bound beyond 128 bits")?;
                (self.int(t, n), t)
            }
            Bound::Name(n) => match slot(self, n).and_then(|i| self.s.locals[i].clone()) {
                Some(Local::Value(V::Int(v, t))) => (v, t),
                // A bound names a `val` or a read-only parameter, never a place in memory.
                _ => return Err(format!("a bound `{}` that is not an integer value", n)),
            },
            Bound::Len(n) => match slot(self, n).and_then(|i| self.s.locals[i].clone()) {
                Some(Local::Place(_, Shape::Array(len, _))) => {
                    (self.int(USIZE, Num::new(false, u128::from(len))), USIZE)
                }
                _ => return Err(format!("a bound `{}.len` that is not an array's", n)),
            },
        })
    }

    // -- comparisons -----------------------------------------------------------------------

    /// Compares two integers of any types, as exact values.
    fn compare(
        &mut self,
        op: CmpOp,
        (a, ta): (NodeId, IntTy),
        (b, tb): (NodeId, IntTy),
    ) -> Result<NodeId, String> {
        if let Some(c) = ta.common(tb) {
            let a = self.cast(a, ta, c, Support::Common)?;
            let b = self.cast(b, tb, c, Support::Common)?;
            return Ok(self.inst(Op::Cmp(op), Ty::Bool, &[a, b]));
        }
        // A u128 against a signed type: a negative value is below every u128, and any other
        // fits u128.
        let (u, s, swapped) = if ta.signed {
            (b, a, true)
        } else {
            (a, b, false)
        };
        let (su, ss) = if swapped { (tb, ta) } else { (ta, tb) };
        let zero = self.int(ss, Num::ZERO);
        let negative = self.inst(Op::Cmp(CmpOp::Lt), Ty::Bool, &[s, zero]);
        let known = self.block(&[]);
        let cast = self.block(&[]);
        let join = self.block(&[Ty::Bool]);
        self.end(Term::Branch {
            cond: negative,
            then: (known, vec![]),
            otherwise: (cast, vec![]),
        });
        self.switch(known);
        // With s < u: u > s, u >= s and u != s hold; with the operands swapped, s < u.
        let holds = match op {
            CmpOp::Ne => true,
            CmpOp::Eq => false,
            CmpOp::Gt | CmpOp::Ge => !swapped,
            CmpOp::Lt | CmpOp::Le => swapped,
        };
        let r = self.bool(holds);
        self.jump(join, vec![r]);
        self.switch(cast);
        // The branch leaves here only a value that is not negative, which the `u128` holds.
        let s = self.assume(s, ss, Fact::Within(su.min(), su.max()));
        let s = self.cast(s, ss, su, Support::Fact)?;
        let (x, y) = if swapped { (s, u) } else { (u, s) };
        let r = self.inst(Op::Cmp(op), Ty::Bool, &[x, y]);
        self.jump(join, vec![r]);
        self.switch(join);
        Ok(self.b.params(join)[0])
    }

    // -- expressions -----------------------------------------------------------------------

    /// The machine shape of `e`'s value: the one shape every construct builds it in, joins it
    /// in, indexes it in and lands it from, so that no two of them take one value in two shapes
    /// (the MIR verifier refuses an access to memory of another shape, `cfg::check_memory`).
    /// Its type gives it, but where values stay exact until they land (`core-calculus.md`, item
    /// 4), which their type does not bound:
    /// - an array literal of integers of no one type, in the machine type that holds them all
    ///   (`wide.rs`), through the literals nested in it;
    /// - an element of an array, in the array's element shape, which an exact literal's is;
    /// - the value of an `if` or a `match`, in the shape every branch that gives one has, or else
    ///   in the machine type that holds every integer of each, as an integer `if` meets in the
    ///   machine type of its branches' range: `if c { [x; 4] } else { [300; 4] }` with `x: u8`
    ///   is a `[4]u8` to the checker, and holds 300 until it lands.
    ///
    /// An expression that gives no value (`Typing::gives_no_value`) lowers to `V::Never`: one
    /// of no type, such as a `todo` or an `if` whose branches all leave, an array of such, and
    /// one whose control never reaches its end, as `0 + todo("a")` and `[0 + todo("a")]`. Its
    /// shape holds no value, and is given as `Unit`, but for a struct or a variant that leaves
    /// in a field: its fields are stored, each checked against its type, in its type's shape
    /// until one leaves.
    fn shape(&self, e: ExprId) -> Result<Shape, String> {
        let t = &self.s.f.typing.exprs[e.0 as usize];
        match (self.s.f.typing.gives(e), t) {
            (Gives::Value, _) => {}
            (Gives::InAnOperand, SemaTy::Struct(_) | SemaTy::Enum(_)) => {
                return Shape::of(t, self.shapes)
            }
            (
                Gives::NoType | Gives::InAnOperand,
                SemaTy::Int(_)
                | SemaTy::Bool
                | SemaTy::Array(..)
                | SemaTy::Struct(_)
                | SemaTy::Enum(_)
                | SemaTy::Unit
                | SemaTy::Any,
            ) => return Ok(Shape::Unit),
        }
        let tree = self.tree();
        match &tree.expr(e).kind {
            ExprKind::Array(_) | ExprKind::Repeat { .. } => match self.exact(e) {
                true => self.holding(e, t),
                false => Shape::of(t, self.shapes),
            },
            ExprKind::Index { base, .. } => {
                Ok(self.shape(*base)?.as_array("an indexed value")?.1.clone())
            }
            ExprKind::If { .. } | ExprKind::Match { .. } => self.met(e, t),
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Binary { .. }
            | ExprKind::Field { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Error => match t {
                // An integer of no one type, an operation's over operands of two types, in the
                // machine type that holds its static range, never one of its own.
                SemaTy::Int(i) if i.holder().is_none() => {
                    let iv = self.interval(e).ok_or_else(|| self.no_hull(e))?;
                    let lo = Num::new(iv.lo.0, iv.lo.1);
                    let hi = Num::new(iv.hi.0, iv.hi.1);
                    let m = machine(lo, hi).ok_or("an integer beyond 128 bits")?;
                    Ok(Shape::Int(named(m)?))
                }
                SemaTy::Int(_)
                | SemaTy::Bool
                | SemaTy::Array(..)
                | SemaTy::Struct(_)
                | SemaTy::Enum(_)
                | SemaTy::Unit
                | SemaTy::Any => Shape::of(t, self.shapes),
            },
        }
    }

    /// The shape the branches of the `if` or the `match` `e`, of type `t`, meet in: an
    /// integer's, the machine type of its static range; an array's, the one shape every branch
    /// that gives one has, or the machine type that holds every integer of each.
    fn met(&self, e: ExprId, t: &SemaTy) -> Result<Shape, String> {
        match t {
            SemaTy::Array(..) => {
                let mut shapes = Vec::new();
                for v in self.branch_values(e) {
                    shapes.push(self.shape(v)?);
                }
                match shapes.split_first() {
                    None => Ok(Shape::Unit),
                    Some((first, rest)) if rest.iter().all(|s| s == first) => Ok(first.clone()),
                    Some(_) => self.holding(e, t),
                }
            }
            SemaTy::Int(_) => {
                let iv = self.interval(e).ok_or_else(|| self.no_hull(e))?;
                let lo = Num::new(iv.lo.0, iv.lo.1);
                let hi = Num::new(iv.hi.0, iv.hi.1);
                let m = machine(lo, hi).ok_or("an `if` or a `match` beyond 128 bits")?;
                Ok(Shape::Int(named(m)?))
            }
            SemaTy::Bool | SemaTy::Struct(_) | SemaTy::Enum(_) | SemaTy::Unit | SemaTy::Any => {
                Shape::of(t, self.shapes)
            }
        }
    }

    /// `t`, an array type, with the machine type that holds every integer of the branches of
    /// the `if` or the `match` `e` at its leaves, or of the exact literal `e`. The hull is the
    /// checker's (`mente_sema::wide`, `held`), which `E0222` holds to 128 bits, so a module
    /// that checks always meets in one.
    fn holding(&self, e: ExprId, t: &SemaTy) -> Result<Shape, String> {
        let iv = self.interval(e).ok_or_else(|| self.no_hull(e))?;
        let m = machine(Num::new(iv.lo.0, iv.lo.1), Num::new(iv.hi.0, iv.hi.1))
            .ok_or("integers that meet beyond 128 bits")?;
        with_leaf(t, named(m)?)
    }

    /// The error of a value whose integers meet in one machine type, a join's or an exact
    /// literal's, with no static range to give it: a module that checks gives every such value
    /// one (`mente_sema::wide`), a branch of no type counted with none, so this is the
    /// compiler's fault. A default width in its place, `i64`, met a `u64` above `i64` in it
    /// and gave native code wrong values (the final review of pull request 189).
    fn no_hull(&self, e: ExprId) -> String {
        let span = self.tree().expr(e).span;
        format!(
            "integers that meet at bytes {}..{} with no static range",
            span.start, span.end
        )
    }

    /// The expressions whose values the branches of the `if` or the arms of the `match` `e`
    /// give, as the one definition says (`ends::Branch::value`): none of a branch that gives none.
    fn branch_values(&self, e: ExprId) -> Vec<ExprId> {
        ends::branches(self.tree(), e)
            .into_iter()
            .filter_map(|b| b.value())
            .collect()
    }

    /// The value `v` of the branch whose last expression is `tail`, in `to`, the shape of the
    /// `if` or the `match` it belongs to: an array of another shape is kept in it element by
    /// element, without a check, since `to` holds every integer of every branch (`shape`), all
    /// of which lie in `hull`, the join's static range.
    fn joining(
        &mut self,
        v: V,
        tail: Option<ExprId>,
        to: &Shape,
        hull: Option<Interval>,
    ) -> Result<V, String> {
        let Some(x) = tail else {
            return Ok(v);
        };
        match v {
            V::Mem(_) => {
                let from = self.shape(x)?;
                if from == *to {
                    return Ok(v);
                }
                self.kept_exact(v, &from, to, hull)
            }
            V::Int(..) | V::Bool(_) | V::Unit | V::Never => Ok(v),
        }
    }

    /// Whether `t` is an integer of no one type, the element of an array literal whose elements
    /// have different integer types.
    fn mixed(&self, t: &SemaTy) -> bool {
        t.as_int().is_some_and(|i| i.operand_type().is_none())
    }

    /// Whether `t` is such an integer, or an array whose elements are, at any depth.
    fn mixed_leaf(&self, t: &SemaTy) -> bool {
        match t {
            SemaTy::Array(_, elem) => self.mixed_leaf(elem),
            t @ (SemaTy::Int(_)
            | SemaTy::Bool
            | SemaTy::Struct(_)
            | SemaTy::Enum(_)
            | SemaTy::Unit
            | SemaTy::Any) => self.mixed(t),
        }
    }

    /// Whether the array literal `e` keeps its integers exact: they are of no one type, and
    /// its shape is the machine type that holds them all (`shape`).
    fn exact(&self, e: ExprId) -> bool {
        match &self.s.f.typing.exprs[e.0 as usize] {
            SemaTy::Array(_, t) => self.mixed_leaf(t),
            SemaTy::Int(_)
            | SemaTy::Bool
            | SemaTy::Struct(_)
            | SemaTy::Enum(_)
            | SemaTy::Unit
            | SemaTy::Any => false,
        }
    }

    /// The shape the array literal `e` is built in; none where its elements are only evaluated,
    /// since it gives no value and has no narrowing on the way: it has no type, or it keeps its
    /// integers exact, being of a mix no standard type holds ([`Lower::exact`]). A mix that one
    /// holds is narrowed into it, here as in a literal that gives a value, where item 4 keeps it
    /// exact: question 1 of `briefs/array-literal-landing-one-definition.md`. One whose elements have one type narrows each before the next is
    /// evaluated (`core-calculus.md`, item 4), so those before the element that leaves are
    /// narrowed too, and a narrowing that traps comes before what that element does.
    fn literal_shape(&self, e: ExprId) -> Result<Option<Shape>, String> {
        let typing = &self.s.f.typing;
        Ok(match typing.gives(e) {
            Gives::Value => Some(self.shape(e)?),
            Gives::InAnOperand if !self.exact(e) => {
                Some(Shape::of(&typing.exprs[e.0 as usize], self.shapes)?)
            }
            Gives::InAnOperand | Gives::NoType => None,
        })
    }

    /// The array literal of `items`, built in `shape`; `span` names the outermost literal.
    fn array_literal(
        &mut self,
        items: &[ExprId],
        shape: &Shape,
        keep: Keep,
        span: Span,
    ) -> Result<V, String> {
        let (_, elem) = shape.as_array("an array literal")?;
        let slot = self.slot(shape);
        for (k, &item) in items.iter().enumerate() {
            let v = self.literal_element(item, elem, keep, span)?;
            if v.never() {
                return Ok(V::Never);
            }
            let idx = self.int(USIZE, Num::new(false, k as u128));
            let at = self.elem_addr(slot, idx, elem);
            self.store_shaped(at, v, elem);
        }
        Ok(V::Mem(slot))
    }

    /// The array literal `[value; n]`, built in `shape`.
    fn repeat_literal(
        &mut self,
        value: ExprId,
        shape: &Shape,
        keep: Keep,
        span: Span,
    ) -> Result<V, String> {
        let (len, elem) = shape.as_array("an array literal")?;
        let v = self.literal_element(value, elem, keep, span)?;
        if v.never() {
            return Ok(V::Never);
        }
        let slot = self.slot(shape);
        let (elem, len) = (elem.clone(), len);
        self.each(len, &mut |l, i| {
            let at = l.elem_addr(slot, i, &elem);
            l.store_shaped(at, v, &elem);
            Ok(())
        })?;
        Ok(V::Mem(slot))
    }

    /// An element of an array literal, in the literal's element shape `elem`. Where the
    /// literal keeps its integers exact, an array literal nested in it that keeps its own exact
    /// is built in `elem` itself, so that its integers are never narrowed on the way; any other
    /// element is evaluated, a nested literal whose elements have one integer type narrowing them
    /// into that type first, as every array literal does by itself (`core-calculus.md`, item 4,
    /// Norman's decision of 2026-11-21), and is then kept in `elem`, which holds it. Where the
    /// literal does not keep its integers exact, each element is narrowed into `elem`.
    fn literal_element(
        &mut self,
        item: ExprId,
        elem: &Shape,
        keep: Keep,
        span: Span,
    ) -> Result<V, String> {
        let tree = self.tree();
        let nested = tree.expr(item).kind.is_array_literal();
        let exact = match keep {
            Keep::Exact(_) => true,
            Keep::Narrowed => false,
        };
        if exact && nested && self.exact(item) && matches!(elem, Shape::Array(..)) {
            if let ExprKind::Array(items) = &tree.expr(item).kind {
                return self.array_literal(items, elem, keep, span);
            }
            if let ExprKind::Repeat { value, .. } = &tree.expr(item).kind {
                return self.repeat_literal(*value, elem, keep, span);
            }
        }
        let v = self.expr(item)?;
        let from = self.shape(item)?;
        let id = self.id_of(item, Role::Lands);
        Ok(match keep {
            Keep::Exact(hull) => self.kept_exact(v, &from, elem, hull)?,
            Keep::Narrowed => self.narrow(v, &from, elem, span, id)?,
        })
    }

    /// How the array literal `e` keeps its integers: exact, within its static range, where they
    /// are of no one type, and otherwise narrowed into its element type (`exact`).
    fn keep(&self, e: ExprId) -> Keep {
        match self.exact(e) {
            true => Keep::Exact(self.interval(e)),
            false => Keep::Narrowed,
        }
    }

    /// A value of shape `from` kept in `to`, a machine shape that holds it, elementwise for an
    /// array: cast with no check, since `to` holds the static range of every integer of the
    /// value (`mente_sema::wide`, `held`): `to` is the machine type of an array literal that keeps its
    /// integers exact, or of an `if` or a `match` whose branches give arrays of different
    /// shapes; an array among them that is no literal counts with its element type's range, and
    /// every value that reaches here lies within its own, a nested literal's after its own
    /// narrowing too. `hull` is that range, which every integer of the value lies in, and the
    /// cast takes as its support.
    fn kept_exact(
        &mut self,
        v: V,
        from: &Shape,
        to: &Shape,
        hull: Option<Interval>,
    ) -> Result<V, String> {
        Ok(match (v, from, to) {
            (V::Int(n, t), _, Shape::Int(into)) => {
                let into = mir(*into);
                V::Int(self.cast(n, t, into, Support::Hull(hull))?, into)
            }
            (V::Mem(a), Shape::Array(_, fe), Shape::Array(len, te)) => {
                if fe == te {
                    return Ok(V::Mem(a));
                }
                let slot = self.slot(to);
                let (fe, te, len) = ((**fe).clone(), (**te).clone(), *len);
                self.each(len, &mut |l, i| {
                    let src = l.elem_addr(a, i, &fe);
                    let dst = l.elem_addr(slot, i, &te);
                    let x = l.load(src, &fe);
                    let x = l.kept_exact(x, &fe, &te, hull)?;
                    l.store_shaped(dst, x, &te);
                    Ok(())
                })?;
                V::Mem(slot)
            }
            (v, _, _) => v,
        })
    }

    fn interval(&self, e: ExprId) -> Option<Interval> {
        self.s.iv.get(e.0 as usize).copied().flatten()
    }

    /// The value of `e`, checked against the checker's verdict on whether control reaches its
    /// end (`mente_sema::ends`): lowering gives `V::Never` exactly where it does not, and a
    /// disagreement is the compiler's fault, reported rather than lowered on. Every construct
    /// is lowered through here, so no reader of `V::Never` decides the fact by itself unseen.
    fn expr(&mut self, e: ExprId) -> Result<V, String> {
        let v = self.expr_here(e)?;
        let span = self.tree().expr(e).span;
        self.agrees(v.never(), self.s.f.typing.ends(e), ("expression", span))?;
        Ok(v)
    }

    /// Whether lowering's `never`, that control left, agrees with the checker's `ends`, of the
    /// `what`, a block or an expression, at `span`.
    fn agrees(&self, never: bool, ends: bool, (what, span): (&str, Span)) -> Result<(), String> {
        match never == !ends {
            true => Ok(()),
            false => Err(format!(
                "lowering and the checker disagree on whether control reaches the end of the {} at bytes {}..{}",
                what, span.start, span.end
            )),
        }
    }

    fn expr_here(&mut self, e: ExprId) -> Result<V, String> {
        let tree = self.tree();
        let span = tree.expr(e).span;
        self.at(span);
        Ok(match &tree.expr(e).kind {
            ExprKind::Int { value, .. } => {
                let n = Num::new(false, *value);
                let t = machine(n, n).ok_or("a literal beyond 128 bits")?;
                V::Int(self.int(t, n), t)
            }
            ExprKind::Bool(b) => V::Bool(self.bool(*b)),
            ExprKind::Name(_) => {
                let id = self.s.f.resolution.names[e.0 as usize].ok_or("a name never resolved")?;
                match self.s.locals[id.0 as usize].clone() {
                    Some(Local::Value(v)) => v,
                    Some(Local::Place(at, shape)) => self.load(at, &shape),
                    None => return Err("a name read before it is bound".into()),
                }
            }
            ExprKind::Todo(reason) => self.trap("todo", &format!("todo reached: {}", reason), span),
            ExprKind::Unreachable(reason) => self.trap(
                "unreachable",
                &format!("unreachable reached: {}", reason),
                span,
            ),
            ExprKind::Unary { op, operand } => match op {
                UnaryOp::Not => match self.expr(*operand)? {
                    V::Bool(b) => V::Bool(self.inst(Op::Not, Ty::Bool, &[b])),
                    V::Never => V::Never,
                    V::Int(..) | V::Mem(_) | V::Unit => {
                        return Err("`not` of a value that is not a bool".into())
                    }
                },
                UnaryOp::Neg => self.negate(e, *operand, span)?,
                UnaryOp::BitNot => {
                    let Some(x) = self.given(*operand, "an operand of `~`")? else {
                        return Ok(V::Never);
                    };
                    let t = self.worked_in(&[x], "`~`")?;
                    let (x, from) = x.int();
                    let x = self.narrow_int(x, from, t, tree.expr(*operand).span, None)?;
                    V::Int(self.inst(Op::Not, Ty::Int(mir(t)), &[x]), mir(t))
                }
            },
            ExprKind::Binary { op, lhs, rhs } => match op {
                BinaryOp::And | BinaryOp::Or => self.logic(*op, *lhs, *rhs)?,
                BinaryOp::Eq
                | BinaryOp::Ne
                | BinaryOp::Lt
                | BinaryOp::Le
                | BinaryOp::Gt
                | BinaryOp::Ge => {
                    let l = self.expr(*lhs)?;
                    let r = self.expr(*rhs)?;
                    let op = match op {
                        BinaryOp::Eq => CmpOp::Eq,
                        BinaryOp::Ne => CmpOp::Ne,
                        BinaryOp::Lt => CmpOp::Lt,
                        BinaryOp::Le => CmpOp::Le,
                        BinaryOp::Gt => CmpOp::Gt,
                        BinaryOp::Ge => CmpOp::Ge,
                        // The arm holds comparisons only.
                        BinaryOp::Or
                        | BinaryOp::And
                        | BinaryOp::BitOr
                        | BinaryOp::BitXor
                        | BinaryOp::BitAnd
                        | BinaryOp::Shl
                        | BinaryOp::Shr
                        | BinaryOp::Add
                        | BinaryOp::Sub
                        | BinaryOp::Mul
                        | BinaryOp::Div
                        | BinaryOp::Rem => return Err(format!("a comparison {:?}", op)),
                    };
                    match (l, r) {
                        (V::Int(a, ta), V::Int(b, tb)) => {
                            V::Bool(self.compare(op, (a, ta), (b, tb))?)
                        }
                        (V::Bool(a), V::Bool(b)) => {
                            V::Bool(self.inst(Op::Cmp(op), Ty::Bool, &[a, b]))
                        }
                        (V::Never, _) | (_, V::Never) => V::Never,
                        _ => return Err("a comparison of values that are not alike".into()),
                    }
                }
                BinaryOp::BitOr
                | BinaryOp::BitXor
                | BinaryOp::BitAnd
                | BinaryOp::Shl
                | BinaryOp::Shr
                | BinaryOp::Add
                | BinaryOp::Sub
                | BinaryOp::Mul
                | BinaryOp::Div
                | BinaryOp::Rem => {
                    let what = format!("an operand of `{}`", op.symbol());
                    let (Some(l), Some(r)) = (self.given(*lhs, &what)?, self.given(*rhs, &what)?)
                    else {
                        return Ok(V::Never);
                    };
                    let ctx = self.interval(e);
                    let (li, ri) = (self.interval(*lhs), self.interval(*rhs));
                    let at = (span, Performer::Expr(e));
                    self.binary(*op, (l, li), (r, ri), ctx, at)?
                }
            },
            ExprKind::Index { base, index } => {
                let b = self.expr(*base)?;
                // An array read from a place is its address; an index that changes the place
                // reads the array as it was, as a value is, so it is copied first.
                let b = self.kept(b, *base, &[*index])?;
                let i = self.expr(*index)?;
                // An index that never gives a value, such as `unreachable(...)`, ends the path.
                if i.never() {
                    return Ok(V::Never);
                }
                let Some(a) = b.mem_node("an indexed value")? else {
                    return Ok(V::Never);
                };
                let shape = self.shape(*base)?;
                let (len, elem) = shape.as_array("an indexed value")?;
                let at = self.element(a, len, elem, i, (span, self.id_of(*index, Role::Index)))?;
                self.load(at, elem)
            }
            ExprKind::Field { base, .. } if self.s.f.typing.gives_no_value(*base) => {
                return self.leaves_first(&[*base]);
            }
            ExprKind::Field { base, name } => match self.shape(*base)? {
                Shape::Array(len, _) => {
                    // The base is evaluated for what it does, and may leave.
                    if self.expr(*base)?.never() {
                        return Ok(V::Never);
                    }
                    let n = Num::new(false, u128::from(len));
                    V::Int(self.int(USIZE, n), USIZE)
                }
                // A struct's value is its address, so its field is read where it lies.
                Shape::Struct(s) => {
                    let Some(a) = self.expr(*base)?.mem_node("a struct whose field is read")?
                    else {
                        return Ok(V::Never);
                    };
                    let (_, f) = s.field(name).ok_or("a field the struct lacks")?;
                    let at = self.field_addr(a, f);
                    self.load(at, &f.shape)
                }
                Shape::Int(_) | Shape::Bool | Shape::Enum(_) | Shape::Unit => {
                    return Err("a field of a value that is neither an array nor a struct".into())
                }
            },
            // Each value is narrowed into its field's type and checked against its refinement,
            // in the order written, which is the declaration's, and stored where the layout
            // places its field.
            ExprKind::Construct { name, fields } => {
                let shape = self.shape(e)?;
                let s = shape.as_struct("a struct built of a type")?;
                let def = self
                    .m
                    .structs
                    .get(name)
                    .ok_or("a struct without a declaration")?;
                let slot = self.slot(&shape);
                for fi in fields {
                    let (k, fs) = s.field(&fi.name).ok_or("a field the struct lacks")?;
                    let decl = def.fields.get(k).ok_or("a field the struct lacks")?.decl;
                    let v = self.expr(fi.value)?;
                    let from = self.shape(fi.value)?;
                    let at = (tree.expr(fi.value).span, Some(Performer::Expr(fi.value)));
                    let v = self.land(v, &from, &fs.shape, Some((def.tree(), decl)), at)?;
                    if v.never() {
                        return Ok(V::Never);
                    }
                    let to = self.field_addr(slot, fs);
                    self.store_shaped(to, v, &fs.shape);
                }
                V::Mem(slot)
            }
            // A variant: its tag first, then each value of its payload narrowed into its field's
            // type and checked against its refinement, in the order written, which is the
            // declaration's, and stored where the layout places its field.
            ExprKind::Variant {
                enum_name,
                name,
                payload,
                ..
            } => {
                let shape = self.shape(e)?;
                let s = shape.as_enum("a variant of a type")?;
                let def = self
                    .m
                    .structs
                    .get_enum(enum_name)
                    .ok_or("an enum without a declaration")?;
                let (tag, vs) = s.variant(name).ok_or("a variant the enum lacks")?;
                let (_, vdef) = def.variant(name).ok_or("a variant the enum lacks")?;
                let slot = self.slot(&shape);
                let t = mir(s.tag);
                let n = self.int(t, Num::new(false, tag as u128));
                let at = self.tag_addr(slot, s);
                self.inst(Op::Store, Ty::Unit, &[at, n]);
                let fields = match payload {
                    Payload::Named(fields) => fields,
                    Payload::None => return Ok(V::Mem(slot)),
                    // A variant built by position is `E0226`.
                    Payload::Positional(_) => return Err("a variant built by position".into()),
                };
                for fi in fields {
                    let (k, fs) = vs.field(&fi.name).ok_or("a field the payload lacks")?;
                    let decl = vdef.fields.get(k).ok_or("a field the payload lacks")?.decl;
                    let v = self.expr(fi.value)?;
                    let from = self.shape(fi.value)?;
                    let at = (tree.expr(fi.value).span, Some(Performer::Expr(fi.value)));
                    let v = self.land(v, &from, &fs.shape, Some((def.tree(), decl)), at)?;
                    if v.never() {
                        return Ok(V::Never);
                    }
                    let to = self.field_addr(slot, fs);
                    self.store_shaped(to, v, &fs.shape);
                }
                V::Mem(slot)
            }
            ExprKind::Match { scrutinee, arms } => self.match_expr(e, *scrutinee, arms)?,
            ExprKind::Call { args, .. } => {
                let index =
                    self.s.f.resolution.calls[e.0 as usize].ok_or("a call never resolved")?;
                let callee = self.sig_of(index)?;
                let mut values = Vec::new();
                for (k, (a, (_, shape))) in args.iter().zip(&callee.params).enumerate() {
                    let aspan = (tree.expr(a.value).span, self.here(a.value));
                    values.push(if a.is_mut {
                        let (root, steps) = self.place_path(a.value)?;
                        if reaches_never(&steps) {
                            return Ok(V::Never);
                        }
                        let at = self.address(root, &steps, Role::Index)?;
                        Arg::Place(at, shape.clone(), self.place_type(root, &steps)?, aspan)
                    } else {
                        let v = self.expr(a.value)?;
                        if v.never() {
                            return Ok(V::Never);
                        }
                        // A value read from a place, which a later argument may change, is
                        // passed as it was when it was evaluated.
                        let later: Vec<ExprId> = args[k + 1..].iter().map(|a| a.value).collect();
                        let v = self.kept(v, a.value, &later)?;
                        Arg::Value(v, aspan, self.shape(a.value)?)
                    });
                }
                let sret = match callee.result.in_memory() {
                    true => Some(self.slot(&callee.result)),
                    false => None,
                };
                let recursive = index == self.s.index;
                self.call(index, values, (span, self.here(e)), sret, recursive)?
            }
            ExprKind::Array(items) => {
                let Some(shape) = self.literal_shape(e)? else {
                    return self.leaves_first(items);
                };
                let keep = self.keep(e);
                self.array_literal(items, &shape, keep, span)?
            }
            ExprKind::Repeat { value, .. } => {
                if self.s.f.typing.gives_no_value(e) {
                    return self.leaves_first(&[*value]);
                }
                let shape = self.shape(e)?;
                let keep = self.keep(e);
                self.repeat_literal(*value, &shape, keep, span)?
            }
            ExprKind::If {
                cond,
                then,
                otherwise,
            } => self.if_expr(e, *cond, *then, *otherwise)?,
            ExprKind::Error => return Err("an expression the parser could not read".into()),
        })
    }

    /// Evaluates `items`, the operands of a value that gives none, in order, until one leaves,
    /// as one of them does. It serves only a value with no step of its own between them: of an
    /// array literal, one of no type or one that keeps its integers exact
    /// ([`Lower::literal_shape`]). A step added to [`Lower::literal_element`] does not reach it.
    fn leaves_first(&mut self, items: &[ExprId]) -> Result<V, String> {
        for &x in items {
            if self.expr(x)?.never() {
                return Ok(V::Never);
            }
        }
        Err("a value that gives none gave one".into())
    }

    /// The value `v` of `e`, kept as it is now while `after` is evaluated: an array or struct
    /// read from a place is that place's memory, which `after` may change through a `mut`
    /// argument or an assignment, so it is then copied first. Any other value is its own.
    fn kept(&mut self, v: V, e: ExprId, after: &[ExprId]) -> Result<V, String> {
        let a = match v {
            V::Mem(a) => a,
            V::Int(..) | V::Bool(_) | V::Unit | V::Never => return Ok(v),
        };
        let mut roots = Vec::new();
        self.aliases(e, &mut roots);
        if roots.is_empty() || !after.iter().any(|&x| self.may_change_expr(x, &roots)) {
            return Ok(v);
        }
        let shape = self.shape(e)?;
        Ok(V::Mem(self.copy(a, &shape)))
    }

    /// The bindings whose memory the value of `e` may be: the root of a place, or of the places
    /// an `if` gives.
    fn aliases(&self, e: ExprId, out: &mut Vec<usize>) {
        let tree = self.tree();
        match &tree.expr(e).kind {
            ExprKind::Name(_) => {
                out.extend(self.s.f.resolution.names[e.0 as usize].map(|b| b.0 as usize))
            }
            ExprKind::Index { base, .. } | ExprKind::Field { base, .. } => self.aliases(*base, out),
            // An `if` gives a branch's value, which may be a place: of each branch that gives
            // one (`ends::branches`).
            ExprKind::If { .. } => {
                for x in self.branch_values(e) {
                    self.aliases(x, out);
                }
            }
            // A `match` gives an arm's value, which may be a place; a pattern's binding is a
            // place of its scrutinee, which every arm that binds keeps as it is.
            ExprKind::Match { scrutinee, .. } => {
                self.aliases(*scrutinee, out);
                for x in self.branch_values(e) {
                    self.aliases(x, out);
                }
            }
            // Every other value is a new one, in memory of its own or none.
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Binary { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::Error => {}
        }
    }

    /// Whether evaluating `e` may change a binding of `roots`: by a `mut` argument or an
    /// assignment, anywhere in it, whose place has one of them at its root.
    fn may_change_expr(&self, e: ExprId, roots: &[usize]) -> bool {
        let tree = self.tree();
        let sub = |x: ExprId| self.may_change_expr(x, roots);
        match &tree.expr(e).kind {
            ExprKind::Call { args, .. } => args.iter().any(|a| {
                (a.is_mut && self.root_of(a.value).is_some_and(|r| roots.contains(&r)))
                    || sub(a.value)
            }),
            ExprKind::Construct { fields, .. } => fields.iter().any(|f| sub(f.value)),
            ExprKind::Variant { payload, .. } => match payload {
                Payload::None => false,
                Payload::Named(fields) => fields.iter().any(|f| sub(f.value)),
                // A payload given by position is `E0226`, never lowered; read as one given by
                // name, its values.
                Payload::Positional(args) => args.iter().any(|a| sub(a.value)),
            },
            ExprKind::Match { scrutinee, arms } => {
                sub(*scrutinee)
                    || arms.iter().any(|a| match a.body {
                        ArmBody::Expr(x) => sub(x),
                        ArmBody::Block(b) => self.may_change_block(b, roots),
                    })
            }
            ExprKind::Unary { operand, .. } => sub(*operand),
            ExprKind::Binary { lhs, rhs, .. } => sub(*lhs) || sub(*rhs),
            ExprKind::Index { base, index } => sub(*base) || sub(*index),
            ExprKind::Field { base, .. } => sub(*base),
            ExprKind::Array(items) => items.iter().any(|&i| sub(i)),
            ExprKind::Repeat { value, .. } => sub(*value),
            ExprKind::If {
                cond,
                then,
                otherwise,
            } => {
                sub(*cond)
                    || self.may_change_block(*then, roots)
                    || match otherwise {
                        Some(Else::Block(b)) => self.may_change_block(*b, roots),
                        Some(Else::If(i)) => sub(*i),
                        None => false,
                    }
            }
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Error => false,
        }
    }

    fn may_change_block(&self, b: AstBlock, roots: &[usize]) -> bool {
        let tree = self.tree();
        let sub = |x: ExprId| self.may_change_expr(x, roots);
        tree.block(b)
            .stmts
            .iter()
            .any(|&s| match &tree.stmt(s).kind {
                StmtKind::Assign { place, value, .. } => {
                    self.root_of(*place).is_some_and(|r| roots.contains(&r))
                        || sub(*place)
                        || sub(*value)
                }
                StmtKind::Binding { init: x, .. }
                | StmtKind::Discard(x)
                | StmtKind::Expr(x)
                | StmtKind::Return(Some(x)) => sub(*x),
                StmtKind::While {
                    cond,
                    invariants,
                    decreases,
                    body,
                } => {
                    sub(*cond)
                        || invariants.iter().chain(decreases).any(|&x| sub(x))
                        || self.may_change_block(*body, roots)
                }
                StmtKind::Guard { cond, otherwise } => {
                    sub(*cond) || self.may_change_block(*otherwise, roots)
                }
                StmtKind::Return(None) | StmtKind::Break | StmtKind::Continue => false,
            })
    }

    /// The binding at the root of a place, none for a value that is not one.
    fn root_of(&self, e: ExprId) -> Option<usize> {
        match &self.tree().expr(e).kind {
            ExprKind::Index { base, .. } | ExprKind::Field { base, .. } => self.root_of(*base),
            ExprKind::Name(_) => self.s.f.resolution.names[e.0 as usize].map(|b| b.0 as usize),
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Binary { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => None,
        }
    }

    /// The type the literals of `e`, an expression of literals alone, take from the checker's
    /// table: the type a bit operation, a shift or `~` over them works in (`core-calculus.md`,
    /// item 5). None beside integers no standard type holds, where they take none and their
    /// value is exact.
    fn taken(&self, e: ExprId) -> Option<SemaIntTy> {
        let all = &self.s.f.typing.literals;
        let t = all.get(e.0 as usize).copied().flatten()?;
        match t.from {
            mente_sema::literals::From::Operands | mente_sema::literals::From::Alone => Some(t.ty),
            mente_sema::literals::From::Unheld => None,
        }
    }

    /// The operand `e` of an operator on integers, lowered: none where control leaves in it, and
    /// then the operator gives no value either.
    fn given(&mut self, e: ExprId, what: &str) -> Result<Option<Given>, String> {
        Given::of(self.expr(e)?, e, what)
    }

    /// The type an operation of `what` works in, over the operands that give it: the first's
    /// that has one, or else what their literals take; one that has none is `E0212`, and no type
    /// is chosen for it.
    fn worked_in(&self, operands: &[Given], what: &str) -> Result<SemaIntTy, String> {
        let typed = operands.iter().find_map(|o| self.int_of(o.expr()));
        typed
            .or_else(|| operands.iter().find_map(|o| self.taken(o.expr())))
            .ok_or_else(|| format!("{} of integers no standard type holds together", what))
    }

    /// The operation `by` as it is checked at its operator, if it is, as Tier 1 reads it
    /// (`mente_sema::checked::at_operator`).
    fn at_operator(&self, by: Performer) -> Result<Option<AtOperator>, String> {
        match checked::at_operator(self.tree(), &self.s.f.typing, by) {
            Check::At(at) => Ok(Some(at)),
            Check::Not => Ok(None),
            Check::Refused(_) => Err(
                "an operation over an `i128` and a `u128` operand, which `E0222` refuses".into(),
            ),
        }
    }

    /// The integer type of an expression, as the interpreter's operations take it.
    fn int_of(&self, e: ExprId) -> Option<SemaIntTy> {
        self.s.f.typing.exprs[e.0 as usize].operand_type()
    }

    fn logic(&mut self, op: BinaryOp, lhs: ExprId, rhs: ExprId) -> Result<V, String> {
        let Some(l) = self.expr(lhs)?.bool_node("an operand of `and` or `or`")? else {
            return Ok(V::Never);
        };
        let right = self.block(&[]);
        let join = self.block(&[Ty::Bool]);
        // `and` stops at false, `or` at true, with that value.
        let (then, otherwise) = if op == BinaryOp::And {
            ((right, vec![]), (join, vec![l]))
        } else {
            ((join, vec![l]), (right, vec![]))
        };
        self.end(Term::Branch {
            cond: l,
            then,
            otherwise,
        });
        self.switch(right);
        if let Some(r) = self.expr(rhs)?.bool_node("an operand of `and` or `or`")? {
            self.jump(join, vec![r]);
        }
        self.switch(join);
        Ok(V::Bool(self.b.params(join)[0]))
    }

    fn if_expr(
        &mut self,
        e: ExprId,
        cond: ExprId,
        then: AstBlock,
        otherwise: Option<Else>,
    ) -> Result<V, String> {
        let Some(c) = self.expr(cond)?.bool_node("a condition")? else {
            return Ok(V::Never);
        };
        // The branches meet in the `if`'s shape: an integer in the machine type of its static
        // range, an array in the shape that holds every branch's (`shape`).
        let shape = self.shape(e)?;
        let values: Vec<Option<ExprId>> = ends::branches(self.tree(), e)
            .iter()
            .map(|b| b.value())
            .collect();
        let value = |k: usize| values.get(k).copied().flatten();
        let join_ty = self.join_ty(&shape);
        let yes = self.block(&[]);
        let no = self.block(&[]);
        let join = self.block(join_ty.as_slice());
        self.end(Term::Branch {
            cond: c,
            then: (yes, vec![]),
            otherwise: (no, vec![]),
        });
        self.switch(yes);
        let v = self.body(then)?;
        let hull = self.interval(e);
        let v = self.joining(v, value(0), &shape, hull)?;
        let mut reached = self.meet(v, join, join_ty, hull)?.0;
        self.switch(no);
        let v = match otherwise {
            Some(Else::Block(b)) => self.body(b)?,
            Some(Else::If(i)) => self.expr(i)?,
            None => V::Unit,
        };
        let v = self.joining(v, value(1), &shape, hull)?;
        reached |= self.meet(v, join, join_ty, hull)?.0;
        self.switch(join);
        // Nothing reaches the end of an `if` whose every branch leaves where it runs: one of
        // no type, and one of a type whose branches leave in an operand, as `not todo("r")`
        // does (`core-calculus.md`, item 6).
        if !reached {
            return Ok(V::Never);
        }
        self.joined(join, join_ty)
    }

    /// A `match` as branches (`core-calculus.md`, item 14): its scrutinee is evaluated once,
    /// then each arm's pattern is tested in order, an enum's by its tag, and the first that
    /// matches runs. The last arm is not tested, since the `match` is exhaustive. A pattern's
    /// bindings are its payload's fields where they lie, which the arm only reads.
    fn match_expr(&mut self, e: ExprId, scrutinee: ExprId, arms: &[Arm]) -> Result<V, String> {
        let s = self.expr(scrutinee)?;
        let read = self.shape(scrutinee)?;
        // The checker freezes a scrutinee that is a place in every arm that binds a part of
        // it. One that is no place, such as an `if` that gives one of two places, a field or
        // an element of one, is a value: an arm that changes the place it was read from must
        // not reach the arm's bindings, so it is copied first when an arm may.
        let s = match s {
            V::Mem(a) if !self.is_place(scrutinee) => {
                let mut roots = Vec::new();
                self.aliases(scrutinee, &mut roots);
                let changed = arms.iter().any(|arm| match arm.body {
                    ArmBody::Expr(x) => self.may_change_expr(x, &roots),
                    ArmBody::Block(b) => self.may_change_block(b, &roots),
                });
                if !roots.is_empty() && changed {
                    V::Mem(self.copy(a, &read))
                } else {
                    s
                }
            }
            // An integer scrutinee is narrowed into its type, which the arms cover, unless
            // Tier 1 proves it fits ([`match-scrutinee-narrowing`]); literals alone are an
            // `i64`. So no value the arms leave out reaches the last arm, which has no test.
            V::Int(x, t) => {
                let to = match self.int_of(scrutinee) {
                    Some(to) => to,
                    None => SemaIntTy::named("i64").ok_or("no `i64`")?,
                };
                let at = self.tree().expr(scrutinee).span;
                let id = self.id_of(scrutinee, Role::Lands);
                V::Int(self.narrow_int(x, t, to, at, id)?, mir(to))
            }
            s @ (V::Bool(_) | V::Mem(_) | V::Unit | V::Never) => s,
        };
        // What the patterns test: an enum's tag, a `bool`, or an integer.
        let tested = match (s, &read) {
            (V::Never, _) => return Ok(V::Never),
            (V::Mem(a), Shape::Enum(es)) => {
                let t = mir(es.tag);
                let at = self.tag_addr(a, es);
                V::Int(self.inst(Op::Load, Ty::Int(t), &[at]), t)
            }
            (v, _) => v,
        };
        let shape = self.shape(e)?;
        let values: Vec<Option<ExprId>> = ends::branches(self.tree(), e)
            .iter()
            .map(|b| b.value())
            .collect();
        let join_ty = self.join_ty(&shape);
        let join = self.block(join_ty.as_slice());
        let mut reached = false;
        for (k, arm) in arms.iter().enumerate() {
            let last = k + 1 == arms.len();
            let test = match (&arm.pattern.kind, tested) {
                // `_` is the last arm, since an arm after it is `E0230`.
                (_, _) if last => None,
                (PatternKind::Bool(b), V::Bool(c)) => Some(if *b {
                    c
                } else {
                    self.inst(Op::Not, Ty::Bool, &[c])
                }),
                (
                    PatternKind::Int {
                        negative, value, ..
                    },
                    V::Int(x, t),
                ) => {
                    let n = Num::new(*negative, *value);
                    let lt = machine(n, n).ok_or("a pattern beyond 128 bits")?;
                    let lit = self.int(lt, n);
                    Some(self.compare(CmpOp::Eq, (x, t), (lit, lt))?)
                }
                (PatternKind::Variant { name, .. }, V::Int(tag, t)) => {
                    let es = read.as_enum("a variant pattern on a value")?;
                    let (k, _) = es.variant(name).ok_or("a variant the enum lacks")?;
                    let n = self.int(t, Num::new(false, k as u128));
                    Some(self.inst(Op::Cmp(CmpOp::Eq), Ty::Bool, &[tag, n]))
                }
                _ => return Err("a pattern of another kind than its scrutinee".into()),
            };
            let next = match test {
                Some(c) => {
                    let run = self.block(&[]);
                    let next = self.block(&[]);
                    self.end(Term::Branch {
                        cond: c,
                        then: (run, vec![]),
                        otherwise: (next, vec![]),
                    });
                    self.switch(run);
                    Some(next)
                }
                None => None,
            };
            // The bindings read the payload where it lies in the scrutinee's memory.
            if let (PatternKind::Variant { name, bindings, .. }, V::Mem(a), Shape::Enum(es)) =
                (&arm.pattern.kind, s, &read)
            {
                let (_, vs) = es.variant(name).ok_or("a variant the enum lacks")?;
                for (i, b) in bindings.iter().flatten().enumerate() {
                    let Some(id) = self.s.f.resolution.patterns.get(&(e, k, i)) else {
                        continue;
                    };
                    let f = match &b.field {
                        Some((n, _)) => vs.field(n).map(|(_, f)| f),
                        None => vs.fields.get(i),
                    }
                    .ok_or("a binding of a field the payload lacks")?;
                    let at = self.field_addr(a, f);
                    self.s.locals[id.0 as usize] = Some(Local::Place(at, f.shape.clone()));
                }
            }
            let v = match arm.body {
                ArmBody::Expr(x) => self.expr(x)?,
                ArmBody::Block(b) => self.body(b)?,
            };
            let hull = self.interval(e);
            let v = self.joining(v, values.get(k).copied().flatten(), &shape, hull)?;
            reached |= self.meet(v, join, join_ty, hull)?.0;
            match next {
                Some(next) => self.switch(next),
                None => break,
            }
        }
        self.switch(join);
        // Nothing reaches the end of a `match` whose every arm leaves where it runs, as of an
        // `if`.
        if !reached {
            return Ok(V::Never);
        }
        self.joined(join, join_ty)
    }

    /// Whether `e` is a place: a name, followed by fields and indexes.
    fn is_place(&self, e: ExprId) -> bool {
        match &self.tree().expr(e).kind {
            ExprKind::Name(_) => true,
            ExprKind::Field { base, .. } | ExprKind::Index { base, .. } => self.is_place(*base),
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Binary { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::If { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::Error => false,
        }
    }

    /// The value an `if` or a `match` gives at `join`, the block its branches meet in: its
    /// parameter, of the type they meet in, or `()` when they give none.
    fn joined(&mut self, join: BlockId, ty: Option<Ty>) -> Result<V, String> {
        let Some(ty) = ty else {
            return Ok(V::Unit);
        };
        let p = || {
            self.b
                .params(join)
                .first()
                .copied()
                .ok_or("a value without its parameter where its branches meet")
        };
        Ok(match ty {
            Ty::Int(t) => V::Int(p()?, t),
            Ty::Bool => V::Bool(p()?),
            Ty::Addr(_) => V::Mem(p()?),
            Ty::Unit | Ty::Effect => V::Unit,
        })
    }

    /// The type of the parameter where the branches of an `if` or a `match` of `shape` meet,
    /// none for `()`.
    fn join_ty(&mut self, shape: &Shape) -> Option<Ty> {
        match shape {
            Shape::Unit => None,
            Shape::Int(_) | Shape::Bool | Shape::Array(..) | Shape::Struct(_) | Shape::Enum(_) => {
                Some(self.ty(shape))
            }
        }
    }

    /// Jumps from a branch of an `if` or a `match` to `join` with its value, an integer in the
    /// machine type of `hull`, the join's static range, which holds every branch's.
    fn meet(
        &mut self,
        v: V,
        join: BlockId,
        ty: Option<Ty>,
        hull: Option<Interval>,
    ) -> Result<Reached, String> {
        let args = match (v, ty) {
            (V::Never, _) => return Ok(Reached(false)),
            (V::Int(n, t), Some(Ty::Int(to))) => vec![self.cast(n, t, to, Support::Hull(hull))?],
            (V::Bool(n) | V::Mem(n), Some(_)) => vec![n],
            _ => vec![],
        };
        self.jump(join, args);
        Ok(Reached(true))
    }

    /// The negation `e` of `operand`. Checked at its operator, it is the checked `0 - operand`,
    /// whose operand keeps its exact value (`checked_operation`); otherwise it is computed
    /// exactly, in the machine type of its static range.
    fn negate(&mut self, e: ExprId, operand: ExprId, span: Span) -> Result<V, String> {
        let at = self.at_operator(Performer::Expr(e))?;
        // A literal's negation that fits the type it is checked against, or that is not checked,
        // is a constant: `-170141183460469231731687303715884105728` is `i128`'s smallest value,
        // though its literal lies outside `i128` (`core-calculus.md` item 5). Tier 1 reads the
        // same value (`checked::negated_literal`).
        if let Some(n) = checked::negated_literal(self.tree(), operand) {
            if at.is_none_or(|at| n.fits(at.against)) {
                let n = Num::new(n.negative, n.magnitude);
                let m = machine(n, n).ok_or("a literal beyond 128 bits")?;
                return Ok(V::Int(self.int(m, n), m));
            }
        }
        let Some(x) = self.given(operand, "an operand of `-`")? else {
            return Ok(V::Never);
        };
        let (x, t) = x.int();
        self.at(span);
        if let Some(at) = at {
            let m = mir(at.against);
            let zero = self.int(m, Num::ZERO);
            return self.checked_operation(at, ArithOp::Sub, [(zero, m), (x, t)], span);
        }
        let m = self.op_type(&[self.interval(operand), self.interval(e)])?;
        let x = self.cast(x, t, m, Support::Hull(self.interval(operand)))?;
        Ok(V::Int(self.inst(Op::Neg, Ty::Int(m), &[x]), m))
    }

    /// The operation `at` of `arith` over `a` and `b`, checked at its operator
    /// (`core-calculus.md`, item 4): each operand keeps its exact value, cast into the type the
    /// result is checked against only where that type holds the operand's own, and only the
    /// result is checked, unless Tier 1 proves it fits; always where an operand keeps a type of
    /// its own, an `i32` beside a `u128`, since the operation then computes its exact result
    /// first. A negation is the checked `0 - e`, whose zero is of the type checked against.
    fn checked_operation(
        &mut self,
        at: AtOperator,
        arith: ArithOp,
        [(a, ta), (b, tb)]: [(NodeId, IntTy); 2],
        span: Span,
    ) -> Result<V, String> {
        let m = mir(at.against);
        let keeps = |t: IntTy| !(m.holds(t.min()) && m.holds(t.max()));
        let mixed = keeps(ta) || keeps(tb);
        let x = match keeps(ta) {
            true => a,
            false => self.cast(a, ta, m, Support::Common)?,
        };
        let (y, ty) = match keeps(tb) {
            true => (b, tb),
            false => (self.cast(b, tb, m, Support::Common)?, m),
        };
        let y = self.divisor(arith, (y, ty), self.id(at.site.by, Role::Divisor), span);
        let result = self.id(at.site.by, Role::Result);
        let trap = (mixed || !self.proven(ObligationKind::Range, result)).then(|| {
            let after = format!(" does not fit in `{}`", at.against.name);
            let check = result.map(CheckId::encode);
            self.b.check_site("narrowing", &["", &after], check)
        });
        Ok(V::Int(
            self.inst(Op::Arith { op: arith, trap }, Ty::Int(m), &[x, y]),
            m,
        ))
    }

    /// The right operand `y` of `arith`: a division's divisor, as a guard lets it through or
    /// as Tier 1 proved its check `id`, that it is not zero; any other's, as it is.
    fn divisor(
        &mut self,
        arith: ArithOp,
        (y, ty): (NodeId, IntTy),
        id: Option<CheckId>,
        span: Span,
    ) -> NodeId {
        match arith {
            ArithOp::Div | ArithOp::Rem => {}
            ArithOp::Add | ArithOp::Sub | ArithOp::Mul => return y,
        }
        if self.proven(ObligationKind::Divisor, id) {
            return self.assume(y, ty, Fact::NonZero);
        }
        let zero = self.int(ty, Num::ZERO);
        let ok = self.inst(Op::Cmp(CmpOp::Ne), Ty::Bool, &[y, zero]);
        self.guard(
            ok,
            ("division-by-zero", &["division by zero"]),
            &[],
            (y, ty),
            Fact::NonZero,
            (span, id),
        )
    }

    /// The machine type of an exact operation: the narrowest that holds its operands' and its
    /// result's ranges.
    fn op_type(&self, ranges: &[Option<Interval>]) -> Result<IntTy, String> {
        let mut lo: Option<Num> = None;
        let mut hi: Option<Num> = None;
        for r in ranges {
            // A module that checks gives every operand and value of an exact operation a static
            // range (`mente_sema::wide`): computing in a type that need not hold it would give a
            // wrong value with no check.
            let Some(r) = r else {
                return Err("an exact operation with no static range".into());
            };
            let (l, h) = (Num::new(r.lo.0, r.lo.1), Num::new(r.hi.0, r.hi.1));
            lo = Some(lo.map_or(l, |x| x.min(l)));
            hi = Some(hi.map_or(h, |x| x.max(h)));
        }
        match (lo, hi) {
            (Some(lo), Some(hi)) => {
                machine(lo, hi).ok_or_else(|| "an operation beyond 128 bits".into())
            }
            _ => Err("an exact operation of no operand".into()),
        }
    }

    /// An arithmetic, bit or shift operation on two operands, each given with its range; `ctx` is
    /// the operation's own static type and range.
    fn binary(
        &mut self,
        op: BinaryOp,
        (l, li): (Given, Option<Interval>),
        (r, ri): (Given, Option<Interval>),
        ctx: Option<Interval>,
        (span, by): (Span, Performer),
    ) -> Result<V, String> {
        let ((a, ta), (b, tb)) = (l.int(), r.int());
        let (le, re) = (l.expr(), r.expr());
        let tree = self.tree();
        self.at(span);
        match op {
            BinaryOp::Shl | BinaryOp::Shr => {
                let t = self.worked_in(&[l], "a shift")?;
                let w = mir(t);
                // The amount lies within the type's width: the shift takes the amount a guard
                // lets through, or one Tier 1 proved does.
                let last = Num::new(false, u128::from(t.shift_amounts()) - 1);
                let within = Fact::Within(Num::ZERO, last.min(tb.max()));
                let amount = self.id(by, Role::Shift);
                let b = if self.proven(ObligationKind::Shift, amount) {
                    self.assume(b, tb, within)
                } else {
                    let zero = self.int(tb, Num::ZERO);
                    let ge = self.inst(Op::Cmp(CmpOp::Ge), Ty::Bool, &[b, zero]);
                    let width = Num::new(false, u128::from(t.shift_amounts()));
                    let below = if tb.holds(width) {
                        let n = self.int(tb, width);
                        self.inst(Op::Cmp(CmpOp::Lt), Ty::Bool, &[b, n])
                    } else {
                        self.bool(true)
                    };
                    let ok = self.inst(Op::Bits(BitOp::And), Ty::Bool, &[ge, below]);
                    let after = format!(" is outside 0 ..= {}", t.shift_amounts() - 1);
                    self.guard(
                        ok,
                        ("shift-amount", &["shift amount ", &after]),
                        &[b],
                        (b, tb),
                        within,
                        (span, amount),
                    )
                };
                let k = self.cast(b, tb, USIZE, Support::Fact)?;
                let result = self.id(by, Role::Result);
                if op == BinaryOp::Shl {
                    let after = format!(" does not fit in `{}`", t.name);
                    let check = result.map(CheckId::encode);
                    let site = self.b.check_site("narrowing", &["", &after], check);
                    Ok(V::Int(
                        self.inst(Op::Shl { trap: site }, Ty::Int(w), &[a, k]),
                        w,
                    ))
                } else {
                    let s = self.inst(Op::Shr, Ty::Int(ta), &[a, k]);
                    Ok(V::Int(self.narrow_int(s, ta, t, span, result)?, w))
                }
            }
            BinaryOp::BitAnd | BinaryOp::BitOr | BinaryOp::BitXor => {
                let t = self.worked_in(&[l, r], "a bit operation")?;
                let (ls, rs) = (tree.expr(le).span, tree.expr(re).span);
                let x = self.narrow_int(a, ta, t, ls, self.id_of(le, Role::Lands))?;
                let y = self.narrow_int(b, tb, t, rs, self.id_of(re, Role::Lands))?;
                let bit = match op {
                    BinaryOp::BitAnd => BitOp::And,
                    BinaryOp::BitOr => BitOp::Or,
                    BinaryOp::BitXor => BitOp::Xor,
                    // The arm holds bit operations only.
                    BinaryOp::Or
                    | BinaryOp::And
                    | BinaryOp::Eq
                    | BinaryOp::Ne
                    | BinaryOp::Lt
                    | BinaryOp::Le
                    | BinaryOp::Gt
                    | BinaryOp::Ge
                    | BinaryOp::Shl
                    | BinaryOp::Shr
                    | BinaryOp::Add
                    | BinaryOp::Sub
                    | BinaryOp::Mul
                    | BinaryOp::Div
                    | BinaryOp::Rem => return Err(format!("a bit operation {:?}", op)),
                };
                self.at(span);
                Ok(V::Int(
                    self.inst(Op::Bits(bit), Ty::Int(mir(t)), &[x, y]),
                    mir(t),
                ))
            }
            BinaryOp::Or
            | BinaryOp::And
            | BinaryOp::Eq
            | BinaryOp::Ne
            | BinaryOp::Lt
            | BinaryOp::Le
            | BinaryOp::Gt
            | BinaryOp::Ge
            | BinaryOp::Add
            | BinaryOp::Sub
            | BinaryOp::Mul
            | BinaryOp::Div
            | BinaryOp::Rem => {
                let arith = match op {
                    BinaryOp::Add => ArithOp::Add,
                    BinaryOp::Sub => ArithOp::Sub,
                    BinaryOp::Mul => ArithOp::Mul,
                    BinaryOp::Div => ArithOp::Div,
                    BinaryOp::Rem => ArithOp::Rem,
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
                    | BinaryOp::Shr => return Err(format!("an operation {:?} on integers", op)),
                };
                if let Some(at) = self.at_operator(by)? {
                    return self.checked_operation(at, arith, [(a, ta), (b, tb)], span);
                }
                // Computed exactly, in the machine type that holds its operands' and its
                // result's static ranges, so no operand or result is checked.
                let m = self.op_type(&[li, ri, ctx])?;
                let x = self.cast(a, ta, m, Support::Hull(li))?;
                let y = self.cast(b, tb, m, Support::Hull(ri))?;
                let y = self.divisor(arith, (y, m), self.id(by, Role::Divisor), span);
                Ok(V::Int(
                    self.inst(
                        Op::Arith {
                            op: arith,
                            trap: None,
                        },
                        Ty::Int(m),
                        &[x, y],
                    ),
                    m,
                ))
            }
        }
    }

    // -- calls -----------------------------------------------------------------------------

    /// Calls function `index` with `args`, as the reference interpreter does: the call counted
    /// against the stack budget first, where its arguments are evaluated and none is narrowed yet
    /// (`core-calculus.md`, item 25); then each argument narrowed into its parameter's type at its
    /// own span, the parameters' refinements checked, then the callee's `requires` and its
    /// `decreases` measure, at `at`; for a `recursive` call, the measure must be smaller than
    /// this function's. After the call, a `mut` place is checked against its declared refinement.
    fn call(
        &mut self,
        index: usize,
        args: Vec<Arg<'a>>,
        (at, call): (Span, Option<ExprId>),
        sret: Option<NodeId>,
        recursive: bool,
    ) -> Result<V, String> {
        let sig = self.sig_of(index)?;
        // The call is counted here, on its arguments as evaluated, and its frame is in use while
        // its checks run and until it returns; a call those checks make is counted and returned
        // within (`Op::Enter`). An argument that gives no value leaves before the call.
        let mut given = Vec::new();
        for arg in &args {
            given.push(match arg {
                Arg::Value(V::Int(n, _) | V::Bool(n) | V::Mem(n), _, _)
                | Arg::Place(n, _, _, _) => *n,
                Arg::Value(V::Never, _, _) => return Ok(V::Never),
                Arg::Value(V::Unit, _, _) => return Err("an argument without a value".into()),
            });
        }
        self.at(at);
        let deep = self.b.trap_site(RAN_OUT[0], &[RAN_OUT[1]]);
        // The count takes the call's arguments as the call does, the slot of a result kept in
        // memory first, and the builder gives it the latest effect last (`cfg::Chain`).
        let mut counted: Vec<NodeId> = sret.into_iter().collect();
        counted.extend(&given);
        self.b.inst(
            Op::Enter {
                callee: sig.func,
                trap: Some(deep),
            },
            Ty::Unit,
            &counted,
        );
        let values = match self.call_checks(index, &args, (at, call), recursive)? {
            Some(values) => values,
            None => return Ok(V::Never),
        };
        let mut mir_args: Vec<NodeId> = sret.into_iter().collect();
        mir_args.extend(values);
        let (_, result_ty) = mir_params(sig, &mut self.mems);
        self.at(at);
        let r = self
            .b
            .inst(Op::Call(sig.func), result_ty.unwrap_or(Ty::Unit), &mir_args);
        // A `mut` place takes back what the callee left, which enters its refinement. A struct's
        // fields hold theirs in any value the callee leaves, so they are not checked again.
        let entry = std::mem::replace(&mut self.entry, false);
        for arg in &args {
            if let Arg::Place(a, shape, Some(d), (_, by)) = arg {
                let v = self.load(*a, shape);
                let back = self.refined(v, shape, *d, at, self.own(*by, Role::Back));
                if back.is_err() {
                    self.entry = entry;
                }
                back?;
            }
        }
        self.entry = entry;
        Ok(match (&sig.result, sret) {
            (Shape::Int(t), _) => V::Int(r, mir(*t)),
            (Shape::Bool, _) => V::Bool(r),
            // Only a result kept in memory has a slot.
            (_, Some(slot)) => V::Mem(slot),
            (Shape::Unit, None) => V::Unit,
            (Shape::Array(..) | Shape::Struct(_) | Shape::Enum(_), None) => {
                return Err("a result in memory without its slot".into())
            }
        })
    }

    /// The checks of a call of function `index` at `at` that its count stands before: each
    /// argument narrowed into its parameter's type, at its own span, then the callee's checks in
    /// its scope; the arguments the call takes, or none where an argument gives no value.
    fn call_checks(
        &mut self,
        index: usize,
        args: &[Arg<'a>],
        (at, call): (Span, Option<ExprId>),
        recursive: bool,
    ) -> Result<Option<Vec<NodeId>>, String> {
        let sig = self.sig_of(index)?;
        let mut callee = Scope::new(self.m, index)?;
        // Each argument narrowed into its parameter's type, at its own span.
        let mut values = Vec::new();
        for (i, arg) in args.iter().enumerate() {
            let shape = &sig.params[i].1;
            values.push(match arg {
                Arg::Value(v, (span, by), from) => {
                    let v = self.narrow(*v, from, shape, *span, self.own(*by, Role::Lands))?;
                    if v.never() {
                        return Ok(None);
                    }
                    callee.locals[i] = Some(match v {
                        V::Mem(a) => Local::Place(a, shape.clone()),
                        v @ (V::Int(..) | V::Bool(_) | V::Unit | V::Never) => Local::Value(v),
                    });
                    match v {
                        V::Int(n, _) | V::Bool(n) | V::Mem(n) => n,
                        V::Unit | V::Never => return Err("an argument without a value".into()),
                    }
                }
                Arg::Place(a, shape, _, _) => {
                    callee.locals[i] = Some(Local::Place(*a, shape.clone()));
                    *a
                }
            });
        }
        // Then each parameter's refinement, in the callee's scope, since a bound may name
        // another parameter.
        let caller = self.measure.clone();
        let saved = std::mem::replace(&mut self.s, callee);
        let was = std::mem::replace(&mut self.in_callee, true);
        let outcome = self.callee_checks(args, (at, call), recursive, caller);
        self.in_callee = was;
        self.s = saved;
        outcome?;
        Ok(Some(values))
    }

    /// The checks a call makes in the callee's scope: the parameters' refinements, `requires`
    /// and the `decreases` measure, against `caller`'s for a recursive call.
    fn callee_checks(
        &mut self,
        args: &[Arg<'a>],
        (at, call): (Span, Option<ExprId>),
        recursive: bool,
        caller: Option<Vec<V>>,
    ) -> Result<(), String> {
        let tree = self.tree();
        for (i, (p, arg)) in self.s.f.syntax.params.clone().iter().zip(args).enumerate() {
            let (Arg::Value(_, (span, by), _) | Arg::Place(_, _, _, (span, by))) = arg;
            let (span, by) = (*span, *by);
            if let Some(local) = self.s.locals[i].clone() {
                let shape = Shape::of(&SemaTy::of(tree, p.ty), self.shapes)?;
                let v = match local {
                    Local::Value(v) => v,
                    Local::Place(a, s) => self.load(a, &s),
                };
                self.refined(v, &shape, (tree, p.ty), span, self.own(by, Role::Refines))?;
            }
        }
        for (n, c) in self.clauses_of(ContractKind::Requires) {
            let text = format!("`requires {}` is false at this call", tree.render_expr(c));
            let id = self.own(call, Role::Requires(n));
            self.clause(c, ("requires", ObligationKind::Requires), &text, (at, id))?;
        }
        let clauses = self.clauses(ContractKind::Decreases);
        if let Some(&first) = clauses.first() {
            let now = self.measure(&clauses, &|l, role| l.own(call, role))?;
            let smaller = self.own(call, Role::Smaller);
            let proven = self.proven(ObligationKind::Decreases, smaller);
            if let (true, Some(before), false) = (recursive, caller, proven) {
                let lt = self.lex_less(&now, &before)?;
                let text = format!(
                    "`decreases {}` is negative or did not decrease",
                    tree.render_expr(first)
                );
                self.check(lt, ("decreases", &[&text]), &[], (at, smaller));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mente_sema::types::Int as SemaInt;

    const U16: SemaIntTy = mente_sema::types::INT_TYPES[2];

    /// Every machine type the lowering takes from a static range refuses a value that has none,
    /// never giving it a width of its own: an array join, an exact literal, a scalar join and an
    /// exact operation, each lowered with its range taken away, and an integer of no one type
    /// outside a value that keeps it exact. A module that checks gives each one a range, a
    /// branch of no type counted with none (`mente_sema::wide`); a branch of no type that dropped
    /// the hull once met a `u64` above `i64` in the `i64` the lowering fell back to, and 300 in
    /// a `u8`, and native code gave wrong values (the final review of pull request 189).
    #[test]
    fn test_a_width_taken_from_a_static_range_is_refused_without_one() {
        let source = "module m\n\
                      pub fn arrays(c: bool, x: i8, y: u64) -> [1]i128 = if c { [x] } else { [y] }\n\
                      pub fn literal(x: i8, y: u128[0..=1000]) -> [2]i128 = [x, y]\n\
                      pub fn scalar(c: bool, x: u8) -> u16 = if c { x } else { 300 }\n\
                      pub fn exact(x: u8, y: u8) -> u16 = x + y\n";
        let m = mente_sema::check_program_without_proofs(source).unwrap();
        assert!(lower(&m).is_ok());
        let shapes = Shapes::of(&m.structs).unwrap();
        let sigs = signatures(&m, &shapes).unwrap();
        // The lowering of function `index`, and the expression of it whose text is `text`.
        let lowering = |index: usize, text: &str| {
            let l = Lower::new(&m, &sigs, &shapes, Mems::default(), index, false).unwrap();
            let at = l
                .tree()
                .exprs
                .iter()
                .position(|e| source.get(e.span.start..e.span.end) == Some(text))
                .unwrap();
            assert!(l.s.iv[at].is_some(), "{text} has a range");
            (l, at)
        };
        // Its shape, with its range taken away.
        let without = |index: usize, text: &str| {
            let (mut l, at) = lowering(index, text);
            l.s.iv[at] = None;
            l.shape(ExprId(at as u32)).map(|_| ())
        };
        let refused = without(0, "if c { [x] } else { [y] }").unwrap_err();
        assert!(
            refused.contains("meet at bytes") && refused.contains("no static range"),
            "{refused}"
        );
        let refused = without(1, "[x, y]").unwrap_err();
        assert!(refused.contains("no static range"), "{refused}");
        let refused = without(2, "if c { x } else { 300 }").unwrap_err();
        assert!(refused.contains("no static range"), "{refused}");
        // An exact operation's machine type, from its operands' ranges and its own, one taken
        // away; and from none, which no operation has.
        let (l, at) = lowering(3, "x + y");
        let own = l.s.iv[at];
        assert_eq!(l.op_type(&[own, own]), Ok(IntTy::new(64, true)));
        let refused = l.op_type(&[own, None]).unwrap_err();
        assert!(
            refused.contains("an exact operation with no static range"),
            "{refused}"
        );
        let refused = l.op_type(&[]).unwrap_err();
        assert!(refused.contains("of no operand"), "{refused}");
        let mixed = SemaTy::Int(SemaInt::mixed(None));
        let refused = Shape::of(&mixed, &shapes).unwrap_err();
        assert!(refused.contains("no one type"), "{refused}");
        let literal = Shape::of(&SemaTy::Int(SemaInt::LITERAL), &shapes);
        assert_eq!(literal, Ok(Shape::Int(mente_sema::types::I64)));
    }

    /// A cast into a type that does not hold the value's takes only a value its support holds
    /// fits (`Support`): a guard's or an assumption's fact, or a static range within the target,
    /// which it assumes. The checker's types alone are no support: a checked negation's operand
    /// of machine type `u128` was once cast into the `i128` it is checked against, under an
    /// assumption MIR held false (`core-calculus.md`, item 4).
    #[test]
    fn test_a_cast_that_narrows_needs_its_support() {
        let m = mente_sema::check_program_without_proofs(
            "module m
pub fn f() -> u8 = 0
",
        )
        .unwrap();
        let shapes = Shapes::of(&m.structs).unwrap();
        let sigs = signatures(&m, &shapes).unwrap();
        let mut l = Lower::new(&m, &sigs, &shapes, Mems::default(), 0, false).unwrap();
        let (i64t, u8t, u16t) = (
            IntTy::new(64, true),
            IntTy::new(8, false),
            IntTy::new(16, false),
        );
        let entry = l.block(&[Ty::Int(i64t), Ty::Int(u8t)]);
        l.switch(entry);
        let [x, y] = l.b.params(entry)[..] else {
            panic!("two parameters")
        };
        let range = |lo: i128, hi: i128| {
            Some(Interval {
                lo: (lo < 0, lo.unsigned_abs()),
                hi: (hi < 0, hi.unsigned_abs()),
            })
        };
        let fits_u8 = Fact::Within(u8t.min(), u8t.max());
        // Into a type that holds the value's, or its own, any support will do.
        assert_eq!(l.cast(x, i64t, i64t, Support::Common), Ok(x));
        for support in [Support::Common, Support::Fact, Support::Hull(None)] {
            let widened = l.cast(y, u8t, u16t, support).unwrap();
            assert_eq!(l.b.fact(widened), None, "{support:?}");
        }
        // Narrowing, with no support, or one that does not hold the value fits.
        for support in [
            Support::Common,
            Support::Fact,
            Support::Hull(None),
            Support::Hull(range(0, 256)),
            Support::Hull(range(-1, 255)),
        ] {
            let refused = l.cast(x, i64t, u8t, support).unwrap_err();
            assert!(refused.contains("from `i64` into `u8`"), "{refused}");
        }
        let wider = l.assume(x, i64t, Fact::Within(u8t.min(), u16t.max()));
        assert!(l.cast(wider, i64t, u8t, Support::Fact).is_err());
        // A guard's or an assumption's fact, which the cast reads.
        let fits = l.assume(x, i64t, fits_u8);
        let cast = l.cast(fits, i64t, u8t, Support::Fact).unwrap();
        assert_eq!(l.b.fact(cast), Some(fits_u8));
        // A static range within the target, which the cast assumes.
        let cast = l.cast(x, i64t, u8t, Support::Hull(range(0, 255))).unwrap();
        assert_eq!(l.b.fact(cast), Some(fits_u8));
        let narrower = l.assume(x, i64t, Fact::Within(Num::ZERO, Num::new(false, 7)));
        let cast = l
            .cast(narrower, i64t, u8t, Support::Hull(range(0, 255)))
            .unwrap();
        assert_eq!(
            l.b.fact(cast),
            Some(Fact::Within(Num::ZERO, Num::new(false, 7)))
        );
    }

    /// Lowering and verifying take time that grows with the function, not with its square: a body
    /// of 3,000 `if`s, each a branch and a join and a call, threading its effects through every
    /// block, lowers and verifies at once. The verifier once kept a table of every block's
    /// dominators, and the generated programs' coverage timed out on CI.
    #[test]
    fn test_a_long_function_lowers_and_verifies_in_linear_time() {
        let mut source = String::from(
            "module m\nfn g(x: u32) -> u32 = x\npub fn f(x: u32) -> u32 {\n  var a: u32 = 0\n",
        );
        for k in 0..3000 {
            source.push_str(&format!("  if x > {} {{\n    a = g(a)\n  }}\n", k));
        }
        source.push_str("  a\n}\n");
        let module = mente_sema::check_program_without_proofs(&source).unwrap();
        let started = std::time::Instant::now();
        let lowered = lower(&module).unwrap();
        cfg::verify(&lowered.module).unwrap();
        let blocks: usize = lowered
            .module
            .functions
            .iter()
            .map(|f| f.blocks.len())
            .sum();
        assert!(blocks > 6000, "{} blocks", blocks);
        assert!(started.elapsed().as_secs() < 10, "{:?}", started.elapsed());
    }

    /// The order of calls, of a call's count and of the stores that fill its arguments is held by
    /// the chain of effects (`cfg::Chain`): over frames of about 280 KB, two of which do not fit the
    /// budget together, `g(x) + f(x)`, `f(x) + g(x)` and `k([g(x)])` run, and each reordering that
    /// would put two frames in use at once is refused: `f`'s count moved above `g`'s, `f`'s call
    /// moved below `g`'s, and `k`'s count moved right after the slot of its argument, above the
    /// call of `g` that fills it. So is a check moved above a call before it, which would report
    /// its trap where the call runs out of stack: in `f(x) + x / d`, the division's check above
    /// `f`'s count. So is every change `cfg_mutate::unpaired` makes.
    #[test]
    fn test_reordered_calls_counts_and_stores_are_refused() {
        let source = "module m
fn f(x: u32) -> u32 {
  val a: [70000]u32 = [0_u32; 70000]
  a[x]
}
fn g(x: u32) -> u32 {
  val a: [70000]u32 = [0_u32; 70000]
  a[x]
}
fn k(xs: [1]u32) -> u32 {
  val a: [70000]u32 = [0_u32; 70000]
  a[xs[0]]
}
pub fn h(x: u32) -> u32 = g(x) + f(x)
pub fn h2(x: u32) -> u32 = f(x) + g(x)
pub fn m2(x: u32) -> u32 = k([g(x)])
pub fn hd(x: u32, d: u32) -> u32 = f(x) + x / d
";
        let module = mente_sema::check_program_without_proofs(source).unwrap();
        let lowered = lower(&module).unwrap();
        let m = &lowered.module;
        let index = |name: &str| m.functions.iter().position(|f| f.name == name).unwrap();
        let (f, g, k) = (index("f"), index("g"), index("k"));
        // Where in its one block function `at` makes the count, or the call, of function `of`.
        let find = |at: usize, count: bool, of: usize| {
            let func = &m.functions[at];
            func.blocks
                .iter()
                .enumerate()
                .find_map(|(bi, b)| {
                    b.insts
                        .iter()
                        .position(|&v| {
                            let callee = FuncId(of as u32);
                            if count {
                                func.op(v).counted() == Some(callee)
                            } else {
                                *func.op(v) == Op::Call(callee)
                            }
                        })
                        .map(|i| (bi, i))
                })
                .unwrap()
        };
        let moved = |at: usize, (bi, from): (usize, usize), to: usize| {
            let mut changed = m.clone();
            let insts = &mut changed.functions[at].blocks[bi].insts;
            let v = insts.remove(from);
            insts.insert(to, v);
            changed
        };
        let (h, h2, m2) = (index("h"), index("h2"), index("m2"));
        let enter_f = find(h, true, f);
        let (_, enter_g) = find(h, true, g);
        let call_f = find(h2, false, f);
        let (_, call_g) = find(h2, false, g);
        let hd = index("hd");
        let enter_f_hd = find(hd, true, f);
        let call_f_hd = find(hd, false, f);
        let check_hd = m.functions[hd].blocks[call_f_hd.0].insts[call_f_hd.1 + 1..]
            .iter()
            .position(|&v| matches!(m.functions[hd].op(v), Op::Check { .. } | Op::Guard { .. }))
            .map(|i| (call_f_hd.0, call_f_hd.1 + 1 + i))
            .unwrap();
        // The check hoisted above `f`'s count with the instructions that give its condition, each
        // of the parameters and constants alone: only the effect it follows holds it in place.
        let hoisted = {
            let mut changed = m.clone();
            let func = &mut changed.functions[hd];
            let (bi, at) = check_hd;
            let check = func.blocks[bi].insts[at];
            let mut needed = vec![check];
            let mut k = 0;
            while k < needed.len() {
                let v = needed[k];
                for &a in func.own_args(v) {
                    if func.blocks[bi].insts[enter_f_hd.1..at].contains(&a) && !needed.contains(&a)
                    {
                        needed.push(a);
                    }
                }
                k += 1;
            }
            let insts = &mut func.blocks[bi].insts;
            let kept: Vec<NodeId> = insts
                .iter()
                .copied()
                .filter(|v| needed.contains(v))
                .collect();
            insts.retain(|v| !needed.contains(v));
            for (i, v) in kept.into_iter().enumerate() {
                insts.insert(enter_f_hd.1 + i, v);
            }
            changed
        };
        let enter_k = find(m2, true, k);
        let slot = m.functions[m2].args(m.functions[m2].blocks[enter_k.0].insts[enter_k.1])[0];
        let after_slot = m.functions[m2].blocks[enter_k.0]
            .insts
            .iter()
            .position(|&v| v == slot)
            .unwrap()
            + 1;
        for (what, changed) in [
            ("f's count above g's", moved(h, enter_f, enter_g)),
            ("f's call below g's", moved(h2, call_f, call_g)),
            (
                "k's count above the store of its argument",
                moved(m2, enter_k, after_slot),
            ),
            ("the division's check above f's count", hoisted),
        ] {
            let why = cfg::verify(&changed).unwrap_err();
            assert!(
                why.contains("is not defined before it on every path"),
                "{}: {}",
                what,
                why
            );
        }
        for (name, changed) in mente_mir::cfg_mutate::unpaired(m) {
            assert!(cfg::verify(&changed).is_err(), "{} verifies", name);
        }
        let entry = |name: &str| {
            lowered
                .entries
                .iter()
                .find(|e| e.name == name)
                .unwrap()
                .func
        };
        for (name, args) in [
            ("h", vec![3]),
            ("h2", vec![3]),
            ("m2", vec![3]),
            ("hd", vec![3, 3]),
        ] {
            let values: Vec<cfg::Val> = args
                .into_iter()
                .map(|n| cfg::Val::Int(Num::from_i128(n)))
                .collect();
            let ran = cfg::run(
                m,
                entry(name),
                &values,
                &mut cfg::Memory::default(),
                cfg::Limits::default(),
            );
            let expected = if name == "hd" { 1 } else { 0 };
            assert_eq!(ran, Ok(cfg::Val::Int(Num::from_i128(expected))), "{}", name);
        }
    }

    /// The chain of effects is held whole in lowered code (`cfg::Chain`). Every break
    /// `cfg_mutate::unchained` plants, each kind at least once, is refused in programs that call,
    /// store, divide and join; so are the two a review found verifying: `f`'s count in
    /// `h = g(x) + f(x)` made to take the effect `g`'s count takes and hoisted above it, which ran
    /// out of stack where `h` returns 0, and the exact division of `d(a, b) = a / b` raised above
    /// the check of its divisor, which reported broken MIR where `d(1, 0)` traps.
    #[test]
    fn test_a_broken_chain_is_refused_in_lowered_code() {
        let source = "module m
fn f(x: u32) -> u32 {
  val a: [70000]u32 = [0_u32; 70000]
  a[x]
}
fn g(x: u32) -> u32 {
  val a: [70000]u32 = [0_u32; 70000]
  a[x]
}
fn k(xs: [1]u32) -> u32 {
  val a: [70000]u32 = [0_u32; 70000]
  a[xs[0]]
}
pub fn h(x: u32) -> u32 = g(x) + f(x)
pub fn m2(x: u32) -> u32 = k([g(x)])
pub fn d(a: u32, b: u32) -> u32 = a / b
pub fn j(c: bool, x: u32) -> u32 = if c { x / 2 } else { x }
";
        let module = mente_sema::check_program_without_proofs(source).unwrap();
        let lowered = lower(&module).unwrap();
        let m = &lowered.module;
        let all = mente_mir::cfg_mutate::unchained(m);
        for kind in [
            "effect-dropped",
            "effect-forked",
            "effect-valued",
            "partial-raised",
            "passed-valued",
            "ended-early",
        ] {
            assert!(
                all.iter().any(|(n, _)| n.ends_with(kind)),
                "no {} planted",
                kind
            );
        }
        for (name, changed) in &all {
            assert!(cfg::verify(changed).is_err(), "{} verifies", name);
        }
        let index = |name: &str| m.functions.iter().position(|f| f.name == name).unwrap();
        // Where in function `at` the first instruction `is` picks stands.
        let find = |at: usize, is: &dyn Fn(&Op) -> bool| {
            let func = &m.functions[at];
            func.blocks
                .iter()
                .enumerate()
                .find_map(|(bi, b)| {
                    b.insts
                        .iter()
                        .position(|&v| is(func.op(v)))
                        .map(|i| (bi, i))
                })
                .unwrap()
        };
        // `f`'s count takes the effect `g`'s count takes, and stands above it.
        let (h, f, g) = (index("h"), index("f"), index("g"));
        let (bi, at_g) = find(h, &|op| op.counted() == Some(FuncId(g as u32)));
        let (_, at_f) = find(h, &|op| op.counted() == Some(FuncId(f as u32)));
        let mut forked = m.clone();
        let func = &mut forked.functions[h];
        let (enter_g, enter_f) = (func.blocks[bi].insts[at_g], func.blocks[bi].insts[at_f]);
        let before_g = func.effect(enter_g).unwrap();
        let (start, len) = func.operands[enter_f.0 as usize];
        func.pool[(start + len - 1) as usize] = before_g;
        let insts = &mut func.blocks[bi].insts;
        insts.retain(|v| *v != enter_f);
        insts.insert(at_g, enter_f);
        let why = cfg::verify(&forked).unwrap_err();
        assert!(why.contains("where the latest effect is"), "{}", why);
        // The exact division above the guard of its divisor: moved alone, and moved with its
        // divisor pointed at the one the guard takes, as a pass that hoists it would leave it.
        let d = index("d");
        let (bi, at_div) = find(d, &|op| {
            *op == Op::Arith {
                op: cfg::ArithOp::Div,
                trap: None,
            }
        });
        let div = m.functions[d].blocks[bi].insts[at_div];
        let guard = m.functions[d].own_args(div)[1];
        let divisor = *m.functions[d].own_args(guard).last().unwrap();
        let raise = |repoint: bool| {
            let mut raised = m.clone();
            let func = &mut raised.functions[d];
            if repoint {
                let (start, _) = func.operands[div.0 as usize];
                func.pool[start as usize + 1] = divisor;
            }
            let insts = &mut func.blocks[bi].insts;
            let at_guard = insts.iter().position(|v| *v == guard).unwrap();
            insts.retain(|v| *v != div);
            insts.insert(at_guard, div);
            cfg::verify(&raised).unwrap_err()
        };
        let why = raise(false);
        assert!(
            why.contains("is not defined before it on every path"),
            "{}",
            why
        );
        let why = raise(true);
        assert!(
            why.contains("no guard or assumption holds nonzero"),
            "{}",
            why
        );
        // The originals run.
        let entry = |name: &str| {
            lowered
                .entries
                .iter()
                .find(|e| e.name == name)
                .unwrap()
                .func
        };
        let run = |name: &str, args: &[i128]| {
            let values: Vec<cfg::Val> = args
                .iter()
                .map(|n| cfg::Val::Int(Num::from_i128(*n)))
                .collect();
            cfg::run(
                m,
                entry(name),
                &values,
                &mut cfg::Memory::default(),
                cfg::Limits::default(),
            )
        };
        assert_eq!(run("h", &[3]), Ok(cfg::Val::Int(Num::from_i128(0))));
        assert_eq!(run("d", &[7, 2]), Ok(cfg::Val::Int(Num::from_i128(3))));
        assert!(
            matches!(run("d", &[1, 0]), Err(cfg::Stop::Trap(t)) if t.contains("division-by-zero")),
            "{:?}",
            run("d", &[1, 0])
        );
    }

    #[test]
    fn test_shapes_have_the_size_and_type_of_their_values() {
        assert_eq!(Shape::Int(U16).size(), 2);
        assert_eq!(Shape::Bool.size(), 1);
        let grid = Shape::Array(3, Box::new(Shape::Array(2, Box::new(Shape::Int(U16)))));
        assert_eq!(grid.size(), 12);
        assert_eq!(Shape::Unit.size(), 0);
        let mut mems = Mems::default();
        let m = grid.mem(&mut mems);
        assert_eq!(
            mems.name(m),
            "[3][2]u16",
            "an array's memory is its elements'"
        );
        assert_eq!(grid.ty(&mut mems), Ty::Addr(m));
        assert_eq!(mems.size(m), Some(grid.size()));
        assert_eq!(
            Shape::Int(U16).ty(&mut mems),
            Ty::Int(IntTy::new(16, false))
        );
        assert_eq!(Shape::Bool.ty(&mut mems), Ty::Bool);
        assert_eq!(
            Shape::of(
                &SemaTy::Array(2, Box::new(SemaTy::Bool)),
                &Shapes::default()
            ),
            Ok(Shape::Array(2, Box::new(Shape::Bool)))
        );
        assert!(Shape::of(&SemaTy::Any, &Shapes::default()).is_err());
    }

    /// A literal that takes no type, beside integers no standard type holds, is never lowered in
    /// a type chosen for it: `~` of one is refused, as the checker refuses it (`E0212`). The
    /// checker's table is planted here, since no checked program holds one.
    #[test]
    fn test_no_type_is_chosen_for_a_literal_that_takes_none() {
        let mut m = mente_sema::check_program(
            "module m\npub fn f(a: u128, c: i8) -> bool = a + c == ~3_i128\n",
        )
        .unwrap();
        let f = m.functions[0].as_mut().unwrap();
        let tree = &f.syntax.tree;
        let complement = (0..tree.exprs.len())
            .map(|i| ExprId(i as u32))
            .find(|&e| matches!(tree.expr(e).kind, ExprKind::Unary { .. }))
            .unwrap();
        let ExprKind::Unary { operand, .. } = tree.expr(complement).kind else {
            unreachable!()
        };
        for e in [complement, operand] {
            f.typing.exprs[e.0 as usize] = SemaTy::Int(SemaInt::LITERAL);
            f.typing.literals[e.0 as usize] = Some(mente_sema::literals::Taken {
                ty: SemaIntTy::named("i64").unwrap(),
                from: mente_sema::literals::From::Unheld,
            });
        }
        let refused = lower(&m).err().unwrap_or_default();
        assert!(
            refused.contains("of integers no standard type holds together"),
            "{}",
            refused
        );
    }

    /// An array literal of integers of no standard type together keeps its elements exact, in
    /// the machine type that holds them all, and narrows them only where it lands.
    #[test]
    fn test_an_array_literal_of_mixed_integers_keeps_its_elements_exact() {
        let src = "module m
pub fn m(a: u128, b: i8[0..10]) -> [2]u128 = [a, b]
";
        let lowered = lower(&mente_sema::check_program(src).unwrap()).unwrap();
        // Kept in `u128`, which holds both: no narrowing at the literal, none where it lands.
        assert_eq!(checks(&lowered, "m"), Vec::<String>::new());
        let text = lowered.module.to_string();
        assert!(text.contains("slot 32"), "{}", text);
        // An array literal of array literals keeps its integers exact at every depth, in the
        // type that holds them all, here `u64`: nothing narrows them into `i64` on the way.
        let src = "module m
pub fn take(p: [2][1]usize) -> u8 = 0
pub fn arg() -> u8 = take([[0x0], [12960978670946228878]])
pub fn nested() -> [2][1]u64 = [[1], [12960978670946228878]]
pub fn repeated() -> [2][2]u64 = [[0, 12960978670946228878]; 2]
";
        let lowered = lower(&mente_sema::check_program(src).unwrap()).unwrap();
        for f in ["arg", "nested", "repeated"] {
            assert_eq!(checks(&lowered, f), Vec::<String>::new(), "{}", f);
        }
        // An array among the elements that is no literal counts with its element type's range:
        // a `u128` within 35 to 45 beside an `[1]i8` lies within -128 to 127 with it, and is
        // kept in `i64`, eight bytes an integer. Where the literal lands, it is one check of
        // the literal's (`check-identity`), which Tier 1 proves where every element fits: the
        // `u128`'s range and the `[1]i8`'s fit `i8`, and an `i8` may not fit `u8`.
        let src = "module m
fn one(a: i8) -> [1]i8 = [a]
pub fn name(p: [1]i8, b: u128[35..=45]) -> [2][1]i8 = [[b], p]
pub fn first(p: [1]i8, b: u128[35..=45]) -> [2][1]i8 = [p, [b]]
pub fn call(a: i8, b: u128[35..=45]) -> [2][1]i8 = [[b], one(a)]
pub fn lands(p: [1]i8, b: u128[35..=45]) -> [2][1]u8 = [[b], p]
";
        let lowered = lower(&mente_sema::check_program(src).unwrap()).unwrap();
        for f in ["name", "first", "call"] {
            assert_eq!(checks(&lowered, f), Vec::<String>::new(), "{}", f);
        }
        assert_eq!(checks(&lowered, "lands"), ["narrowing"]);
        let text = lowered.module.to_string();
        assert!(text.contains("slot 16"), "{}", text);
    }

    /// Each array literal narrows its integers by itself (`core-calculus.md`, item 4, Norman's
    /// decision of 2026-11-21): a row whose elements have one integer type narrows them into it,
    /// whatever the rows beside it hold, and is then kept in the machine type of the literal
    /// around it. The nightly runs found MIR building such a row in that machine type at once,
    /// where the reference interpreter trapped (seeds 124647482 and 124661469).
    #[test]
    fn test_a_nested_literal_of_one_type_narrows_into_it_first() {
        // A row that traps on every call is refused (`E0508`), since Tier 1 builds each row by
        // its own rule too; these trap on some.
        let src = "module m
pub fn f(k: i64[0..=3]) -> [2][2]u128 = [[1_i64, 9223372036854775806 + k], [0, 1_u128]]
pub fn g(p0: i32[0..=15]) -> usize {
  val v2: [2][2]usize = [[p0, 2147483647 * p0], [16_u128 & 1_u128, p0]]
  v2[0][1]
}
pub fn rows() -> [2][2]i64 = [[-1_i8, 5], [70000_u32, 1]]
pub fn exact() -> [2][1]u64 = [[1], [12960978670946228878]]
";
        let lowered = lower(&mente_sema::check_program(src).unwrap()).unwrap();
        // The row of `i64`s narrows `9223372036854775806 + k` into `i64`, which may trap.
        assert_eq!(checks(&lowered, "f"), ["narrowing"]);
        // The row of `i32`s narrows `2147483647 * p0` into `i32`; where the whole lands in
        // `usize`, Tier 1 proves each element fits, the row's `0` or `2147483647` among them.
        assert_eq!(checks(&lowered, "g"), ["narrowing"]);
        // Rows of one type each narrow each element into it, `i8` and `u32`, as the reference
        // interpreter does; Tier 1 proves each fits, so none is a check, and none is left where
        // the literal lands, in `i64`, which holds them.
        assert_eq!(checks(&lowered, "rows"), Vec::<String>::new());
        // A row of literals alone keeps its integers exact, as before.
        assert_eq!(checks(&lowered, "exact"), Vec::<String>::new());
    }

    /// Arrays meet in one machine shape where two become one value, and an element of an exact
    /// literal is read in the literal's machine type (`Lower::shape`). The nightly triage's root
    /// cause 11 and the forms the review of PR 189 found lower to MIR that verifies and gives the
    /// reference interpreter's values, where MIR copied 4 bytes of a [4]i64 into a [4]u8, read
    /// past a slot, read a row of `u64`s as `i64`s, or failed to lower an element of no type.
    #[test]
    fn test_arrays_meet_in_one_shape() {
        let src = "module m
pub fn literal_branch(x: u8, c: bool) -> u8 {
  val a: [4]u8 = if c { [x; 4] } else { [1; 4] }
  val b: [4]u8 = [x; 4]
  a[1] + b[2]
}
pub fn branches(c: bool) -> i64 {
  val a: [2]i64 = if c { [1_i64, 2] } else { [-1_i8, 3] }
  a[0] * 10 + a[1]
}
pub fn arms(k: u8) -> i64 {
  val a: [2]i64 = match k {
    0 => [1_i64, 2]
    1 => [-1_i8, 3]
    _ => [k, 4_u8]
  }
  a[0] * 1000 + a[1]
}
pub fn wider(x: u8, c: bool) -> u16 {
  val a: [4]u16 = if c { [x; 4] } else { [300; 4] }
  a[1]
}
pub fn signed(c: bool) -> i128 {
  val r: [1]i128 = if c { [-1_i64] } else { [18446744073709551615_u128] }
  r[0]
}
pub fn row(k: usize[0..=1]) -> u128 {
  val r: [2]u128 = [[0_i8, 1], [2_u128, 18446744073709551615]][k]
  r[1]
}
pub fn element(k: usize[0..=1]) -> i128 {
  val r: [2]i128 = [[-1_i64, 18446744073709551615_u128][k], 1_i8]
  r[0]
}
pub fn named(c: bool) -> u8 {
  val r: [2]u8 = if c { [7; 2] } else {
    val t: [2]u8 = [9; 2]
    t
  }
  r[1]
}
";
        let lowered = lower(&mente_sema::check_program(src).unwrap()).unwrap();
        let run = |name: &str, args: &[cfg::Val]| {
            let entry = lowered
                .entries
                .iter()
                .find(|e| e.name == name)
                .unwrap()
                .func;
            cfg::run(
                &lowered.module,
                entry,
                args,
                &mut cfg::Memory::default(),
                cfg::Limits::default(),
            )
        };
        let int = |n: i128| cfg::Val::Int(Num::from_i128(n));
        let flag = cfg::Val::Bool;
        let wide = int(18446744073709551615);
        for (name, args, value) in [
            ("literal_branch", vec![int(5), flag(false)], int(6)),
            ("literal_branch", vec![int(5), flag(true)], int(10)),
            ("branches", vec![flag(false)], int(-7)),
            ("branches", vec![flag(true)], int(12)),
            ("arms", vec![int(1)], int(-997)),
            ("arms", vec![int(200)], int(200004)),
            ("wider", vec![int(7), flag(false)], int(300)),
            ("signed", vec![flag(false)], wide),
            ("signed", vec![flag(true)], int(-1)),
            ("row", vec![int(1)], wide),
            ("element", vec![int(1)], wide),
            ("element", vec![int(0)], int(-1)),
            ("named", vec![flag(true)], int(7)),
            ("named", vec![flag(false)], int(9)),
        ] {
            assert_eq!(run(name, &args), Ok(value), "{}({:?})", name, args);
        }
    }

    /// An expression of no type gives no value: a `todo` body, and an `if` whose branches all
    /// return, lower, and nothing reaches their end but the trap that marks it unreachable.
    #[test]
    fn test_an_expression_of_no_type_lowers_to_no_value() {
        let source = "module m
pub fn f() -> i32 = todo(\"x\")
pub fn g(c: bool) -> i32 {
  if c {
    return 1
  } else {
    return 2
  }
}
";
        let module = mente_sema::check_program(source).unwrap();
        let lowered = lower(&module).unwrap();
        let text = lowered.module.to_string();
        assert!(text.contains("todo reached: x"), "{}", text);
        let g = lowered
            .module
            .functions
            .iter()
            .find(|f| f.name == "g")
            .unwrap();
        // Both branches return; the block after the `if` only traps.
        let returns = g
            .blocks
            .iter()
            .filter(|b| matches!(b.term, Term::Return(..)))
            .count();
        assert_eq!(returns, 2, "{}", g);
    }

    /// Lowering checks each value against the checker's verdict on whether control reaches its
    /// end (`mente_sema::ends`): a checked program whose `return`s are made expressions by hand,
    /// so that the `if` gives the value of its branch though the checker says both left, is
    /// refused as a disagreement, never lowered on.
    #[test]
    fn test_a_value_where_control_never_comes_is_refused() {
        let source = "module m\npub fn f(c: bool, x: u8) -> u8 {\n  val y: u8 = x + (if c { return 1 } else { return 2 })\n  y\n}\n";
        let mut module = mente_sema::check_program(source).unwrap();
        assert!(lower(&module).is_ok());
        for f in module.functions.iter_mut().flatten() {
            for s in f.syntax.tree.stmts.iter_mut() {
                if let StmtKind::Return(Some(v)) = s.kind {
                    s.kind = StmtKind::Expr(v);
                }
            }
        }
        match lower(&module) {
            Ok(_) => panic!("a value where control never comes was lowered"),
            Err(e) => assert!(e.contains("disagree"), "{}", e),
        }
    }

    /// A loop's measure, or a part of one, that reaches a trap gives no value: it traps where it
    /// is evaluated, and its comparison with the measure before it stands in a block nothing
    /// reaches, as an `invariant` that does (`core-calculus.md`, item 9).
    #[test]
    fn test_a_measure_of_no_value_traps_where_it_is_evaluated() {
        let source = "module m
pub fn first(n: u8) -> u8 {
  var i: u8 = 0
  while i < n decreases todo(\"m\") {
    i += 1
  }
  i
}
pub fn second(n: u8) -> u8 {
  var i: u8 = 0
  while i < n decreases n - i decreases n - i + unreachable(\"m\") {
    i += 1
  }
  i
}
";
        let module = mente_sema::check_program(source).unwrap();
        if let Err(e) = lower(&module) {
            panic!("a measure of no value was refused: {}", e);
        }
    }

    /// Each of the two exits of the lowering checks the fact on its own: a block's, which
    /// `Lower::body` checks, where a block the checker says leaves ends in a statement that does
    /// not; and an expression's, which `Lower::expr` checks, where an expression of no block the
    /// checker says leaves gives a value.
    #[test]
    fn test_each_exit_refuses_a_value_where_control_never_comes() {
        let refused = |source: &str, change: &dyn Fn(&mut mente_syntax::tree::Tree)| {
            let mut module = mente_sema::check_program(source).unwrap();
            assert!(lower(&module).is_ok());
            for f in module.functions.iter_mut().flatten() {
                change(&mut f.syntax.tree);
            }
            match lower(&module) {
                Ok(_) => panic!("a value where control never comes was lowered"),
                Err(e) => e,
            }
        };
        let block = refused(
            "module m\npub fn f(c: bool, x: u8) -> u8 {\n  if c {\n    return 1\n  }\n  x\n}\n",
            &|tree| {
                for s in tree.stmts.iter_mut() {
                    if let StmtKind::Return(Some(v)) = s.kind {
                        s.kind = StmtKind::Discard(v);
                    }
                }
            },
        );
        assert!(
            block.contains("disagree") && block.contains("of the block"),
            "{}",
            block
        );
        let expression = refused(
            "module m\npub fn f(x: u8) -> u8 = x + todo(\"a\")\n",
            &|tree| {
                for e in tree.exprs.iter_mut() {
                    if let ExprKind::Todo(_) = e.kind {
                        e.kind = ExprKind::Int {
                            value: 1,
                            suffix: None,
                        };
                    }
                }
            },
        );
        assert!(
            expression.contains("disagree") && expression.contains("of the expression"),
            "{}",
            expression
        );
    }

    /// An `if` or a `match` whose every branch leaves where it runs gives no value, though a
    /// branch that leaves only in an operand, as `not todo("b")` does, gives the type the others
    /// share: nothing reaches its end, nor what follows it, which the checker does not hold to
    /// the function's result type, since no path reaches it (`core-calculus.md`, item 6).
    #[test]
    fn test_branches_that_all_leave_in_their_operands_lower_to_no_value() {
        let source = "module m
enum E {
  A
  B
}
pub fn by_if(c: bool) -> u8 {
  val y = if c { todo(\"a\") } else { not todo(\"b\") }
  y
}
pub fn by_match(e: E) -> u8 {
  val y = match e {
    E.A => todo(\"a\")
    E.B => not todo(\"b\")
  }
  y
}
";
        let module = mente_sema::check_program(source).unwrap();
        let lowered = lower(&module).unwrap();
        for name in ["by_if", "by_match"] {
            let f = lowered
                .module
                .functions
                .iter()
                .find(|f| f.name == name)
                .unwrap();
            let returns = f
                .blocks
                .iter()
                .filter(|b| matches!(b.term, Term::Return(..)))
                .count();
            assert_eq!(returns, 0, "{}", f);
        }
    }

    /// An array of no type gives no value wherever it stands, and needs no shape there: as a
    /// returned value, an expression body or a block's tail, an assigned value, an element store,
    /// a struct's or a variant's field, an element of an array that has a type, and the value of
    /// a repeat of no copies, which still evaluates it (`core-calculus.md`, item 6).
    #[test]
    fn test_an_array_of_no_type_lowers_to_no_value_in_every_position() {
        let source = "module m
struct Q {
  a: [1]u8
  b: u8
}
enum E {
  V(a: [1]u8)
  W
}
pub fn body(c: bool) -> [1]u8 = [if c { return [1] } else { return [2] }]
pub fn tail(c: bool) -> [1]u8 {
  [if c { return [1] } else { return [2] }]
}
pub fn returned() -> [1]u8 {
  return [todo(\"x\")]
}
pub fn assigned(c: bool) -> u8 {
  var xs: [1]u8 = [0]
  xs = [if c { return 1 } else { return 2 }]
  xs[0]
}
pub fn stored() -> u8 {
  var x: [2][1]u8 = [[0], [0]]
  x[0] = [todo(\"x\")]
  x[0][0]
}
pub fn field() -> u8 {
  val q = Q(a: [todo(\"q\")], b: 1)
  q.b
}
pub fn payload() -> u8 {
  val e = E.V(a: [todo(\"v\")])
  match e {
    E.V(a: a) => a[0]
    E.W => 1
  }
}
pub fn nested(x: u8) -> u8 {
  val a: [2][1]u8 = [[x], [todo(\"a\")]]
  a[0][0]
}
pub fn no_copies(c: bool) -> usize {
  val a = [[if c { return 1 } else { return 2 }]; 0]
  a.len
}
pub fn no_copies_read() -> usize = [[todo(\"a\")]; 0].len
";
        let module = mente_sema::check_program(source).unwrap();
        let lowered = lower(&module).unwrap();
        let returns = |f: &str| {
            let func = lowered
                .module
                .functions
                .iter()
                .find(|g| g.name == f)
                .unwrap();
            func.blocks
                .iter()
                .filter(|b| matches!(b.term, Term::Return(..)))
                .count()
        };
        for f in [
            "returned",
            "stored",
            "field",
            "payload",
            "nested",
            "no_copies_read",
        ] {
            assert_eq!(returns(f), 0, "{}: every path traps", f);
        }
        for f in ["body", "tail", "assigned", "no_copies"] {
            assert_eq!(returns(f), 2, "{}: the two branches return", f);
        }
    }

    /// An array literal or a repeat whose elements have no type gives no value, and neither does
    /// a field, a length or an element read of a value of no type (`core-calculus.md`, item 6):
    /// each evaluates what it holds in order, which leaves at the first that does. A literal
    /// whose first element returns returns from there.
    #[test]
    fn test_an_aggregate_of_no_value_lowers_to_no_value() {
        let source = "module m
struct P {
  a: u8
  b: u16
}
pub fn single(c: bool) -> u8 {
  val a: [1]u8 = [if c { todo(\"a\") } else { todo(\"b\") }]
  a[0]
}
pub fn bare() -> u8 {
  val a = [todo(\"a\")]
  a[0]
}
pub fn nested(c: bool) -> u8 {
  val a = [[if c { todo(\"a\") } else { todo(\"b\") }]]
  a[0][0]
}
pub fn repeated(c: bool) -> u8 {
  val a: [3]u8 = [if c { todo(\"a\") } else { todo(\"b\") }; 3]
  a[0]
}
pub fn length(c: bool) -> usize = (if c { todo(\"a\") } else { todo(\"b\") }).len
pub fn bare_length() -> usize = todo(\"a\").len
pub fn field(c: bool) -> u8 = (if c { todo(\"a\") } else { todo(\"b\") }).a
pub fn indexed(c: bool) -> u8 = (if c { todo(\"a\") } else { todo(\"b\") })[0]
pub fn returns(c: bool) -> u8 {
  val a = [if c { return 7 } else { return 8 }, if c { todo(\"a\") } else { todo(\"b\") }]
  a[0]
}
";
        let module = mente_sema::check_program(source).unwrap();
        let lowered = lower(&module).unwrap();
        let returns = |f: &str| {
            let func = lowered
                .module
                .functions
                .iter()
                .find(|g| g.name == f)
                .unwrap();
            func.blocks
                .iter()
                .filter(|b| matches!(b.term, Term::Return(..)))
                .count()
        };
        for f in [
            "single",
            "bare",
            "nested",
            "repeated",
            "length",
            "bare_length",
            "field",
            "indexed",
        ] {
            assert_eq!(returns(f), 0, "{}: every path traps", f);
        }
        assert_eq!(returns("returns"), 2, "the first element returns 7 or 8");
    }

    /// An `if` or a `match` whose every branch leaves has no type and gives no value
    /// (`core-calculus.md`, item 6), wherever it stands: what would hold its value, a binding,
    /// an element of an array literal or an argument, is never reached, so it needs no shape.
    #[test]
    fn test_a_value_whose_every_branch_leaves_lowers_to_no_value() {
        let source = "module m
pub fn bound(c: bool, x: u8) -> u8 {
  val y = if c { todo(\"a\") } else { todo(\"b\") }
  y
}
pub fn matched(c: bool) -> u8 {
  val y = match c {
    true => todo(\"a\")
    false => unreachable(\"b\")
  }
  y
}
pub fn element(c: bool, x: u8) -> u8 {
  val a: [2]u8 = [if c { todo(\"a\") } else { todo(\"b\") }, 1]
  a[1]
}
pub fn argument(c: bool, x: u8) -> u8 = id(if c { todo(\"a\") } else { todo(\"b\") })
fn id(x: u8) -> u8 = x
";
        let module = mente_sema::check_program(source).unwrap();
        let lowered = lower(&module).unwrap();
        let text = lowered.module.to_string();
        for f in ["bound", "matched", "element", "argument"] {
            let func = lowered
                .module
                .functions
                .iter()
                .find(|g| g.name == f)
                .unwrap();
            // Nothing returns: every path traps.
            assert!(
                !func
                    .blocks
                    .iter()
                    .any(|b| matches!(b.term, Term::Return(..))),
                "{}",
                func
            );
        }
        assert!(text.contains("todo reached: a"), "{}", text);
    }

    /// A struct lies in one slot, its fields at the offsets the checker's layout gives them,
    /// largest alignment first: here `wide` at 0, `n` at 16, `flag` at 20; a field is read
    /// and stored there, and a struct is passed and returned by its address, as an array is.
    #[test]
    fn test_struct_fields_lie_where_the_layout_places_them() {
        let src = "module m
pub struct S {
  flag: bool
  n: u32
  wide: i128
}
pub fn make(n: u32) -> S = S(flag: true, n: n, wide: 7)
pub fn get(s: S) -> u32 = s.n
pub fn set(mut s: S) {
  s.flag = false
}
";
        let m = mente_sema::check_program(src).unwrap();
        let shapes = Shapes::of(&m.structs).unwrap();
        let Shape::Struct(st) = Shape::of(&SemaTy::Struct("S".into()), &shapes).unwrap() else {
            panic!("a struct's shape");
        };
        let offsets: Vec<(String, u32)> = st
            .fields
            .iter()
            .map(|f| (f.name.clone(), f.offset))
            .collect();
        assert_eq!(
            offsets,
            [("flag", 20), ("n", 16), ("wide", 0)].map(|(n, o)| (n.to_string(), o))
        );
        assert_eq!((st.size, st.align), (32, 16));
        let lowered = lower(&m).unwrap();
        let text = lowered.module.to_string();
        let f = |name: &str| {
            lowered
                .module
                .functions
                .iter()
                .find(|f| f.name == name)
                .unwrap()
                .to_string()
        };
        // `make` returns through the address its caller passes, and builds in a slot of 32.
        assert!(f("make").contains("fn make(addr, u32, effect)"), "{}", text);
        assert!(f("make").contains("slot 32"), "{}", text);
        // A field away from the start is reached at its offset.
        assert!(f("get").contains("elem 1"), "{}", f("get"));
        assert!(f("get").contains("= int 16"), "{}", f("get"));
        assert!(f("set").contains("= int 20"), "{}", f("set"));
    }

    /// An enum lies tag first in its slot, the payloads after it where its layout places them; a
    /// variant is built by storing its tag and its payload's fields, and a `match` loads the tag
    /// and branches on it, its last arm untested.
    #[test]
    fn test_an_enum_lies_tag_first_in_its_slot() {
        let src = "module m
pub enum E {
  A
  B(flag: bool, wide: u64)
}
pub fn make(w: u64) -> E = E.B(flag: true, wide: w)
pub fn get(e: E) -> u64 = match e {
  E.B(flag: _, wide: w) => w
  E.A => 0
}
";
        let m = mente_sema::check_program(src).unwrap();
        let shapes = Shapes::of(&m.structs).unwrap();
        let Shape::Enum(en) = Shape::of(&SemaTy::Enum("E".into()), &shapes).unwrap() else {
            panic!("an enum's shape");
        };
        assert_eq!((en.tag.name, en.size, en.align), ("u8", 24, 8));
        let offsets: Vec<u32> = en.variants[1].fields.iter().map(|f| f.offset).collect();
        assert_eq!(offsets, [16, 8]);
        let lowered = lower(&m).unwrap();
        let f = |name: &str| {
            lowered
                .module
                .functions
                .iter()
                .find(|f| f.name == name)
                .unwrap()
                .to_string()
        };
        // `make` builds in a slot of 24 and stores tag 1 first.
        assert!(f("make").contains("slot 24"), "{}", f("make"));
        assert!(f("make").contains("= int 1"), "{}", f("make"));
        // `get` loads the tag through its own address at offset 0, of memory of a `u8`, compares
        // it with 1, and reads `wide` at its offset.
        assert!(
            f("get").contains("v3: addr = elem 1 v0, v2"),
            "{}",
            f("get")
        );
        assert!(f("get").contains(": u8 = load v3"), "{}", f("get"));
        assert!(f("get").contains("= int 8"), "{}", f("get"));
        assert!(f("get").contains("bool = eq v4"), "{}", f("get"));
    }

    /// An array or a struct read from a binding is passed by its address, and copied first only
    /// where a later operand may change the binding: so the value an argument has is the one it
    /// had when it was evaluated, as the reference interpreter has it.
    #[test]
    fn test_an_argument_keeps_its_value_though_a_later_operand_changes_it() {
        let src = "module m
fn first(xs: [2]u8, k: u8) -> u8 = xs[0] + k
fn bump(mut xs: [2]u8) -> u8 {
  xs[0] = 7
  0
}
pub fn changed() -> u8 {
  var xs: [2]u8 = [1, 2]
  first(xs, bump(mut xs))
}
pub fn kept() -> u8 {
  var xs: [2]u8 = [1, 2]
  xs[1] = 3
  first(xs, 0)
}
";
        let lowered = lower(&mente_sema::check_program(src).unwrap()).unwrap();
        let copies = |name: &str| {
            let f = lowered
                .module
                .functions
                .iter()
                .find(|f| f.name == name)
                .unwrap();
            f.ops
                .iter()
                .filter(|op| matches!(op, Op::Copy { .. }))
                .count()
        };
        // The literal's copy into the binding, then the argument's copy before `bump` runs.
        assert_eq!(copies("changed"), 2);
        assert_eq!(copies("kept"), 1);
    }

    /// An argument read from a binding is copied exactly where a later operand may change that
    /// binding, by a `mut` argument or an assignment, wherever the operand holds it: in an
    /// operator, an index, an `if`'s blocks, a loop's body, a binding before a guard. A condition
    /// changes nothing (`core-calculus.md`, item 10), so none of them is one.
    /// An element or a field of the binding counts as the binding. Nothing else copies it.
    #[test]
    fn test_an_argument_is_copied_only_where_a_later_operand_may_change_its_binding() {
        let src = "module m
pub struct P {
  xs: [2]u8
}
fn first(xs: [2]u8, k: u8) -> u8 = xs[0] + k
fn bump(mut xs: [2]u8) -> u8 {
  xs[0] = 7
  0
}
fn bump_rows(mut m: [2][2]u8) -> u8 {
  m[0][0] = 7
  0
}
fn bump_p(mut p: P) -> u8 {
  p.xs[0] = 7
  0
}
fn id(k: u8) -> u8 = k
pub fn read_later(c: bool) -> u8 {
  val xs: [2]u8 = [1, 2]
  first(xs, id(xs[0]))
}
pub fn other_binding(c: bool) -> u8 {
  val xs: [2]u8 = [1, 2]
  var ys: [2]u8 = [3, 4]
  first(xs, bump(mut ys))
}
pub fn in_an_operator(c: bool) -> u8 {
  var xs: [2]u8 = [1, 2]
  first(xs, 0 + bump(mut xs))
}
pub fn in_an_index(c: bool) -> u8 {
  var xs: [2]u8 = [1, 2]
  val ys: [2]u8 = [3, 4]
  first(xs, ys[bump(mut xs) % 2])
}
pub fn if_unchanged(c: bool) -> u8 {
  val xs: [2]u8 = [1, 2]
  first(xs, if c { 1 } else { 2 })
}
pub fn if_assigns(c: bool) -> u8 {
  var xs: [2]u8 = [1, 2]
  first(xs, if c {
    xs[0] = 7
    0
  } else {
    0
  })
}
pub fn assigned_value(c: bool) -> u8 {
  var xs: [2]u8 = [1, 2]
  var ys: [2]u8 = [3, 4]
  first(xs, if c {
    ys[0] = bump(mut xs)
    ys[0]
  } else {
    0
  })
}
pub fn assigned_place(c: bool) -> u8 {
  var xs: [2]u8 = [1, 2]
  var ys: [2]u8 = [3, 4]
  first(xs, if c {
    ys[bump(mut xs) % 2] = 0
    ys[0]
  } else {
    0
  })
}
pub fn loop_top(c: bool) -> u8 {
  var xs: [2]u8 = [1, 2]
  first(xs, if c {
    while true {
      val ok = bump(mut xs) > 5
      guard ok else {
        break
      }
    }
    0
  } else {
    0
  })
}
pub fn loop_body(c: bool) -> u8 {
  var xs: [2]u8 = [1, 2]
  first(xs, if c {
    var i: u8 = 0
    while i < 1 {
      xs[0] = 7
      i = 1
    }
    0
  } else {
    0
  })
}
pub fn before_a_guard(c: bool) -> u8 {
  var xs: [2]u8 = [1, 2]
  first(xs, if c {
    val ok = bump(mut xs) == 0
    guard ok else {
      return 1
    }
    0
  } else {
    0
  })
}
pub fn an_element(c: bool) -> u8 {
  var m: [2][2]u8 = [[1, 2], [3, 4]]
  first(m[0], bump_rows(mut m))
}
pub fn a_field(c: bool) -> u8 {
  var p = P(xs: [1, 2])
  first(p.xs, bump_p(mut p))
}
pub fn changed_by_itself(c: bool) -> u8 {
  var m: [2][2]u8 = [[1, 2], [3, 4]]
  first(m[bump_rows(mut m) % 2], 0)
}
pub fn an_element_kept(c: bool) -> u8 {
  val m: [2][2]u8 = [[1, 2], [3, 4]]
  first(m[0], id(0))
}
pub fn a_field_kept(c: bool) -> u8 {
  val p = P(xs: [1, 2])
  first(p.xs, id(0))
}
pub fn indexed_kept(c: bool) -> u8 {
  val m: [2][2]u8 = [[1, 2], [3, 4]]
  first(m[id(1) % 2], 0)
}
";
        let lowered = lower(&mente_sema::check_program(src).unwrap()).unwrap();
        let count = |name: &str, copy: bool| {
            let f = lowered
                .module
                .functions
                .iter()
                .find(|f| f.name == name)
                .unwrap();
            f.ops
                .iter()
                .filter(|op| {
                    if copy {
                        matches!(op, Op::Copy { .. })
                    } else {
                        matches!(op, Op::Check { .. })
                    }
                })
                .count()
        };
        // Each binding's literal is copied into it; the argument is copied once more where it
        // may change.
        for (name, bindings, kept) in [
            ("read_later", 1, false),
            ("other_binding", 2, false),
            ("in_an_operator", 1, true),
            ("in_an_index", 2, true),
            ("if_unchanged", 1, false),
            ("if_assigns", 1, true),
            ("assigned_value", 2, true),
            ("assigned_place", 2, true),
            ("loop_top", 1, true),
            ("loop_body", 1, true),
            ("before_a_guard", 1, true),
        ] {
            assert_eq!(count(name, true), bindings + usize::from(kept), "{}", name);
        }
        // An element or a field read from the binding is copied as the binding is: one copy
        // more than the same call whose later operand changes nothing.
        assert_eq!(
            count("an_element", true),
            count("an_element_kept", true) + 1
        );
        assert_eq!(count("a_field", true), count("a_field_kept", true) + 1);
        // An index whose own operand changes the array copies the array before indexing it,
        // and the element it gives is not copied again: no later operand changes the copy.
        assert_eq!(
            count("changed_by_itself", true),
            count("indexed_kept", true) + 1
        );
    }

    /// A struct's fields are checked against their refinements where a value enters from
    /// outside, a function's parameters, and not where a `mut` argument comes back from a call:
    /// the callee's stores into its fields are checked where they are made.
    #[test]
    fn test_a_structs_fields_are_checked_where_it_enters_and_not_when_it_comes_back() {
        let src = "module m
pub struct R {
  a: u8[0..10]
}
fn set(mut r: R) -> u8 {
  r.a = 3
  0
}
pub fn passes(mut r: R) -> u8 = set(mut r)
";
        let lowered = lower(&mente_sema::check_program_without_proofs(src).unwrap()).unwrap();
        let checks = |name: &str| {
            let f = lowered
                .module
                .functions
                .iter()
                .find(|f| f.name == name)
                .unwrap();
            f.ops
                .iter()
                .filter(|op| matches!(op, Op::Check { .. }))
                .count()
        };
        // The entry, which takes `r` from outside, checks `r.a`; the function itself, after
        // `set` gives `r` back, checks nothing.
        assert!(checks("enter passes") > 0);
        assert_eq!(checks("passes"), 0);
    }

    /// A refinement no value of its type lies in gives a name no static range of its own: each
    /// operation on one, and each place it meets another value, is refused or lowered as on its
    /// bare type (the assertion below), for every pair of types and every way to write such a
    /// refinement: its bounds in the wrong order, or both beyond the type. A range of its two
    /// bounds as they stand, the greater first, once chose a machine type that holds one end
    /// alone, and lowering refused the program the checker had passed (`core-calculus.md`,
    /// item 4).
    #[test]
    fn test_a_refinement_of_no_value_lowers_as_its_bare_type() {
        let least = "-170141183460469231731687303715884105728";
        let empty = ["0..0", "5..2", "1..=0", "0..-1", &format!("0..{least}")].map(String::from);
        // Bounds in order: no value of a type that ends below 300, or of an unsigned one.
        let beyond = |w: mente_sema::types::IntTy| {
            [
                ("300..=400", ["u8", "i8"].contains(&w.name)),
                ("-5..=-1", !w.signed),
            ]
            .into_iter()
            .filter(|(_, none)| *none)
            .map(|(r, _)| r.to_string())
        };
        let bodies = [
            "x + w",
            "w - x",
            "x * w",
            "w / x",
            "x % w",
            "-w",
            "if x == 0 { x } else { w }",
            "[x, w][0]",
        ];
        let checked = |x: &str, w: &str, body: &str| {
            mente_sema::check_program_without_proofs(&format!(
                "module m\nfn f(x: {x}, w: {w}) -> i128 = {body}\n"
            ))
        };
        for body in bodies {
            let mut lowered = 0;
            for x in mente_sema::types::INT_TYPES {
                for w in mente_sema::types::INT_TYPES {
                    let bare = checked(x.name, w.name, body).is_ok();
                    for r in empty.iter().cloned().chain(beyond(w)) {
                        let w = format!("{}[{}]", w.name, r);
                        let m = checked(x.name, &w, body);
                        assert_eq!(m.is_ok(), bare, "`{body}` of {} and {w}", x.name);
                        if let Ok(m) = m {
                            let l = lower(&m).map(|_| ());
                            assert_eq!(l, Ok(()), "`{body}` of {} and {w}", x.name);
                            lowered += 1;
                        }
                    }
                }
            }
            assert!(lowered > 0, "`{body}` checks for some pair of types");
        }
    }

    /// A compound assignment's place has the static range the checker gave it, a name's declared
    /// refinement's and an element's its type's: what the checker passes is lowered, for every
    /// pair of types. Lowering once gave a refined name its type's range, and refused
    /// `y *= c * d` for a `y: u64[0..=1]`, which the checker had passed
    /// (`core-calculus.md`, item 4).
    #[test]
    fn test_a_compound_assignment_reads_its_place_in_the_checkers_range() {
        let checked = |w: &str, x: &str, statement: &str| {
            mente_sema::check_program_without_proofs(&format!(
                "module m\nfn f(mut w: {w}, mut a: [1]{w}, x: {x}, y: {x}) {{ {statement} }}\n"
            ))
        };
        let mut narrower = 0;
        for statement in ["w += x * y", "w -= x * y", "w *= x * y", "a[0] *= x * y"] {
            for x in mente_sema::types::INT_TYPES {
                for w in mente_sema::types::INT_TYPES {
                    let bare = checked(w.name, x.name, statement).is_ok();
                    for r in ["0..2", "5..2", "300..=400"] {
                        let w = format!("{}[{}]", w.name, r);
                        if let Ok(m) = checked(&w, x.name, statement) {
                            let l = lower(&m).map(|_| ());
                            assert_eq!(l, Ok(()), "`{statement}` of {w} and {}", x.name);
                            narrower += usize::from(!bare);
                        }
                    }
                }
            }
        }
        assert!(narrower > 0, "a refinement lets some statement check");
    }

    #[test]
    fn test_machine_types_are_the_narrowest_that_hold_a_range() {
        let n = Num::from_i128;
        assert_eq!(machine(n(-1), n(5)), Some(IntTy::new(64, true)));
        assert_eq!(
            machine(n(0), Num::new(false, u128::from(u64::MAX))),
            Some(IntTy::new(64, false))
        );
        assert_eq!(
            machine(n(-1), Num::new(false, u128::from(u64::MAX))),
            Some(IntTy::new(128, true))
        );
        assert_eq!(
            machine(n(0), Num::new(false, u128::MAX)),
            Some(IntTy::new(128, false))
        );
        assert_eq!(machine(n(-1), Num::new(false, u128::MAX)), None);
        assert_eq!(
            IntTy::new(8, false).common(IntTy::new(64, true)),
            Some(IntTy::new(64, true))
        );
        assert_eq!(
            IntTy::new(64, false).common(IntTy::new(8, true)),
            Some(IntTy::new(128, true))
        );
        assert_eq!(IntTy::new(128, false).common(IntTy::new(8, true)), None);
        assert_eq!(
            IntTy::new(16, true).common(IntTy::new(32, true)),
            Some(IntTy::new(32, true))
        );
    }

    /// The kinds of the checks in the lowered function `name`, sorted: each `Check`'s trap kind,
    /// and `checked` for an operation that traps by itself.
    /// A literal's negation is a constant in MIR where it fits the type it is checked against,
    /// or is not checked: on a literal without a suffix and with one of every type, `i128`'s
    /// smallest value and `-0_u128` included (`checked::negated_literal`). `-5_u128` does not
    /// fit, and keeps its check, the checked `0 - 5`, which Tier 1 proves always traps.
    #[test]
    fn test_a_literals_negation_is_a_constant_where_it_fits() {
        let src = "module m
pub fn bare(x: u8) -> i16 = x + -5
pub fn on_u8(x: u8) -> i16 = x + -5_u8
pub fn on_u64(x: u64) -> i128 = x + -5_u64
pub fn on_i8(x: i8) -> i16 = x + -5_i8
pub fn on_i128(x: i128) -> i128 = x + -5_i128
pub fn least() -> i128 = -170141183460469231731687303715884105728
pub fn on_u128() -> u128 = -0_u128
pub fn five() -> u128 = -5_u128
";
        let lowered = lower(&mente_sema::check_program_without_proofs(src).unwrap()).unwrap();
        // The negations and the checked subtractions of function `name`.
        let operations = |name: &str| {
            let f = lowered.module.functions.iter().find(|f| f.name == name);
            let ops = &f.unwrap().ops;
            let negations = ops.iter().filter(|op| matches!(op, Op::Neg));
            let checked = ops.iter().filter(|op| {
                matches!(
                    op,
                    Op::Arith {
                        op: ArithOp::Sub,
                        trap: Some(_)
                    }
                )
            });
            (negations.count(), checked.count())
        };
        for (name, n) in [
            ("bare", (0, 0)),
            ("on_u8", (0, 0)),
            ("on_u64", (0, 0)),
            ("on_i8", (0, 0)),
            ("on_i128", (0, 0)),
            ("least", (0, 0)),
            ("on_u128", (0, 0)),
            ("five", (0, 1)),
        ] {
            assert_eq!(operations(name), n, "{}", name);
        }
        let refused = mente_sema::check_program(src).unwrap_err();
        let codes: Vec<_> = refused.iter().map(|d| d.code).collect();
        assert_eq!(codes, ["E0508"]);
    }

    fn checks(lowered: &Lowered, name: &str) -> Vec<String> {
        let f = lowered
            .module
            .functions
            .iter()
            .find(|f| f.name == name)
            .unwrap_or_else(|| panic!("no function {name}"));
        let mut kinds: Vec<String> = f
            .ops
            .iter()
            .filter_map(|op| match op {
                Op::Check { trap } | Op::Guard { trap, .. } => {
                    Some(f.traps[trap.0 as usize].kind.clone())
                }
                Op::Arith { trap: Some(_), .. } | Op::Shl { .. } => Some("checked".to_string()),
                Op::Param
                | Op::Int(_)
                | Op::Bool(_)
                | Op::Arith { trap: None, .. }
                | Op::Neg
                | Op::Bits(_)
                | Op::Not
                | Op::Shr
                | Op::Cmp(_)
                | Op::Cast
                | Op::Assume(_)
                | Op::Slot { .. }
                | Op::Elem { .. }
                | Op::Load
                | Op::Store
                | Op::Copy { .. }
                | Op::Call(_)
                | Op::Enter { .. } => None,
            })
            .collect();
        kinds.sort();
        kinds
    }

    /// Where Tier 1 proves a narrowing, an index, a divisor, a shift amount or a 128-bit
    /// operation, its check is left out of MIR; where it does not, the check stays, and so does
    /// every check of an entry, whose arguments come from outside the program, already narrowed.
    #[test]
    fn test_tier1_proofs_leave_bounds_and_overflow_checks_out_of_mir() {
        let src = "module m
pub fn get(xs: [4]u8, i: usize[0..4]) -> u8 = xs[i]
pub fn any(xs: [4]u8, i: usize) -> u8 = xs[i]
pub fn half(x: u8) -> u8 = x / 2
pub fn div(x: u8, y: u8) -> u8 = x / y
pub fn sdiv(x: i8, y: i8) -> i8 = x / y
pub fn sh(x: u8, k: u8[0..8]) -> u8 = x >> k
pub fn shk(x: u8, k: u8) -> u8 = x >> k
pub fn sum(a: u8[0..100], b: u8[0..100]) -> u8 = a + b
pub fn add(a: u8, b: u8) -> u8 = a + b
pub fn big(a: i128[0..10], b: i128[0..10]) -> i128 = a * b
pub fn huge(a: i128, b: i128) -> i128 = a * b
pub fn mix(xs: [4]u8, i: usize, k: usize[0..4]) -> u8 {
  val a: u8 = xs[k]
  val b: u8 = xs[i]
  a & b
}
pub fn mask(a: u8[0..100], b: u8) -> u8 = (a + 1) & b
pub fn mask2(a: u8, b: u8) -> u8 = (a + 1) & b
pub fn arr(x: u8[0..10]) -> [2]u8 = [x + 1, 2]
pub fn rep(x: u8[0..10]) -> [3]u8 = [x + 1; 3]
fn take(v: u8) -> u8 = v
pub fn pass(x: u8[0..10]) -> u8 = take(x + 1)
pub fn pass2(x: u8) -> u8 = take(x + 1)
";
        let proven = lower(&mente_sema::check_program(src).unwrap()).unwrap();
        let unproven = lower(&mente_sema::check_program_without_proofs(src).unwrap()).unwrap();
        let both = |name: &str| (checks(&proven, name), checks(&unproven, name));
        let kinds = |k: &[&str]| k.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let index = "index-out-of-bounds";
        for (name, kept, all) in [
            ("get", &[][..], &[index][..]),
            ("any", &[index], &[index]),
            ("half", &[], &["division-by-zero", "narrowing"]),
            // An unsigned quotient lies within its dividend's type: a divisor that is zero
            // traps first. A signed one may not, as -128 / -1 shows.
            (
                "div",
                &["division-by-zero"],
                &["division-by-zero", "narrowing"],
            ),
            (
                "sdiv",
                &["division-by-zero", "narrowing"],
                &["division-by-zero", "narrowing"],
            ),
            ("sh", &[], &["shift-amount"]),
            ("shk", &["shift-amount"], &["shift-amount"]),
            ("sum", &[], &["narrowing"]),
            ("add", &["narrowing"], &["narrowing"]),
            ("big", &[], &["checked"]),
            ("huge", &["checked"], &["checked"]),
            ("mix", &[index], &[index, index]),
            ("mask", &[], &["narrowing"]),
            ("mask2", &["narrowing"], &["narrowing"]),
            ("arr", &[], &["narrowing", "narrowing"]),
            ("rep", &[], &["narrowing"]),
            ("pass", &[], &["narrowing"]),
            ("pass2", &["narrowing"], &["narrowing"]),
        ] {
            assert_eq!(both(name), (kinds(kept), kinds(all)), "{name}");
        }
        // An entry takes its arguments already narrowed into their types, by whoever calls it.
        assert_eq!(checks(&proven, "enter half"), kinds(&[]));
    }

    /// Where Tier 1 proves a refinement, a `requires` or `ensures` clause, a loop invariant or
    /// a `decreases` measure, its check is left out of MIR, clause by clause: a clause outside
    /// the Tier-1 fragment, which it does not prove, keeps its check, and so does an entry.
    #[test]
    fn test_tier1_proofs_leave_contract_checks_out_of_mir() {
        let src = "module m
fn need(x: u8) -> u8
  requires x > 2
= x - 1
pub fn use_need(x: u8[5..10]) -> u8 = need(x)
fn small(k: u8[0..10]) -> u8 = k
pub fn give(x: u8[0..5]) -> u8 = small(x)
pub fn land(x: u8[0..5]) -> u8[0..10] = x
fn bump(mut k: u8[0..10]) {
  guard k < 9 else {
    return
  }
  k += 1
}
pub fn twice(x: u8[0..5]) -> u8 {
  var k: u8[0..10] = x
  bump(mut k)
  k
}
pub fn count(n: u8) -> u8 {
  var i: u8 = 0
  while i < n invariant i <= n and n >= 0 decreases n - i {
    i += 1
  }
  i
}
fn down(n: u8) -> u8
  decreases n
= if n == 0 { 0 } else { down(n - 1) }
pub fn start(n: u8) -> u8 = down(n)
pub fn pos(x: u8) -> u8
  ensures result >= x
= x
@checked
fn both(x: u8, y: u8) -> u8
  requires x * y < 100
  requires x < 50
= x
pub fn call_both(x: u8[0..5], y: u8[0..5]) -> u8 = both(x, y)
";
        let proven = lower(&mente_sema::check_program(src).unwrap()).unwrap();
        let unproven = lower(&mente_sema::check_program_without_proofs(src).unwrap()).unwrap();
        let both = |name: &str| (checks(&proven, name), checks(&unproven, name));
        let kinds = |k: &[&str]| k.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let (refinement, decreases) = ("refinement", "decreases");
        for (name, kept, all) in [
            ("use_need", &[][..], &["requires"][..]),
            ("give", &[], &[refinement]),
            ("land", &[], &[refinement]),
            ("twice", &[], &[refinement, refinement, refinement]),
            (
                "count",
                &[],
                &[decreases, decreases, "invariant", "narrowing", "narrowing"],
            ),
            (
                "down",
                &[],
                &[decreases, decreases, "narrowing", "narrowing"],
            ),
            ("start", &[], &[decreases]),
            ("pos", &[], &["ensures"]),
            ("call_both", &["requires"], &["requires", "requires"]),
        ] {
            assert_eq!(both(name), (kinds(kept), kinds(all)), "{name}");
        }
        // An entry checks its arguments' refinements whatever Tier 1 proves; their narrowing
        // into their types is its caller's.
        assert_eq!(checks(&proven, "enter give"), kinds(&[refinement]));
    }
}
