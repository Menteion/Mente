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
// The region ends where its text says so and nowhere else: break stands only inside a loop of its own
// text, and a region in a function ends with a line that ignores its signals or with exit and a number
// written out. exit and return take "--" before a value, so that none is an option; with a value that
// is no number bash 5.2 ends all the same, and bash 5.3 goes on to the next line.
//
// Outside a region a grammar would have to read all of bash, and nothing there runs under the
// handler: it can only change what the region's own words mean, or set a trap. So the rule reads
// there the words of READING and the word trap, and the names defined as functions, on every line,
// whole and with what it goes on into. No line is a comment to it: in open text, a here-document, a
// quote or "${y:-", bash reads a line that starts with "#", and no list of the characters such a
// line may hold tells the two apart. With "#" in IFS the line "#trap h TERM" hands its words to the
// command that the line above it names. A line that holds a word is listed, and the body of a listed
// EXIT trap, wherever it stands, is read as the region is. A line that sources is one of the forms
// sandbox.test.mjs ties to a file, which is then read too. Three more of bash's builtins and
// variables change how it reads a text, and no line of theirs is listed: unset -f and BASH_COMPAT, at
// 4.3 and 3.2, were run and changed nothing that matters, and hash can only name another program.
//
// It claims no more than that. What is left is held by the code owner's pins of the scripts, whole,
// and by review:
//   - outside a region, a word the text does not show (t=tr; "${t}ap", $'\x74rap', tr{a,}p, a dot
//     after an empty variable), and one that a character of IFS joins to its neighbour: with "-" in
//     IFS "${none:-command-trap-h-TERM}" sets a handler, and with "#" in it a line "#. file" below
//     "${none:-command" sources a file (briefs/shell-the-trap-lists-miss.md);
//   - where a listed line stands: it is listed by its file and its text, not by its place, so that a
//     listed comment moved into open text is still listed;
//   - what a listed line does: that a comment is one to bash, and that a line of TRAP_TEXT sets no
//     handler of a signal (the same brief);
//   - a shell file that isShell in sandbox.test.mjs does not know: one whose first line alone names a
//     shell, under a name with another extension than .sh, .yml and .yaml (the same brief);
//   - shell text inside other languages;
//   - the canary's EXIT trap in test-sandbox.sh, whose text names its values when it is set;
//   - what the caller's environment hands to test-sandbox.sh (functions, SHELLOPTS=xtrace with a PS4,
//     BASH_ENV; sudo clears it for the root halves);
//   - that a substitution is the only thing a handler breaks, which is measured on one bash and not
//     proven.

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
/// A number, or after "--" one value, which is then no option, --help among them: it is compared with a
/// number's digits, and any other is only printed.
const status = (args) => (args.length === 1 && args[0].kind === "plain" && /^[0-9]+$/.test(args[0].text)) || (args.length === 2 && is(args[0], "--") && one(args[1]));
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
  exit: status,
  return: status,
  // One argument that starts with a letter, so that it is no option, is printed.
  echo: (a) => a.length === 0 || (a.length === 1 && a[0].kind === "quoted" && /^"[A-Za-z]/.test(a[0].text)),
  // These take no value. A break also needs a loop of its own text (readText).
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
      if (word === "break" && !stack.includes("do")) refuse(`break outside a loop of its own text: ${line}`);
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
/// A line without the blanks and tabs around it. Bash keeps any other space, a carriage return or a
/// no-break space, as part of a word, so a line that ends in one is another line.
const trimmed = (line) => line.replace(/^[ \t]+|[ \t]+$/g, "");
/// Each match of `pattern` in a text, by the line it starts on: every line is read, one that starts
/// with "#" too, with what it goes on into after a backslash. Each line is read so, one that another
/// goes on into too: where bash does not join the two, after a comment or in single quotes, the
/// second stands as it is.
function* matches(text, pattern) {
  const physical = text.split("\n");
  for (let i = 0; i < physical.length; i++) {
    const own = bare(physical[i]);
    let onward = own;
    let line = physical[i];
    for (let k = i; physical[k].endsWith("\\") && k + 1 < physical.length; k++) {
      onward += bare(physical[k + 1]);
      line = line.slice(0, -1) + physical[k + 1];
    }
    for (const m of onward.matchAll(pattern)) {
      if (m.index < own.length) yield { name: m[1], line: trimmed(m.index + m[0].length > own.length ? line : physical[i]), at: i };
    }
  }
}
/// The words that run the text of another file in the same shell.
const SOURCING = [
  /(?<![\w-])source(?![\w-])/g,
  // A lone dot, wherever a command may start, a case pattern and a brace expansion included. "(.*)",
  // of a regular expression, would in bash source a directory at most.
  /(?:^|[\s;&|({!])\.(?![\w./]|\*\))/g,
  // The same after a closing bracket, a comma or a backtick, but for a dot that ends the line.
  /(?<=[,)`])\.(?![\w./]|$)/g,
];
/// The words that change how bash reads a text, a name's attributes, or run text a file does not
/// show: of bash 5.2's builtins, by `enable -a`, and of its variables.
const READING = [
  /(?<![\w-])(?:eval|alias|shopt|enable|function|declare|typeset|readonly|let|coproc|mapfile|readarray|fc|PS4|BASH_ALIASES|POSIXLY_CORRECT)(?![\w-])/g,
  // Only a name after it sets no attribute: anything else may be, or hide, an option. "$/", which
  // step-root.sh's perl makes local, is no expansion in bash.
  /(?<![\w./-])(?:local|export)(?![\w./-])(?!\s+(?:[A-Za-z_]|\$\/))/g,
  // set and a plain word sets only $1 and on. A redirection may stand before an option.
  /(?<![\w-])set(?![\w-])(?!\s+[A-Za-z_])/g,
  ...SOURCING,
];
const TRAP = [/(?<![\w-])trap(?![\w-])/g];
/// The lines of a text that hold one of `patterns`, trimmed, each once: a word that goes on
/// into the next line gives the two joined.
function linesWith(text, patterns) {
  const found = patterns.flatMap((p) => [...matches(text, p)].map(({ line, at }) => [at, line]));
  const once = new Map(found.map(([at, line]) => [`${at} ${line}`, [at, line]]));
  return [...once.values()].sort(([a], [b]) => a - b).map(([, line]) => line);
}
export const trapLines = (text) => linesWith(text, TRAP);
export const readingLines = (text) => linesWith(text, READING);
export const sourcingLines = (text) => linesWith(text, SOURCING);

/// The names a text defines as functions, in any spacing, once for each definition.
const definitions = (text) => [...matches(text, /([^\s;&|(){}<>`$]+|[{}])[ \t]*\([ \t]*\)/g)].map(({ name, line }) => ({ name, line }));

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
  // Each line counts as often as it stands. The refusal names the lines that differ.
  const beyond = (a, b) => {
    const left = [...b];
    return a.filter((l) => !left.includes(l) || !left.splice(left.indexOf(l), 1));
  };
  const compare = (whose, found, listed) => {
    const [more, gone] = [beyond(found, listed), beyond(listed, found)];
    if (more.length + gone.length === 0) return;
    problems.push(`${whose} lines that hold a word that can change how bash reads a text are not the listed ones: ${[...more.map((l) => `not listed: ${l}`), ...gone.map((l) => `listed and gone: ${l}`)].join("; ")}`);
  };
  compare("its", readingLines(script), reading.script ?? []);
  for (const [f, text] of Object.entries(library)) {
    compare(`${f}'s`, readingLines(text), reading[f] ?? []);
    for (const l of trapLines(text)) problems.push(`${f}, which it sources, holds a line with the word trap: ${l}`);
  }
  const defined = texts.flatMap(definitions);
  const linesOf = (name) => defined.filter((d) => d.name === name).map((d) => d.line);
  for (const name of new Set(defined.map((d) => d.name))) if (WORDS.has(name)) problems.push(`${name}, a word of the table, is defined as a function, or named with "()" in a comment: ${linesOf(name).join("; ")}`);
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
    // An EXIT trap runs under the handler too, wherever in the script it is set.
    for (const l of trapLines(script).filter((l) => traps.includes(l))) {
      const form = trapForm(l) ?? refuse(`a trap line of another form: ${l}`);
      if (form.kind === "exit") reach(readText(form.body, { ...context, traps: [], inFunction: false }));
    }
    const region = readText(all.slice(from, close).join("\n"), { ...context, inFunction: false });
    // Nothing follows a region that runs to the script's own end.
    if (!region.ended && close < all.length && !/^exit [0-9]+$/.test(region.last)) refuse("the region ends with neither a line that ignores its signals nor exit and a number");
    reach(region);
    while (queue.length > 0) {
      const name = queue.pop();
      if (linesOf(name).length !== 1) refuse(`${name}, which the region reaches, is not defined once, a comment that names it with "()" among them: ${linesOf(name).join("; ") || "no line"}`);
      reach(readText(functions.get(name), { ...context, inFunction: true }));
    }
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    problems.push(e.message);
  }
  return problems;
}
