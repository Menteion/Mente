// What the workflow policy pins, and whose the gate files are (README.md in this directory): the
// scripts and jobs that run the tests, by their digests, and the files CODEOWNERS gives the owner.

import { digest, read } from "./repo.mjs";
import { triggers } from "./workflows.mjs";
import { JS_MODULE } from "./js.mjs";
import crypto from "node:crypto";
import { GATE_FILES, owns } from "../lib/gate-files.mjs";
import { VENDORED, codePointsOf, hex, vendoredFiles } from "../lib/vendored.mjs";

export { GATE_FILES, VENDORED, owns, vendoredFiles };

/// Why a file's bytes are refused by the rule that a gate file holds only printable ASCII, tab and
/// LF, or null: GitHub's YAML reader breaks a line at NEL and the line separators, and a
/// bidirectional mark or a look-alike shows a reviewer other text than the one that runs. A vendored
/// file alone may hold more, exactly the code points VENDORED lists for it (punctuation and symbols
/// only, read strictly as UTF-8), and only while its bytes are the ones VENDORED's SHA-256 names;
/// any other byte, or any edit, falls under the rule again.
export function textProblem(file, bytes) {
  const vendored = vendoredFiles().get(file);
  if (vendored && crypto.createHash("sha256").update(bytes).digest("hex") === vendored.sha256) {
    const read = codePointsOf(bytes, file);
    if (read.problem) return read.problem;
    const want = [...vendored.codePoints];
    if (JSON.stringify(read.codePoints) !== JSON.stringify(want)) return `it holds ${read.codePoints.map(hex).join(" ") || "none"} outside printable ASCII, tab and LF, where VENDORED lists ${want.map(hex).join(" ") || "none"}`;
    return null;
  }
  const k = bytes.findIndex((b) => b !== 0x09 && b !== 0x0a && (b < 0x20 || b > 0x7e));
  return k < 0 ? null : `byte 0x${bytes[k].toString(16)} at offset ${k}`;
}

/// The policy's own files, listed once in modules.json beside them, which PINNED_FILES pins: the
/// test modules node runs, the libraries they share, and the checks they hold in all.
export const POLICY_LIST_FILE = ".github/scripts/policy/modules.json";
export const POLICY_LIST = JSON.parse(read(POLICY_LIST_FILE));
/// The policy's own scripts, exactly those listed, which cannot hold their own digests: CODEOWNERS
/// gives them to their owner, and every other script a pinned job runs is pinned, wherever it lies
/// (the review of f217d1e: a directory prefix exempted any script under it).
export const POLICY_FILES = new Set([...POLICY_LIST.modules, ...POLICY_LIST.libraries]);
export const isPolicy = (f) => POLICY_FILES.has(f);
/// A job as its pin reads it: the workflow's env and defaults with the whole job, keys in order,
/// each action named without the commit its pin names, which Dependabot moves and the check of
/// pins holds.
export function jobDigest(doc, job) {
  const canon = (v) =>
    Array.isArray(v)
      ? v.map(canon)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, k === "uses" ? String(v[k]).replace(/@[0-9a-f]{40}$/, "@pinned") : canon(v[k])]))
        : v;
  // The workflow's triggers and its token's permissions too: what starts a pinned job, and with what
  // rights, is part of it (the review of 41a54b6: an `issue_comment:` trigger and `contents: write`
  // added to probe.yml left every pin as it was).
  return digest(JSON.stringify(canon({ on: triggers(doc), permissions: doc.permissions ?? null, env: doc.env ?? null, defaults: doc.defaults ?? null, job })));
}

/// What the tests run under, pinned whole: the scripts the testing jobs run, by their digests, and
/// the testing jobs themselves, every step's name, action, inputs, environment and script. A
/// change to any of them changes this file too, where review sees that a gate changed; the
/// failure names the digest to write here.
export const PINNED_FILES = new Map([
  // The policy's list of its own files: a module dropped from it, or the total of checks lowered,
  // changes this digest too.
  [".github/scripts/policy/modules.json", "a2f43e9403568b0ea897251438e8406126e5b6c1d3e6bc407bf9afff7d02d35d"],
  [".github/scripts/limits.sh", "1522d4aeac180898275969be4c8589bf3be717f09cbfbd425b8b79ac6f3bc669"],
  [".github/scripts/gate-env.mjs", "27ea7ec71b6b90fa31af1236c95ee17035dc1c1e817bc0ca6004974722c875e5"],
  [".github/scripts/gate-shell.sh", "05f1831a3afe7b83faf6110509ece605d84343cd3258c05f1a84797c13b631a2"],
  [".github/scripts/gate-stage.sh", "1c300adfea6ec84774c459991eecfd91c33c831d3735cd9b0c4b0f933c9e3090"],
  [".github/scripts/bench-base.sh", "cfe7aa46935b46db35e12cfe07c17e06a9b9c55064815029996495656c636cdc"],
  [".github/scripts/install-lint.sh", "9f6628d259ba3e3fbc006c66e6c2cc9ef86fb769efc299d772d3978a057140a9"],
  [".github/scripts/lint-sh.sh", "99acc07cabf3bf31c132b946353401da822996ae5c31fccd4c498ae6a4e0a429"],
  [".github/scripts/no-leaked-secret.sh", "007783b7f20e79cdaa700f6b5b656e423ae3f5eb55c7c3612d69770a165eb6a3"],
  [".github/scripts/memory-guard.sh", "c3c629010f58d39682fa06353305181cf7d1064d2b07abefd6885033045630d1"],
  [".github/scripts/job-limits.ps1", "6222b38ac2c9c5598a986c345afde016d55ae70e68138ed975f28ab15cdefc4e"],
  [".github/scripts/lib/job-object.cs", "aa78b142be7db5de8cf53593b6a5eaf9c62f378a85d4584ec341476345bec908"],
  [".github/scripts/install-nextest.sh", "0ab5aa5d6feb4cad3d93e9ff5cbffcc27ec4a8b2ef37e47657bc85884bda9dab"],
  [".github/scripts/publish-tag.sh", "d2c7229991d14351b3f1a061af77caacacc04edb3083b355f4a135969a23cbd6"],
  [".github/scripts/commit-on-main.sh", "ff3e3901d0f81fd54bbee91bf170454a082a4ef868d9e8fb490a98f5ef0da0f8"],
  [".github/scripts/lib/vendored.mjs", "92518a2d62c0a69500b9d84ec03104e33fce980c74e2178fee0a22008c0f7a67"],
  [".github/scripts/fuzz-summary.mjs", "fda2b379c589f8e106ff94b2a4464740e8704e1399dbe068ed8209d11ab145ba"],
  [".github/scripts/fuzz-floor.mjs", "4cedb6bafb5fba9c3c971524b308955dd2dd80703f9f7f26737776ac85da825a"],
  [".github/scripts/generated-floor.mjs", "4affc1247bf513cb785e658accc9cc3798031a9b075607c6bf6c13b1655c3684"],
  [".github/scripts/generated-summary.mjs", "9db8b040baeda0f092ffe2ff100634c86e9ec6eb6406061c8b6d6c1aed3388f3"],
  [".github/scripts/mir-mutants-summary.mjs", "abf513bd7bb6dadd3332bbeb943e256f8b8685142a413a48f4075e384f34c5ef"],
  [".github/scripts/nightly-alarm.mjs", "8143c8769943856b8563f370f118c7824d47416d0b7a9e3171b4f67931e0f900"],
  [".github/scripts/lib/nightly-alarm.mjs", "6ec77c6bcf004da4da9896d70839f1b843e7c0ba44f324c18231dc697741a5df"],
  [".github/scripts/install-mdbook.sh", "1bbc5b95423f7c849ab9e2e036108fc198120177beee4bf6d8d239bb7832eef6"],
  [".github/scripts/test-list.mjs", "6aa8a0c532adf0a5ccef1e65b9a4a0f05090929db3be40d667d9ebefc828df09"],
  [".github/scripts/lib/coverage-drops.mjs", "21357fa9b7506a5f0d6db9c2554c60c46a90e729b0bb361e3ddb37aba0c08e38"],
  [".github/scripts/lib/test-list.mjs", "9aab6d21844be4b964bcfa9e19257c4b2c61ce3cf40f03a0319b1a759bc05b6b"],
  [".github/scripts/lib/test-times.mjs", "66c7820f5430f9e89255ba1862ec58cf3940f20bcaa295d6d024492cce9f72a2"],
  [".github/scripts/test-times.mjs", "7041e78b2628b34f1c6afc6b5eb69b7ace80fa90b221b28ffc195b0ed27a15a4"],
  [".github/scripts/tools.sh", "9db105c92cda38c3274f2f741163d0b316842338100a1f5c82dffdec11c86138"],
  [".github/scripts/test-sandbox.sh", "88124e7bcf1a59d3ac1fd6788d19ebec0e1ab44ce4ae782f4c50abb7b77dbfe5"],
  // The sandbox's one program, cargo's runner and the namespace's first process, which
  // test-sandbox.sh builds at setup and every command runs through.
  [".github/scripts/test-sandbox.rs", "8ce1084352c530f615812a052dcbf527f92dafc098d1310e8b64888a42e19b80"],
  [".github/scripts/test-sandbox-env.sh", "f78020328d4fed7700655d3cf5825d4cf9372c9931f168b39114cf3dd5f10d8a"],
  [".github/scripts/overflow-proof.sh", "b27d5bf8296337f43d188e5676cef4dde4586c2344882b6aee6b9e9ea0c66ece"],
  // The policy's collector, its runtime (the launcher, its preload, its hooks and their libraries), its run
  // tests and the fixtures they run instead of a text handed to bash (policy-runtime-judge): run by
  // the Documentation job, pinned like every script it runs.
  [".github/scripts/policy-judge.mjs", "f684067ce641ffd06f07b2fbafca9512e8803c08e0d62c6c81d522bdd67e6013"],
  [".github/scripts/policy-preload.mjs", "0f6e61b29dd10d5ec636286288732f6f397602fdc7077f13cac07475880c36bc"],
  [".github/scripts/policy-hooks.mjs", "57b978608fb9c90581fe5a8a806e1a9657c4d0f3c0c4be2b3e84ed43c2e605e3"],
  [".github/scripts/lib/child-process-sync.mjs", "4ef94e9d65b59a9374f339f19bf7d02d6ec94f203d9913334cf4f7a332052f0d"],
  [".github/scripts/lib/git-index.mjs", "4c77a9f0735137023c580e8c7715f5883232a6a2de9100bab368be8509621387"],
  [".github/scripts/lib/programs.mjs", "d4e337ddfceb8055b030e78087bb8606fd8f0fe262f730a7173df421f82c4c60"],
  [".github/scripts/lib/program-isolation.mjs", "fbc5b0f654df00f35e4fa6024ca86377885b0db7a94d488926ff93b54da48fce"],
  [".github/scripts/lib/policy-runtime.mjs", "029fccb2e3fb73d8b55c114d7236a644b17d5328dc24ea54ef1c5ee84e9fdb2f"],
  [".github/scripts/lib/policy-launch.mjs", "c32e63b25b75dedd781af5b9bc762ade5ed0ab1053971c2d3f7bf99d56a5f43d"],
  [".github/scripts/lib/gate-files.mjs", "6cdd77f3528807175769d02b91afa82f43c88b080e2dbd7ed82b292711fc0da2"],
  [".github/scripts/policy-collect.mjs", "55f32dd98b8a4a9dd3ba0739ff7fc13b591676542ae5ba22d44f97f1e4238727"],
  [".github/scripts/policy-run.test.mjs", "1554d466be34f894525294189acaed377932641b720baab099e846c7da7277dc"],
  [".github/scripts/fixtures/limits-flags.sh", "6ece2ca2338651617b501bea5c40bf666e497f49d962881c426e6db081c44e09"],
  [".github/scripts/fixtures/memory-guard-rounds.sh", "29cf23124f683670ac11dd3c5cf0bea04f670f077734fa51ff0c4b83aa62b364"],
  [".github/scripts/fixtures/sandbox-env.sh", "e600a29b7080e262ab08f4b7d0f552c193b035bc4db737c950a737d526540c0e"],
  [".github/scripts/fixtures/source-limits.sh", "46892d8cfb2903335e9c6fb689159bba7820e2116a3823161c0e67aa33407988"],
  [".github/scripts/fixtures/timeout.sh", "0697de49d46e74f75710b105bb997630d8e3d0c2c8bd7dfdaca7775c63a5affc"],
  // The node scripts the pinned jobs run, and the modules they import: the build-time check, the
  // Mutants floor, the watch, the actions' pins and the YAML reader the policy reads every
  // workflow with.
  [".github/scripts/build-time-code.mjs", "a99c119008e2028823bbc1639e5ff0acb0733f6f320c96de7af45e16b6feca51"],
  [".github/scripts/lib/build-time-code.mjs", "63f9ac203f1dc34e55792953de527d7ebdb482c069c4345040208abe35e5aee6"],
  [".github/scripts/mutants-floor.mjs", "55429ae32606b82be7c2bcbaefc931d2975ece0438fa6a17c8c32d9707f311a5"],
  [".github/scripts/lib/mutants-floor.mjs", "687e9bab4553969a7ba9ada603ec7c738345497ed0075a1bf8a5cb70a8b32693"],
  [".github/scripts/lib/git-isolation.mjs", "0d28ba99aa4500db34fa8020915a5f689074d22f135dbb92265f320debb5553b"],
  [".github/scripts/watch.mjs", "ed2fc1c4b3265391a9184fa247813a5433f3516761b6b74c8fc8c4f1f11290fc"],
  [".github/scripts/lib/watch.mjs", "f0f2733cd304abaa4cc72f6f298a73fa3c0c8a37046bd29d80702532470c5baf"],
  [".github/scripts/action-pins.mjs", "23993740f00977f7c4d3a722775d03ed63d87abbbf154c0dbfa8f38b4de54996"],
  [".github/scripts/lib/action-pins.mjs", "f08a9cec14bea0adb5a077a2dc33a52b668868bcd6cc15de2691c57ad8e837dc"],
  [".github/scripts/yaml.test.mjs", "9b8611fccba64bb929958f5baa47452de2fd8a4cd59f739a2ce23f721db5c44d"],
  [".github/scripts/lib/yaml.mjs", "41f3af88165de49806ae89831f16882da82044be4c4ee1566a9d3ef317bf1368"],
  [".github/scripts/lib/repository-text.mjs", "1e64a6ee78927608e5f68ffd73b8c6496ec66a722322553c9a26c3e6cbebec71"],
  [".github/scripts/lib/commits.mjs", "242649ee9d2031d17dcc9e1debfdbd59229f1f55ba23dc946405758808f0f65f"],
  [".github/scripts/commits.mjs", "5fec3afabec160c713cc8d8426a97242895fce9711d0f88dedaa30296ca76996"],
  [".github/scripts/lib/gate-env.mjs", "78eae1443b420d0b8a99bfefe24d44cae1c033916e99d229c2e99a3709d2b924"],
  [".github/scripts/lib/tool-env.mjs", "df11de83c241b34989c2afcbe37b9b03f93c32814c7b83b61e96d6875fac045f"],
  // The body CLI, which the run tests spawn (the review of 5264a01).
  [".github/scripts/commits-body.mjs", "14b23c30b836a333ccc2664fbb4f7ac8063496722ff3f97b3f26f00f3c8bf497"],
  // The guard over spec-guard's report and every comment of a Markdown file, which verify:docs
  // runs, and its tests, which the Documentation job runs (spec-guard-status-cannot-disable).
  [".github/scripts/guard-whole.mjs", "36e5867de4c7f90ab88eec9686b5fcb6c35e48bd8ff73656ded536d4ce77c88b"],
  [".github/scripts/lib/guard-whole.mjs", "4c73a900a0ce65ae91ad9743b415512a3b40cae661c5112822bb7518672ef9bf"],
  [".github/scripts/guard-whole.test.mjs", "4f26dddcd60f3910e6424555094ccbc5f2cf556daf9dd90757a7d4bb6d61846c"],
  // Every file on the API key's path and on the lock's, which run beside the key or as root: a line
  // added anywhere in one, before the key's line or after it, is a change to a gate review sees
  // (the re-check of 4ab15da: `set -x`, or the key written to a file, passed every rule of
  // start-broker.sh's shape).
  ["benchmark/harness/start-broker.sh", "b91025874a80c5ee618962ead40d7795ce8d5c6e35e536e3a4ff509e42eb5ad0"],
  ["benchmark/harness/stop-broker.sh", "1f4ec139da512a920c4eeafad893e451c0629c93ea19bd740ba4b6fc5b092ffa"],
  ["benchmark/harness/lock-sudo.sh", "26d5623cc7bc250b83765ca1776bdbc143642a3cec212e1a77b58c707a53a87a"],
  ["benchmark/harness/sandbox-root.sh", "0e113fe65411134b4f00d0d65a74d2cf2016085585db16aad52d7107c2a8a72d"],
  // The secret step's root half, which lock-sudo.sh installs and every secret step's line runs
  // through as root, and the mount code both root halves share under their digests (Step 3b, K1).
  ["benchmark/harness/step-root.sh", "7acf5a9a755092b22f3060726f54c87de635b389e5a2d7d332f43d5bcf7f7732"],
  ["benchmark/harness/mounts.sh", "53b04b0d8423a745692dfbf991b4ad02b267caabbafc9c8cabc4a81ae94df72a"],
  // The check, right after the lock, that the root half refuses each route out of a step: it runs
  // as the runner's user before any line runs through the root half.
  ["benchmark/harness/step-check.sh", "ddb6c006bd3fa988a8a62529a7adfcddf019831dc17c01bb103c487b4d73019f"],
  // The scripts that run after the secret steps, outside the sandbox, and choose what leaves the
  // job as an artifact: the check that no sandboxed process is left, the copy of the records and the
  // check that the copy holds regular files only (PR 257).
  ["benchmark/harness/no-sandbox-left.sh", "cd7065583377989c5fb3acb1fc9d1b6ceb148c23e93b3b93a68a3f900c82d9f6"],
  ["benchmark/harness/timeout-plant.sh", "45236fc35891362efac1d6468bb8eafe56f1bdace650bc4da857fd4e9bf848be"],
  ["benchmark/harness/copy-records.sh", "82d0d74724998d2edb60f2eb2e38cbfa1c9a342302d62deaa24a453870ec36af"],
  ["benchmark/harness/regular-files.sh", "0edf0322f3953e99a23429437f9fdbbae08559e2018b44b4d60a547ae3811550"],
  ["benchmark/harness/fetch-held-out.sh", "134b589593c17d649e88f61cea3fbbaa6e237191ba24f3d0d6c5dd665604d559"],
  // The one reader of the held-out set beside the checker, which fetch-held-out.sh and the check
  // step run for its commit (G1 (a) of the gate classes design).
  ["benchmark/held-out-commit.sh", "f797716722ad8c0f4fa0fdfc7ced80c8799061317d89f4409c00ed0ad15aaced"],
  // The broker's own module, which start-broker.sh names through the workspace's path.
  ["benchmark/harness/broker.ts", "c1a52354f9dbf7228e2b6e3a2f7cf194938f381cd914b432779c8239083f510e"],
  // Every file a secret job runs before its secret steps, with every module those import: none of
  // them can leave the secret steps an environment, a program first on PATH or a library to preload
  // without an edit review sees (secretPrefixFiles; the re-check of c55cf8f). And the pins of
  // toolchains.json, which choose what install-toolchains.sh installs and runs outside the sandbox,
  // and of corpus.lock, whose held-out line chooses the commit the held-out token fetches: a data
  // file the prefix reads is pinned as a script is (the first review of PR 254, its finding 2).
  ["benchmark/harness/install-toolchains.sh", "203c53c0196c482005db46ac598011eb5fc83cd6f389b2325487e3841801c136"],
  ["benchmark/corpus.lock", "971b53cf48eb52a898f989dd537cf3fea74b9be341da97b4d5f71ea543b85da0"],
  ["benchmark/harness/toolchains.json", "cd656ee22820f70bb218457f5941066bde4d3ae758355251830646bcaf4034e8"],
  ["benchmark/harness/sandbox.sh", "bbd44119a058a6f423de40a4d3673d2066ede6b9cff89cc25a62c465bfa2f111"],
  ["benchmark/harness/sandbox-check.ts", "487aa79913d855295adb2c3e06a766db7ef9216ed1c2e424dbcb592b6c1e706d"],
  ["benchmark/harness/build.ts", "310d9bfe1c9cc7c0747b697559120a402de6523141efe1d49bcca54317cef391"],
  ["benchmark/harness/languages.ts", "c20a2cc3728849d6262d207194cc64a28efed6be7421a71da191602e8d668200"],
  ["benchmark/harness/tasks.ts", "b9386ec2e03484721e3e05feb0b86c1ba35710c883f418473e188fe7045b2240"],
  ["benchmark/own.mjs", "ec189cfb8e26ba2394424f1ed7922323786abde7c85c09b0f98eefca08f49330"],
  // Every other gate script, wherever it lies, and the data that decides what a gate runs: the
  // runtime's grants and the broker's limits, the variables a secret step passes, the quick
  // checks' map and the gates' set (the design review of step 3, its finding 4).
  [".github/scripts/coverage-drops.mjs", "44a5ee5fca04a04f891536a5959352e067bd9354e01b41dcb1b8b8c9e135d19f"],
  [".github/scripts/graph-whole.mjs", "beac67dd171cf959e5bff97d2a6e7a3c8f5d00d12defabc0882280817a79a4ec"],
  [".github/scripts/vendor/acorn-upgrade.mjs", "6bd04815dc30128d8cc1ed083f2f026a6bc71eae3a0142772e162902c7da9b90"],
  [".github/tool-env/allowed.txt", "5df6f4b80db9fa86a8004a648ae5d32651ba5a5b63dabafe35cf1b371169b5c1"],
  [".github/tool-env/benchmark.bench.Linux-X64.env", "23b3a78f0ad09fb66c4d9bf4fd47aad886e1ff380e36c21589377b96a6ff4cab"],
  [".github/tool-env/ci.bench.Linux-X64.env", "3391831ec8d39e83db289adca15d52df9f780203826af64eb16134634d00cf8d"],
  [".github/tool-env/ci.debuggers.Linux-ARM64.env", "6da882abf3510a80924dcb902a219bf37d791845d9b789bfb312858a682c6524"],
  [".github/tool-env/ci.debuggers.Linux-X64.env", "bab3c79386180b657ac256baa1f9401908ccefe33d6dea1c57a441dd6f9c26fc"],
  [".github/tool-env/ci.debuggers.Windows-X64.env", "deb81cb123ef60e1a158d2fd4bfd8ad2b2cd962622efd717c82bbd0409ba1f39"],
  [".github/tool-env/ci.docs.Linux-X64.env", "bab3c79386180b657ac256baa1f9401908ccefe33d6dea1c57a441dd6f9c26fc"],
  [".github/tool-env/ci.execution-paths.Linux-ARM64.env", "6da882abf3510a80924dcb902a219bf37d791845d9b789bfb312858a682c6524"],
  [".github/tool-env/ci.execution-paths.Linux-X64.env", "bab3c79386180b657ac256baa1f9401908ccefe33d6dea1c57a441dd6f9c26fc"],
  [".github/tool-env/ci.execution-paths.Windows-X64.env", "deb81cb123ef60e1a158d2fd4bfd8ad2b2cd962622efd717c82bbd0409ba1f39"],
  [".github/tool-env/ci.rust.Linux-ARM64.env", "604f24cfe00c30b08f48059fff32d96fdabd523383aa02bbc20ab39c55c950fe"],
  [".github/tool-env/ci.rust.Linux-X64.env", "29b2fb1eb65e1e715b70310f14b9a078543ba1467b56ff3d536f120c6776aedf"],
  [".github/tool-env/ci.rust.Windows-X64.env", "636916071cc15b8021c6bd9a6eaeaf7360b90365f722974c04794b4997d5fa32"],
  [".github/tool-env/ci.tier1-latency.Linux-X64.env", "3391831ec8d39e83db289adca15d52df9f780203826af64eb16134634d00cf8d"],
  [".github/tool-env/commits.commits.Linux-X64.env", "fa2b8f315cb1d37e5bed7f1d4bd8eb48a74072da7f9797357db5b18a470d57a7"],
  [".github/tool-env/fuzz.fuzz.Linux-X64.env", "7502b6199aa6410a515dbd398b34f0d6b60e517e768b3e618b5c7b11cbfc6b23"],
  [".github/tool-env/generated.paths.Linux-ARM64.env", "6da882abf3510a80924dcb902a219bf37d791845d9b789bfb312858a682c6524"],
  [".github/tool-env/generated.paths.Linux-X64.env", "bab3c79386180b657ac256baa1f9401908ccefe33d6dea1c57a441dd6f9c26fc"],
  [".github/tool-env/generated.paths.Windows-X64.env", "deb81cb123ef60e1a158d2fd4bfd8ad2b2cd962622efd717c82bbd0409ba1f39"],
  [".github/tool-env/mir-mutants.gate.Linux-X64.env", "3391831ec8d39e83db289adca15d52df9f780203826af64eb16134634d00cf8d"],
  [".github/tool-env/pages.build.Linux-X64.env", "bab3c79386180b657ac256baa1f9401908ccefe33d6dea1c57a441dd6f9c26fc"],
  [".github/tool-env/passed.txt", "8f3ad0d8f5555ac1ca269afd149ee0ebd055302cc3cc8c8ca6795e905f3891d0"],
  [".github/tool-env/prelim.prelim.Linux-X64.env", "23b3a78f0ad09fb66c4d9bf4fd47aad886e1ff380e36c21589377b96a6ff4cab"],
  [".github/tool-env/probe.write.Linux-X64.env", "36ed80cae7350755647fd8ed6cc378545a508ffbf620599b93ea8812147b137c"],
  [".github/tool-env/step-env.txt", "c7dd81bd32f6681571f7cd05b7a1adfd98b276969681646ad49c4a6a01b675c9"],
  ["benchmark/check.test.mjs", "e96a906cd53306daa9fd9c1d9d493ccade477ad71b700fba1600112cdabeaffc"],
  ["benchmark/reference.mjs", "7be4412421d8e0377e7aabe4b816e947c3679b93c27b529d55cd79c806d02be8"],
  ["benchmark/harness/api.ts", "148e64b85cbd17d7444d14209348c333464281fe4a47800b92e709ba28723a7d"],
  ["benchmark/harness/bench-merge.ts", "769f8ddcd29d25edb7ced7a5c7ad83c5abf9d5d2312a135476a095b45160905d"],
  ["benchmark/harness/bench-plan.ts", "ac5293c073355ba3bc1fe2465dd23828779eedac58a85f4c33267b9f13145d9c"],
  ["benchmark/harness/bench.ts", "63202bbbe0863b9a8176b9ab4e56959c1d2edd454dfd276b9e2497c4c3d66907"],
  ["benchmark/harness/brokered.ts", "0ef7d69cbe2ea24916c6b6cd0688daaf9cc86dde4faaf636d738c133b7379531"],
  ["benchmark/harness/broker-rules.ts", "f2083fd81e961873ff456b96c193c38788304231b18cca177463d546250ccdee"],
  ["benchmark/harness/step-fs.ts", "36be95a9ed57bdaf8c6da22baf321b2af9434cb67eae4509a5f39a39bd7062f2"],
  ["benchmark/harness/step-net.ts", "be28453bd4dde5d282796b28435c03ebf0130826012247f7093b242874c9a925"],
  ["benchmark/harness/fixtures.ts", "7ce03677be41cefdfd72ad15b9919f960fc54c7fb3f6e879026743b95e8758e7"],
  ["benchmark/harness/step-fs.test.ts", "d688e72acd82a05cdbeb1e300f2832fec141d46070cd14d5b6dddf2bb0e1ab8b"],
  ["benchmark/harness/harness.test.ts", "82103ed276b16a25b2093f90f43608cee9019d7e91fb7fc1da1b19c3e985a8a0"],
  ["benchmark/harness/prelim.ts", "e125ca9256cb0a0b7d7086544b9247bd99a06f615f9030b6e96859cd0e5fe8b0"],
  ["benchmark/harness/probe.ts", "6f058c12e345fa55496a855c16e7523cf79ba47addb3f995b217f2b10cde3a09"],
  ["benchmark/harness/prompts.ts", "79a9aa57cfb124adb223c68cf4ceee9dbf42afdfe6c849890a77dc8e5fe5a369"],
  ["benchmark/harness/report.ts", "c0fd20a728f610bd89ef1fd209811cad332edb2795dc9fba25fcb8cd8ad6b70a"],
  ["benchmark/harness/stub-broker.ts", "3c151be23dc1caa0e37419e64838f679ee7a51a2df9b7f34e820337f906bb126"],
  ["benchmark/harness/broker-limits.json", "81b6991c2d7fe501d1277ed1f039d4a7f2851c5e568af49c7cc7e7f3283c02a4"],
  ["benchmark/harness/permission.json", "be6c8768c2def41d6b2597fd93a68b1f467349448d52afc2cd941266e9e807af"],
  ["benchmark/harness/fixtures/held-out-set/own.mjs", "ec189cfb8e26ba2394424f1ed7922323786abde7c85c09b0f98eefca08f49330"],
  ["benchmark/harness/fixtures/held-out-set/reference.mjs", "e6a8f315189e7f685f4b55fe97a8801546526c5d97f0207e06754ce305dcd6e7"],
  ["perf/lib.mjs", "5ac72599adb1fde594b0af1d31e997c6fa29a6d318dd760c31d67b6e78bc89b8"],
  ["perf/run.mjs", "3891cc92e4a573a92b5ae928d9ed395150c8b4552d6060a1e1aefb935db18bac"],
  ["tools/capped.mjs", "9c466385aaafb658781eb50b8d311160f7195da090f2f2f2203bdee33be58b63"],
  ["tools/capped.ps1", "7662a72e779dc359e6b579f29c7391f9ab764c38456971ea324a5df77301fea4"],
  ["tools/cargo.mjs", "66bb1c65b4749d3726287ab654f903124b15263eac0c9f3c565ebe2123634fb1"],
  ["tools/evidence-reporter.mjs", "e7b97489152d501493c56a794ae70e3260f2cbc5c6788acfa0b8ba1f251f49a1"],
  ["tools/evidence-reporter.test.mjs", "50c29b433d4a1dfb17314a73b8de704b0a66a2d48ec92bd530f36e116a05f612"],
  ["tools/gate-entries/bootstrap.mjs", "468bde1ea3a04a6937856dc747ca95021ac520927cc35096aa6e3aac78f8dcb4"],
  ["tools/gate-entries/capped.mjs", "6ddfbced557d5a03e065de5367da4d86711ed5af1225d2b99fe636a087cde1ba"],
  ["tools/gate-entries/hook.mjs", "71e0ebb3797874c5dd609e9391a1f48385ff2db55c889dd1ecac87b54ec3b77d"],
  ["tools/gate-entries/hooks/pre-push", "43cd1546e8c12fc688ed4925598c5591de8ca38487a6130d096b74e441d345dd"],
  ["tools/gate-entries/refresh.mjs", "648cb3a81933bb5f5ae37fa78eb94d47eb3b2785240941885192a086197173fe"],
  ["tools/gate-entries/verify.mjs", "5861ee909b9787867eae383f026e3df410de34192a6e0aa1dbe3bf2ea38aecef"],
  ["tools/gate-processes.mjs", "cdf6f48216e8e0fa0a7182c58ea6e3b2244d8b87434a216a54dc56e7d714383a"],
  ["tools/gate-set.json", "47d5e8acad1324bd964489dc1ebd5667d5d2e81132149fc7169baf541e7eb7fb"],
  ["tools/gates.mjs", "f7c42d6ac70bb753a35c926eeb77b6bb699e440de5936ae5813c1513f923ed2e"],
  ["tools/git-hooks/pre-push", "a84f016f3a77fead44b3d83e4fe4b03575680b78f781b97767ddaf63ba91ca01"],
  ["tools/git-hooks/pre-push.mjs", "65a0c6007d55d9040f470a8997f56cd2a5bc2cbb5ce5a8b11097ddf449304e18"],
  ["tools/local-limits.mjs", "24164ab7d6fbea0f937cfbec8309b89e1922199cc5dacf54342fdf43210695fc"],
  ["tools/local-limits.test.mjs", "f47bce7a297a27392b9b695c4c2b946e42a840e3b216aae620dc24cc1b73dc2f"],
  ["tools/mn.mjs", "d054d0ab86a6279407af578d21823ecb47796c954db64277a9e3af6909a5daf0"],
  ["tools/pr-body-guard.mjs", "49b20166be6a66d8537a4d2d47fd3a85745be1e48f2d9fe5d9c1e6dad429dcb8"],
  ["tools/push-guard.mjs", "115a8dedce4d44ab32f57873d09eed47a81d609eac912905645a1c395eeb0e3d"],
  ["tools/push.mjs", "55f9234761cec30ba21aa257ea851d6d9099a880fc992d8932275379d6f4639d"],
  ["tools/push.test.mjs", "114089ddba61bf0dc7ca75ad8945457b6ce1b74d109c1c7cddb13f44a5b6a8ec"],
  ["tools/quick-checks.json", "7c3f8c4ad9bb7fa18b05a188d4b63ec9c00c0c3287ecd16ebb005d12de5b90f7"],
  ["tools/quick.mjs", "b3e77ffb9ec5d2af4083c4ef499e8977f064bd01c8c98baa9c57d5f885549b25"],
  ["tools/quick.test.mjs", "61e4f0865a45ca9fec9713afcec59e9d5d7576d844191e4950dd14626049d6f1"],
  ["tools/raw-build-guard.mjs", "12b22ea35a354cb8562ca47a8037f97e707debc52e3eb49729dcb9da251684a6"],
  ["tools/raw-build.mjs", "c32bd2af87dbd6610172665c03021df9c2ee88218a1a6de6531d38b2b7617666"],
  ["tools/store-apps.mjs", "42d83c78c2fd4ad85487d2efb2eb9b6f64ca718cf686f50b55739dc79e18e667"],
  ["benchmark/check.mjs", "0239e88bec195aafb2bbcbdcaf25ffc9e25dbc438f518c1c496e3460835a9fec"],
]);
/// The jobs pinned whole: the sandboxed ones, and the Documentation job, which runs the policy and
/// the build-time check before anything else of the change, so that a step put before them, an
/// input of its checkout, or a variable of the job is a change to a gate review sees.
export const PINNED_JOBS = new Map([
  ["ci.yml#rust", "38323b35816b47b4c9cacc833ad585b2967e79871c97b33951c720a2b15859d1"],
  ["mutants.yml#plan", "a13a733683622b5149435a55f9f7b5f334383df878d1006b0a4093ee06a5b3bc"],
  ["mutants.yml#shard", "31a49e3e1a5bdef6d0a3654d776de993517e2197a93464d3fd61f8925347a971"],
  ["mutants.yml#aggregate", "579f212be0eb40ba5b554285629ca1d61b5cc8f78d8e5aa56db6f8e26fa73ac4"],
  ["mutants-full.yml#build", "2c983a54519f8d1007516cc85819127a66bba1008c017d70a6fbf9bb5a4d437a"],
  ["mutants-full.yml#full", "8e8916294e7d85232ea2ab470836220eabdd912be0a65a8719438847eeacf184"],
  ["ci.yml#execution-paths", "8d36d1c6b1001a61de9eb47fe275463834525434bc055b8a5e9b8e5040a9a71b"],
  ["generated.yml#paths", "e56541599d3399986e95dad32d150c0115063043e2d143df172b2bebc4502b7f"],
  ["ci.yml#docs", "d38fa3b54f21e62ff10088fb6496c16989dac3c640aef04dd7ef90e42dd2c23a"],
  ["commits.yml#commits", "b6f6d2f12b478587b1bf0b5b1ac6b217c108b25fa6a261a5aed2461ae9cc69f5"],
  ["benchmark.yml#bench", "529be26ed308795ba0ff99ba7eb4abb217440193b14b591906c058bf5c99234c"],
  ["prelim.yml#prelim", "59cfd71ce0f0a8a09246e7bf24cafb0e513b611d49c467a967146ec5a1472b4c"],
  ["probe.yml#write", "1ad757adedd0dafa05047d9fd504c6e56770980dfc4fdf42ca058a6a72b6a970"],
  // The site's publication: the build of a milestone tag, and its deployment, which proves the tag
  // on main first (the review of 7ba7a5c).
  ["pages-publish.yml#build", "576f730be30b3daf87b6eb04b0675d7defc124d744250f0578f5ec7a66445593"],
  ["pages-publish.yml#deploy", "b0a09fe1825e5389c6fe19cd0cdeda6da5b086b8937b345588c037fa19b3ce2b"],
  // The nightly alarms, each with its workflow's triggers (Norman, 2026-11-21).
  ["fuzz-nightly.yml#alarm", "3873cebb627ff350058b72ed6a16297ebd92eff8155306ccc271157ce359d652"],
  ["generated-nightly.yml#alarm", "362bd08920cd3c3830502a91997feda6e45cb81604fcdf9bbe596e16e8ceb946"],
  ["mutants-full.yml#alarm", "61563727026e3b1ee149e9720963b3dd6336e8a19642c64cccf2437f9b93b598"],
]);
/// The gate files PINNED_FILES does not pin, by class, each with why it needs no pin: data and
/// configuration a pinned gate reads and holds, and the Rust source of the gates, which cargo builds
/// and the required jobs run. Every tracked file GATE_FILES owns is exactly one of a pin, a file of
/// the policy (POLICY_FILES), a vendored file (VENDORED), or a file of one class here; a script
/// (isScriptFile) is never one of these. A pattern is read as CODEOWNERS reads it (owns); one that
/// names a directory or holds a `*` names the extensions it takes, so that a new kind of file
/// there is in no class until one names it (the design review of step 3, its finding 4).
export const GATE_EXEMPT = Object.freeze([
  { patterns: ["/.github/workflows/"], extensions: [".yml"], why: "a workflow: the policy reads every job, and PINNED_JOBS holds each job that runs the tests whole" },
  { patterns: ["/.github/CODEOWNERS"], why: "gives the gate files to their owner, its patterns held equal to GATE_FILES" },
  { patterns: ["/.github/dependabot.yml"], why: "asks for pull requests that move a pin, which pass the gates like any other" },
  { patterns: ["/.github/gate-commands.txt", "/.github/instrument-paths.txt", "/.github/required-checks.txt"], why: "a list the policy and the Rust gates hold against the workflows" },
  { patterns: ["/.github/text-points.txt"], why: "the characters beyond ASCII the tree may hold: the policy refuses one no file uses, and the Rust gates one that is no sign English text uses" },
  { patterns: ["/.github/unfrozen.txt"], why: "the objects a secret step can still change, which the run tests hold equal to what they find under each step's configuration" },
  { patterns: ["/.github/scripts/fixtures/"], extensions: [".json", ".diff", ".log"], why: "data the run tests and the policy read, what each expects of it held in that test" },
  { patterns: ["/.github/scripts/policy/README.md"], why: "describes the policy, and nothing reads it" },
  { patterns: ["/.cargo/mutants.toml"], why: "cargo-mutants' options: the Mutants job's listing of every mutant reads the base branch's copy (mutants.yml), and its shards read the pull request's own, which mutation.test.mjs holds to the keys of MUTANTS_KEYS, read in the few forms it takes" },
  { patterns: ["/.claude/agents/"], extensions: [".md"], why: "the instructions of the agents that review, which no job follows; the records test holds each to its model and its tools" },
  { patterns: ["/.claude/settings.json"], why: "the laptop's hooks for a session, which no job runs; local-tools.test.mjs holds what they name" },
  { patterns: ["/.config/"], extensions: [".txt", ".toml"], why: "lists and limits the Rust gates and nextest read, each held by its gate's test" },
  { patterns: ["/.gitattributes"], why: "how git checks text out; the gates read the bytes git gives them" },
  { patterns: ["/Cargo.toml", "/Cargo.lock", "/rust-toolchain.toml", "/clippy.toml", "/compiler/*/Cargo.toml", "/spikes/*/Cargo.toml"], extensions: [".toml", ".lock"], why: "what cargo reads to build, held by the build-time check and the Rust gates' rules of crates and of the lock" },
  { patterns: ["/.gitignore"], why: "what git ignores, which spec-graph reads: a path it names is one a document may name while nothing is there" },
  { patterns: ["/package.json", "/package-lock.json"], why: "npm's manifest and lock: npm ci installs exactly the lock, since ROOT_LISTED refuses the npm-shrinkwrap.json npm would read in its place" },
  { patterns: ["/.spec-guard.json", "/.spec-graph.json", "/.spec-brief.json", "/CLAUDE.md", "/spec/philosophy.md"], why: "documentation, and the configuration of its tools, held by the Documentation job's checks" },
  { patterns: ["/benchmark/harness/fixtures/"], extensions: [".md", ".mn", ".odin", ".rs", ".json"], why: "tasks and programs the harness's tests read and run, what each gives held by those tests" },
  { patterns: ["/compiler/*/src/", "/compiler/mente-cli/tests/"], extensions: [".rs"], why: "Rust source of a gate: cargo builds it, and the required jobs run its tests" },
  { patterns: ["/compiler/mente-cli/src/front-matter/"], extensions: [".txt", ".md"], why: "the cases of the front matter's reader, which its gate test reads" },
  { patterns: ["/compiler/mente-cli/tests/golden/work.txt"], why: "the golden the work test compares" },
  { patterns: ["/tools/evidence-reporter.jsonl"], why: "the case the evidence reporter's test reads" },
  { patterns: ["/perf/waivers/"], extensions: [".md", ".gitkeep"], why: "the waivers of the kernels' instruction gate, each the code owner's approval of one Kernel-Slower trailer, which perf/lib.mjs reads and its tests hold" },
]);
/// The files that hold no text, each with its reason: a picture, which starts as a PNG does and is held
/// to its SHA-256, so that a change to it is one the code owner looks at. Any other file is text (lib/repository-text.mjs), so one that is not UTF-8 fails, whatever its name.
export const PICTURES = new Map([
  ["site/assets/favicon.png", { sha256: "e23847ad792b68cc040f8a614668e5f8ed946cb66a90fcb279b34fea19245f8c", why: "the site's icon" }],
  ["site/assets/social-preview.png", { sha256: "998aab9bb3a366a0bf611cbe345ebe9968f005cc391775fb9a2f68be30c861b6", why: "the site's picture in a link's preview" }],
]);
/// The entries of the repository's root that GATE_FILES does not own whole, each with its reason: a
/// file by its name, a directory by its name and a `/`. The root is where npm, git, cargo, rustup and
/// the documentation tools look for a file by themselves, by a name no gate says, and some prefer one
/// to a file the owner holds: npm reads an npm-shrinkwrap.json before package-lock.json, and with one
/// the Documentation job installed what a change without the owner chose. So any other entry fails the
/// policy, whatever its name, and so does one listed here that is gone or that the owner holds whole.
export const ROOT_LISTED = new Map([
  ["LICENSE-APACHE", "a licence's text, which no program looks up"],
  ["LICENSE-MIT", "the same"],
  ["README.md", "a document, which the documentation tools read as text"],
  ["ROADMAP.md", "the same"],
  ["SECURITY.md", "the same"],
  ["benchmark/", "the benchmark's tasks, texts and results, which its checker and its harness, both the owner's, read as data"],
  ["briefs/", "documents"],
  ["compiler/", "the change's own code, the debuggers' check.sh too, which decides the Debuggers checks; its manifests and the owned gates among its tests have their owner"],
  ["conformance/", "programs the compiler's tests read as data"],
  ["docs/", "documents"],
  ["examples/", "programs and documents the compiler's tests read as data"],
  ["perf/", "the kernels' own code, and a test; what decides the performance gate has its owner"],
  ["site/", "the site's generator, the change's own code, which the site's own job runs"],
  ["spec/", "documents; philosophy.md has its owner"],
  ["spikes/", "the change's own code; its manifests have their owner"],
  ["tools/", "the laptop's tools; each a gate runs has its owner"],
]);
/// A file that runs as a script: a JavaScript or TypeScript module by its name, a shell or
/// PowerShell script, or a file whose first bytes are `#!`, which a shell runs whatever its name.
export const isScriptFile = (file, bytes) => JS_MODULE.test(file) || /\.(sh|ps1)$/.test(file) || (bytes[0] === 0x23 && bytes[1] === 0x21);
/// Whether an entry of GATE_EXEMPT takes `file`: one of its patterns owns it, and its extension is
/// one the entry names, where it names any.
export const exemptTakes = (entry, file) => entry.patterns.some((p) => owns(p, file)) && (entry.extensions === undefined || entry.extensions.some((x) => file.endsWith(x)));
/// Whether a vendored file is held: its bytes are exactly those whose SHA-256 VENDORED names, in a
/// pinned file (lib/vendored.mjs).
export const vendoredHeld = (file, bytes) => vendoredFiles().get(file)?.sha256 === crypto.createHash("sha256").update(bytes).digest("hex");

/// The map of the quick checks before a push (tools/quick.mjs), which this policy reads as data.
export const QUICK_MAP = "tools/quick-checks.json";
