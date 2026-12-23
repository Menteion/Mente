//! The syntax tree of one function (`spec/grammar.md`, items 4 to 7, and the parts of items 10
//! to 12 that M2's structs bring), and of one struct declaration.
//!
//! The nodes of a function live in the tables of its [`Tree`] and refer to each other by index,
//! as `MirRegionSoA` does, so the tree has no pointers and no lifetimes. A node keeps the span
//! of the text it was parsed from. [`Tree::render_expr`] prints an expression in one canonical
//! form, fully parenthesised, which the tests compare against. A struct declaration keeps its
//! fields' types in a tree of its own ([`StructSyntax`]).

use crate::Span;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ExprId(pub u32);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct StmtId(pub u32);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct BlockId(pub u32);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct TypeId(pub u32);

/// The node tables of one function.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Tree {
    pub exprs: Vec<Expr>,
    pub stmts: Vec<Stmt>,
    pub blocks: Vec<Block>,
    pub types: Vec<TypeExpr>,
}

/// How many nodes of each table a tree holds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub exprs: usize,
    pub stmts: usize,
    pub blocks: usize,
    pub types: usize,
}

/// A node of a tree, by its index: an expression, a statement, a block or a type.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Node {
    E(u32),
    S(u32),
    B(u32),
    T(u32),
}

impl Node {
    /// The levels the node adds to what it holds: an expression, a block or a type one, and a
    /// statement none, since it only wraps what it holds. The one definition of a level, which
    /// [`Heights`] and [`Tree::cut`] read.
    fn level(self) -> u32 {
        u32::from(!matches!(self, Node::S(_)))
    }
}

/// The height of each node of a tree, each computed once and without recursion: an expression, a
/// block or a type counts one level and a statement none, since it only wraps what it holds. The
/// one definition of a node's height, which [`Tree::too_deep`] asks of every node and the parser
/// of each operand a loop nests one level deeper as the tree grows (`Parser::nests` in
/// `body.rs`), so that the work of both stays linear in the tree.
#[derive(Debug, Default)]
pub(crate) struct Heights {
    known: [Vec<Option<u32>>; 4],
    /// A walk's nodes still to visit, and a node's children, kept from one walk to the next.
    stack: Vec<(Node, bool)>,
    kids: Vec<Node>,
}

impl Heights {
    /// The height of `root`, working out each node below it not yet known and calling `known`
    /// with each, children before their parent.
    pub(crate) fn walk(
        &mut self,
        tree: &Tree,
        root: Node,
        mut known: impl FnMut(Node, u32),
    ) -> u32 {
        let sizes = [
            tree.exprs.len(),
            tree.stmts.len(),
            tree.blocks.len(),
            tree.types.len(),
        ];
        // A tree only grows while it is read, so this only adds the slots of its new nodes.
        for (table, size) in self.known.iter_mut().zip(sizes) {
            table.resize(size, None);
        }
        let mut stack = std::mem::take(&mut self.stack);
        let mut kids = std::mem::take(&mut self.kids);
        stack.clear();
        stack.push((root, false));
        while let Some((n, expanded)) = stack.pop() {
            if self.get(n).is_some() {
                continue;
            }
            tree.children(n, &mut kids);
            if expanded {
                let below = kids.iter().filter_map(|c| self.get(*c)).max().unwrap_or(0);
                let h = below + n.level();
                let (k, i) = Heights::slot(n);
                self.known[k][i] = Some(h);
                known(n, h);
            } else {
                stack.push((n, true));
                for &c in &kids {
                    if self.get(c).is_none() {
                        stack.push((c, false));
                    }
                }
            }
        }
        (self.stack, self.kids) = (stack, kids);
        self.get(root).unwrap_or(0)
    }

    fn slot(n: Node) -> (usize, usize) {
        match n {
            Node::E(i) => (0, i as usize),
            Node::S(i) => (1, i as usize),
            Node::B(i) => (2, i as usize),
            Node::T(i) => (3, i as usize),
        }
    }

    fn get(&self, n: Node) -> Option<u32> {
        let (k, i) = Heights::slot(n);
        self.known[k].get(i).copied().flatten()
    }
}

/// The nodes of a subtree ([`Tree::subtree`]), each kind in an order of its own.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Subtree {
    pub exprs: Vec<ExprId>,
    pub stmts: Vec<StmtId>,
    pub blocks: Vec<BlockId>,
}

/// What holds an expression or a block directly.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Holder {
    Expr(ExprId),
    Stmt(StmtId),
}

/// What holds each node of a tree ([`Tree::holders`]), by the node's index: none for a node no
/// other holds, as a function's body or a contract clause's expression is.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Holders {
    pub exprs: Vec<Option<Holder>>,
    pub blocks: Vec<Option<Holder>>,
    /// Only a block holds a statement.
    pub stmts: Vec<Option<BlockId>>,
}

impl Tree {
    /// How many nodes of each table it holds.
    pub fn counts(&self) -> Counts {
        Counts {
            exprs: self.exprs.len(),
            stmts: self.stmts.len(),
            blocks: self.blocks.len(),
            types: self.types.len(),
        }
    }

    /// The first nodes of each table, as many as `c` counts: a function's header, whose nodes
    /// the parser builds before its body's ([`FnSyntax::header`]).
    pub fn prefix(&self, c: Counts) -> Tree {
        let first = |n: usize, len: usize| n.min(len);
        Tree {
            exprs: self.exprs[..first(c.exprs, self.exprs.len())].to_vec(),
            stmts: self.stmts[..first(c.stmts, self.stmts.len())].to_vec(),
            blocks: self.blocks[..first(c.blocks, self.blocks.len())].to_vec(),
            types: self.types[..first(c.types, self.types.len())].to_vec(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnaryOp {
    /// `-x`
    Neg,
    /// `~x`
    BitNot,
    /// `not x`
    Not,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BinaryOp {
    Or,
    And,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    BitOr,
    BitXor,
    BitAnd,
    Shl,
    Shr,
    Add,
    Sub,
    Mul,
    Div,
    Rem,
}

impl BinaryOp {
    /// The operator as it is written.
    pub fn symbol(self) -> &'static str {
        match self {
            BinaryOp::Or => "or",
            BinaryOp::And => "and",
            BinaryOp::Eq => "==",
            BinaryOp::Ne => "!=",
            BinaryOp::Lt => "<",
            BinaryOp::Le => "<=",
            BinaryOp::Gt => ">",
            BinaryOp::Ge => ">=",
            BinaryOp::BitOr => "|",
            BinaryOp::BitXor => "^",
            BinaryOp::BitAnd => "&",
            BinaryOp::Shl => "<<",
            BinaryOp::Shr => ">>",
            BinaryOp::Add => "+",
            BinaryOp::Sub => "-",
            BinaryOp::Mul => "*",
            BinaryOp::Div => "/",
            BinaryOp::Rem => "%",
        }
    }
}

/// `=` or a compound assignment; the compound ones carry their operator.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AssignOp {
    Set,
    Compound(BinaryOp),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Arg {
    /// `f(mut x)`: the argument is a place the call may change.
    pub is_mut: bool,
    pub value: ExprId,
}

/// A field's value where a struct is built: `name: value`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FieldInit {
    pub name: String,
    pub name_span: Span,
    pub value: ExprId,
}

/// What follows a variant's name where it is built.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Payload {
    /// `Name.A`, without parentheses.
    None,
    /// `Name.B(field: value, ...)`.
    Named(Vec<FieldInit>),
    /// `a.b(value, ...)`: a call on a receiver, or a variant built by position, which name
    /// resolution tells apart.
    Positional(Vec<Arg>),
}

/// One arm of a `match`: a pattern, and the expression or block it runs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Arm {
    pub pattern: Pattern,
    pub body: ArmBody,
    /// From the pattern to the end of the arm.
    pub span: Span,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArmBody {
    Expr(ExprId),
    Block(BlockId),
}

impl From<ArmBody> for Body {
    fn from(arm: ArmBody) -> Body {
        match arm {
            ArmBody::Expr(e) => Body::Expr(e),
            ArmBody::Block(b) => Body::Block(b),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pattern {
    pub kind: PatternKind,
    pub span: Span,
}

/// A pattern of M2 (`grammar.md`, item 12), none nested in another.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PatternKind {
    /// `Name.A`, or `Name.B(field: x, other: _)`, whose bindings are `None` without parentheses.
    Variant {
        enum_name: String,
        name: String,
        name_span: Span,
        bindings: Option<Vec<PatBinding>>,
    },
    /// An integer literal, with `-` before it or not, and its suffix when it has one.
    Int {
        negative: bool,
        value: u128,
        suffix: Option<String>,
    },
    Bool(bool),
    /// `_`.
    Wildcard,
}

/// One binding of a variant pattern: `field: name` or `field: _`; a binding written without
/// its field's name, by position, has none.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PatBinding {
    pub field: Option<(String, Span)>,
    /// The name it binds, or `None` for `_`.
    pub name: Option<String>,
    pub name_span: Span,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExprKind {
    /// An integer literal: its value, and its suffix when it has one (`u8` for `255_u8`).
    Int {
        value: u128,
        suffix: Option<String>,
    },
    Bool(bool),
    Name(String),
    /// `todo("reason")`.
    Todo(String),
    /// `unreachable("reason")`.
    Unreachable(String),
    Unary {
        op: UnaryOp,
        operand: ExprId,
    },
    Binary {
        op: BinaryOp,
        lhs: ExprId,
        rhs: ExprId,
    },
    Index {
        base: ExprId,
        index: ExprId,
    },
    /// `a.name`: an array's `len`, or a struct's field.
    Field {
        base: ExprId,
        name: String,
    },
    /// `f(a, b)`, whose arguments are positional.
    Call {
        callee: String,
        args: Vec<Arg>,
    },
    /// `Name(field: value, ...)`, whose arguments are named: a struct being built.
    Construct {
        name: String,
        fields: Vec<FieldInit>,
    },
    /// `Name.A` or `Name.B(field: value, ...)`: a variant of an enum being built. The parser
    /// writes `a.b(...)`, `a` a name, so; name resolution writes `a.b` so where it finds `a` an
    /// enum (`grammar.md`, item 12), and reports a call on any other receiver.
    Variant {
        enum_name: String,
        enum_span: Span,
        name: String,
        name_span: Span,
        payload: Payload,
    },
    /// `match scrutinee { pattern => arm ... }`.
    Match {
        scrutinee: ExprId,
        arms: Vec<Arm>,
    },
    Array(Vec<ExprId>),
    /// `[value; count]`, with `count` an integer literal.
    Repeat {
        value: ExprId,
        count: u128,
    },
    If {
        cond: ExprId,
        then: BlockId,
        otherwise: Option<Else>,
    },
    /// What a diagnostic replaced; nothing is checked inside it.
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Else {
    Block(BlockId),
    /// `else if ...`
    If(ExprId),
}

impl ExprKind {
    /// What an expression of this kind does with control by its kind alone
    /// ([`Control`]). Written with no wildcard, so that a new kind does not compile until it
    /// says whether it leaves.
    pub fn control(&self) -> Control {
        match self {
            ExprKind::Todo(_) | ExprKind::Unreachable(_) => Control::Traps,
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Name(_)
            | ExprKind::Unary { .. }
            | ExprKind::Binary { .. }
            | ExprKind::Index { .. }
            | ExprKind::Field { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => Control::Goes,
        }
    }

    /// Whether this is an array literal, its elements written out or repeated.
    pub fn is_array_literal(&self) -> bool {
        match self {
            ExprKind::Array(_) | ExprKind::Repeat { .. } => true,
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Binary { .. }
            | ExprKind::Index { .. }
            | ExprKind::Field { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Match { .. }
            | ExprKind::If { .. }
            | ExprKind::Error => false,
        }
    }

    /// Whether this chooses its value among branches where it is evaluated: an `if` or a
    /// `match`, whose value a `guard` that repeats it says nothing of.
    pub fn is_choice(&self) -> bool {
        match self {
            ExprKind::If { .. } | ExprKind::Match { .. } => true,
            ExprKind::Int { .. }
            | ExprKind::Bool(_)
            | ExprKind::Name(_)
            | ExprKind::Todo(_)
            | ExprKind::Unreachable(_)
            | ExprKind::Unary { .. }
            | ExprKind::Binary { .. }
            | ExprKind::Index { .. }
            | ExprKind::Field { .. }
            | ExprKind::Call { .. }
            | ExprKind::Construct { .. }
            | ExprKind::Variant { .. }
            | ExprKind::Array(_)
            | ExprKind::Repeat { .. }
            | ExprKind::Error => false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Expr {
    pub kind: ExprKind,
    /// From its first token to its last, the parentheses around its operands included and those
    /// around it left out.
    pub span: Span,
    /// The span with the parentheses around it: what a fix that quotes, moves or replaces the
    /// expression takes, so that what the program groups stays grouped.
    pub written: Span,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StmtKind {
    /// `val name = init` or `var name: ty = init`.
    Binding {
        is_var: bool,
        name: String,
        name_span: Span,
        ty: Option<TypeId>,
        init: ExprId,
    },
    Assign {
        place: ExprId,
        op: AssignOp,
        value: ExprId,
    },
    While {
        cond: ExprId,
        invariants: Vec<ExprId>,
        decreases: Vec<ExprId>,
        body: BlockId,
    },
    Guard {
        cond: ExprId,
        otherwise: BlockId,
    },
    Return(Option<ExprId>),
    Break,
    Continue,
    /// `_ = e`: a value discarded on purpose.
    Discard(ExprId),
    Expr(ExprId),
}

impl StmtKind {
    /// What a statement of this kind does with control by its kind alone ([`Control`]).
    /// Written with no wildcard, so that a new kind does not compile until it says whether it
    /// leaves.
    pub fn control(&self) -> Control {
        match self {
            StmtKind::Return(_) => Control::Leaves(Leave::Return),
            StmtKind::Break => Control::Leaves(Leave::Break),
            StmtKind::Continue => Control::Leaves(Leave::Continue),
            StmtKind::While { .. } => Control::Loops,
            StmtKind::Binding { .. }
            | StmtKind::Assign { .. }
            | StmtKind::Guard { .. }
            | StmtKind::Discard(_)
            | StmtKind::Expr(_) => Control::Goes,
        }
    }
}

/// How a node leaves what holds it other than by a trap ([`Tree::leaves`]): its function, or
/// the loop it targets ([`Tree::loop_targets`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Leave {
    Return,
    Break,
    Continue,
}

/// What a node does with control by its kind alone, apart from what it holds
/// (`core-calculus.md`, item 10): the one classification every reader of a leave reads,
/// [`ExprKind::control`] and [`StmtKind::control`]. A kind that always leaves, such as
/// `raise`, is classified `Leaves` where it is added, and every contract clause that holds it is
/// refused (`E0237`) with no reader changed. A kind that only may leave goes on: postfix `!`,
/// which leaves only where its call fails, is `Goes` and holds the `raise` of its kernel
/// translation (`core-calculus.md`, item 16), which [`Tree::leaves`] finds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Control {
    /// Control goes on, through what the node holds, to what follows it.
    Goes,
    /// The run stops with a trap.
    Traps,
    /// Control always leaves what holds the node, and never goes on past it.
    Leaves(Leave),
    /// A loop: a `break` or a `continue` in its body targets it, and one in its condition or
    /// a clause of it targets the loop around it ([`Tree::loop_targets`]).
    Loops,
}

/// A node that leaves ([`Tree::leaves`]): a statement, or an expression.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Site {
    Stmt(StmtId),
    Expr(ExprId),
}

/// One step of what a node does when it runs ([`Tree::evaluated`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// This expression is evaluated, whole.
    Operand(ExprId),
    /// The indexes written in this place are evaluated, from its root outwards
    /// ([`Tree::place`]). The place itself is neither read nor checked yet.
    Indexes(ExprId),
    /// The value this place holds is read, its indexes checked.
    Reads(ExprId),
    /// The value of this operand lands where the node takes it: it is narrowed into the type
    /// and the refinement of that place, the refinement of an array literal's element aside,
    /// which waits for the outermost literal ([`Tree::lands_with`]).
    Lands(ExprId),
    /// The node does what its kind does with the values so far: an operator is computed, an
    /// index checked, a function called, a name read, a binding declared, control left.
    Acts,
    /// This place is written, its indexes checked and its refinement entered.
    Writes(ExprId),
    /// This part of the node runs on a condition, or more than once: a branch, an arm, the
    /// right side of an `and` or an `or`, and each part of a loop.
    Region(Body),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stmt {
    pub kind: StmtKind,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Block {
    pub stmts: Vec<StmtId>,
    pub span: Span,
}

/// A refinement bound: an integer literal, a name, or `name.len`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Bound {
    Int { negative: bool, value: u128 },
    Name(String),
    Len(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refinement {
    pub lo: Bound,
    pub hi: Bound,
    /// Where the lower bound is written, and where the upper: of `name.len`, its name.
    pub at: (Span, Span),
    /// `..=` rather than `..`.
    pub inclusive: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TypeKind {
    /// An integer type by name (`u8`, `usize`), with its refinement.
    Int {
        name: String,
        refinement: Option<Refinement>,
    },
    Bool,
    Array {
        len: u128,
        elem: TypeId,
    },
    /// A type named by a declaration of the module: a struct, or an enum until name resolution
    /// finds it one.
    Named(String),
    /// An enum of the module, as name resolution finds a named type to be.
    Enum(String),
    /// What a diagnostic replaced.
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TypeExpr {
    pub kind: TypeKind,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Param {
    pub is_mut: bool,
    pub name: String,
    pub name_span: Span,
    pub ty: TypeId,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContractKind {
    Requires,
    Ensures,
    Decreases,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Contract {
    pub kind: ContractKind,
    pub expr: ExprId,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Body {
    Block(BlockId),
    /// `= expression`
    Expr(ExprId),
}

/// One function, parsed under M1's grammar.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FnSyntax {
    /// From `fn` to the end of its body: the text [`crate::parse_text`] reads it again from.
    pub span: Span,
    pub name: String,
    pub name_span: Span,
    pub params: Vec<Param>,
    pub result: Option<TypeId>,
    pub contracts: Vec<Contract>,
    /// The `=` before an expression body; none before a block.
    pub equals: Option<Span>,
    pub body: Option<Body>,
    pub tree: Tree,
    /// How many nodes of each table of `tree` its parameters, result and clauses take: the
    /// parser builds them before the body, so they are the first ones, and a caller can be given
    /// them alone ([`Tree::prefix`]).
    pub header: Counts,
}

/// One field of a struct declaration.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FieldSyntax {
    pub is_pub: bool,
    pub name: String,
    pub name_span: Span,
    pub ty: TypeId,
}

/// One struct declaration (`grammar.md`, item 10): its fields in the order written, their types
/// in its own tree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StructSyntax {
    pub name: String,
    pub name_span: Span,
    pub fields: Vec<FieldSyntax>,
    pub tree: Tree,
}

/// One variant of an enum declaration: its name, and its payload's fields in the order written,
/// none for a variant that holds nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VariantSyntax {
    pub name: String,
    pub name_span: Span,
    pub fields: Vec<FieldSyntax>,
}

/// One enum declaration (`grammar.md`, item 10): its variants in the order written, their
/// payloads' types in its own tree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnumSyntax {
    pub name: String,
    pub name_span: Span,
    pub variants: Vec<VariantSyntax>,
    pub tree: Tree,
}

impl Tree {
    pub fn expr(&self, id: ExprId) -> &Expr {
        &self.exprs[id.0 as usize]
    }

    pub fn stmt(&self, id: StmtId) -> &Stmt {
        &self.stmts[id.0 as usize]
    }

    pub fn block(&self, id: BlockId) -> &Block {
        &self.blocks[id.0 as usize]
    }

    pub fn ty(&self, id: TypeId) -> &TypeExpr {
        &self.types[id.0 as usize]
    }

    /// The nodes `n` holds directly, written into `out`: the one place the shape of the tree is
    /// read node by node, for [`Heights`] and [`Tree::subtree`].
    fn children(&self, n: Node, out: &mut Vec<Node>) {
        out.clear();
        match n {
            Node::E(i) => match &self.exprs[i as usize].kind {
                ExprKind::Unary { operand, .. } => out.push(Node::E(operand.0)),
                ExprKind::Binary { lhs, rhs, .. } => {
                    out.extend([Node::E(lhs.0), Node::E(rhs.0)]);
                }
                ExprKind::Index { base, index } => {
                    out.extend([Node::E(base.0), Node::E(index.0)]);
                }
                ExprKind::Field { base, .. } => out.push(Node::E(base.0)),
                ExprKind::Call { args, .. } => {
                    out.extend(args.iter().map(|a| Node::E(a.value.0)));
                }
                ExprKind::Construct { fields, .. } => {
                    out.extend(fields.iter().map(|f| Node::E(f.value.0)));
                }
                ExprKind::Variant { payload, .. } => match payload {
                    Payload::None => {}
                    Payload::Named(fields) => {
                        out.extend(fields.iter().map(|f| Node::E(f.value.0)));
                    }
                    Payload::Positional(args) => {
                        out.extend(args.iter().map(|a| Node::E(a.value.0)));
                    }
                },
                ExprKind::Match { scrutinee, arms } => {
                    out.push(Node::E(scrutinee.0));
                    out.extend(arms.iter().map(|a| match a.body {
                        ArmBody::Expr(e) => Node::E(e.0),
                        ArmBody::Block(b) => Node::B(b.0),
                    }));
                }
                ExprKind::Array(items) => out.extend(items.iter().map(|e| Node::E(e.0))),
                ExprKind::Repeat { value, .. } => out.push(Node::E(value.0)),
                ExprKind::If {
                    cond,
                    then,
                    otherwise,
                } => {
                    out.extend([Node::E(cond.0), Node::B(then.0)]);
                    match otherwise {
                        Some(Else::Block(b)) => out.push(Node::B(b.0)),
                        Some(Else::If(e)) => out.push(Node::E(e.0)),
                        None => {}
                    }
                }
                ExprKind::Int { .. }
                | ExprKind::Bool(_)
                | ExprKind::Name(_)
                | ExprKind::Todo(_)
                | ExprKind::Unreachable(_)
                | ExprKind::Error => {}
            },
            Node::S(i) => match &self.stmts[i as usize].kind {
                StmtKind::Binding { ty, init, .. } => {
                    out.extend(ty.map(|t| Node::T(t.0)));
                    out.push(Node::E(init.0));
                }
                StmtKind::Assign { place, value, .. } => {
                    out.extend([Node::E(place.0), Node::E(value.0)]);
                }
                StmtKind::While {
                    cond,
                    invariants,
                    decreases,
                    body,
                } => {
                    out.push(Node::E(cond.0));
                    out.extend(invariants.iter().chain(decreases).map(|e| Node::E(e.0)));
                    out.push(Node::B(body.0));
                }
                StmtKind::Guard { cond, otherwise } => {
                    out.extend([Node::E(cond.0), Node::B(otherwise.0)]);
                }
                StmtKind::Return(Some(e)) | StmtKind::Discard(e) | StmtKind::Expr(e) => {
                    out.push(Node::E(e.0));
                }
                // Named, with no wildcard, so that a kind added later does not compile until it
                // says what it holds: what it does not name is outside every subtree, and so
                // outside every search for a leave in a clause (`Tree::leaves`).
                StmtKind::Return(None) | StmtKind::Break | StmtKind::Continue => {}
            },
            Node::B(i) => out.extend(self.blocks[i as usize].stmts.iter().map(|s| Node::S(s.0))),
            Node::T(i) => {
                if let TypeKind::Array { elem, .. } = &self.types[i as usize].kind {
                    out.push(Node::T(elem.0));
                }
            }
        }
    }

    /// What the node `at` does when it runs, step by step, in the order of
    /// `core-calculus.md`, items 7 and 10: the one definition of the order of evaluation the
    /// checker reads. The reference interpreter and the independent SMT encoding, which check
    /// the other paths, never read it: a test holds it to the interpreter's own order instead
    /// (`mente-cli`, `mir_run::differential::order`). Written with no wildcard, so that a new kind does not
    /// compile until it says what it evaluates, and in which order.
    ///
    /// A loop's steps are one round's: its invariants, its condition, its measure and its body,
    /// each a region. A variant built by position, which is refused (`E0226`), means what it
    /// means built by name.
    pub fn evaluated(&self, at: Site) -> Vec<Step> {
        let mut out = Vec::new();
        let field = |out: &mut Vec<Step>, f: &FieldInit| {
            out.extend([Step::Operand(f.value), Step::Lands(f.value)]);
        };
        let argument = |out: &mut Vec<Step>, a: &Arg| {
            if a.is_mut {
                out.extend([Step::Indexes(a.value), Step::Reads(a.value)]);
            } else {
                out.push(Step::Operand(a.value));
            }
        };
        let marked = |args: &[Arg]| {
            args.iter()
                .filter(|a| a.is_mut)
                .map(|a| Step::Writes(a.value))
                .collect::<Vec<Step>>()
        };
        match at {
            Site::Expr(e) => match &self.expr(e).kind {
                ExprKind::Int { .. }
                | ExprKind::Bool(_)
                | ExprKind::Name(_)
                | ExprKind::Todo(_)
                | ExprKind::Unreachable(_)
                | ExprKind::Error => out.push(Step::Acts),
                ExprKind::Unary { operand, .. } => {
                    out.extend([Step::Operand(*operand), Step::Acts]);
                }
                ExprKind::Binary { op, lhs, rhs } => match op {
                    BinaryOp::And | BinaryOp::Or => {
                        out.extend([Step::Operand(*lhs), Step::Region(Body::Expr(*rhs))]);
                    }
                    BinaryOp::Eq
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
                    | BinaryOp::Rem => {
                        out.extend([Step::Operand(*lhs), Step::Operand(*rhs), Step::Acts]);
                    }
                },
                ExprKind::Index { base, index } => {
                    out.extend([Step::Operand(*base), Step::Operand(*index), Step::Acts]);
                }
                ExprKind::Field { base, .. } => out.extend([Step::Operand(*base), Step::Acts]),
                // Every argument is evaluated before the first lands in its parameter, and the
                // places of the `mut` ones are written once the call has returned.
                ExprKind::Call { args, .. } => {
                    args.iter().for_each(|a| argument(&mut out, a));
                    out.extend(args.iter().map(|a| Step::Lands(a.value)));
                    out.push(Step::Acts);
                    out.extend(marked(args));
                }
                // Each field lands before the next is evaluated.
                ExprKind::Construct { fields, .. } => {
                    fields.iter().for_each(|f| field(&mut out, f));
                    out.push(Step::Acts);
                }
                ExprKind::Variant { payload, .. } => {
                    match payload {
                        Payload::None => {}
                        Payload::Named(fields) => fields.iter().for_each(|f| field(&mut out, f)),
                        Payload::Positional(args) => {
                            for a in args {
                                argument(&mut out, a);
                                out.push(Step::Lands(a.value));
                            }
                            out.extend(marked(args));
                        }
                    }
                    out.push(Step::Acts);
                }
                ExprKind::Match { scrutinee, arms } => {
                    out.extend([Step::Operand(*scrutinee), Step::Lands(*scrutinee)]);
                    out.extend(arms.iter().map(|a| Step::Region(a.body.into())));
                }
                // Each element lands in the literal's own element type before the next is
                // evaluated.
                ExprKind::Array(items) => {
                    for &i in items {
                        out.extend([Step::Operand(i), Step::Lands(i)]);
                    }
                    out.push(Step::Acts);
                }
                ExprKind::Repeat { value, .. } => {
                    out.extend([Step::Operand(*value), Step::Lands(*value), Step::Acts]);
                }
                ExprKind::If {
                    cond,
                    then,
                    otherwise,
                } => {
                    out.extend([Step::Operand(*cond), Step::Region(Body::Block(*then))]);
                    match otherwise {
                        Some(Else::Block(b)) => out.push(Step::Region(Body::Block(*b))),
                        Some(Else::If(i)) => out.push(Step::Region(Body::Expr(*i))),
                        None => {}
                    }
                }
            },
            Site::Stmt(s) => match &self.stmt(s).kind {
                StmtKind::Binding { init, .. } => {
                    out.extend([Step::Operand(*init), Step::Lands(*init), Step::Acts]);
                }
                StmtKind::Assign { place, op, value } => {
                    out.push(Step::Indexes(*place));
                    match op {
                        AssignOp::Set => out.push(Step::Operand(*value)),
                        AssignOp::Compound(_) => {
                            out.extend([Step::Reads(*place), Step::Operand(*value), Step::Acts]);
                        }
                    }
                    out.extend([Step::Lands(*value), Step::Writes(*place)]);
                }
                StmtKind::While {
                    cond,
                    invariants,
                    decreases,
                    body,
                } => {
                    let every = |e: &ExprId| Step::Region(Body::Expr(*e));
                    out.extend(invariants.iter().map(every));
                    out.push(every(cond));
                    out.extend(decreases.iter().map(every));
                    out.push(Step::Region(Body::Block(*body)));
                }
                StmtKind::Guard { cond, otherwise } => {
                    out.extend([Step::Operand(*cond), Step::Region(Body::Block(*otherwise))]);
                }
                StmtKind::Return(value) => {
                    if let Some(e) = value {
                        out.extend([Step::Operand(*e), Step::Lands(*e)]);
                    }
                    out.push(Step::Acts);
                }
                StmtKind::Break | StmtKind::Continue => out.push(Step::Acts),
                StmtKind::Discard(e) | StmtKind::Expr(e) => out.push(Step::Operand(*e)),
            },
        }
        out
    }

    /// The expression whose landing checks the refinement the value of `e` enters
    /// (`core-calculus.md`, item 4): `e` itself, or, where `e` is an element of an array
    /// literal, the outermost literal it stands in, since an element enters its place's plain
    /// type in its own turn, and its refinement only once the last element of the whole is in.
    /// [`Step::Lands`] of an element is the first of the two alone.
    pub fn lands_with(&self, e: ExprId) -> ExprId {
        let holders = self.holders();
        let mut at = e;
        while let Some(Holder::Expr(h)) = holders.exprs[at.0 as usize] {
            match &self.expr(h).kind {
                ExprKind::Array(_) | ExprKind::Repeat { .. } => at = h,
                ExprKind::Int { .. }
                | ExprKind::Bool(_)
                | ExprKind::Name(_)
                | ExprKind::Todo(_)
                | ExprKind::Unreachable(_)
                | ExprKind::Unary { .. }
                | ExprKind::Binary { .. }
                | ExprKind::Index { .. }
                | ExprKind::Field { .. }
                | ExprKind::Call { .. }
                | ExprKind::Construct { .. }
                | ExprKind::Variant { .. }
                | ExprKind::Match { .. }
                | ExprKind::If { .. }
                | ExprKind::Error => break,
            }
        }
        at
    }

    /// The root of the place `p`, and the indexes written in it, in the order they are
    /// evaluated: from the root outwards.
    pub fn place(&self, p: ExprId) -> (ExprId, Vec<ExprId>) {
        let mut indexes = Vec::new();
        let mut at = p;
        loop {
            match &self.expr(at).kind {
                ExprKind::Index { base, index } => {
                    indexes.push(*index);
                    at = *base;
                }
                ExprKind::Field { base, .. } => at = *base,
                ExprKind::Int { .. }
                | ExprKind::Bool(_)
                | ExprKind::Name(_)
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
                | ExprKind::Error => {
                    indexes.reverse();
                    return (at, indexes);
                }
            }
        }
    }

    /// The expressions, statements and blocks of the subtree `root` heads, `root` included: all
    /// that an evaluation of `root` can reach. Computed without recursion, as
    /// [`Tree::too_deep`] is.
    pub fn subtree(&self, root: ExprId) -> Subtree {
        let mut out = Subtree::default();
        let mut stack = vec![Node::E(root.0)];
        let mut kids = Vec::new();
        while let Some(n) = stack.pop() {
            match n {
                Node::E(i) => out.exprs.push(ExprId(i)),
                Node::S(i) => out.stmts.push(StmtId(i)),
                Node::B(i) => out.blocks.push(BlockId(i)),
                Node::T(_) => {}
            }
            self.children(n, &mut kids);
            stack.extend(kids.iter().copied());
        }
        out
    }

    /// What holds each expression, statement and block of the tree directly.
    pub fn holders(&self) -> Holders {
        let mut out = Holders {
            exprs: vec![None; self.exprs.len()],
            blocks: vec![None; self.blocks.len()],
            stmts: vec![None; self.stmts.len()],
        };
        let mut kids = Vec::new();
        for n in self.nodes() {
            let holder = match n {
                Node::E(i) => Some(Holder::Expr(ExprId(i))),
                Node::S(i) => Some(Holder::Stmt(StmtId(i))),
                Node::B(i) => {
                    for s in &self.blocks[i as usize].stmts {
                        out.stmts[s.0 as usize] = Some(BlockId(i));
                    }
                    None
                }
                Node::T(_) => None,
            };
            self.children(n, &mut kids);
            for k in &kids {
                match k {
                    Node::E(i) => out.exprs[*i as usize] = holder,
                    Node::B(i) => out.blocks[*i as usize] = holder,
                    // A block's statements stand in it above, and a type holds none of these.
                    Node::S(_) | Node::T(_) => {}
                }
            }
        }
        out
    }

    /// The loop each `break` and `continue` of the tree targets, by statement: the one
    /// definition every reader of a jump reads (name resolution's `E0208`, [`Tree::leaves`],
    /// the reference interpreter and the lowering). A jump targets the innermost loop whose body
    /// holds it, and none where no loop's body does; one in a loop's condition or a clause of it
    /// targets the loop around that loop. Every other statement targets none. Computed without
    /// recursion, as [`Tree::subtree`] is.
    pub fn loop_targets(&self) -> Vec<Option<StmtId>> {
        let mut out = vec![None; self.stmts.len()];
        let mut kids = Vec::new();
        let mut held = [
            vec![false; self.exprs.len()],
            vec![false; self.stmts.len()],
            vec![false; self.blocks.len()],
        ];
        for n in self.nodes() {
            self.children(n, &mut kids);
            for &k in &kids {
                match k {
                    Node::E(i) => held[0][i as usize] = true,
                    Node::S(i) => held[1][i as usize] = true,
                    Node::B(i) => held[2][i as usize] = true,
                    Node::T(_) => {}
                }
            }
        }
        let mut stack: Vec<(Node, Option<StmtId>)> = self
            .nodes()
            .filter(|&n| match n {
                Node::E(i) => !held[0][i as usize],
                Node::S(i) => !held[1][i as usize],
                Node::B(i) => !held[2][i as usize],
                Node::T(_) => false,
            })
            .map(|n| (n, None))
            .collect();
        while let Some((n, target)) = stack.pop() {
            if let Node::S(i) = n {
                let kind = &self.stmts[i as usize].kind;
                match kind.control() {
                    Control::Leaves(Leave::Break | Leave::Continue) => out[i as usize] = target,
                    // Every part of the loop named, so that a part added to a loop says which
                    // loop its jumps target.
                    Control::Loops => {
                        if let StmtKind::While {
                            cond,
                            invariants,
                            decreases,
                            body,
                        } = kind
                        {
                            stack.extend(
                                std::iter::once(cond)
                                    .chain(invariants)
                                    .chain(decreases)
                                    .map(|e| (Node::E(e.0), target)),
                            );
                            stack.push((Node::B(body.0), Some(StmtId(i))));
                        }
                        continue;
                    }
                    Control::Leaves(Leave::Return) | Control::Goes | Control::Traps => {}
                }
            }
            self.children(n, &mut kids);
            stack.extend(kids.iter().map(|&k| (k, target)));
        }
        out
    }

    /// The nodes that leave the subtree `root` heads other than by a trap, in the order they
    /// stand: each node whose kind leaves ([`Control::Leaves`]), but a `break` or a
    /// `continue` whose loop ([`Tree::loop_targets`]) stands inside the subtree, which leaves
    /// only that loop. `targets` is the tree's [`Tree::loop_targets`].
    pub fn leaves(&self, root: ExprId, targets: &[Option<StmtId>]) -> Vec<(Site, Leave)> {
        let inside = self.subtree(root);
        let mut held = vec![false; self.stmts.len()];
        for s in &inside.stmts {
            held[s.0 as usize] = true;
        }
        let mut out: Vec<(Site, Leave)> = inside
            .exprs
            .iter()
            .filter_map(|&e| match self.expr(e).kind.control() {
                Control::Leaves(l) => Some((Site::Expr(e), l)),
                Control::Goes | Control::Traps | Control::Loops => None,
            })
            .collect();
        for &s in &inside.stmts {
            match self.stmt(s).kind.control() {
                Control::Leaves(Leave::Return) => out.push((Site::Stmt(s), Leave::Return)),
                Control::Leaves(l @ (Leave::Break | Leave::Continue)) => {
                    if !targets[s.0 as usize].is_some_and(|t| held[t.0 as usize]) {
                        out.push((Site::Stmt(s), l));
                    }
                }
                Control::Goes | Control::Traps | Control::Loops => {}
            }
        }
        out.sort_by_key(|&(at, _)| self.site_span(at).start);
        out
    }

    /// Where the node `at` stands.
    pub fn site_span(&self, at: Site) -> Span {
        match at {
            Site::Stmt(s) => self.stmt(s).span,
            Site::Expr(e) => self.expr(e).span,
        }
    }

    /// The node of the greatest height, an expression, a block or a type counting one level
    /// each, and its height, when the tree is higher than `limit`: the node at exactly
    /// `limit + 1`, the innermost that goes too deep. Computed without recursion, since it
    /// guards every phase that recurses over the tree.
    pub fn too_deep(&self, limit: u32) -> Option<Span> {
        let mut found = None;
        let mut heights = Heights::default();
        for root in self.nodes() {
            heights.walk(self, root, |n, h| {
                if h == limit + 1 && found.is_none() {
                    found = Some(self.span_of(n));
                }
            });
        }
        found
    }

    /// Cuts the tree at `limit` levels, counted from each node no node holds as [`Heights`]
    /// counts them: each expression, block or type at the limit that holds a level below it is
    /// emptied, an expression or a type to `Error` and a block of its statements, and what it
    /// held stands as a tree of its own, cut too. So no node is higher than the limit after it,
    /// and none that was within it changes. The parser's own cut leaves exactly such a node, the
    /// one it could not descend from, holding a placeholder below the limit (`Parser::deeper`),
    /// which this empties. Returns the span of the first node emptied, or `None` when every node
    /// was within the limit.
    pub(crate) fn cut(&mut self, limit: u32) -> Option<Span> {
        let mut held = [
            vec![false; self.exprs.len()],
            vec![false; self.stmts.len()],
            vec![false; self.blocks.len()],
            vec![false; self.types.len()],
        ];
        let mut kids = Vec::new();
        for n in self.nodes() {
            self.children(n, &mut kids);
            for &c in &kids {
                let (k, i) = Heights::slot(c);
                held[k][i] = true;
            }
        }
        let mut stack: Vec<(Node, u32)> = self
            .nodes()
            .filter(|&n| {
                let (k, i) = Heights::slot(n);
                !held[k][i]
            })
            .map(|n| (n, n.level()))
            .collect();
        let mut first = None;
        while let Some((n, at)) = stack.pop() {
            self.children(n, &mut kids);
            if at == limit && n.level() == 1 && self.holds_a_level(&kids) {
                first.get_or_insert(self.span_of(n));
                self.empty(n);
                stack.extend(kids.iter().map(|&c| (c, c.level())));
                continue;
            }
            stack.extend(kids.iter().map(|&c| (c, at + c.level())));
        }
        first
    }

    /// Whether any of `kids` is a level, or holds one through statements alone.
    fn holds_a_level(&self, kids: &[Node]) -> bool {
        let mut todo = kids.to_vec();
        let mut more = Vec::new();
        while let Some(n) = todo.pop() {
            if n.level() == 1 {
                return true;
            }
            self.children(n, &mut more);
            todo.extend_from_slice(&more);
        }
        false
    }

    /// Makes `n` hold nothing: an expression or a type becomes `Error`, a block loses its
    /// statements.
    fn empty(&mut self, n: Node) {
        match n {
            Node::E(i) => self.exprs[i as usize].kind = ExprKind::Error,
            Node::B(i) => self.blocks[i as usize].stmts.clear(),
            Node::T(i) => self.types[i as usize].kind = TypeKind::Error,
            Node::S(_) => {}
        }
    }

    /// Every node of the tree, each table in its order.
    fn nodes(&self) -> impl Iterator<Item = Node> {
        (0..self.exprs.len() as u32)
            .map(Node::E)
            .chain((0..self.stmts.len() as u32).map(Node::S))
            .chain((0..self.blocks.len() as u32).map(Node::B))
            .chain((0..self.types.len() as u32).map(Node::T))
    }

    fn span_of(&self, n: Node) -> Span {
        match n {
            Node::E(i) => self.exprs[i as usize].span,
            Node::S(i) => self.stmts[i as usize].span,
            Node::B(i) => self.blocks[i as usize].span,
            Node::T(i) => self.types[i as usize].span,
        }
    }

    pub fn push_expr(&mut self, kind: ExprKind, span: Span) -> ExprId {
        self.exprs.push(Expr {
            kind,
            span,
            written: span,
        });
        ExprId(self.exprs.len() as u32 - 1)
    }

    /// Notes that `id` stands in parentheses, which `written` runs over.
    pub fn parenthesize(&mut self, id: ExprId, written: Span) {
        self.exprs[id.0 as usize].written = written;
    }

    pub fn push_stmt(&mut self, kind: StmtKind, span: Span) -> StmtId {
        self.stmts.push(Stmt { kind, span });
        StmtId(self.stmts.len() as u32 - 1)
    }

    pub fn push_block(&mut self, block: Block) -> BlockId {
        self.blocks.push(block);
        BlockId(self.blocks.len() as u32 - 1)
    }

    pub fn push_type(&mut self, kind: TypeKind, span: Span) -> TypeId {
        self.types.push(TypeExpr { kind, span });
        TypeId(self.types.len() as u32 - 1)
    }

    /// An expression in canonical form: every operator application in parentheses, as
    /// `(+ a (* b c))`, so precedence and grouping can be read off.
    /// A function in its canonical form: `(fn name (params) result (clauses) body)`, where a
    /// parameter is `(name type)` or `(mut name type)`, a missing result `()`, a clause
    /// `(requires e)`, `(ensures e)` or `(decreases e)`, and a missing body `()`.
    pub fn render_fn(f: &FnSyntax) -> String {
        let tree = &f.tree;
        let params: Vec<String> = f
            .params
            .iter()
            .map(|p| {
                let m = if p.is_mut { "mut " } else { "" };
                format!("({}{} {})", m, p.name, tree.render_type(p.ty))
            })
            .collect();
        let result = f.result.map_or("()".to_string(), |t| tree.render_type(t));
        let clauses: Vec<String> = f
            .contracts
            .iter()
            .map(|c| {
                let kind = match c.kind {
                    ContractKind::Requires => "requires",
                    ContractKind::Ensures => "ensures",
                    ContractKind::Decreases => "decreases",
                };
                format!("({} {})", kind, tree.render_expr(c.expr))
            })
            .collect();
        let body = match f.body {
            Some(Body::Block(b)) => tree.render_block(b),
            Some(Body::Expr(e)) => format!("(= {})", tree.render_expr(e)),
            None => "()".to_string(),
        };
        format!(
            "(fn {} ({}) {} ({}) {})",
            f.name,
            params.join(" "),
            result,
            clauses.join(" "),
            body
        )
    }

    pub fn render_expr(&self, id: ExprId) -> String {
        match &self.expr(id).kind {
            ExprKind::Int { value, suffix } => match suffix {
                Some(s) => format!("{}_{}", value, s),
                None => value.to_string(),
            },
            ExprKind::Bool(b) => b.to_string(),
            ExprKind::Name(n) => n.clone(),
            ExprKind::Todo(reason) => format!("(todo {:?})", reason),
            ExprKind::Unreachable(reason) => format!("(unreachable {:?})", reason),
            ExprKind::Unary { op, operand } => {
                let sym = match op {
                    UnaryOp::Neg => "-",
                    UnaryOp::BitNot => "~",
                    UnaryOp::Not => "not",
                };
                format!("({} {})", sym, self.render_expr(*operand))
            }
            ExprKind::Binary { op, lhs, rhs } => format!(
                "({} {} {})",
                op.symbol(),
                self.render_expr(*lhs),
                self.render_expr(*rhs)
            ),
            ExprKind::Index { base, index } => {
                format!(
                    "(index {} {})",
                    self.render_expr(*base),
                    self.render_expr(*index)
                )
            }
            ExprKind::Field { base, name } => format!("(. {} {})", self.render_expr(*base), name),
            // An argument, a field built and an arm name each of their parts, so that a part
            // added to one is rendered or left out on purpose: a header holds this text
            // (`tier1::header`). Where a part is written is no part of the text.
            ExprKind::Call { callee, args } => {
                let mut out = format!("(call {}", callee);
                for Arg { is_mut, value } in args {
                    out.push(' ');
                    if *is_mut {
                        out.push_str("mut ");
                    }
                    out.push_str(&self.render_expr(*value));
                }
                out.push(')');
                out
            }
            ExprKind::Construct { name, fields } => {
                let mut out = format!("(new {}", name);
                for FieldInit {
                    name,
                    name_span: _,
                    value,
                } in fields
                {
                    out.push_str(&format!(" ({} {})", name, self.render_expr(*value)));
                }
                out.push(')');
                out
            }
            ExprKind::Variant {
                enum_name,
                enum_span: _,
                name,
                name_span: _,
                payload,
            } => match payload {
                Payload::None => format!("{}.{}", enum_name, name),
                Payload::Named(fields) => {
                    let mut out = format!("(new {}.{}", enum_name, name);
                    for FieldInit {
                        name: field,
                        name_span: _,
                        value,
                    } in fields
                    {
                        out.push_str(&format!(" ({} {})", field, self.render_expr(*value)));
                    }
                    out.push(')');
                    out
                }
                Payload::Positional(args) => {
                    let mut out = format!("(call {}.{}", enum_name, name);
                    for Arg { is_mut, value } in args {
                        out.push(' ');
                        if *is_mut {
                            out.push_str("mut ");
                        }
                        out.push_str(&self.render_expr(*value));
                    }
                    out.push(')');
                    out
                }
            },
            ExprKind::Match { scrutinee, arms } => {
                let mut out = format!("(match {}", self.render_expr(*scrutinee));
                for Arm {
                    pattern,
                    body,
                    span: _,
                } in arms
                {
                    let body = match body {
                        ArmBody::Expr(e) => self.render_expr(*e),
                        ArmBody::Block(b) => self.render_block(*b),
                    };
                    out.push_str(&format!(" (=> {} {})", render_pattern(pattern), body));
                }
                out.push(')');
                out
            }
            ExprKind::Array(items) => {
                let inner: Vec<String> = items.iter().map(|e| self.render_expr(*e)).collect();
                format!("[{}]", inner.join(" "))
            }
            ExprKind::Repeat { value, count } => {
                format!("[{}; {}]", self.render_expr(*value), count)
            }
            ExprKind::If {
                cond,
                then,
                otherwise,
            } => {
                let mut out = format!(
                    "(if {} {}",
                    self.render_expr(*cond),
                    self.render_block(*then)
                );
                match otherwise {
                    Some(Else::Block(b)) => {
                        out.push(' ');
                        out.push_str(&self.render_block(*b));
                    }
                    Some(Else::If(e)) => {
                        out.push(' ');
                        out.push_str(&self.render_expr(*e));
                    }
                    None => {}
                }
                out.push(')');
                out
            }
            ExprKind::Error => String::from("<error>"),
        }
    }

    /// A block in canonical form: `{s1; s2}`.
    pub fn render_block(&self, id: BlockId) -> String {
        let inner: Vec<String> = self
            .block(id)
            .stmts
            .iter()
            .map(|s| self.render_stmt(*s))
            .collect();
        format!("{{{}}}", inner.join("; "))
    }

    /// A statement in canonical form.
    pub fn render_stmt(&self, id: StmtId) -> String {
        match &self.stmt(id).kind {
            StmtKind::Binding {
                is_var,
                name,
                ty,
                init,
                ..
            } => {
                let kw = if *is_var { "var" } else { "val" };
                match ty {
                    Some(t) => format!(
                        "({} {} {} {})",
                        kw,
                        name,
                        self.render_type(*t),
                        self.render_expr(*init)
                    ),
                    None => format!("({} {} {})", kw, name, self.render_expr(*init)),
                }
            }
            StmtKind::Assign { place, op, value } => {
                let sym = match op {
                    AssignOp::Set => String::from("="),
                    AssignOp::Compound(b) => format!("{}=", b.symbol()),
                };
                format!(
                    "({} {} {})",
                    sym,
                    self.render_expr(*place),
                    self.render_expr(*value)
                )
            }
            StmtKind::While {
                cond,
                invariants,
                decreases,
                body,
            } => {
                let mut out = format!("(while {}", self.render_expr(*cond));
                for i in invariants {
                    out.push_str(&format!(" (invariant {})", self.render_expr(*i)));
                }
                for d in decreases {
                    out.push_str(&format!(" (decreases {})", self.render_expr(*d)));
                }
                out.push_str(&format!(" {})", self.render_block(*body)));
                out
            }
            StmtKind::Guard { cond, otherwise } => format!(
                "(guard {} {})",
                self.render_expr(*cond),
                self.render_block(*otherwise)
            ),
            StmtKind::Return(Some(e)) => format!("(return {})", self.render_expr(*e)),
            StmtKind::Return(None) => String::from("(return)"),
            StmtKind::Break => String::from("break"),
            StmtKind::Continue => String::from("continue"),
            StmtKind::Discard(e) => format!("(discard {})", self.render_expr(*e)),
            StmtKind::Expr(e) => self.render_expr(*e),
        }
    }

    /// A type in canonical form: `u8[0..10]`, `[4]bool`.
    pub fn render_type(&self, id: TypeId) -> String {
        match &self.ty(id).kind {
            TypeKind::Int { name, refinement } => match refinement {
                // Each part is named, so that a part added to a refinement is rendered or left
                // out on purpose: a header holds this text (`tier1::header`).
                Some(Refinement {
                    lo,
                    hi,
                    at: _,
                    inclusive,
                }) => format!(
                    "{}[{}{}{}]",
                    name,
                    render_bound(lo),
                    if *inclusive { "..=" } else { ".." },
                    render_bound(hi)
                ),
                None => name.clone(),
            },
            TypeKind::Bool => String::from("bool"),
            TypeKind::Array { len, elem } => format!("[{}]{}", len, self.render_type(*elem)),
            TypeKind::Named(name) | TypeKind::Enum(name) => name.clone(),
            TypeKind::Error => String::from("<error>"),
        }
    }

    /// An enum declaration in its canonical form: `(enum Name A (B (field type) ...) ...)`.
    pub fn render_enum(e: &EnumSyntax) -> String {
        let variants: Vec<String> = e
            .variants
            .iter()
            .map(|v| {
                if v.fields.is_empty() {
                    return v.name.clone();
                }
                let fields: Vec<String> = v
                    .fields
                    .iter()
                    .map(|f| format!("({} {})", f.name, e.tree.render_type(f.ty)))
                    .collect();
                format!("({} {})", v.name, fields.join(" "))
            })
            .collect();
        format!("(enum {} {})", e.name, variants.join(" "))
    }

    /// A struct declaration in its canonical form: `(struct Name (field type) ...)`, a public
    /// field as `(pub field type)`.
    pub fn render_struct(s: &StructSyntax) -> String {
        let fields: Vec<String> = s
            .fields
            .iter()
            .map(|f| {
                let p = if f.is_pub { "pub " } else { "" };
                format!("({}{} {})", p, f.name, s.tree.render_type(f.ty))
            })
            .collect();
        format!("(struct {} {})", s.name, fields.join(" "))
    }
}

/// A pattern in canonical form: `Name.A`, `(Name.B (field x) (other _))`, `-1`, `true`, `_`.
pub fn render_pattern(p: &Pattern) -> String {
    let Pattern { kind, span: _ } = p;
    match kind {
        PatternKind::Variant {
            enum_name,
            name,
            name_span: _,
            bindings,
        } => match bindings {
            None => format!("{}.{}", enum_name, name),
            Some(bs) => {
                let mut out = format!("({}.{}", enum_name, name);
                for PatBinding {
                    field,
                    name,
                    name_span: _,
                } in bs
                {
                    let bound = name.as_deref().unwrap_or("_");
                    match field {
                        Some((f, _)) => out.push_str(&format!(" ({} {})", f, bound)),
                        None => out.push_str(&format!(" {}", bound)),
                    }
                }
                out.push(')');
                out
            }
        },
        PatternKind::Int {
            negative,
            value,
            suffix,
        } => format!(
            "{}{}{}",
            if *negative { "-" } else { "" },
            value,
            suffix.as_ref().map_or(String::new(), |s| format!("_{}", s))
        ),
        PatternKind::Bool(b) => b.to_string(),
        PatternKind::Wildcard => String::from("_"),
    }
}

fn render_bound(b: &Bound) -> String {
    match b {
        Bound::Int { negative, value } => {
            if *negative {
                format!("-{}", value)
            } else {
                value.to_string()
            }
        }
        Bound::Name(n) => n.clone(),
        Bound::Len(n) => format!("{}.len", n),
    }
}

#[cfg(test)]
mod tests {
    use super::{ExprId, Leave, StmtId, StmtKind};

    /// A function whose body is `body`, as the module holds it, and its syntax tree.
    fn parsed(body: &str) -> (String, crate::tree::FnSyntax) {
        let src = format!("module m\npub fn d(x: i32) -> i32 {}\n", body);
        let module = crate::parse_module(&src).unwrap();
        let p = crate::parse_bodies(&src, &module).remove(0);
        assert!(p.errors.is_empty(), "{}: {:?}", body, p.errors);
        (src, p.syntax.unwrap())
    }

    /// The tree's height as [`Tree::too_deep`](super::Tree::too_deep) measures it: the least
    /// limit it finds nothing past.
    fn height(body: &str) -> u32 {
        let (_, f) = parsed(body);
        (0..).find(|&l| f.tree.too_deep(l).is_none()).unwrap()
    }

    /// A subtree holds every expression, statement and block under its root, through each kind
    /// of node that holds others, and nothing beside it: the nodes whose spans lie within the
    /// root's, since spans nest as the tree does.
    #[test]
    fn test_a_subtree_holds_every_node_under_its_root_and_none_beside_it() {
        let body = "{\n  val a: i32 = x + 1\n  val b: i32 = if a > 0 {\n    val c: i32 = -a\n    c\n  } else if a < -5 {\n    [a; 2][0]\n  } else {\n    match a {\n      0 => f(a, P(q: a))\n      _ => {\n        a\n      }\n    }\n  }\n  b\n}";
        let (src, f) = parsed(body);
        let tree = &f.tree;
        let root = (0..tree.exprs.len() as u32)
            .map(super::ExprId)
            .find(|&e| src[tree.expr(e).span.start..].starts_with("if a > 0"))
            .unwrap();
        let outer = tree.expr(root).span;
        let inside = |sp: crate::Span| outer.start <= sp.start && sp.end <= outer.end;
        let sub = tree.subtree(root);
        let mut exprs: Vec<u32> = sub.exprs.iter().map(|e| e.0).collect();
        exprs.sort();
        let want: Vec<u32> = (0..tree.exprs.len() as u32)
            .filter(|&e| inside(tree.exprs[e as usize].span))
            .collect();
        assert_eq!(exprs, want);
        let mut stmts: Vec<u32> = sub.stmts.iter().map(|s| s.0).collect();
        stmts.sort();
        let want: Vec<u32> = (0..tree.stmts.len() as u32)
            .filter(|&s| inside(tree.stmts[s as usize].span))
            .collect();
        assert_eq!(stmts, want);
        let mut blocks: Vec<u32> = sub.blocks.iter().map(|b| b.0).collect();
        blocks.sort();
        let want: Vec<u32> = (0..tree.blocks.len() as u32)
            .filter(|&b| inside(tree.blocks[b as usize].span))
            .collect();
        assert_eq!(blocks, want);
        // The `if`'s two blocks, the last `else`'s and the arm's, with the statements in them:
        // `val c`, `c`, the index, the `match` and the arm's `a`; and nothing of `val a`.
        assert_eq!((sub.blocks.len(), sub.stmts.len()), (4, 5));
        assert!(sub
            .exprs
            .iter()
            .all(|&e| !src[tree.expr(e).span.start..].starts_with("x + 1")));
        assert!(sub
            .exprs
            .iter()
            .any(|&e| src[tree.expr(e).span.start..].starts_with("P(q: a)")));
    }

    /// Each expression and block is held by the expression or statement directly around it, each
    /// statement by its block, and the body's block by nothing.
    #[test]
    fn test_a_holder_is_the_node_directly_around_each() {
        let (src, f) = parsed(
            "{\n  val a: i32 = x + 1\n  if a > 0 {\n    x = -a\n  }\n  match a {\n    0 => f(a)\n    _ => {\n      2\n    }\n  }\n}",
        );
        let tree = &f.tree;
        let held = tree.holders();
        let text = |sp: crate::Span| src[sp.start..sp.end].lines().next().unwrap();
        let around = |h: Option<super::Holder>| match h {
            Some(super::Holder::Expr(e)) => format!("in {}", text(tree.expr(e).span)),
            Some(super::Holder::Stmt(s)) => format!("of {}", text(tree.stmt(s).span)),
            None => "alone".to_string(),
        };
        let mut exprs: Vec<(usize, usize, String)> = (0..tree.exprs.len())
            .map(|i| {
                let sp = tree.exprs[i].span;
                (
                    sp.start,
                    usize::MAX - sp.end,
                    format!("{}: {}", text(sp), around(held.exprs[i])),
                )
            })
            .collect();
        exprs.sort();
        let exprs: Vec<String> = exprs.into_iter().map(|(_, _, t)| t).collect();
        assert_eq!(
            exprs,
            [
                "x + 1: of val a: i32 = x + 1",
                "x: in x + 1",
                "1: in x + 1",
                "if a > 0 {: of if a > 0 {",
                "a > 0: in if a > 0 {",
                "a: in a > 0",
                "0: in a > 0",
                "x: of x = -a",
                "-a: of x = -a",
                "a: in -a",
                "match a {: of match a {",
                "a: in match a {",
                "f(a): in match a {",
                "a: in f(a)",
                "2: of 2",
            ]
        );
        let mut blocks: Vec<(usize, String)> = (0..tree.blocks.len())
            .map(|i| (tree.blocks[i].span.start, around(held.blocks[i])))
            .collect();
        blocks.sort();
        let blocks: Vec<String> = blocks.into_iter().map(|(_, t)| t).collect();
        assert_eq!(blocks, ["alone", "in if a > 0 {", "in match a {"]);
        for (b, block) in tree.blocks.iter().enumerate() {
            for s in &block.stmts {
                assert_eq!(held.stmts[s.0 as usize], Some(super::BlockId(b as u32)));
            }
        }
    }

    /// Each kind of node counts what it holds, an expression, a block or a type one level and a
    /// statement none, and the node reported is the one at exactly a level past the limit.
    #[test]
    fn test_the_height_counts_every_node_kind_and_reports_the_first_level_past() {
        // `x[0][0][0]`: three indexes above `x`.
        const C: &str = "x[0][0][0]";
        assert_eq!(height(&format!("= {}", C)), 4);
        for (body, levels) in [
            ("= -C", 1),
            ("= C.len", 1),
            ("= f(C)", 1),
            ("= [C]", 1),
            ("= [C; 2]", 1),
            // The condition's comparison, then the `if`.
            ("= if C > 0 { 1 } else { 2 }", 2),
            ("= if x > 0 { 1 } else if C > 0 { 2 } else { 3 }", 3),
            // The block, then the statement, which adds none.
            ("{\n  val y: i32 = C\n  0\n}", 1),
            ("{\n  y = C\n  0\n}", 1),
            ("{\n  while C > 0 {\n  }\n  0\n}", 2),
            ("{\n  guard C > 0 else {\n    return 0\n  }\n  0\n}", 2),
            ("{\n  return C\n}", 1),
            ("{\n  _ = C\n  0\n}", 1),
            ("{\n  C\n}", 1),
        ] {
            let body = body.replace('C', C);
            assert_eq!(height(&body), 4 + levels, "{}", body);
        }
        let (src, f) = parsed(&format!("= {}", C));
        let at = f.tree.too_deep(3).unwrap();
        assert_eq!(&src[at.start..at.end], C);
        assert!(f.tree.too_deep(4).is_none());
    }

    /// The loop each jump targets, in every position a jump stands: a loop's body; its
    /// condition, invariant and measure, which belong to the loop around it; a `guard`'s else, a
    /// `match` arm and an `else if`, which belong to the loop that holds them; and no loop.
    #[test]
    fn test_each_jump_targets_the_loop_whose_body_holds_it() {
        let (src, f) = parsed(
            "{\n  var i: i32 = 0\n  while i < 3 {\n    while (if x > 0 { break } else { i < 2 }) invariant (if x > 1 { continue } else { true }) decreases (if x > 2 { break } else { 3 - i }) {\n      break\n    }\n    guard x > 3 else {\n      break\n    }\n    match x > 4 {\n      true => {\n        continue\n      }\n      false => {\n        i += 1\n      }\n    }\n    if x > 5 {\n      i += 1\n    } else if x > 6 {\n      break\n    } else {\n      i += 2\n    }\n    i += 1\n  }\n  break\n  i\n}",
        );
        let tree = &f.tree;
        let by_kind = |kind: fn(&StmtKind) -> bool| {
            let mut found: Vec<StmtId> = (0..tree.stmts.len() as u32)
                .map(StmtId)
                .filter(|&s| kind(&tree.stmt(s).kind))
                .collect();
            found.sort_by_key(|&s| tree.stmt(s).span.start);
            found
        };
        let loops = by_kind(|k| matches!(k, StmtKind::While { .. }));
        let jumps = by_kind(|k| matches!(k, StmtKind::Break | StmtKind::Continue));
        let targets = tree.loop_targets();
        let (outer, inner) = (Some(loops[0]), Some(loops[1]));
        assert_eq!(
            jumps
                .iter()
                .map(|s| targets[s.0 as usize])
                .collect::<Vec<_>>(),
            [outer, outer, outer, inner, outer, outer, outer, None],
            "{}",
            src
        );
        assert!(targets
            .iter()
            .enumerate()
            .all(|(i, t)| t.is_none() || jumps.contains(&StmtId(i as u32))));
    }

    /// What leaves a subtree: a `return`, and a `break` or a `continue` whose loop stands outside
    /// it, even one in the condition of a loop of the subtree; never a jump in the body of a loop
    /// of the subtree, nor a trap.
    #[test]
    fn test_a_subtree_is_left_by_each_jump_to_a_loop_outside_it() {
        let (src, f) = parsed(
            "{\n  while x > 0 {\n    val a = if x > 1 {\n      while x > 2 {\n        if x > 3 {\n          continue\n        }\n        break\n      }\n      todo(\"later\")\n    } else {\n      0\n    }\n    val b = if x > 4 {\n      while (if x > 5 { break } else { false }) {\n      }\n      return 1\n    } else {\n      0\n    }\n    x = a + b\n  }\n  x\n}",
        );
        let tree = &f.tree;
        let targets = tree.loop_targets();
        let root = |at: &str| {
            let start = src.find(at).unwrap();
            ExprId(
                (0..tree.exprs.len() as u32)
                    .find(|&e| tree.exprs[e as usize].span.start == start)
                    .unwrap(),
            )
        };
        assert_eq!(tree.leaves(root("if x > 1"), &targets), []);
        let left: Vec<_> = tree
            .leaves(root("if x > 4"), &targets)
            .into_iter()
            .map(|(at, l)| (&src[tree.site_span(at).start..tree.site_span(at).end], l))
            .collect();
        assert_eq!(left, [("break", Leave::Break), ("return 1", Leave::Return)]);
    }

    /// The steps of the node whose text is `node`, the outermost of them, each as its first
    /// letter and what it is of.
    fn steps(body: &str, node: &str) -> Vec<String> {
        use super::{Body, Site, Step};
        let (src, f) = parsed(body);
        let tree = &f.tree;
        let text = |sp: crate::Span| src[sp.start..sp.end].to_string();
        let stmts = (0..tree.stmts.len() as u32).map(|i| Site::Stmt(StmtId(i)));
        let exprs = (0..tree.exprs.len() as u32).map(|i| Site::Expr(ExprId(i)));
        let at = stmts
            .chain(exprs)
            .find(|&at| text(tree.site_span(at)) == node)
            .unwrap();
        let of = |e: ExprId| text(tree.expr(e).span);
        tree.evaluated(at)
            .into_iter()
            .map(|step| match step {
                Step::Operand(e) => format!("eval {}", of(e)),
                Step::Indexes(e) => format!("indexes {}", of(e)),
                Step::Reads(e) => format!("reads {}", of(e)),
                Step::Lands(e) => format!("lands {}", of(e)),
                Step::Acts => "acts".to_string(),
                Step::Writes(e) => format!("writes {}", of(e)),
                Step::Region(Body::Expr(e)) => format!("region {}", of(e)),
                Step::Region(Body::Block(b)) => format!("region {}", text(tree.block(b).span)),
            })
            .collect()
    }

    /// The order of evaluation of each kind of node (`core-calculus.md`, items 7 and 10).
    #[test]
    fn test_each_construct_evaluates_its_parts_in_order() {
        for (body, node, want) in [
            ("= x + 1", "x + 1", "eval x, eval 1, acts"),
            ("= -x", "-x", "eval x, acts"),
            ("= a and b", "a and b", "eval a, region b"),
            ("= a or b", "a or b", "eval a, region b"),
            ("= a < b", "a < b", "eval a, eval b, acts"),
            ("= a[x]", "a[x]", "eval a, eval x, acts"),
            ("= a.q", "a.q", "eval a, acts"),
            // Every argument is in before the first lands, and a `mut` one's place is written
            // once the call is back.
            (
                "= f(a, mut b[i], c)",
                "f(a, mut b[i], c)",
                "eval a, indexes b[i], reads b[i], eval c, lands a, lands b[i], lands c, acts, writes b[i]",
            ),
            // Each field, and each element, lands before the next is evaluated.
            ("= P(q: a, r: b)", "P(q: a, r: b)", "eval a, lands a, eval b, lands b, acts"),
            ("= [a, b]", "[a, b]", "eval a, lands a, eval b, lands b, acts"),
            ("= [a; 2]", "[a; 2]", "eval a, lands a, acts"),
            (
                "{\n  match a {\n    0 => b\n    _ => c\n  }\n}",
                "match a {\n    0 => b\n    _ => c\n  }",
                "eval match a {\n    0 => b\n    _ => c\n  }",
            ),
            (
                "= match a {\n    0 => b\n    _ => c\n  }",
                "match a {\n    0 => b\n    _ => c\n  }",
                "eval a, lands a, region b, region c",
            ),
            (
                "= if a { b } else { c }",
                "if a { b } else { c }",
                "eval a, region { b }, region { c }",
            ),
            (
                "= if a { b } else if c { d } else { e }",
                "if a { b } else if c { d } else { e }",
                "eval a, region { b }, region if c { d } else { e }",
            ),
            ("{\n  val y: i32 = a\n}", "val y: i32 = a", "eval a, lands a, acts"),
            // The place's indexes come first; a compound assignment then reads it.
            ("{\n  a[i] = b\n}", "a[i] = b", "indexes a[i], eval b, lands b, writes a[i]"),
            (
                "{\n  a[i] += b\n}",
                "a[i] += b",
                "indexes a[i], reads a[i], eval b, acts, lands b, writes a[i]",
            ),
            (
                "{\n  while a\n    invariant b\n    decreases c\n  {\n    break\n  }\n}",
                "while a\n    invariant b\n    decreases c\n  {\n    break\n  }",
                "region b, region a, region c, region {\n    break\n  }",
            ),
            (
                "{\n  guard a else { return b }\n}",
                "guard a else { return b }",
                "eval a, region { return b }",
            ),
            ("{\n  return a\n}", "return a", "eval a, lands a, acts"),
            ("{\n  _ = a\n}", "_ = a", "eval a"),
        ] {
            assert_eq!(steps(body, node).join(", "), want, "{}", body);
        }
    }

    /// A place's root, and its indexes from the root outwards.
    #[test]
    fn test_a_place_is_read_from_its_root_outwards() {
        let (src, f) = parsed("{\n  a[i].q[j + 1] = x\n}");
        let text = |e: ExprId| {
            let sp = f.tree.expr(e).span;
            &src[sp.start..sp.end]
        };
        let place = f.tree.stmts.iter().find_map(|s| match s.kind {
            StmtKind::Assign { place, .. } => Some(place),
            _ => None,
        });
        let (root, indexes) = f.tree.place(place.unwrap());
        assert_eq!(text(root), "a");
        assert_eq!(
            indexes.into_iter().map(text).collect::<Vec<_>>(),
            ["i", "j + 1"]
        );
    }

    /// An expression's `written` holds every pair of parentheses around it, and none that
    /// belongs to what holds it, a call's or a payload's; its `span` holds those of its
    /// operands.
    #[test]
    fn test_an_expression_is_written_with_its_own_parentheses() {
        for (body, span, written) in [
            ("= ((x))", "x", "((x))"),
            ("= (x + 1) * 2", "x + 1", "(x + 1)"),
            ("= (x + 1) * 2", "(x + 1) * 2", "(x + 1) * 2"),
            ("= -( x )", "x", "( x )"),
            ("= f(x)", "x", "x"),
            ("= f((x))", "x", "(x)"),
            ("= P(q: (x))", "x", "(x)"),
            ("= a[(x)]", "x", "(x)"),
        ] {
            let (src, f) = parsed(body);
            let of = |sp: crate::Span| &src[sp.start..sp.end];
            let e = f.tree.exprs.iter().find(|e| of(e.span) == span).unwrap();
            assert_eq!(of(e.written), written, "{}", body);
        }
    }

    /// Where each bound of a refinement is written: a sign with its literal, and of `xs.len`
    /// the name.
    #[test]
    fn test_a_bound_knows_where_it_is_written() {
        for (ty, lo, hi) in [
            ("i32[-3..=4]", "-3", "4"),
            ("i32[lo .. hi]", "lo", "hi"),
            ("usize[0..xs.len]", "0", "xs"),
        ] {
            let (src, f) = parsed(&format!("{{\n  val y: {} = x\n}}", ty));
            let of = |sp: crate::Span| &src[sp.start..sp.end];
            let at = f.tree.types.iter().find_map(|t| match &t.kind {
                super::TypeKind::Int {
                    refinement: Some(r),
                    ..
                } => Some(r.at),
                _ => None,
            });
            let (l, h) = at.unwrap();
            assert_eq!((of(l), of(h)), (lo, hi), "{}", ty);
        }
    }
}
