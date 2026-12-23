import fs from "node:fs";
const plants = {
  env: ["GITHUB_ENV", "PLANTED=SECRET\n"],
  path: ["GITHUB_PATH", "/planted\n"],
  func: ["GITHUB_ENV", "BASH_FUNC_x%%=() { echo SECRET; }\n"],
  dot: ["GITHUB_ENV", "foo.bar=SECRET\n"],
  own: ["GITHUB_ENV", "GATE_IN_RUNNER=written-by-an-earlier-step\n"],
};
const [file, text] = plants[process.env.TRIAL_WRITE];
fs.appendFileSync(process.env[file], text);
