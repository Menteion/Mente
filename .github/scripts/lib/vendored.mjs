// The files committed byte for byte from a third party (dependency-approval in docs/design-review.md):
// each with its upstream version, the tarball it came from, the registry's integrity of that
// tarball, and for each file taken from it the path inside the tarball, the SHA-256 of its bytes
// and the code points outside printable ASCII, tab and LF it holds. Read by the policy (pins.mjs)
// and by the upgrade script (vendor/acorn-upgrade.mjs), which re-derives every field from the
// tarball. No side effect runs on import.

import { parse } from "../vendor/acorn.mjs";

export const VENDORED = Object.freeze([
  Object.freeze({
    name: "acorn",
    version: "8.19.0",
    tarball: "https://registry.npmjs.org/acorn/-/acorn-8.19.0.tgz",
    integrity: "sha512-oJlA3XiRm7Cyk6qFD2Jn8ak9B7jSy0qy00ADO3+8dpT0LSjFihQYv4C02LFCSYJV3Q37xYwwRy5m+IpIiUzqWw==",
    files: Object.freeze({
      ".github/scripts/vendor/acorn.mjs": Object.freeze({ from: "package/dist/acorn.mjs", sha256: "76254fc76529713b4dfd2532972d17a991ffd9aafeebb1f977445b5506b9fb0b", codePoints: Object.freeze([0x2014, 0x2026]) }),
      ".github/scripts/vendor/acorn.LICENSE": Object.freeze({ from: "package/LICENSE", sha256: "76a876cf886ff9be2a8b5e2e86514fed06223c8c9f0c1e9ee9606e93841e00b7", codePoints: Object.freeze([]) }),
    }),
  }),
]);

/// Every vendored file's path, with its entry and its file record.
export const vendoredFiles = () => new Map(VENDORED.flatMap((v) => Object.entries(v.files).map(([file, rec]) => [file, { entry: v, ...rec }])));

/// The vendored files read as modules, by their names: each may hold a code point outside printable
/// ASCII only inside a comment, a string or a template's text, as acorn's own tokens of it show.
/// Any other vendored file holds none.
const MODULE = /\.(mjs|js)$/;

/// The code points a file's bytes hold outside printable ASCII, tab and LF, read strictly: exactly
/// UTF-8, with no byte order mark. Returns the sorted list, or the reason the bytes are refused.
/// Only punctuation and symbols (`\p{P}`, `\p{S}`) may be listed: never a control or format
/// character (NEL, the bidirectional and zero-width marks, U+FEFF), a separator (U+2028 and U+2029,
/// which end a `//` comment), a private-use, unassigned or surrogate code point, or a letter. And
/// each must stand inside a comment or a literal of a module, never in its code: punctuation and
/// symbols include characters a name may hold (U+00B7, U+203F, U+FF3F, U+2118, U+212E, U+309B),
/// which would make a name a reviewer reads as another (the first review of PR 254, its finding 4).
export function codePointsOf(bytes, file) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { problem: "its bytes are not exactly UTF-8" };
  }
  if (text.startsWith("\ufeff")) return { problem: "it starts with a byte order mark" };
  const found = new Set();
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (!(c === 0x09 || c === 0x0a || (c >= 0x20 && c <= 0x7e))) found.add(c);
  }
  const codePoints = [...found].sort((a, b) => a - b);
  const odd = codePoints.filter((c) => !/^[\p{P}\p{S}]$/u.test(String.fromCodePoint(c)));
  if (odd.length > 0) return { problem: `it holds ${odd.map(hex).join(", ")}, neither punctuation nor a symbol` };
  if (codePoints.length === 0) return { codePoints };
  if (!MODULE.test(file ?? "")) return { problem: `it holds ${codePoints.map(hex).join(", ")} and is no module, whose comments and literals alone may` };
  const inside = [];
  try {
    parse(text, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowHashBang: true,
      onComment: (_block, _text, start, end) => inside.push([start, end]),
      onToken: (t) => {
        if (t.type.label === "string" || t.type.label === "template") inside.push([t.start, t.end]);
      },
    });
  } catch (e) {
    return { problem: `it does not parse as a module: ${e.message}` };
  }
  for (let i = 0; i < text.length; i++) {
    const c = text.codePointAt(i);
    if (c > 0x7e) {
      if (!inside.some(([start, end]) => i >= start && i < end)) return { problem: `it holds ${hex(c)} at offset ${i}, outside a comment or a literal` };
      if (c > 0xffff) i++;
    }
  }
  return { codePoints };
}

/// A code point as `U+XXXX`.
export const hex = (c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`;
