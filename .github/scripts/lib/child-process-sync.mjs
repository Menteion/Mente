// What a spawner of a secret step gets for node:child_process (V1 (ii) of the design of step 3b):
// the runtime's hooks resolve node:child_process to this module for an importer among the step's
// spawners, and this module alone loads the builtin itself. Its namespace is exactly these two
// names, whatever the spawner's import line says, so no ChildProcess exists in the step: a run
// starts a process only to wait for its end. The hooks refuse this module to every importer
// outside the spawners, by the importer's real path, as they refuse the builtin (R2).
//
// Each starts a child only with an environment of the one shape benchmark/harness/build.ts's
// spawnEnv builds: a frozen object with no prototype whose own properties are all data, each a
// string named by a string (M1 of the first review of PR 261). Node's spawn reads an environment's
// names with `for ... in`, which reaches a prototype's enumerable names, so an environment with a
// prototype would hand a child whatever a module of the step wrote into Object.prototype. The
// options are copied once, and only the copy is checked; node is handed the copy with an
// environment of this module's own, a new object with no prototype made from the values checked,
// since node writes the permission model's flags into the environment it is given.
//
// The arguments are checked too, and only a copy is handed on (V1 of the verification of PR 261):
// node takes a second argument that is no array as the options and ignores the third, so a check
// of the third alone would let a child start with options no check read. The command is a string,
// and the arguments an array of strings, each read once.
import { execFileSync as nodeExecFileSync, spawnSync as nodeSpawnSync } from "node:child_process";

const { create, defineProperty, getPrototypeOf, hasOwn, isFrozen, getOwnPropertyDescriptor } = Object;
const { ownKeys } = Reflect;
const { isArray } = Array;

/** The command and a copy of its arguments, an array of strings; otherwise it throws. */
function argv(command, args) {
  if (typeof command !== "string") throw new Error("a child starts only by a command that is a string");
  if (!isArray(args)) throw new Error("a child starts only with its arguments as an array of strings");
  const n = args.length;
  const copy = [];
  for (let i = 0; i < n; i++) {
    const a = args[i];
    if (typeof a !== "string") throw new Error("a child starts only with its arguments as an array of strings");
    defineProperty(copy, i, { value: a, writable: true, enumerable: true, configurable: true });
  }
  return copy;
}

/** The options, copied once, whose environment has spawnEnv's shape; otherwise it throws. */
function checked(options) {
  if (typeof options !== "object" || options === null) throw new Error("a child starts only with options that name its environment, built by spawnEnv");
  const copy = { __proto__: null, ...options };
  const env = copy.env;
  const own = create(null);
  const shaped =
    typeof env === "object" &&
    env !== null &&
    getPrototypeOf(env) === null &&
    isFrozen(env) &&
    ownKeys(env).every((name) => {
      if (typeof name !== "string") return false;
      const d = getOwnPropertyDescriptor(env, name);
      if (d === undefined || !hasOwn(d, "value") || typeof d.value !== "string") return false;
      defineProperty(own, name, { value: d.value, writable: true, enumerable: true, configurable: true });
      return true;
    });
  if (!shaped) throw new Error("a child starts only with an environment spawnEnv built: a frozen object with no prototype, of strings alone");
  copy.env = own;
  return copy;
}

export function spawnSync(command, args, options) {
  const copy = argv(command, args);
  return nodeSpawnSync(command, copy, checked(options));
}

export function execFileSync(file, args, options) {
  const copy = argv(file, args);
  return nodeExecFileSync(file, copy, checked(options));
}
