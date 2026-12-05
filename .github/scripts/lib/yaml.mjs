// A reader for the subset of YAML the workflows of .github/workflows use, so that the workflow
// policy (.github/scripts/policy/) reads them as data and not line by line, with no dependency
// added. It reads block mappings and sequences with plain keys, plain, quoted and block scalars
// (`|`, `>` and their chomping indicators), flow sequences of plain scalars, and comments.
// Anything else (anchors, aliases, tags, flow mappings, quoted keys, a quote in a flow sequence,
// several documents, a plain scalar continued on the next line or outside YAML 1.2's grammar of
// one, a folded scalar with a more indented line)
// throws, naming the line, so that a workflow it cannot read fails the test instead of being
// read wrongly.

/// Parses `text` and returns its value: objects, arrays, strings, numbers, booleans and null.
export function parseYaml(text) {
  // Only printable ASCII, tab and LF (a CR before an LF aside): GitHub's reader breaks lines at
  // characters this one does not (NEL, U+0085, and the line separators), so a comment here could
  // be a key there (the fourth review of PR 137).
  const odd = [...text].findIndex((c, k) => c !== "\t" && c !== "\n" && !(c === "\r" && text[k + 1] === "\n") && (c < " " || c > "~"));
  if (odd >= 0) throw new Error(`line ${text.slice(0, odd).split("\n").length}: a character outside printable ASCII, tab and LF: U+${text.codePointAt(odd).toString(16).toUpperCase().padStart(4, "0")}`);
  const lines = text.split(/\r?\n/);
  let i = 0;

  const fail = (message, at = i) => {
    throw new Error(`line ${at + 1}: ${message}: ${JSON.stringify(lines[at] ?? "")}`);
  };
  const indentOf = (line) => {
    const lead = /^[ \t]*/.exec(line)[0];
    if (lead.includes("\t")) fail("a tab in the indentation");
    return lead.length;
  };
  // A blank line or a comment line, read one way wherever it stands: a tab before its `#`, or on a
  // line of nothing else, is refused, as YAML's reader refuses it where the indentation stands.
  const isBlank = (at) => {
    const line = lines[at];
    const m = /^([ \t]*)(#.*)?$/.exec(line);
    if (m && m[1].includes("\t")) fail("a tab on a blank line or before a comment", at);
    return m !== null;
  };
  const skipBlank = () => {
    while (i < lines.length && isBlank(i)) i++;
  };
  // A key is plain, over the characters the workflows' keys use, and nothing else: default-deny.
  // A quoted key can hold what GitHub reads otherwise than as written, `${{ }}` above all, which it
  // evaluates as an expression where this reader sees a string (the final review of 849d3db2: an
  // `env` key `"${{ format('NODE_{0}','OPTIONS') }}"` set NODE_OPTIONS past every rule), or an
  // escape it decodes; no workflow needs one, so the reader refuses them all.
  const KEY = /^([A-Za-z0-9_][A-Za-z0-9_.\-/]*):(?:[ ]+(.*))?$/;
  const QUOTED_KEY = /^("[^"]*"|'[^']*'):( |$)/;

  function node(indent) {
    skipBlank();
    if (i >= lines.length) return null;
    const ind = indentOf(lines[i]);
    if (ind < indent) return null;
    const content = lines[i].slice(ind);
    if (content === "---" || content === "...") fail("several documents");
    return content === "-" || content.startsWith("- ") ? sequence(ind) : mapping(ind);
  }

  function mapping(indent) {
    const out = {};
    for (;;) {
      skipBlank();
      if (i >= lines.length) break;
      const ind = indentOf(lines[i]);
      if (ind < indent) break;
      if (ind > indent) fail("unexpected indentation");
      const content = lines[i].slice(ind);
      if (content === "-" || content.startsWith("- ")) break;
      if (QUOTED_KEY.test(content)) fail("a quoted key, which GitHub may read otherwise than as written");
      const m = KEY.exec(content);
      if (!m) fail("not a key and a value");
      const key = m[1];
      // GitHub types a plain key by the same core schema as a value and then makes it a string, so
      // `0x10:` is "16" and `007:` is "7" there, and `16:` beside `0x10:` is a duplicate it
      // refuses (the review of 3e7255b7). A plain key is accepted only where its type is a string,
      // which GitHub keeps as written.
      if (typeof typedPlain(key, fail) !== "string") fail(`a key GitHub reads as a ${typedPlain(key, fail) === null ? "null" : typeof typedPlain(key, fail)}, not as the string written`);
      if (Object.hasOwn(out, key)) fail(`the key ${key} twice`);
      const at = i;
      i++;
      // Every key is a data property of its own, whatever its name: an assignment of `__proto__`
      // would set the object's prototype instead, and the key, its value and a second one of it
      // would vanish from every reading (the review of 5c01344f: a job named `__proto__` with
      // write-all passed the whole policy).
      Object.defineProperty(out, key, { value: value(m[2] ?? "", indent, at), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }

  function sequence(indent) {
    const out = [];
    for (;;) {
      skipBlank();
      if (i >= lines.length) break;
      const ind = indentOf(lines[i]);
      const content = lines[i].slice(ind);
      if (ind !== indent || !(content === "-" || content.startsWith("- "))) {
        if (ind > indent) fail("unexpected indentation");
        break;
      }
      const item = content.slice(1).replace(/^ +/, "");
      const itemIndent = ind + (content.length - item.length);
      if (item === "" || item.startsWith("#")) {
        i++;
        out.push(node(indent + 1));
      } else if (QUOTED_KEY.test(item)) {
        fail("a quoted key, which GitHub may read otherwise than as written");
      } else if (/^[A-Za-z0-9_][A-Za-z0-9_.\-/]*:( |$)/.test(item)) {
        // A mapping whose first key shares the line with the dash: read it as if the dash were
        // a space.
        lines[i] = " ".repeat(itemIndent) + item;
        out.push(mapping(itemIndent));
      } else {
        const at = i;
        i++;
        out.push(inlineScalar(item, at, indent));
      }
    }
    return out;
  }

  function value(rest, keyIndent, at) {
    const text = rest.trim();
    if (text === "" || text.startsWith("#")) {
      skipBlank();
      if (i >= lines.length) return null;
      const ind = indentOf(lines[i]);
      const content = lines[i].slice(ind);
      if (ind > keyIndent) return node(ind);
      // A sequence may sit at its key's own indentation.
      if (ind === keyIndent && (content === "-" || content.startsWith("- "))) return sequence(ind);
      return null;
    }
    if (/^[|>][-+]?(\s+#.*)?$/.test(text)) {
      // Keep chomping (`+`) keeps the trailing line breaks, which this reader does not build.
      if (text[1] === "+") fail("a block scalar that keeps its trailing line breaks (+), which the reader does not build", at);
      return blockScalar(text[0], text[1], keyIndent);
    }
    return inlineScalar(text, at, keyIndent);
  }

  function blockScalar(style, chomp, keyIndent) {
    const body = [];
    let blockIndent = -1;
    // The widest whitespace-only line before the first line of text.
    let leading = -1;
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === "") {
        // A whitespace-only line is an empty line of the scalar only when it is spaces no wider
        // than the block's indentation; YAML reads a wider one as text, and a tab in one is refused
        // by GitHub's reader. Neither is built here: refused.
        if (line.includes("\t")) fail("a tab on a whitespace-only line of a block scalar");
        if (blockIndent >= 0 && line.length > blockIndent) fail("a whitespace-only line of a block scalar wider than its indentation");
        if (blockIndent < 0) leading = Math.max(leading, line.length);
        body.push("");
        i++;
        continue;
      }
      // The indentation is spaces alone, as YAML's: a tab past the block's indentation is its
      // text (the T3 bug hunt of 19bfe68b refused a tab-indented line of a shell script), and a
      // tab within it is refused.
      const ind = /^ */.exec(line)[0].length;
      if (ind <= keyIndent) break;
      if (blockIndent < 0) {
        if (line[ind] === "\t") fail("a tab in the indentation");
        blockIndent = ind;
        // Empty lines before the first line of text: one wider than that line's indentation is
        // refused by YAML's reader, and a folded scalar keeps a break for each, which this reader
        // does not build.
        if (leading > blockIndent) fail("an empty line at the start of a block scalar wider than its first line's indentation");
        if (leading >= 0 && style === ">") fail("a folded scalar that starts with an empty line, whose break the reader does not build");
      }
      if (ind < blockIndent) fail("a block scalar line less indented than its first");
      // Folding keeps the line breaks around a more indented line, which this reader does not
      // build: refused, not joined with spaces (the T3 bug hunt of 19bfe68b: `# note` above a more
      // indented `cargo t` read as one comment line, which the runner runs as two).
      if (style === ">" && /^[ \t]/.test(line.slice(blockIndent))) fail("a folded scalar with a line more indented than its first");
      body.push(line.slice(blockIndent));
      i++;
    }
    while (body.length > 0 && body[body.length - 1] === "") body.pop();
    let text;
    if (style === "|") {
      text = body.join("\n");
    } else {
      // Folded: lines joined by spaces, an empty line kept as a line break; every line starts at
      // the block's indentation.
      text = "";
      for (const [n, line] of body.entries()) {
        if (n === 0) text = line;
        else if (line === "") text += "\n";
        else text += text.endsWith("\n") || text === "" ? line : ` ${line}`;
      }
    }
    if (chomp !== "-" && body.length > 0) text += "\n";
    return text;
  }

  function inlineScalar(text, at, keyIndent) {
    // A plain scalar continued on a more indented line is not part of the subset.
    const next = (() => {
      let j = i;
      while (j < lines.length && isBlank(j)) j++;
      return j;
    })();
    if (next < lines.length && indentOf(lines[next]) > keyIndent) {
      const nextContent = lines[next].trimStart();
      const nested = nextContent.startsWith("- ") || KEY.test(nextContent);
      if (!nested) fail("a scalar continued on the next line", next);
    }
    return scalar(text, at);
  }

  function scalar(raw, at, flow = false) {
    const text = raw.trim();
    if (text.startsWith('"')) {
      const m = /^"((?:[^"\\]|\\.)*)"\s*(#.*)?$/.exec(text);
      if (!m) fail("an unterminated double-quoted scalar", at);
      // The escapes the reader decodes; any other (`\x41`, `A`, `\e`) is refused, not kept as
      // written, which would let the policy read text GitHub reads otherwise.
      const escapes = { n: "\n", t: "\t", '"': '"', "\\": "\\", "/": "/" };
      return m[1].replace(/\\(.)/g, (_, c) => (Object.hasOwn(escapes, c) ? escapes[c] : fail(`an escape the reader does not decode: \\${c}`, at)));
    }
    if (text.startsWith("'")) {
      const m = /^'((?:[^']|'')*)'\s*(#.*)?$/.exec(text);
      if (!m) fail("an unterminated single-quoted scalar", at);
      return m[1].replace(/''/g, "'");
    }
    if (text.startsWith("[")) {
      const m = /^\[(.*)\]\s*(#.*)?$/.exec(text);
      if (!m) fail("a flow sequence not closed on its line", at);
      if (/[[\]{}]/.test(m[1])) fail("a nested flow collection", at);
      // Plain scalars alone, split at every comma: YAML opens a quoted scalar only at the start of an
      // item, and a quote inside a plain one is its text, so a reading that took every quote for an
      // opening one read `[a's, x86-64 Linux]` as one item where GitHub reads two (the final review
      // of 849d3db2: a matrix leg named as a required check passed). No workflow quotes in a flow
      // sequence, so the reader refuses every quote there, and no item reads two ways.
      if (/["']/.test(m[1])) fail("a quote in a flow sequence", at);
      return m[1].trim() === "" ? [] : m[1].split(",").map((item) => scalar(item, at, true));
    }
    if (text.startsWith("{")) fail("a flow mapping", at);
    if (/^[&*!]/.test(text)) fail("an anchor, alias or tag", at);
    // A plain scalar as YAML 1.2's grammar reads one, or refused: it ends at a comment, starts with
    // no indicator (`-`, `?` and `:` only before a character that is not a space), and holds no
    // colon before a space or its end, which would make it a mapping; in a flow sequence it holds
    // no comment either. The T3 bug hunt of 19bfe68b: `- run : echo` was read as the string
    // `run : echo`, which GitHub reads as a step that runs `echo`, and `[push, x: y]` as a list of
    // two strings.
    if (flow && /\s#/.test(text)) fail("a comment inside a flow sequence", at);
    const plain = text.replace(/\s+#.*$/, "").trim();
    if (plain === "") fail("an empty plain scalar", at);
    if (/^[-?:](\s|$)/.test(plain) || /^[,#|>%@`\]}]/.test(plain)) fail("a plain scalar that starts with an indicator", at);
    if (/:(\s|$)/.test(plain)) fail("a plain scalar that holds a colon before a space or its end: a mapping", at);
    return typedPlain(plain, (message) => fail(message, at));
  }

  const root = node(0);
  skipBlank();
  if (i < lines.length) fail("text after the document");
  return root;
}

/// A plain scalar's value by the YAML 1.2 core schema GitHub's reader types it with
/// (YamlObjectReader): null, a boolean, a decimal integer, or a string. The forms the core schema
/// reads as numbers this reader does not build exactly (hexadecimal and octal integers, which
/// GitHub reads as 32-bit ones, floats with their infinities and NaN, a negative zero, and an
/// integer of 1e15 or more, which GitHub writes with an exponent) are refused, not read as strings GitHub would read as numbers (the review
/// of 5c01344f: `1.50` reached the runner as `1.5`).
export function typedPlain(plain, fail) {
  if (/^(null|Null|NULL|~)$/.test(plain)) return null;
  if (/^(true|True|TRUE)$/.test(plain)) return true;
  if (/^(false|False|FALSE)$/.test(plain)) return false;
  if (/^[-+]?[0-9]+$/.test(plain)) {
    // GitHub prints a number with 15 significant digits ("G15"), so an integer of 1e15 or more is
    // "1E+15" there, and `-0` is a negative zero JavaScript prints as "0" (the review of
    // 3e7255b7): only the integers whose text both readers write alike are built.
    const n = Number(plain);
    if (!(Math.abs(n) < 1e15)) fail("an integer of 1e15 or more, which GitHub writes in another form");
    if (Object.is(n, -0)) fail("a negative zero, which GitHub writes in another form");
    return n;
  }
  if (/^0x[0-9a-fA-F]+$/.test(plain) || /^0o[0-7]+$/.test(plain)) fail("a hexadecimal or octal integer, which the reader does not build");
  if (/^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/.test(plain) || /^[-+]?\.(inf|Inf|INF)$/.test(plain) || /^\.(nan|NaN|NAN)$/.test(plain)) {
    fail("a float, which the reader does not build");
  }
  return plain;
}
