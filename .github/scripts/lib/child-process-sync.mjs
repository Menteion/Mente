// What a spawner of a secret step gets for node:child_process (V1 (ii) of the design of step 3b):
// the runtime's hooks resolve node:child_process to this module for an importer among the step's
// spawners, and this module alone loads the builtin itself. Its namespace is exactly these two
// names, whatever the spawner's import line says, so no ChildProcess exists in the step: a run
// starts a process only to wait for its end. The hooks refuse this module to every importer
// outside the spawners, by the importer's real path, as they refuse the builtin (R2).
export { execFileSync, spawnSync } from "node:child_process";
