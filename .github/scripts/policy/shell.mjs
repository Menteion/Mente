// The workflow policy's reading of bash scripts (README.md in this directory): a step's script as
// the tree bash runs, for the rules that judge where a command stands and what runs before it.

/// A script the reading cannot take apart for certain: a construct outside the subset below, or one
/// that does not close. readShell throws it, so that a rule never judges a script it misread (the T3
/// bug hunt of 19bfe68b: a gate command inside a here-document, or nested in an `if` that starts its
/// line, read as a top-level line of the script).
export class UnreadableScript extends Error {
  constructor(line, reason) {
    super(`line ${line}: ${reason}, which the policy cannot read`);
    this.line = line;
  }
}

/// The reserved words of bash, which open or close a compound command where a command starts.
const RESERVED = new Set(["!", "case", "coproc", "do", "done", "elif", "else", "esac", "fi", "for", "function", "if", "in", "select", "then", "time", "until", "while", "{", "}", "[[", "]]"]);
/// The reserved words the reading does not take: each throws where a command starts.
const UNREAD_RESERVED = new Set(["coproc", "select", "time", "[[", "]]", "function"]);

/// A bash script as a tree: a list of and-or lists, each of pipelines, each of commands. A command is
/// simple (`items`: its assignments, words and redirections in their order), or compound (`group`,
/// `subshell`, `if`, `while`, `until`, `for`, `case`), or a function's definition. Every word keeps
/// its text as written and the trees of the command substitutions inside it; a here-document's body
/// is data, never read as commands. The subset is what the workflows' scripts use: quotes, `$name`,
/// `${...}`, `$(...)`, `$((...))`, `$'...'`, redirections with a descriptor, here-documents, arrays
/// assigned as `name=(...)`, process substitutions, functions as `name() { ...; }`, and the compound
/// commands above. Anything else (backquotes, `[[`, `((`, `function`, `select`, `coproc`, `time`) throws
/// UnreadableScript, as does a quote, a substitution or a compound command that does not close.
export function readShell(text) {
  const src = String(text).replace(/\r\n/g, "\n");
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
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
  const fail = (at, reason) => {
    throw new UnreadableScript(lineOf(at), reason);
  };
  return parseScript(src, 0, src.length, lineOf, fail, null).tree;
}

// The tokens of src[from, to): words, operators and newlines, with the bodies of here-documents
// taken out. `closer` is ")" inside a command substitution, where an unmatched `)` ends the text.
function lex(src, from, to, lineOf, fail, closer) {
  const toks = [];
  const pendingDocs = [];
  let k = from;
  // Parentheses opened inside a command substitution, so that a subshell's `)` does not end it.
  let depth = 0;
  const blank = (c) => c === " " || c === "\t";
  const meta = (c) => c === undefined || " \t\n;&|()<>".includes(c);
  const readHeredocs = () => {
    for (const doc of pendingDocs) {
      const bodyStart = k;
      for (;;) {
        if (k >= to) fail(doc.at, `a here-document that \`${doc.delim}\` never ends`);
        const e = src.indexOf("\n", k);
        const end = e < 0 || e > to ? to : e;
        let line = src.slice(k, end);
        if (doc.strip) line = line.replace(/^\t+/, "");
        k = end + 1;
        if (line === doc.delim) break;
      }
      doc.redir.body = src.slice(bodyStart, k);
    }
    pendingDocs.length = 0;
  };
  while (k < to) {
    const c = src[k];
    if (blank(c)) {
      k++;
    } else if (c === "\\" && src[k + 1] === "\n") {
      k += 2;
    } else if (c === "#") {
      while (k < to && src[k] !== "\n") k++;
    } else if (c === "\n") {
      toks.push({ t: "nl", v: "\n", at: k });
      k++;
      if (pendingDocs.length > 0) readHeredocs();
    } else if (c === ")" && closer === ")" && depth === 0) {
      break;
    } else {
      const three = src.slice(k, k + 3);
      const two = src.slice(k, k + 2);
      let op = null;
      // A descriptor right before a redirection, as in `2>&1`.
      const fd = /^\d+(?=[<>])/.exec(src.slice(k, k + 12));
      if (fd && (toks.length === 0 || toks.at(-1).end !== k)) {
        const after = k + fd[0].length;
        const r = /^(<<-|<<<|<<|>>|>&|<&|>\||<>|>|<)/.exec(src.slice(after, after + 3));
        toks.push({ t: "redir", v: r[1], fd: fd[0], at: k, end: after + r[1].length });
        k = after + r[1].length;
        continue;
      }
      if (["<<-", "<<<", "&>>", ";;&"].includes(three)) op = three;
      else if (["&&", "||", ";;", ";&", "|&", "<<", ">>", ">&", "<&", ">|", "<>", "&>"].includes(two)) op = two;
      else if (";&|()<>".includes(c)) op = c;
      if ((c === "<" || c === ">") && src[k + 1] === "(") {
        // A process substitution, a word whose script is read as one.
        const inner = parseScript(src, k + 2, to, lineOf, fail, ")");
        if (src[inner.end] !== ")") fail(k, "a process substitution that does not close");
        if (!meta(src[inner.end + 1])) fail(k, "a process substitution joined to a word");
        toks.push({ t: "word", v: src.slice(k, inner.end + 1), at: k, end: inner.end + 1, subs: [inner.tree], literal: null, quoted: false });
        k = inner.end + 1;
        continue;
      }
      if (op !== null) {
        if (op === "(" && src[k + 1] === "(") fail(k, "an arithmetic command `((`");
        if (op === "(") depth++;
        if (op === ")") depth--;
        const isRedir = ["<", ">", "<<", "<<-", "<<<", ">>", ">&", "<&", ">|", "<>", "&>", "&>>"].includes(op);
        toks.push({ t: isRedir ? "redir" : "op", v: op, fd: "", at: k, end: k + op.length });
        k += op.length;
        continue;
      }
      // A word: up to an unquoted metacharacter.
      const at = k;
      const subs = [];
      let literal = "";
      let expands = false;
      let quoted = false;
      while (k < to && !meta(src[k])) {
        const d = src[k];
        if (d === "\\") {
          if (src[k + 1] === "\n") {
            k += 2;
            continue;
          }
          literal += src[k + 1] ?? "";
          k += 2;
        } else if (d === "'") {
          const e = src.indexOf("'", k + 1);
          if (e < 0 || e >= to) fail(k, "a single quote that does not close");
          literal += src.slice(k + 1, e);
          quoted = true;
          k = e + 1;
        } else if (d === '"') {
          quoted = true;
          k++;
          for (;;) {
            if (k >= to) fail(at, "a double quote that does not close");
            const q = src[k];
            if (q === '"') {
              k++;
              break;
            }
            if (q === "\\") {
              literal += src.slice(k, k + 2);
              k += 2;
            } else if (q === "$") {
              k = dollar(k, subs);
              expands = true;
            } else if (q === "`") fail(k, "a command substitution in backquotes");
            else {
              literal += q;
              k++;
            }
          }
        } else if (d === "$") {
          if (src[k + 1] === "'") {
            const e = ansiEnd(k + 2);
            literal += src.slice(k + 2, e);
            quoted = true;
            k = e + 1;
          } else {
            k = dollar(k, subs);
            expands = true;
          }
        } else if (d === "`") {
          fail(k, "a command substitution in backquotes");
        } else if (d === "=" && src[k + 1] === "(" && /^[A-Za-z_]\w*\+?$/.test(src.slice(at, k))) {
          // An array's assignment, `name=(word ...)`: its words read as words.
          const inner = lex(src, k + 2, to, lineOf, fail, ")");
          if (src[inner.end] !== ")") fail(k, "an array that does not close");
          for (const t of inner.toks) if (t.t !== "word" && t.t !== "nl") fail(t.at, `\`${t.v}\` inside an array`);
          for (const t of inner.toks) if (t.t === "word") subs.push(...t.subs);
          expands = expands || inner.toks.some((t) => t.expands);
          k = inner.end + 1;
          break;
        } else {
          literal += d;
          k++;
        }
      }
      toks.push({ t: "word", v: src.slice(at, k), at, end: k, subs, literal: expands ? null : literal, quoted });
      // A here-document's delimiter: its body starts on the next line.
      const prev = toks.at(-2);
      if (prev?.t === "redir" && (prev.v === "<<" || prev.v === "<<-")) {
        const redir = prev;
        pendingDocs.push({ delim: literal, strip: prev.v === "<<-", at: prev.at, redir });
      }
    }
  }
  if (pendingDocs.length > 0) fail(pendingDocs[0].at, "a here-document with no body");
  return { toks, end: k };

  // `$...` at i: a name, a special parameter, `${...}`, `$(...)` or `$((...))`; the index after it.
  function dollar(i, subs) {
    const n = src[i + 1];
    if (n === "(" && src[i + 2] === "(") {
      // Arithmetic: balanced parentheses, a substitution inside read as one.
      let depth = 0;
      let j = i + 1;
      for (; j < to; j++) {
        if (src[j] === "$" && src[j + 1] === "(" && src[j + 2] !== "(") {
          const inner = parseScript(src, j + 2, to, lineOf, fail, ")");
          subs.push(inner.tree);
          j = inner.end;
          continue;
        }
        if (src[j] === "(") depth++;
        else if (src[j] === ")") {
          depth--;
          if (depth === 0) return j + 1;
        } else if (src[j] === "`") fail(j, "a command substitution in backquotes");
      }
      fail(i, "an arithmetic expansion that does not close");
    }
    if (n === "(") {
      const inner = parseScript(src, i + 2, to, lineOf, fail, ")");
      if (src[inner.end] !== ")") fail(i, "a command substitution that does not close");
      subs.push(inner.tree);
      return inner.end + 1;
    }
    if (n === "{") {
      let depth = 0;
      for (let j = i + 1; j < to; j++) {
        const q = src[j];
        if (q === "\\") j++;
        else if (q === "'") {
          const e = src.indexOf("'", j + 1);
          if (e < 0) fail(j, "a single quote that does not close");
          j = e;
        } else if (q === "$" && src[j + 1] === "(") {
          j = dollar(j, subs) - 1;
        } else if (q === "`") fail(j, "a command substitution in backquotes");
        else if (q === "{") depth++;
        else if (q === "}") {
          depth--;
          if (depth === 0) return j + 1;
        }
      }
      fail(i, "a parameter expansion that does not close");
    }
    const m = /^(?:[A-Za-z_]\w*|[0-9]|[@*#?$!-])/.exec(src.slice(i + 1, i + 66));
    // A lone `$` is itself.
    return m ? i + 1 + m[0].length : i + 1;
  }

  function ansiEnd(i) {
    for (let j = i; j < to; j++) {
      if (src[j] === "\\") j++;
      else if (src[j] === "'") return j;
    }
    fail(i, "a quote that does not close");
  }
}

// A script of src[from, to) as a tree, and the index where its text ended.
function parseScript(src, from, to, lineOf, fail, closer) {
  const { toks, end } = lex(src, from, to, lineOf, fail, closer);
  let p = 0;
  const peek = () => toks[p];
  const isWord = (t, v) => t?.t === "word" && !t.quoted && t.v === v;
  const isOp = (t, v) => t?.t === "op" && t.v === v;
  const skipNl = () => {
    while (peek()?.t === "nl") p++;
  };
  const expectWord = (v, opened) => {
    skipNl();
    if (!isWord(peek(), v)) fail(peek()?.at ?? opened, `\`${v}\` missing`);
    p++;
  };
  // A list, up to a token that `stop` accepts (a reserved word that closes, or `)`, or the end).
  const list = (stop) => {
    const items = [];
    for (;;) {
      skipNl();
      const t = peek();
      if (t === undefined || stop(t)) return { type: "list", items };
      const node = andOr(stop);
      const sep = peek();
      if (isOp(sep, ";") || isOp(sep, "&")) {
        p++;
        items.push({ node, sep: sep.v });
      } else if (sep?.t === "nl") {
        items.push({ node, sep: "\n" });
      } else if (sep === undefined || stop(sep)) {
        items.push({ node, sep: "" });
        return { type: "list", items };
      } else fail(sep.at, `\`${sep.v}\` where a command ends`);
    }
  };
  const andOr = (stop) => {
    const first = pipeline(stop);
    const rest = [];
    while (isOp(peek(), "&&") || isOp(peek(), "||")) {
      const op = toks[p++].v;
      skipNl();
      rest.push({ op, pipeline: pipeline(stop) });
    }
    return { type: "andor", first, rest };
  };
  const pipeline = (stop) => {
    let bang = false;
    if (isWord(peek(), "!")) {
      bang = true;
      p++;
    }
    const commands = [command(stop)];
    const ops = [];
    while (isOp(peek(), "|") || isOp(peek(), "|&")) {
      ops.push(toks[p++].v);
      skipNl();
      commands.push(command(stop));
    }
    return { type: "pipeline", bang, commands, ops };
  };
  const redirections = () => {
    const out = [];
    while (peek()?.t === "redir") out.push(redirection());
    return out;
  };
  const redirection = () => {
    const r = toks[p++];
    const target = peek();
    if (target?.t !== "word") fail(r.at, `a redirection \`${r.v}\` with no target`);
    p++;
    return { kind: "redir", op: r.v, fd: r.fd, target, body: r.body, text: `${r.fd}${r.v} ${target.v}` };
  };
  const command = (stop) => {
    const t = peek();
    if (t === undefined) fail(src.length - 1, "a command missing");
    const at = t.at;
    if (t.t === "word" && !t.quoted && UNREAD_RESERVED.has(t.v)) fail(at, `\`${t.v}\``);
    if (isOp(t, "(")) {
      p++;
      const body = list((x) => isOp(x, ")"));
      if (!isOp(peek(), ")")) fail(at, "a subshell that does not close");
      p++;
      return { type: "subshell", body, redirs: redirections(), line: lineOf(at) };
    }
    if (isWord(t, "{")) {
      p++;
      const body = list((x) => isWord(x, "}"));
      expectWord("}", at);
      return { type: "group", body, redirs: redirections(), line: lineOf(at) };
    }
    if (isWord(t, "if")) {
      p++;
      const arms = [];
      let otherwise = null;
      for (;;) {
        const cond = list((x) => isWord(x, "then"));
        expectWord("then", at);
        const body = list((x) => isWord(x, "elif") || isWord(x, "else") || isWord(x, "fi"));
        arms.push({ cond, body });
        skipNl();
        if (isWord(peek(), "elif")) {
          p++;
          continue;
        }
        if (isWord(peek(), "else")) {
          p++;
          otherwise = list((x) => isWord(x, "fi"));
        }
        expectWord("fi", at);
        break;
      }
      return { type: "if", arms, otherwise, redirs: redirections(), line: lineOf(at) };
    }
    if (isWord(t, "while") || isWord(t, "until")) {
      p++;
      const cond = list((x) => isWord(x, "do"));
      expectWord("do", at);
      const body = list((x) => isWord(x, "done"));
      expectWord("done", at);
      return { type: t.v, cond, body, redirs: redirections(), line: lineOf(at) };
    }
    if (isWord(t, "for")) {
      p++;
      const name = peek();
      if (name?.t !== "word" || !/^[A-Za-z_]\w*$/.test(name.v)) fail(at, "a `for` without a name");
      p++;
      let words = null;
      skipNl();
      if (isWord(peek(), "in")) {
        p++;
        words = [];
        while (peek()?.t === "word") words.push(toks[p++]);
      }
      if (isOp(peek(), ";") || peek()?.t === "nl") p++;
      expectWord("do", at);
      const body = list((x) => isWord(x, "done"));
      expectWord("done", at);
      return { type: "for", name: name.v, words, body, redirs: redirections(), line: lineOf(at) };
    }
    if (isWord(t, "case")) {
      p++;
      const subject = peek();
      if (subject?.t !== "word") fail(at, "a `case` without a word");
      p++;
      expectWord("in", at);
      const arms = [];
      for (;;) {
        skipNl();
        if (isWord(peek(), "esac")) {
          p++;
          break;
        }
        if (isOp(peek(), "(")) p++;
        const patterns = [];
        for (;;) {
          const w = peek();
          if (w?.t !== "word") fail(w?.at ?? at, "a `case` pattern missing");
          patterns.push(w);
          p++;
          if (isOp(peek(), "|")) {
            p++;
            continue;
          }
          break;
        }
        if (!isOp(peek(), ")")) fail(peek()?.at ?? at, "a `case` pattern without its `)`");
        p++;
        const body = list((x) => isOp(x, ";;") || isOp(x, ";&") || isOp(x, ";;&") || isWord(x, "esac"));
        let end = "";
        if (isOp(peek(), ";;") || isOp(peek(), ";&") || isOp(peek(), ";;&")) end = toks[p++].v;
        arms.push({ patterns, body, end });
      }
      return { type: "case", subject, arms, redirs: redirections(), line: lineOf(at) };
    }
    if (t.t === "word" && !t.quoted && RESERVED.has(t.v)) fail(at, `\`${t.v}\` where a command starts`);
    // A function's definition: `name() compound`.
    if (t.t === "word" && /^[A-Za-z_][\w-]*$/.test(t.v) && isOp(toks[p + 1], "(") && isOp(toks[p + 2], ")")) {
      p += 3;
      skipNl();
      const body = command(stop);
      if (body.type === "simple") fail(at, "a function whose body is no compound command");
      return { type: "function", name: t.v, body, line: lineOf(at) };
    }
    // A simple command: assignments first, then words, redirections anywhere.
    const items = [];
    let words = 0;
    for (;;) {
      const x = peek();
      if (x?.t === "redir") items.push(redirection());
      else if (x?.t === "word") {
        if (stop(x) && words === 0 && items.length === 0) break;
        // An assignment, of a variable or of an array's element: `name=`, `name+=`, `name[key]=`.
        const assign = words === 0 && /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(x.v);
        items.push({ kind: assign ? "assign" : "word", word: x, text: x.v });
        if (!assign) words++;
        p++;
      } else break;
    }
    if (items.length === 0) fail(at, `\`${t.v}\` where a command starts`);
    return { type: "simple", items, line: lineOf(at) };
  };
  const tree = list((t) => closer === ")" && isOp(t, ")"));
  if (p < toks.length) fail(toks[p].at, `\`${toks[p].v}\` where a command ends`);
  return { tree, end };
}

/// Every command of a tree, compound ones and those inside them, in the order they are written; the
/// command substitutions inside a word are read too, so that nothing a script runs is left out.
export function commandsOf(tree) {
  const out = [];
  const visitList = (l) => {
    if (l) for (const { node } of l.items) visitAndOr(node);
  };
  const visitAndOr = (a) => {
    visitPipeline(a.first);
    for (const r of a.rest) visitPipeline(r.pipeline);
  };
  const visitPipeline = (pl) => {
    for (const c of pl.commands) visitCommand(c);
  };
  const visitWord = (w) => {
    for (const s of w?.subs ?? []) visitList(s);
  };
  const visitCommand = (c) => {
    out.push(c);
    for (const r of c.redirs ?? []) visitWord(r.target);
    if (c.type === "simple") for (const it of c.items) visitWord(it.word ?? it.target);
    if (c.type === "subshell" || c.type === "group") visitList(c.body);
    if (c.type === "if") {
      for (const arm of c.arms) {
        visitList(arm.cond);
        visitList(arm.body);
      }
      visitList(c.otherwise);
    }
    if (c.type === "while" || c.type === "until") {
      visitList(c.cond);
      visitList(c.body);
    }
    if (c.type === "for") {
      for (const w of c.words ?? []) visitWord(w);
      visitList(c.body);
    }
    if (c.type === "case") {
      visitWord(c.subject);
      for (const arm of c.arms) visitList(arm.body);
    }
    if (c.type === "function") visitCommand(c.body);
  };
  visitList(tree);
  return out;
}

/// A pipeline as one line of its text: each command's assignments, words and redirections as written,
/// single-spaced, so that two spellings of one command, whatever their spacing or line breaks, read
/// alike, and any added word, redirection, `!` or pipe reads otherwise.
export function pipelineText(pl) {
  const cmd = (c) => (c.type === "simple" ? c.items.map((it) => it.text).join(" ") : `<${c.type}>`);
  const parts = [cmd(pl.commands[0])];
  pl.commands.slice(1).forEach((c, i) => parts.push(pl.ops[i], cmd(c)));
  return `${pl.bang ? "! " : ""}${parts.join(" ")}`;
}

/// The words of a simple command, its assignments and redirections left out.
export const wordsOf = (c) => (c.type === "simple" ? c.items.filter((it) => it.kind === "word").map((it) => it.word) : []);

/// What each builtin of bash 5 is to a rule that must know nothing before a command could end the
/// script, or change how it ends or what the command runs: "safe" (it can do neither), "exit" (only
/// with a literal failing status), "mapfile" (only without `-C`, whose callback runs any word),
/// "set" (only turning options on), "declare" (only without the
/// options that touch functions, names or exports' removal), "source" (only the scripts a rule names),
/// "loop" (break and continue, which end a loop and nothing else), and "refused". Its keys are bash's
/// builtins as `enable -a` lists them, and `.`, `:` and `[`; the check that holds it compares them
/// with that list, so a builtin is never taken for a program.
export const BUILTINS = new Map([
  ...[":", "[", "echo", "false", "getopts", "help", "jobs", "let", "printf", "pwd", "read", "shift", "test", "times", "true", "type", "wait"].map((w) => [w, "safe"]),
  ["exit", "exit"],
  ...["mapfile", "readarray"].map((w) => [w, "mapfile"]),
  ["set", "set"],
  ...["declare", "export", "local", "readonly", "typeset"].map((w) => [w, "declare"]),
  ...[".", "source"].map((w) => [w, "source"]),
  ...["break", "continue"].map((w) => [w, "loop"]),
  ...[
    "alias", "bg", "bind", "builtin", "caller", "cd", "command", "compgen", "complete", "compopt", "dirs", "disown", "enable", "eval", "exec", "fc", "fg",
    "hash", "history", "kill", "logout", "popd", "pushd", "return", "shopt", "suspend", "trap", "ulimit", "umask", "unalias", "unset",
  ].map((w) => [w, "refused"]),
]);

/// The variables bash itself reads or sets, from its manual's "Bourne Shell Variables" and "Bash
/// Variables": an assignment to one changes how the shell finds commands, splits words, starts or
/// ends, which a rule over a script's commands cannot follow.
export const BASH_VARIABLES = new Set(
  (
    "CDPATH HOME IFS MAIL MAILPATH OPTARG OPTIND PATH PS1 PS2 " +
    "_ BASH BASHOPTS BASHPID BASH_ALIASES BASH_ARGC BASH_ARGV BASH_ARGV0 BASH_CMDS BASH_COMMAND BASH_COMPAT BASH_ENV BASH_EXECUTION_STRING BASH_LINENO " +
    "BASH_LOADABLES_PATH BASH_MONOSECONDS BASH_REMATCH BASH_SOURCE BASH_SUBSHELL BASH_TRAPSIG BASH_VERSINFO BASH_VERSION BASH_XTRACEFD CHILD_MAX COLUMNS COMP_CWORD COMP_KEY " +
    "COMP_LINE COMP_POINT COMP_TYPE COMP_WORDBREAKS COMP_WORDS COMPREPLY COPROC DIRSTACK EMACS ENV EPOCHREALTIME EPOCHSECONDS EUID EXECIGNORE FCEDIT FIGNORE FUNCNAME " +
    "FUNCNEST GLOBIGNORE GLOBSORT GROUPS histchars HISTCMD HISTCONTROL HISTFILE HISTFILESIZE HISTIGNORE HISTSIZE HISTTIMEFORMAT HOSTFILE HOSTNAME HOSTTYPE IGNOREEOF INPUTRC " +
    "INSIDE_EMACS LANG LC_ALL LC_COLLATE LC_CTYPE LC_MESSAGES LC_NUMERIC LC_TIME LINENO LINES MACHTYPE MAILCHECK MAPFILE OLDPWD OPTERR OSTYPE PIPESTATUS POSIXLY_CORRECT " +
    "PPID PROMPT_COMMAND PROMPT_DIRTRIM PS0 PS3 PS4 PWD RANDOM READLINE_ARGUMENT READLINE_LINE READLINE_MARK READLINE_POINT REPLY SECONDS SHELL SHELLOPTS SHLVL SRANDOM " +
    "TIMEFORMAT TMOUT TMPDIR UID"
  ).split(" "),
);

/// The builtins that assign a variable named by an argument (`read NAME`, `printf -v NAME`,
/// `getopts SPEC NAME`, `let NAME=...`, `mapfile NAME`): an argument naming one of bash's own variables is refused
/// where an assignment to it is.
export const ASSIGNING_BUILTINS = new Set(["getopts", "let", "mapfile", "printf", "read", "readarray"]);

/// Every and-or list of a tree, with whether it stands at the script's top level: in its own list,
/// not inside a compound command, a function or a substitution.
export function andOrsOf(tree) {
  const out = [];
  const lists = [];
  const collect = (l, top) => {
    if (!l) return;
    for (const item of l.items) out.push({ ...item, top });
  };
  collect(tree, true);
  const visited = new Set([tree]);
  for (const c of commandsOf(tree)) {
    const inner = [];
    if (c.type === "subshell" || c.type === "group") inner.push(c.body);
    if (c.type === "if") for (const arm of c.arms) inner.push(arm.cond, arm.body);
    if (c.type === "if") inner.push(c.otherwise);
    if (c.type === "while" || c.type === "until") inner.push(c.cond, c.body);
    if (c.type === "for") inner.push(c.body);
    if (c.type === "case") for (const arm of c.arms) inner.push(arm.body);
    const words = c.type === "simple" ? c.items.map((it) => it.word ?? it.target) : [...(c.redirs ?? []).map((r) => r.target), c.subject, ...(c.words ?? [])];
    for (const w of words) for (const s of w?.subs ?? []) inner.push(s);
    for (const l of inner) if (l && !visited.has(l)) {
      visited.add(l);
      lists.push(l);
    }
  }
  for (const l of lists) collect(l, false);
  return out;
}

/// The text of a simple command as written, single-spaced.
export const commandText = (c) => (c.type === "simple" ? c.items.map((it) => it.text).join(" ") : `<${c.type}>`);

/// The commands a tree runs in the script's own shell, in the order they are written: those of its
/// compound commands and functions too, but not those of a subshell, of a command substitution or
/// process substitution, or of a pipeline of more than one command, each of which bash runs in a
/// shell of its own, where an exit, a trap or an option ends or bends nothing of the script.
export function ownShellCommands(tree) {
  const out = [];
  const visitList = (l) => {
    if (l) for (const { node } of l.items) for (const pl of [node.first, ...node.rest.map((r) => r.pipeline)]) if (pl.commands.length === 1) visit(pl.commands[0]);
  };
  const visit = (c) => {
    out.push(c);
    if (c.type === "group") visitList(c.body);
    if (c.type === "if") {
      for (const arm of c.arms) {
        visitList(arm.cond);
        visitList(arm.body);
      }
      visitList(c.otherwise);
    }
    if (c.type === "while" || c.type === "until") {
      visitList(c.cond);
      visitList(c.body);
    }
    if (c.type === "for") visitList(c.body);
    if (c.type === "case") for (const arm of c.arms) visitList(arm.body);
    if (c.type === "function") visit(c.body);
  };
  visitList(tree);
  return out;
}
