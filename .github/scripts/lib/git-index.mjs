// git's index as `git ls-files -s -z` prints it, read into the paths the policy's facts hold and the
// mode and stage of each (the design of 274's S1, A1). Pure: the collector reads the index by
// lib/programs.mjs's lsFilesStaged, and policy/repo.mjs's indexProblems judges what this gives.

/// One entry of `ls-files -s -z`: its mode, its object id, its stage and its path.
const ENTRY = /^([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])\t([\s\S]+)$/;

/// The index's text as `{ tracked, modes }`: each path once, in the index's order, and for each path
/// its entries' modes and stages, `<mode> <stage>` joined by commas, so that a conflicted path,
/// which the index holds at more than one stage, shows each. An entry it does not read is refused.
export function indexEntries(text) {
  const tracked = [];
  // A Map, then fromEntries, so that a path named __proto__ is a key like any other.
  const modes = new Map();
  for (const entry of text.split("\0").filter(Boolean)) {
    const m = ENTRY.exec(entry);
    if (!m) throw new Error(`git ls-files gave an entry the collector does not read: ${JSON.stringify(entry)}`);
    const [, mode, , stage, file] = m;
    if (modes.has(file)) modes.set(file, `${modes.get(file)},${mode} ${stage}`);
    else {
      tracked.push(file);
      modes.set(file, `${mode} ${stage}`);
    }
  }
  return { tracked, modes: Object.fromEntries(modes) };
}
