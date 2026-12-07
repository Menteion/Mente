// The workflow policy's reading of JavaScript and TypeScript modules (README.md in this directory):
// their syntax tree, their tokens and what they import, read by acorn (vendor/acorn.mjs, VENDORED in
// lib/vendored.mjs), a parser of the whole language, so that whether a `/` divides or opens a
// regular expression is decided by the grammar, never guessed from the token before it (the T3 hunt,
// its finding 1: `o.return / 2; import("x") /` hid an import from every rule that read tokens).

import { parse } from "../vendor/acorn.mjs";

/// What node runs as a module, by a file's name: what the closure of a job reads for imports.
export const JS_MODULE = /\.(mjs|cjs|js|ts|mts|cts|jsx|tsx)$/;

/// A module read whole: its syntax tree, as an ES module of the latest edition acorn knows, and its
/// tokens, collected as the parser reads them. A token is `{ t, v, line }`: `t` is `id` (a name, a
/// private name without its `#`, or a keyword), `str`, `tpl` (a template's text between its interpolations), `re`, `num` or `punct`
/// (each punctuator or operator whole, `===` one token); `v` is a string's or a template part's value,
/// its escapes decoded, and every other token's source text. Comments are no tokens. A text that does
/// not parse is refused, naming the file and acorn's reason, so that no rule reads a module two ways.
export function readModule(file, text) {
  const toks = [];
  let ast;
  try {
    ast = parse(text, {
      ecmaVersion: "latest",
      sourceType: "module",
      locations: true,
      allowHashBang: true,
      onToken: (tok) => {
        const label = tok.type.label;
        const t = tok.type.keyword !== undefined || label === "name" || label === "privateId" ? "id" : label === "string" ? "str" : label === "template" ? "tpl" : label === "regexp" ? "re" : label === "num" ? "num" : "punct";
        if (label === "eof") return;
        // A private name (`#eval`) is a name, its source text after the `#`, as main's reading took it.
        const v = t === "str" || t === "tpl" ? String(tok.value ?? "") : text.slice(label === "privateId" ? tok.start + 1 : tok.start, tok.end);
        toks.push({ t, v, line: tok.loc.start.line });
      },
    });
  } catch (e) {
    throw new Error(`${file}: does not parse as a module: ${e.message}`);
  }
  return { ast, toks };
}

/// Every node of a syntax tree, depth first, each with its parent and the key it stands under.
export function* nodes(node, parent = null, key = null) {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const n of node) yield* nodes(n, parent, key);
    return;
  }
  if (typeof node.type !== "string") return;
  yield { node, parent, key };
  for (const [k, v] of Object.entries(node)) if (k !== "loc" && v !== null && typeof v === "object") yield* nodes(v, node, k);
}

/// Whether an Identifier stands as a name the code refers to or binds, not as a property's name, a
/// label, or a name an import or an export lists as the other module's.
export function isReference({ node, parent, key }) {
  if (node.type !== "Identifier" || parent === null) return node.type === "Identifier";
  if ((parent.type === "MemberExpression" || parent.type === "MetaProperty") && key === "property" && !parent.computed) return false;
  if ((parent.type === "Property" || parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") && key === "key" && !parent.computed && !parent.shorthand) return false;
  if (parent.type === "MetaProperty") return false;
  if ((parent.type === "LabeledStatement" || parent.type === "BreakStatement" || parent.type === "ContinueStatement") && key === "label") return false;
  if (parent.type === "ImportSpecifier" && key === "imported") return false;
  if (parent.type === "ExportSpecifier" && key === "exported") return false;
  if (parent.type === "ExportAllDeclaration" && key === "exported") return false;
  return true;
}

/// The specifiers a module imports, from its syntax tree: each static import and `export ... from`,
/// and each `import(...)` of one string, with its line and whether it is dynamic; and the lines of
/// every `import(...)` of anything else, which no reading can follow. The closure of what a job runs
/// follows these, and the rule for a secret job's modules refuses the rest.
export function jsImports(ast) {
  const specifiers = [];
  const unreadable = [];
  for (const { node } of nodes(ast)) {
    if ((node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration") && node.source) {
      specifiers.push({ v: String(node.source.value), line: node.loc.start.line, dynamic: false });
    } else if (node.type === "ImportExpression") {
      const s = node.source;
      if (s.type === "Literal" && typeof s.value === "string") specifiers.push({ v: s.value, line: node.loc.start.line, dynamic: true });
      else if (s.type === "TemplateLiteral" && s.expressions.length === 0) specifiers.push({ v: s.quasis[0].value.cooked, line: node.loc.start.line, dynamic: true });
      else unreadable.push(node.loc.start.line);
    }
  }
  return { specifiers, unreadable };
}

/// Whether `toks` hold `seq` anywhere: a run of tokens, each a string for a token of code (a name,
/// a keyword, a number or a punctuator) of that text, or `{ str }` for a string literal of that value,
/// so that a string "===" never stands for the operator, nor a name for a string (the first review of
/// PR 254: the kind was not read).
export const holds = (toks, seq) =>
  toks.some((_, i) => seq.every((want, k) => {
    const t = toks[i + k];
    if (t === undefined) return false;
    return typeof want === "string" ? t.t !== "str" && t.t !== "tpl" && t.v === want : t.t === "str" && t.v === want.str;
  }));
