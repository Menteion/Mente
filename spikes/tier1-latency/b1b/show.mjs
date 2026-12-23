// Throwaway, never for main: the environment a line gets, as node reads it.
import os from "node:os";
for (const [k, v] of Object.entries(process.env).sort()) console.log(`env ${k}=${JSON.stringify(v)}`);
console.log("node", process.version, process.platform, process.arch, os.tmpdir(), os.homedir(), process.execPath);
