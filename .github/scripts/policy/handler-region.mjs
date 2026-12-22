// The workflow policy: what a shell script may do while a signal has a handler (README.md in this
// directory). A trapped signal that comes as bash 5.2 expands a command or process substitution
// leaves its parser inside it, and the rest of the script, or the signal, is lost
// (docs/escapes/give-back-cut-by-a-trapped-signal.md). So the text that runs under a handler, the
// region, is read by a small grammar, and what the grammar does not read is refused.
//
// Bash expands a substitution in two places: written in the text, and held in a value that bash then
// reads as text. No word of the grammar holds the first. For the second, a row of COMMANDS accepts
// only arguments that bash compares or prints, never ones it reads as an option, an expression or a
// subscript. A new row, or a new form of one, comes with the reason it meets that.
//
// Outside a region a grammar would have to read all of bash, and nothing there runs under the
// handler: it can only change what the region's own words mean. Bash has a closed set of builtins
// and variables that do, READING, and each line that holds one is listed.
//
// Review alone holds: outside a region, a word the text does not show (t=tr; "${t}ap", $'\x74rap',
// local $o); shell text inside other languages; an EXIT trap another function than the region's
// sets; what the caller's environment hands to test-sandbox.sh (functions, SHELLOPTS=xtrace with a
// PS4, BASH_ENV; sudo clears it for the root halves); and that a substitution is the only thing a
// handler breaks, which is measured on one bash and not proven.

const NAME = "[a-z][a-z0-9_]*";
const EXPANSION = /^\$(?:[A-Za-z_]\w*|[1-9$?!]|\{(?:[A-Za-z_]\w*|[1-9])(?:\[[0-9]+\])?(?::-|##\*\) |#\* |%% \*)?\})/;
const PLAIN = /^[A-Za-z0-9_./-]+/;
const OPERATORS = ["2>&1", ">&2", ">&9", "<&0", "<<<", "2>", ">", "<", "&&", "||", ";", "&", "!=", "!", "=~", "=", "{", "}", "[[", "]]", "[", "]", ":"];
const REDIRECTIONS = new Set(["2>", ">", "<", "<<<"]);
const DUPLICATIONS = new Set(["2>&1", ">&2", ">&9", "<&0"]);
class Refused extends Error {}
const refuse = (why) => {
  throw new Refused(why);
};

/// The word at the start of `text`: its length and its kind. Null where none stands there.
function wordAt(text) {
  const plain = PLAIN.exec(text);
  if (plain !== null) return { kind: "plain", text: plain[0] };
  if (text.startsWith("''")) return { kind: "empty", text: "''" };
  if (text.startsWith('"$@"')) return { kind: "arguments", text: '"$@"' };
  const list = /^"\$\{([A-Za-z_]\w*)\[@\]\}"/.exec(text);
  if (list !== null) return { kind: "list", text: list[0] };
  if (!text.startsWith('"')) return null;
  let i = 1;
  while (i < text.length && text[i] !== '"') {
    if (text[i] === "$") i += (EXPANSION.exec(text.slice(i)) ?? refuse(`an expansion the grammar does not hold: ${text.slice(i)}`))[0].length;
    else if (text[i] === "`" || text[i] === "\\") refuse(`${text[i]} in double quotes`);
    else i++;
  }
  if (i >= text.length) refuse("a quote does not close");
  return { kind: "quoted", text: text.slice(0, i + 1) };
}

/// The tokens of one line. Each stands alone, a blank, a ";" or the line's end after it, so that no
/// two join into a word the grammar has not read.
function tokens(line) {
  const out = [];
  let rest = line.replace(/^ +/, "");
  while (rest !== "") {
    let token = null;
    const set = new RegExp(`^(${NAME})=(\\(\\)|\\$[?!])?`).exec(rest);
    if (rest.startsWith("IFS= ")) token = { kind: "ifs", text: "IFS=" };
    else if (/^\+e(?: |;|$)/.test(rest)) token = { kind: "pattern", text: "+e" };
    else if (rest.startsWith("Z* ")) token = { kind: "pattern", text: "Z*" };
    else if (rest.startsWith("^[0-9]+$ ")) token = { kind: "pattern", text: "^[0-9]+$" };
    else if (set !== null) {
      const value = set[2] === undefined ? wordAt(rest.slice(set[0].length)) : { kind: set[2] === "()" ? "array" : "status", text: "" };
      if (value === null || value.kind === "arguments" || value.kind === "list") refuse(`a value the grammar does not hold: ${rest}`);
      token = { kind: "assignment", name: set[1], value: value.kind, text: set[0] + value.text };
    } else {
      const op = OPERATORS.find((o) => rest.startsWith(o));
      token = op === undefined ? wordAt(rest) : { kind: "operator", text: op };
    }
    if (token === null) refuse(`text the grammar does not hold: ${rest}`);
    rest = rest.slice(token.text.length);
    if (rest !== "" && token.text !== ";" && !/^[ ;]/.test(rest)) refuse(`${token.text} runs on into ${rest}`);
    rest = rest.replace(/^ +/, "");
    out.push(token);
  }
  return out;
}

const one = (t) => t !== undefined && (t.kind === "plain" || t.kind === "quoted" || t.kind === "empty");
const is = (t, text) => t !== undefined && (t.kind === "plain" || t.kind === "operator" || t.kind === "pattern" || t.kind === "empty") && t.text === text;
const named = (t) => t !== undefined && t.kind === "plain" && new RegExp(`^${NAME}$`).test(t.text);
const nothing = (args) => args.length === 0;
/// Another program reads the arguments, in a process without the handler.
const program = (args) => args.every((t) => one(t) || t.kind === "arguments");
/// One argument, compared with a number's digits; any other is only printed.
const number = (args) => args.length === 1 && one(args[0]);
/// Each command of the grammar and the arguments it takes, its redirections aside.
const COMMANDS = {
  // "[" counts two or three arguments, each exactly one, and takes the operator from the text. It
  // compares strings, and -le digits, no expression.
  "[": (a) =>
    is(a.at(-1), "]") &&
    ((a.length === 3 && ["-n", "-z", "-e"].some((o) => is(a[0], o)) && one(a[1])) || (a.length === 4 && one(a[0]) && ["=", "!=", "-le"].some((o) => is(a[1], o)) && one(a[2]))),
  // The left side is a string, and the right side is written. No -le: here it is arithmetic.
  "[[": (a) => a.length === 4 && a[0].kind === "quoted" && ((is(a[1], "!=") && is(a[2], "Z*")) || (is(a[1], "=~") && is(a[2], "^[0-9]+$"))) && is(a[3], "]]"),
  // The options and the name are written, and what is read is assigned as strings.
  read: (a) => is(a[0], "-r") && ((a.length === 2 && named(a[1])) || (a.length === 3 && is(a[1], "-a") && named(a[2]))),
  // After "--" no value is an option, and each is compared with process and job numbers.
  wait: (a) => {
    const from = is(a[0], "-n") && is(a[1], "-p") && named(a[2]) ? 3 : 0;
    return is(a[from], "--") && a.length > from + 1 && a.slice(from + 1).every(one);
  },
  // The same; the signal is written.
  kill: (a) => a.length === 3 && a[0].kind === "plain" && /^-(?:0|[A-Z]+)$/.test(a[0].text) && is(a[1], "--") && one(a[2]),
  exit: number,
  return: number,
  // One argument that starts with a letter, so that it is no option, is printed.
  echo: (a) => a.length === 0 || (a.length === 1 && a[0].kind === "quoted" && /^"[A-Za-z]/.test(a[0].text)),
  // These take no value.
  true: nothing,
  ":": nothing,
  break: nothing,
  set: (a) => a.length === 1 && is(a[0], "+e"),
  pkill: program,
  sleep: program,
  unshare: program,
  "/usr/bin/perl": program,
};
/// The words of the grammar no function may take.
const WORDS = new Set([...Object.keys(COMMANDS), "if", "then", "fi", "while", "do", "done", "for", "in", "local", "trap", "{", "}", "!", "]", "]]"]);

/// The logical lines of a text: a comment line dropped, a line that ends in a blank and a backslash
/// joined to the next. A comment never joins, and no other backslash is read.
function lines(text) {
  const out = [];
  const physical = text.split("\n");
  for (let i = 0; i < physical.length; i++) {
    let line = physical[i];
    if (/^ *(?:#|$)/.test(line)) {
      if (/[^\x20-\x7e]/.test(line)) refuse("a comment that is not printable ASCII");
      continue;
    }
    while (/ \\$/.test(line) && i + 1 < physical.length) line = line.slice(0, -1) + physical[++i];
    if (/[^\x20-\x7e]/.test(line)) refuse(`text that is not printable ASCII: ${line}`);
    out.push(line);
  }
  return out;
}

/// The one form of each kind of trap line: what it sets, and for which signals.
export function trapForm(line) {
  const m = /^trap (''|-|[a-z_]+|'[^']+') ([A-Z0-9]+(?: [A-Z0-9]+)*)$/.exec(line);
  if (m === null) return null;
  const signals = m[2].split(" ");
  if (m[1] === "''") return { kind: "ignores", signals };
  if (m[1] === "-") return { kind: "resets", signals };
  const body = m[1].replace(/^'|'$/g, "");
  return { kind: signals.every((s) => s === "EXIT") ? "exit" : "sets", signals, body };
}

/// Reads one text of a region by the grammar, from its first line to the first line outside every
/// branch, loop and brace that ignores each of `signals`, or to its end. Gives the functions it
/// names, or throws Refused.
function readText(text, { signals, traps, functions, inFunction }) {
  const calls = new Set();
  const stack = [];
  let locals = inFunction ? new Set() : null;
  let last = "";
  for (const line of lines(text)) {
    last = line.trim();
    if (/^trap(?: |$)/.test(last)) {
      const form = traps.includes(last) ? trapForm(last) : null;
      if (form === null) refuse(`a trap line that is not listed: ${last}`);
      if (form.kind === "ignores" && stack.length === 0 && signals.every((s) => form.signals.includes(s))) return { calls, ended: true, last };
      if (form.kind === "sets") refuse(`a handler set again: ${last}`);
      if (form.body !== undefined) for (const c of readText(form.body, { signals, traps: [], functions, inFunction: false }).calls) calls.add(c);
      locals = null;
      continue;
    }
    const all = tokens(line);
    let i = 0;
    let mustFollow = false; // a command has to come: after "if", "while", "!", "&&" and "||"
    for (;;) {
      const t = all[i];
      if (t === undefined) refuse(`a line that goes on in the next: ${last}`);
      const top = stack.at(-1);
      const w = t.kind === "plain" || t.kind === "operator" ? t.text : "";
      let opened = false; // the next command stands on this line or the next
      if (w === "!") {
        i++;
        mustFollow = true;
        continue;
      }
      if (w === "if" || w === "while") {
        stack.push(w);
        locals = null;
        i++;
        mustFollow = true;
        continue;
      }
      if (w === "{") {
        stack.push("{");
        i++;
        opened = true;
      } else if (w === "for") {
        if (!named(all[i + 1]) || !is(all[i + 2], "in") || all[i + 3]?.kind !== "list" || !is(all[i + 4], ";") || !is(all[i + 5], "do")) refuse(`a for of another form: ${last}`);
        stack.push("do");
        i += 6;
        opened = true;
      } else if (w === "then" || w === "do") {
        if (mustFollow || top !== (w === "then" ? "if" : "while")) refuse(`${w} out of place: ${last}`);
        stack[stack.length - 1] = w;
        i++;
        opened = true;
      } else if (w === "fi" || w === "done" || w === "}") {
        if (mustFollow || top !== { fi: "then", done: "do", "}": "{" }[w]) refuse(`${w} out of place: ${last}`);
        stack.pop();
        i++;
      } else i = command(all, i, last);
      if (opened) {
        mustFollow = false;
        locals = null;
        if (i === all.length) break;
        continue;
      }
      // What may stand after a command: its redirections, then an operator or the line's end.
      const close = w === "fi" || w === "done" || t.kind === "assignment" || w === "local";
      while (!close && i < all.length && (REDIRECTIONS.has(all[i].text) || DUPLICATIONS.has(all[i].text)) && all[i].kind === "operator") {
        if (REDIRECTIONS.has(all[i].text) && !one(all[++i])) refuse(`a redirection of another form: ${last}`);
        i++;
      }
      if (i === all.length) break;
      const op = all[i++];
      if (is(op, "&") && i === all.length) break;
      if (is(op, "&&") || is(op, "||")) mustFollow = true;
      else if (is(op, ";") && i < all.length) mustFollow = false;
      else refuse(`${op.text} out of place: ${last}`);
    }
    if (stack.at(-1) === "if" || stack.at(-1) === "while") refuse(`a condition that goes on in the next line: ${last}`);
  }
  if (stack.length > 0) refuse(`${stack.at(-1)} does not close`);
  return { calls, ended: false, last };

  function command(all, i, line) {
    const t = all[i];
    if (t.kind === "assignment") {
      // A string is assigned to a name in lower case. Those whose assignment is arithmetic, RANDOM
      // among them, are in upper case, and an attribute that makes one so stands on a listed line.
      locals = null;
      return i + 1;
    }
    if (is(t, "local")) {
      // On a function's first lines, each name once: the name is then no array yet, for which local
      // reads a value "(...)" as a list.
      if (locals === null || i !== 0 || all.length === 1) refuse(`local elsewhere than on a function's first lines: ${line}`);
      for (const a of all.slice(1)) {
        if (a.kind !== "assignment" || a.value === "array" || locals.has(a.name)) refuse(`local of another form: ${line}`);
        locals.add(a.name);
      }
      return all.length;
    }
    locals = null;
    if (t.kind === "ifs") {
      if (["read", "-r", "-d", "''"].every((x, k) => is(all[i + 1 + k], x)) && named(all[i + 5])) return i + 6;
      refuse(`IFS= of another form: ${line}`);
    }
    const word = t.kind === "plain" || t.kind === "operator" ? t.text : "";
    const args = [];
    let j = i + 1;
    const operator = (a) => a.kind === "operator" && !(word.startsWith("[") && ["=", "!=", "=~", "]", "]]"].includes(a.text));
    while (j < all.length && !operator(all[j])) args.push(all[j++]);
    if (Object.hasOwn(COMMANDS, word)) {
      if (!COMMANDS[word](args)) refuse(`${word} with other arguments than the table's: ${line}`);
      if (word === "return" && !inFunction) refuse(`return in the region itself: ${line}`);
    } else if (functions.has(word)) {
      if (!args.every(one)) refuse(`${word} with other arguments than words: ${line}`);
      calls.add(word);
    } else refuse(`${t.text} is no command of the table: ${line}`);
    return j;
  }
}

/// A shell text with no quote and no backslash, so that none hides a word.
const bare = (text) => text.replace(/["'\\]/g, "");
/// The words that change how bash reads a text, a name's attributes, or run text a file does not
/// show: of bash 5.2's builtins, by `enable -a`, and of its variables.
const READING = [
  /(?<![\w-])(?:eval|source|alias|shopt|enable|function|declare|typeset|readonly|let|coproc|mapfile|readarray|fc|PS4|BASH_ALIASES|POSIXLY_CORRECT)(?![\w-])/g,
  /(?<![\w-])(?:local|export)\s+[-+]/g,
  /(?:^|[\s;&|({!])\.(?=\s|$)/g,
  // set and a plain word sets only $1 and on.
  /(?<![\w-])set(?![\w-])(?!\s+\w)/g,
];
const TRAP = [/(?<![\w-])trap(?![\w-])/g];
/// The lines of a text that hold one of `patterns`, trimmed, by the text as it stands and with its
/// continued lines joined. A comment line counts only where a quote stands before the word, which it
/// may close.
export function linesWith(text, patterns) {
  const count = (line) => {
    const s = bare(line);
    const from = /^\s*#/.test(line) ? line.search(/["']/) : 0;
    if (from < 0) return 0;
    return patterns.reduce((n, p) => n + [...s.matchAll(p)].filter((m) => m.index + m[0].length > from).length, 0);
  };
  const physical = text.split("\n");
  const out = physical.filter((l) => count(l) > 0).map((l) => l.trim());
  for (const commentsJoin of [false, true]) {
    for (let i = 0; i < physical.length; i++) {
      const parts = [physical[i]];
      if (!commentsJoin && /^\s*#/.test(parts[0])) continue;
      while (/(?:^|[^\\])(?:\\\\)*\\$/.test(parts.at(-1)) && i + 1 < physical.length) parts.push(physical[++i]);
      if (parts.length === 1) continue;
      const joined = parts.map((p, k) => (k < parts.length - 1 ? p.slice(0, -1) : p)).join("");
      if (count(joined) > parts.reduce((n, p) => n + count(p), 0) && !out.includes(joined.trim())) out.push(joined.trim());
    }
  }
  return out;
}
export const trapLines = (text) => linesWith(text, TRAP);
export const readingLines = (text) => linesWith(text, READING);

/// The names a text defines as functions, in any spacing, once for each definition.
function definitions(text) {
  const code = text.split("\n").filter((l) => !/^\s*#/.test(l) || /["']/.test(l)).join("\n").replace(/\\\n/g, "");
  return [...bare(code).matchAll(/([^\s;&|(){}<>`$]+|[{}])[ \t]*\([ \t]*\)/g)].map((m) => m[1]);
}

/// The functions of a text that stand in the one form the rule reads, each with its body: on one line
/// that ends in "; }", or up to the first line that starts with "}", which then holds nothing else.
function readableFunctions(text) {
  const out = new Map();
  const all = text.split("\n");
  all.forEach((line, i) => {
    const m = /^([a-z][\w-]*)\(\) \{(?: (.*); \})?$/.exec(line);
    if (m === null) return;
    const end = all.findIndex((l, k) => k > i && l.startsWith("}"));
    if (m[2] !== undefined) out.set(m[1], m[2]);
    else if (all[end] === "}") out.set(m[1], all.slice(i + 1, end).join("\n"));
  });
  return out;
}

/// What the rule finds in one script that sets a handler. `library` holds the texts of the files it
/// sources, `traps` its listed trap lines and `reading` the listed lines of READING, by file.
export function regionProblems(script, { traps, library = {}, reading = {} }) {
  const problems = [];
  const texts = [script, ...Object.values(library)];
  const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  if (!same(readingLines(script), reading.script ?? [])) problems.push("its lines that change how bash reads a text are not the listed ones");
  for (const [f, text] of Object.entries(library)) {
    if (!same(readingLines(text), reading[f] ?? [])) problems.push(`${f}'s lines that change how bash reads a text are not the listed ones`);
    if (trapLines(text).length > 0) problems.push(`${f}, which it sources, holds a trap line`);
  }
  const defined = texts.flatMap(definitions);
  for (const name of new Set(defined)) if (WORDS.has(name)) problems.push(`${name}, a word of the table, is defined as a function`);
  const functions = new Map(texts.flatMap((t) => [...readableFunctions(t)]));
  try {
    const all = script.split("\n");
    const sets = all.map((l, i) => [l, i]).filter(([l]) => traps.includes(l.trim()) && trapForm(l.trim())?.kind === "sets");
    if (sets.length === 0) refuse("no line sets a handler");
    const [first] = sets;
    sets.forEach(([, i], k) => i === first[1] + k || refuse("its handler is set in more than one place"));
    const indent = /^ */.exec(first[0])[0];
    sets.forEach(([l]) => l === indent + l.trim() || refuse("the lines that set its handler are indented otherwise"));
    const signals = [...new Set(sets.flatMap(([l]) => trapForm(l.trim()).signals))];
    const from = first[1] + sets.length;
    const close = indent === "" ? all.length : all.indexOf("}", from);
    if (close < 0) refuse("the function that sets its handler does not end");
    const context = { signals, traps, functions };
    const queue = [];
    const seen = new Set();
    const reach = ({ calls }) => {
      for (const c of calls) if (!seen.has(c)) seen.add(c) && queue.push(c);
    };
    for (const [l] of sets) reach(readText(trapForm(l.trim()).body, { ...context, traps: [], inFunction: false }));
    // An EXIT trap the script set before runs under the handler too.
    for (const l of all.slice(0, first[1])) {
      if (!/^trap(?: |$)/.test(l)) continue;
      const form = trapForm(l) ?? refuse(`a trap line of another form: ${l}`);
      if (form.kind === "exit") reach(readText(form.body, { ...context, traps: [], inFunction: false }));
    }
    const region = readText(all.slice(from, close).join("\n"), { ...context, inFunction: false });
    if (!region.ended && !/^exit (?:"[^"]*"|[0-9]+)$/.test(region.last)) refuse("the region ends with neither a line that ignores its signals nor exit");
    reach(region);
    while (queue.length > 0) {
      const name = queue.pop();
      if (defined.filter((d) => d === name).length !== 1) refuse(`${name}, which the region reaches, is not defined once`);
      reach(readText(functions.get(name), { ...context, inFunction: true }));
    }
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    problems.push(e.message);
  }
  return problems;
}
