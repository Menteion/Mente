// The workflow policy's reading of JavaScript and TypeScript modules (README.md in this
// directory): their tokens and what they import.

/// A module the reading cannot take apart into tokens for certain: a literal or a comment that does
/// not close, or a `/` that its tokens cannot tell for a division or the start of a regular
/// expression. jsTokens throws it, so that no rule reads past the point (the T3 bug hunt of
/// 19bfe68b: a regular expression after `if (x)` read as a division, and a division after `a++`
/// read as a regular expression, each made a token that closed, swallowed an `import(...)`, and
/// every rule but one read on).
export class UnreadableModule extends Error {
  constructor(line, reason) {
    super(`line ${line}: ${reason}, which the policy cannot read as tokens`);
    this.line = line;
  }
}

/// What a `/` is after each word a module may hold that is no plain name: the start of a regular
/// expression after a word an expression follows ("re"), a division after a word that is a value
/// ("div"), and unreadable after every other one, which tokens alone cannot settle ("?"). Its keys
/// are ES2024's reserved words, its strict mode's, and the contextual words of JavaScript and
/// TypeScript; the exhaustiveness check holds them to those lists, so a word added later lands in no
/// guess. Any other name is a value, and a `/` after it divides.
export const SLASH_AFTER_WORD = new Map([
  ...["await", "case", "default", "delete", "do", "else", "extends", "in", "instanceof", "new", "return", "throw", "typeof", "void", "yield"].map((w) => [w, "re"]),
  ...["false", "null", "super", "this", "true"].map((w) => [w, "div"]),
  ...[
    // Reserved, and reserved in strict code.
    "break", "catch", "class", "const", "continue", "debugger", "enum", "export", "finally", "for", "function", "if", "import", "switch", "try", "var", "while", "with",
    "implements", "interface", "let", "package", "private", "protected", "public", "static",
    // Contextual: a name in one place, a keyword in another.
    "accessor", "as", "async", "from", "get", "meta", "of", "set", "target",
    "abstract", "asserts", "declare", "infer", "is", "keyof", "module", "namespace", "out", "override", "readonly", "satisfies", "type", "unique",
  ].map((w) => [w, "?"]),
]);

/// A numeric literal of ES2024 at the start of a text that starts with a digit: hexadecimal, octal,
/// binary or decimal, with separators, a fraction, an exponent and a BigInt's `n`.
const NUMBER = /^(?:0[xX][\da-fA-F](?:_?[\da-fA-F])*|0[oO][0-7](?:_?[0-7])*|0[bB][01](?:_?[01])*|\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?(?:[eE][+-]?\d(?:_?\d)*)?)n?/;

/// A JavaScript or TypeScript module as tokens, its comments dropped: identifiers, string literals
/// with their values, template literals (an interpolation's code read as code), regular expression
/// literals, numbers and single punctuators, each with its line. A rule over a module reads these,
/// not its text, so that a comment, a string or a regular expression holds no import and no name
/// of it, and spacing changes nothing (the review of b2be87b: `import/**/(x)`, `import"x"` and
/// `from"x"` past the regular expressions before). Every `/` is decided by slashAfter, which is
/// total; where it cannot tell, and where a literal or a comment does not close, it throws
/// UnreadableModule.
export function jsTokens(text) {
  const out = [];
  const n = text.length;
  const starts = [0];
  for (let i = 0; i < n; i++) if (text[i] === "\n") starts.push(i + 1);
  const lineOf = (at) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const starts2 = [];
  const push = (t, v, at, extra = {}) => {
    if (extra.bad) throw new UnreadableModule(lineOf(at), t === "punct" ? "a comment that does not close" : "a literal that does not close");
    starts2.push(at);
    out.push({ t, v, line: lineOf(at), ...extra });
  };
  let k = text.startsWith("#!") ? Math.max(text.indexOf("\n"), 0) : 0;
  let depth = 0;
  const resume = [];
  // Each open parenthesis, whether it holds the condition of `if`, `while`, `for` or `with`: after
  // the `)` that closes one a statement starts, and a `/` begins a regular expression; after any
  // other `)` an expression ends, and a `/` divides.
  const parens = [];
  // A member's name: after the one `.` of an access or of `?.`, not after a spread's three dots.
  const member = (j) => out[j - 1]?.t === "punct" && out[j - 1].v === "." && out[j - 2]?.v !== ".";
  const isName = (t, j) => t?.t === "id" && (!SLASH_AFTER_WORD.has(t.v) || member(j) || SLASH_AFTER_WORD.get(t.v) === "div");
  // Whether the token at j ends an expression: a value, a property's name, or a closing bracket of
  // one.
  const endsValue = (j) => {
    const p = out[j];
    if (!p) return false;
    if (p.t === "num" || p.t === "str" || p.t === "re") return true;
    if (p.t === "tpl") return !p.open;
    if (p.t === "id") return isName(p, j);
    return p.t === "punct" && (p.v === "]" || (p.v === ")" && !p.condition));
  };
  // What a `/` at `at` is, from the tokens before it: "re", "div", or the reason it is unreadable.
  const slashAfter = () => {
    const j = out.length - 1;
    const p = out[j];
    if (!p) return "re";
    if (p.t === "num" || p.t === "str" || p.t === "re") return "div";
    if (p.t === "tpl") return p.open ? "re" : "div";
    if (p.t === "id") {
      if (member(j)) return "div";
      const w = SLASH_AFTER_WORD.get(p.v) ?? "div";
      return w === "?" ? `a \`/\` after \`${p.v}\`` : w;
    }
    if (p.v === "]") return "div";
    if (p.v === ")") return p.condition ? "re" : "div";
    if (p.v === "}") return "a `/` after `}`, a block's end or an object's";
    if ((p.v === "+" || p.v === "-") && out[j - 1]?.v === p.v && starts2[j - 1] === starts2[j] - 1) return `a \`/\` after \`${p.v}${p.v}\`, postfix or prefix`;
    if (p.v === "!" && endsValue(j - 1)) return "a `/` after a `!` that follows a value, TypeScript's non-null or a negation";
    return "re";
  };
  const template = (at) => {
    let v = "";
    while (k < n) {
      const c = text[k];
      if (c === "\\") {
        v += text.slice(k, k + 2);
        k += 2;
      } else if (c === "`") {
        k++;
        push("tpl", v, at);
        return;
      } else if (c === "$" && text[k + 1] === "{") {
        k += 2;
        push("tpl", v, at, { open: true });
        resume.push(depth);
        depth = 0;
        return;
      } else {
        v += c;
        k++;
      }
    }
    push("tpl", v, at, { bad: true });
  };
  while (k < n) {
    const c = text[k];
    const at = k;
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      k++;
    } else if (c === "/" && text[k + 1] === "/") {
      const e = text.indexOf("\n", k);
      k = e < 0 ? n : e;
    } else if (c === "/" && text[k + 1] === "*") {
      const e = text.indexOf("*/", k + 2);
      if (e < 0) push("punct", "/*", at, { bad: true });
      k = e < 0 ? n : e + 2;
    } else if (c === '"' || c === "'") {
      let j = k + 1;
      let v = "";
      while (j < n && text[j] !== c && text[j] !== "\n") {
        if (text[j] === "\\") {
          v += text.slice(j, j + 2);
          j += 2;
        } else v += text[j++];
      }
      push("str", unescapeJs(v), at, text[j] === c ? {} : { bad: true });
      k = j + 1;
    } else if (c === "`") {
      k++;
      template(at);
    } else if (c === "}" && depth === 0 && resume.length > 0) {
      depth = resume.pop();
      k++;
      template(at);
    } else if (c === "/" && slashAfter() !== "div") {
      const decided = slashAfter();
      if (decided !== "re") throw new UnreadableModule(lineOf(at), decided);
      let j = k + 1;
      let inClass = false;
      while (j < n && text[j] !== "\n" && (text[j] !== "/" || inClass)) {
        if (text[j] === "\\") j++;
        else if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        j++;
      }
      const closed = text[j] === "/";
      j++;
      while (j < n && /[a-z]/i.test(text[j])) j++;
      push("re", text.slice(k, j), at, closed ? {} : { bad: true });
      k = j;
    } else if (/[A-Za-z_$]/.test(c)) {
      let j = k + 1;
      while (j < n && /[\w$]/.test(text[j])) j++;
      push("id", text.slice(k, j), at);
      k = j;
    } else if (/[0-9]/.test(c)) {
      // A numeric literal by its grammar, so that no name joined to it is taken into it (`1..x` is
      // a number, a dot and a name); a name or a digit right after one is unreadable.
      const m = NUMBER.exec(text.slice(k, k + 512));
      const j = k + m[0].length;
      if (/[\w$]/.test(text[j] ?? "")) throw new UnreadableModule(lineOf(at), "a number joined to a name");
      push("num", m[0], at);
      k = j;
    } else {
      if (c === "{") depth++;
      if (c === "}") depth--;
      const p = out[out.length - 1];
      const condition = c === "(" && p?.t === "id" && /^(if|while|for|with)$/.test(p.v) && out[out.length - 2]?.v !== ".";
      if (c === "(") parens.push(condition);
      push("punct", c, at, c === ")" && parens.pop() ? { condition: true } : {});
      k++;
    }
  }
  return out;
}

/// A string literal's value from its source between the quotes: the escapes that spell a character
/// read as that character, so that `"ev\x61l"` is "eval".
export function unescapeJs(raw) {
  const simple = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" };
  return raw.replace(/\\(u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|\n|.)/g, (_, e, cp, u, x) => {
    const hex = cp ?? u ?? x;
    if (hex !== undefined) return String.fromCodePoint(parseInt(hex, 16));
    if (e === "\n") return "";
    return simple[e] ?? e;
  });
}

/// The specifiers a module's tokens import: each static import, `export ... from` and literal
/// `import("...")`, with its line and whether it is dynamic; and the lines of every `import` the
/// reading cannot follow (a computed `import(`, a form it does not know). The closure of what a
/// job runs follows these, and the rule for a secret job's modules refuses the rest.
export function jsImports(toks) {
  const specifiers = [];
  const unreadable = [];
  const at = (j) => toks[j] ?? { t: "end", v: "" };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.t !== "id" || at(i - 1).v === ".") continue;
    if (t.v === "import") {
      if (at(i + 1).v === "." && at(i + 2).v === "meta") continue;
      if (at(i + 1).t === "str") {
        specifiers.push({ v: at(i + 1).v, line: t.line, dynamic: false });
        continue;
      }
      if (at(i + 1).v === "(") {
        if (at(i + 2).t === "str" && at(i + 3).v === ")") specifiers.push({ v: at(i + 2).v, line: t.line, dynamic: true });
        else unreadable.push(t.line);
        continue;
      }
      // `import` [`type`] (name | `{` names `}` | `*` `as` name) [`,` (`{` names `}` | `*` `as` name)] `from` "specifier"
      let j = i + 1;
      if (at(j).v === "type" && at(j + 1).v !== "from" && at(j + 1).v !== ",") j++;
      for (let part = 0; part < 2; part++) {
        if (at(j).t === "id" && at(j).v !== "from") j++;
        else if (at(j).v === "*" && at(j + 1).v === "as" && at(j + 2).t === "id") j += 3;
        else if (at(j).v === "{") {
          j++;
          while (at(j).t === "id" || at(j).v === ",") j++;
          if (at(j).v !== "}") break;
          j++;
        } else break;
        if (at(j).v !== ",") break;
        j++;
      }
      if (at(j).v === "from" && at(j + 1).t === "str") specifiers.push({ v: at(j + 1).v, line: t.line, dynamic: false });
      else unreadable.push(t.line);
    } else if (t.v === "export") {
      // `export` [`type`] (`*` [`as` name] | `{` names `}`) `from` "specifier"
      let j = i + 1;
      if (at(j).v === "type") j++;
      if (at(j).v === "*") {
        j++;
        if (at(j).v === "as") j += 2;
      } else if (at(j).v === "{") {
        j++;
        while (at(j).t === "id" || at(j).v === ",") j++;
        // A list the reading does not understand, a name written as a string among them, fails
        // closed (the final pass of ad38011: `export { "q" as w } from "..."` read as nothing).
        if (at(j).v !== "}") {
          unreadable.push(t.line);
          continue;
        }
        j++;
      } else continue;
      if (at(j).v === "from" && at(j + 1).t === "str") specifiers.push({ v: at(j + 1).v, line: t.line, dynamic: false });
      else if (at(j).v === "from") unreadable.push(t.line);
    }
  }
  return { specifiers, unreadable };
}
/// What node runs as a module, by a file's name: what the closure of a job reads for imports.
export const JS_MODULE = /\.(mjs|cjs|js|ts|mts|cts|jsx|tsx)$/;

/// Whether `toks` hold `seq`, a run of token values, anywhere.
export const holds = (toks, seq) => toks.some((t, i) => seq.every((v, k) => toks[i + k]?.v === v));
