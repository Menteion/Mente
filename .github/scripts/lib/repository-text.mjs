// The repository's text is English (CLAUDE.md, invariant 3), held by what it may hold and not by what
// it may not: printable ASCII, tab and newline, and in a file git tracks the characters
// .github/text-points.txt lists. The one definition, which the workflow policy asks of every tracked
// file and the Commits check (commits.mjs) of a commit's message and a pull request's title. A
// carriage return, a byte order mark and a NUL byte are characters like any other here: none is
// listed, so each is refused, as guard-whole.mjs refuses the last two in Markdown. No side effect runs
// on import.

import crypto from "node:crypto";

const PLAIN = /^[\t\n\x20-\x7e]*$/;
/// The first bytes of every PNG.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const codePointName = (c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`;

/// The characters the list names, from its text: a comment, or `U+XXXX NAME`, in ascending order.
/// Any other line is refused, and so is a character plain text holds already.
export function textPoints(list) {
  const points = [];
  for (const [n, line] of list.split("\n").entries()) {
    if (line === "" || line.startsWith("#")) continue;
    const code = parseInt(/^U\+([0-9A-F]{4,6}) [A-Z][A-Z-]*( [A-Z-]+)*$/.exec(line)?.[1] ?? "", 16);
    if (!(code > 0x7e && code <= 0x10ffff)) throw new Error(`line ${n + 1} of the list of characters is no \`U+XXXX NAME\` beyond ASCII`);
    if (points.length > 0 && code <= points.at(-1)) throw new Error(`line ${n + 1} of the list of characters is not after the one before it`);
    points.push(code);
  }
  return points.map((code) => String.fromCodePoint(code));
}

/// The characters of `text` that are neither plain nor of `allowed`, as `line N: U+XXXX U+YYYY`, each
/// once a line. A line ends at a newline alone.
export function strangeCharacters(text, allowed = []) {
  if (PLAIN.test(text)) return [];
  return text.split("\n").flatMap((line, n) => {
    const strange = [...new Set(line)].filter((c) => !PLAIN.test(c) && !allowed.includes(c));
    return strange.length > 0 ? [`line ${n + 1}: ${strange.map(codePointName).join(" ")}`] : [];
  });
}

/// The problems of one file git tracks, `f`, whose bytes are `bytes`: a file of `pictures` that is no
/// PNG, or whose bytes are not those of its SHA-256, so that no byte of it goes unread; any other
/// whose bytes are not exactly UTF-8, or that holds a character not in `allowed`. `onText` is given
/// the text of a file that is no picture.
export function fileTextProblems(f, bytes, allowed, pictures, onText = () => {}) {
  if (pictures.has(f)) {
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    if (!bytes.subarray(0, PNG.length).equals(PNG)) return [`${f}: listed as a picture, and no PNG`];
    if (sha256 !== pictures.get(f).sha256) return [`${f}: listed as a picture, and its SHA-256 is ${sha256}, not the one listed: look at the picture, then list it`];
    return [];
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return [`${f}: not UTF-8`];
  }
  onText(text);
  const strange = strangeCharacters(text, allowed);
  const problems = strange.slice(0, 5).map((s) => `${f}: ${s}`);
  if (strange.length > 5) problems.push(`${f}: ${strange.length - 5} more lines`);
  return problems;
}

/// The problems of the files git tracks, `files`, each read by `bytesOf`: those of each file
/// (fileTextProblems), a picture that is not there, and a character of `allowed` that no file holds.
export function treeTextProblems(files, bytesOf, allowed, pictures) {
  const unused = new Set(allowed);
  const problems = files.flatMap((f) =>
    fileTextProblems(f, bytesOf(f), allowed, pictures, (text) => {
      for (const c of unused) if (text.includes(c)) unused.delete(c);
    }),
  );
  const there = new Set(files);
  problems.push(...[...pictures.keys()].filter((f) => !there.has(f)).map((f) => `${f}: listed as a picture, and not tracked`));
  problems.push(...[...unused].map((c) => `${codePointName(c)}: listed, and no file holds it`));
  return problems;
}
