// The CLI of lib/action-pins.mjs: node .github/scripts/action-pins.mjs, from the repository's root.
import fs from "node:fs";
import { main } from "./lib/action-pins.mjs";
import { lsRemoteTag } from "./lib/programs.mjs";

// It takes no arguments, and refuses one before it asks any repository.
if (process.argv.slice(2).length > 0) {
  console.error("usage: node .github/scripts/action-pins.mjs, which takes no arguments");
  process.exit(2);
}

// git ls-remote for one tag, by lib/programs.mjs, within a minute, tried twice: a network that does
// not answer fails the check, never passes it.
const lsRemote = (repo, tag) => {
  try {
    return lsRemoteTag(repo, tag);
  } catch {
    return lsRemoteTag(repo, tag);
  }
};

main(
  ".github/workflows",
  (dir) => fs.readdirSync(dir),
  (file) => fs.readFileSync(file, "utf8"),
  lsRemote,
);
