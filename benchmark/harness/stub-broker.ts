// The broker's stand-in for the harness's runs on a pull request (page A's amendment of the gate
// classes, M4): the broker's own class and socket (broker.ts), over a transport that answers every
// request with one fixed reply written as the model asked would write it, so that the benchmark and
// the preliminary run go past their first call, through their builds and writes, under the runtime
// of their secret steps, with no key and no network.
//
//   node benchmark/harness/stub-broker.ts --socket <path> --budget <dollars>
//
// It holds no secret: what it passes the broker as the key is a fixed word, never a key, which the
// broker scrubs from its log as it would the real one.

import { Broker, readLimits, serve } from "./broker.ts";
import { readFileSync } from "node:fs";

/** The word the broker takes for its key: no key at all. */
const NO_KEY = "the-stub-broker-holds-no-key";

/** The arguments after the script's path: the one read of the command line (the workflow policy holds it). */
const ARGS = process.argv.slice(2);

function option(name: string): string {
  const at = ARGS.indexOf(`--${name}`);
  return at >= 0 && at + 1 < ARGS.length ? (ARGS[at + 1] ?? "") : "";
}

/** The one reply: text with no program in it, which every run then builds, fails and asks again about, by the model the request names. */
export function stubReply(body: string): { status: number; retryAfter: string; text: string } {
  const { model } = JSON.parse(body) as { model: string };
  return {
    status: 200,
    retryAfter: "",
    text: JSON.stringify({ model, content: [{ type: "text", text: "No program." }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }),
  };
}

async function main(): Promise<void> {
  const socket = option("socket");
  if (socket === "") throw new Error("no socket: pass --socket <path>");
  const limits = readLimits(readFileSync(new URL("./broker-limits.json", import.meta.url), "utf8"));
  const broker = new Broker(NO_KEY, limits, Number(option("budget")), async (_url, _headers, body) => stubReply(body));
  await serve(broker, socket, (e) => {
    console.error(`the stub broker cannot listen at ${socket}: ${String(e)}`);
    process.exitCode = 1;
  });
  console.error(`the stub broker listens at ${socket}`);
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`the stub broker stops: ${String(e)}`);
    process.exitCode = 1;
  });
}
