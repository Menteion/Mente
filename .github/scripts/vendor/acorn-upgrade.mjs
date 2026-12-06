// Checks, or writes, the vendored copy of acorn against its upstream tarball (VENDORED in
// lib/vendored.mjs; dependency-approval in docs/design-review.md). It takes the tarball of the
// version named, from the registry URL built from that version or from a file already downloaded,
// checks it against the registry's sha512 integrity before reading anything in it, and takes from it
// exactly package/dist/acorn.mjs and package/LICENSE, each of which must appear once. Without
// --write it compares both files and every field of VENDORED with what the tarball gives, and exits
// 1 on any difference; with --write it writes both files and prints the VENDORED entry to commit.
// A download needs Norman's go at the time, as any download does; it fetches the tarball alone, not
// the registry's metadata, so the integrity of a new version is given with --integrity, quoted from
// the registry in the pull request.
//
//   node .github/scripts/vendor/acorn-upgrade.mjs <version> [--tarball <file>] [--keep <file>] [--integrity <sha512-...>] [--write]

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { VENDORED, codePointsOf, hex } from "../lib/vendored.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/// A member's name in the one form the archive's files are looked up by: `./` and empty segments
/// dropped, so that `./package/LICENSE` and `package//LICENSE` are `package/LICENSE`, and so a
/// second copy under another spelling counts (the first review of PR 254, its finding 6). A name
/// that is absolute, holds `..` or a backslash, or is empty is refused.
export function memberName(raw) {
  if (raw.startsWith("/") || raw.includes("\\")) throw new Error(`${JSON.stringify(raw)}: a member's name this reading refuses`);
  const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0 || parts.includes("..")) throw new Error(`${JSON.stringify(raw)}: a member's name this reading refuses`);
  return parts.join("/");
}

/// The regular files of a gzipped ustar archive by name, each name with every copy of it, so that a
/// name that appears twice is seen. Each header must carry POSIX ustar's magic and version
/// (`ustar\0` and `00`) and the checksum of its bytes, the checksum field read as spaces. Any
/// entry this reading does not know (a pax or GNU long-name header, a link) is refused, not skipped.
export function untar(gz) {
  const tar = zlib.gunzipSync(gz);
  const files = new Map();
  const field = (b, at, len) => b.subarray(at, at + len).toString("latin1").replace(/\0[\s\S]*$/, "");
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const raw = field(header, 0, 100);
    if (header.subarray(257, 265).toString("latin1") !== "ustar\u000000") throw new Error(`${JSON.stringify(raw)}: no POSIX ustar header`);
    const sum = header.reduce((total, b, i) => total + (i >= 148 && i < 156 ? 0x20 : b), 0);
    const held = field(header, 148, 8).trim();
    if (!/^[0-7]+$/.test(held) || parseInt(held, 8) !== sum) throw new Error(`${JSON.stringify(raw)}: a header whose checksum is ${JSON.stringify(held)}, not ${sum.toString(8)}`);
    const prefix = field(header, 345, 155);
    const full = memberName(prefix ? `${prefix}/${raw}` : raw);
    const size = parseInt(field(header, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156]);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`${full}: a size this reading cannot take`);
    if (type !== "0" && type !== "\0" && type !== "5") throw new Error(`${full}: an entry of type ${JSON.stringify(type)}, which this reading refuses`);
    const body = tar.subarray(at + 512, at + 512 + size);
    if (body.length !== size) throw new Error(`${full}: cut short`);
    if (type !== "5") files.set(full, [...(files.get(full) ?? []), Buffer.from(body)]);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/// The words after the version, as the usage line names them.
function options(args) {
  const out = { write: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--write") out.write = true;
    else if (["--tarball", "--keep", "--integrity"].includes(a) && i + 1 < args.length) out[a.slice(2)] = args[++i];
    else throw new Error(`an argument this script does not take: ${a}`);
  }
  return out;
}

async function main(args) {
  const [version, ...rest] = args;
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error("usage: node .github/scripts/vendor/acorn-upgrade.mjs <version> [--tarball <file>] [--keep <file>] [--integrity <sha512-...>] [--write]");
  const opt = options(rest);
  const held = VENDORED.find((v) => v.name === "acorn");
  const url = `https://registry.npmjs.org/acorn/-/acorn-${version}.tgz`;
  const integrity = opt.integrity ?? (held.version === version ? held.integrity : null);
  if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(integrity ?? "")) throw new Error(`no sha512 integrity for acorn ${version}: VENDORED holds ${held.version}; give the registry's with --integrity`);
  let gz;
  if (opt.tarball) gz = fs.readFileSync(opt.tarball);
  else {
    const response = await fetch(url, { redirect: "error" });
    if (!response.ok) throw new Error(`${url}: ${response.status}`);
    gz = Buffer.from(await response.arrayBuffer());
  }
  const got = `sha512-${crypto.createHash("sha512").update(gz).digest("base64")}`;
  if (got !== integrity) throw new Error(`the tarball's integrity is ${got}, not ${integrity}`);
  console.log(`tarball ${opt.tarball ?? url}: ${gz.length} bytes, integrity ${got} as the registry's`);
  if (opt.keep) fs.writeFileSync(opt.keep, gz);
  const entries = untar(gz);
  const files = {};
  const problems = [];
  for (const [file, rec] of Object.entries(held.files)) {
    const copies = entries.get(rec.from) ?? [];
    if (copies.length !== 1) throw new Error(`${rec.from} appears ${copies.length} times in the tarball, not once`);
    const bytes = copies[0];
    const points = codePointsOf(bytes, file);
    if (points.problem) throw new Error(`${rec.from}: ${points.problem}`);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    files[file] = { from: rec.from, sha256, codePoints: points.codePoints };
    console.log(`${rec.from} -> ${file}: sha256 ${sha256}, ${points.codePoints.length ? points.codePoints.map(hex).join(" ") : "printable ASCII, tab and LF only"}`);
    if (opt.write) fs.writeFileSync(path.join(ROOT, file), bytes);
    else {
      const committed = fs.existsSync(path.join(ROOT, file)) ? fs.readFileSync(path.join(ROOT, file)) : null;
      if (!committed || !committed.equals(bytes)) problems.push(`${file} is not the tarball's ${rec.from}, byte for byte`);
      if (rec.sha256 !== sha256) problems.push(`VENDORED holds ${rec.sha256 || "no digest"} for ${file}, not ${sha256}`);
      if (JSON.stringify(rec.codePoints) !== JSON.stringify(points.codePoints)) problems.push(`VENDORED lists ${JSON.stringify(rec.codePoints)} for ${file}, not ${JSON.stringify(points.codePoints)}`);
    }
  }
  if (!opt.write) {
    for (const [key, want] of [["version", version], ["tarball", url], ["integrity", integrity]]) if (held[key] !== want) problems.push(`VENDORED's ${key} is ${held[key]}, not ${want}`);
    for (const p of problems) console.error(`error: ${p}`);
    if (problems.length > 0) process.exit(1);
    console.log("the vendored files and VENDORED are the tarball's");
    return;
  }
  const entry = { name: "acorn", version, tarball: url, integrity, files };
  console.log(`VENDORED's entry, to commit in lib/vendored.mjs:\n${JSON.stringify(entry, null, 2)}`);
}

main(process.argv.slice(2)).catch((e) => {
  console.error(`error: ${e.message}`);
  process.exit(2);
});
