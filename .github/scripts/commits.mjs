// The Commits check (.github/workflows/commits.yml): node .github/scripts/commits.mjs. The logic is
// lib/commits.mjs; this file only runs it, unconditionally, however it is started.
import { catFileBatch, isShallow, revList } from "./lib/programs.mjs";
import { commitsBetween, main } from "./lib/commits.mjs";

/// The commits reachable from `head` and not from `base`, oldest first (commitsBetween), each git
/// it starts one of lib/programs.mjs's fixed reads, isolated.
const between = (cwd) => (base, head) =>
  commitsBetween({ isShallow: () => isShallow(cwd), revList: (b, h) => revList(cwd, b, h), catFileBatch: (ids) => catFileBatch(cwd, ids) }, base, head);

try {
  // The variables the check reads, each by name: never the environment whole.
  const env = {
    GITHUB_API_URL: process.env.GITHUB_API_URL,
    GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
    GITHUB_EVENT_PATH: process.env.GITHUB_EVENT_PATH,
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  };
  process.exitCode = await main(env, between(process.cwd()));
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
