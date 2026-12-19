// No code of the change can run where cargo builds, and every crate is an approved one, as cargo
// reads the manifests and the lock:
//   node .github/scripts/build-time-code.mjs --before-toolchain
//   node .github/scripts/build-time-code.mjs
// The logic is lib/build-time-code.mjs; this file only runs it, unconditionally, however it is
// started.
// cargo and git start only by lib/programs.mjs's fixed operations, each by its absolute path and
// isolated; cargo only once the toolchain's checks pass there too.
import { main } from "./lib/build-time-code.mjs";
import { cargoMetadata, lsFiles } from "./lib/programs.mjs";

/// The arguments after the script's path: none, or `--before-toolchain` alone.
const ARGS = process.argv.slice(2);
if (!(ARGS.length === 0 || (ARGS.length === 1 && ARGS[0] === "--before-toolchain"))) {
  console.log("::error::usage: node .github/scripts/build-time-code.mjs [--before-toolchain]");
  process.exit(2);
}

try {
  const root = process.cwd();
  const { problems, summary } = main(root, (r) => cargoMetadata(r), { beforeToolchain: ARGS.length === 1, toolchain: { tracked: lsFiles(root) } });
  if (problems.length > 0) {
    for (const p of problems) console.log(`::error::${p}`);
    process.exit(1);
  }
  console.log(summary);
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
