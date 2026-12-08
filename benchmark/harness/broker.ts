// The broker: the one process of a benchmark run that holds the API key (benchmark/README.md, "The
// harness"; docs/design-review.md, untrusted-test-isolation). The harness that starts builds and
// runs agent code holds no key; it sends each request of the Messages API to the broker over a
// socket, and the broker sends it on with the key and answers with what the API answered.
//
//   env -i PATH="$PATH" node <the flags of benchmark/harness/permission.json> \
//     benchmark/harness/broker.ts --socket <path> --budget <dollars>
//
// benchmark/harness/start-broker.sh starts it so, the key on its standard input, which it reads to
// the end at its start, and in no environment variable. What holds is not what this file imports
// or calls, which process.getBuiltinModule could widen, but two things outside it: Node's
// permission model under those flags, which lets the process start no process, worker, addon or
// WASI, read no file but this one and its limits, write none, and open no node:sqlite; and the
// shape of what it sends. It sends on only a request of the shape the harness makes (api.ts,
// requestBody), cut to that shape and written anew, never the bytes it was given: a model it names,
// max_tokens up to its cap, a system prompt and messages of text alone (and, in the model's own
// earlier replies, the thinking blocks it wrote), and the 5-minute cache, which is all it can price.
// It hands back only an answer that names, as the model that wrote it, one the requested model may
// come back as (answeredAs in broker-limits.json), and refuses any other, so that no result is
// recorded for a model that did not write it. After one, or after an answer billed past the most
// its request could cost, it admits nothing more, and the run fails (Anomaly).
//
// It spends within the run's limits, which it reads at its start from broker-limits.json beside
// it: at most maxRequests requests, at most maxInFlight at once over at most maxConnections
// connections, no body past maxBodyBytes, and nothing whose most cost could take the run past its
// budget or maxDollars, whichever is less. A
// process that reaches its socket can spend no more than that, and it never learns the key: the
// broker takes the key out of every byte it writes. The harness reckons its own budget with the
// same two functions, worstCost and usageCost, so that it stops at its budget before the broker
// refuses; and should the broker refuse first, it says the run's limits are reached, and the
// harness stops as at its budget.
import { readFileSync } from "node:fs";
import net from "node:net";

import { anomalyWords, API_URL, extraKeys, logLine, plain, readLimits, scrub, thinkingBlocks, unpricedField, usageCost, utf8Length, worstCost, wrongModel, type Anomaly, type Answer, type Limits, type Post, type Price } from "./broker-rules.ts";
export * from "./broker-rules.ts";

/** The one cache the broker prices, the 5-minute one. */
const isEphemeral = (v: unknown): boolean => plain(v) && extraKeys(v, ["type"]).length === 0 && (v as { type?: unknown }).type === "ephemeral";

/** A system prompt of text, written anew, or null. */
function shapeSystem(system: unknown): unknown {
  if (typeof system === "string") return system;
  if (!Array.isArray(system)) return null;
  const blocks: object[] = [];
  for (const b of system) {
    if (!plain(b) || extraKeys(b, ["type", "text", "cache_control"]).length > 0) return null;
    const { type, text, cache_control } = b as { type?: unknown; text?: unknown; cache_control?: unknown };
    if (type !== "text" || typeof text !== "string") return null;
    if (cache_control !== undefined && !isEphemeral(cache_control)) return null;
    blocks.push(cache_control === undefined ? { type: "text", text } : { type: "text", text, cache_control: { type: "ephemeral" } });
  }
  return blocks;
}

/**
 * A block of a message, written anew, or why it is not one the harness sends: text in either
 * role, and in the model's own earlier replies the thinking blocks it wrote, sent back unchanged.
 * A reply's text block may carry `citations: null`, which goes; nothing else does.
 */
function shapeBlock(role: string, block: unknown): object | string {
  if (!plain(block)) return "a block that is no object";
  const { type } = block as { type?: unknown };
  if (type === "text") {
    const extra = extraKeys(block, ["type", "text", "citations"]);
    const { text, citations } = block as { text?: unknown; citations?: unknown };
    if (extra.length > 0 || typeof text !== "string" || (citations !== undefined && citations !== null) || (role === "user" && citations !== undefined)) return "a text block with more than its text";
    return { type: "text", text };
  }
  if (role !== "assistant") return `a user block of type ${String(type)}, which the harness never sends`;
  if (type === "thinking") {
    const { thinking, signature } = block as { thinking?: unknown; signature?: unknown };
    if (extraKeys(block, ["type", "thinking", "signature"]).length > 0 || typeof thinking !== "string" || typeof signature !== "string") return "a thinking block of another shape";
    return { type: "thinking", thinking, signature };
  }
  if (type === "redacted_thinking") {
    const { data } = block as { data?: unknown };
    if (extraKeys(block, ["type", "data"]).length > 0 || typeof data !== "string") return "a redacted thinking block of another shape";
    return { type: "redacted_thinking", data };
  }
  return `an assistant block of type ${String(type)}, which the harness never sends`;
}

/** A message, written anew, or why it is not one the harness sends. */
function shapeMessage(message: unknown): object | string {
  if (!plain(message) || extraKeys(message, ["role", "content"]).length > 0) return "a message with more than its role and content";
  const { role, content } = message as { role?: unknown; content?: unknown };
  if (role !== "user" && role !== "assistant") return `the role ${String(role)}`;
  if (typeof content === "string") return { role, content };
  if (!Array.isArray(content) || content.length === 0) return "no content";
  const blocks: object[] = [];
  for (const b of content) {
    const shaped = shapeBlock(role, b);
    if (typeof shaped === "string") return shaped;
    blocks.push(shaped);
  }
  return { role, content: blocks };
}

/** The keys a request may hold, in the order requestBody writes them. */
const REQUEST_KEYS = ["model", "max_tokens", "system", "cache_control", "messages"];

/** A request cut to the shape the harness sends, and written anew; or why it is not that shape. */
export type Shaped = { text: string; model: string; maxTokens: number; thinking: number } | { refused: string };

/**
 * The request the broker sends for a body it was given: the shape requestBody makes (api.ts),
 * every value checked and written anew in that shape, so that nothing it does not price reaches
 * the API, not fast mode, a 1-hour cache, a tool, a document or image by URL, nor any field it
 * does not know.
 */
export function shape(body: unknown, limits: Limits): Shaped {
  if (!plain(body)) return { refused: "a request with no body" };
  const extra = extraKeys(body, REQUEST_KEYS);
  if (extra.length > 0) return { refused: `a request with ${extra.join(", ")}, which the harness never sends` };
  const { model, max_tokens, system, cache_control, messages } = body as { model?: unknown; max_tokens?: unknown; system?: unknown; cache_control?: unknown; messages?: unknown };
  if (typeof model !== "string" || !limits.models.has(model)) return { refused: `the model ${String(model)}, which broker-limits.json does not name` };
  if (typeof max_tokens !== "number" || !Number.isInteger(max_tokens) || max_tokens < 1 || max_tokens > limits.maxTokens) return { refused: `max_tokens ${String(max_tokens)}, beyond 1 to ${limits.maxTokens}` };
  if (cache_control !== undefined && !isEphemeral(cache_control)) return { refused: 'a cache_control other than {"type": "ephemeral"}, the 5-minute cache the broker prices' };
  const sys = system === undefined ? undefined : shapeSystem(system);
  if (sys === null) return { refused: "a system prompt that is not text" };
  if (!Array.isArray(messages) || messages.length === 0) return { refused: "a request with no messages" };
  const shapedMessages: object[] = [];
  for (const [k, m] of messages.entries()) {
    const shaped = shapeMessage(m);
    if (typeof shaped === "string") return { refused: `message ${k}: ${shaped}` };
    shapedMessages.push(shaped);
  }
  const request = {
    model,
    max_tokens,
    ...(sys === undefined ? {} : { system: sys }),
    ...(cache_control === undefined ? {} : { cache_control: { type: "ephemeral" } }),
    messages: shapedMessages,
  };
  return { text: JSON.stringify(request), model, maxTokens: max_tokens, thinking: thinkingBlocks(request) };
}

/**
 * Splits a stream of text into lines, calling `line` for each that is not blank, and `tooLong`
 * once, and nothing more, when a line runs past `max` characters, so that a line with no end never
 * fills the broker's memory.
 */
export function lineReader(max: number, line: (text: string) => void, tooLong: () => void): (chunk: string) => void {
  let pending = "";
  let over = false;
  return (chunk) => {
    if (over) return;
    pending += chunk;
    const stop = () => {
      over = true;
      pending = "";
      tooLong();
    };
    for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
      if (at > max) {
        stop();
        return;
      }
      const text = pending.slice(0, at);
      pending = pending.slice(at + 1);
      if (text.trim() !== "") line(text);
    }
    if (pending.length > max) stop();
  };
}

/**
 * The broker's state and its one operation: a request line in, an answer line out. It holds the
 * key, the limits and what the run has spent, reserved and has in flight, and sends each request
 * through `post`.
 */
export class Broker {
  key: string;
  limits: Limits;
  post: Post;
  /** The run's dollar cap: its budget or the limits' maxDollars, whichever is less. */
  cap: number;
  spent = 0;
  /** What the requests in flight may still cost at most. */
  reserved = 0;
  requests = 0;
  inFlight = 0;
  /** The run's first anomaly, after which the broker admits nothing more, or null while there is none. */
  closed: Anomaly | null = null;

  /**
   * Where the broker says, once a run each, what it could not price and each anomaly it met: its
   * log, by default, each line made by logLine.
   */
  note: (line: string) => void;
  /** What it has said, so that each is said once a run. */
  noted = new Set<string>();
  /**
   * The requests it admitted that carried thinking blocks back, the blocks, and what it reserved for
   * them, maxTokens input tokens a block (worstCost): the run's log says them once the harness's
   * connection closes (serve), so that a run shows the reservation path was taken.
   */
  thinking = { requests: 0, blocks: 0, reserved: 0 };

  constructor(key: string, limits: Limits, budget: number, post: Post, note: (line: string) => void = (line) => console.error(line)) {
    // A key of these characters alone is written in JSON as itself, so that taking it out of an
    // answer line, which is JSON, takes it out of every value in it.
    if (!/^[A-Za-z0-9_-]{8,}$/.test(key)) throw new Error("no API key on the broker's standard input: one line of letters, digits, '-' and '_'");
    if (!(budget > 0) || !Number.isFinite(budget)) throw new Error("no budget: pass --budget <dollars>");
    this.key = key;
    this.limits = limits;
    this.post = post;
    this.cap = Math.min(budget, limits.maxDollars);
    this.note = note;
  }

  /** Says a line in the broker's log once a run: `what` names it among the things said. */
  noteOnce(what: unknown, line: string): void {
    const said = JSON.stringify(what);
    if (this.noted.has(said)) return;
    this.noted.add(said);
    this.note(line);
  }

  /** The line that says what the run's requests carried back of the model's thinking, and what it reserved for that. */
  thinkingLine(): string {
    return logLine(this.key)`the broker admitted ${this.thinking.requests} requests that carried ${this.thinking.blocks} thinking blocks back, and reserved $${this.thinking.reserved} for those blocks, ${this.limits.maxTokens} input tokens a block`;
  }

  /** What an answered request cost, by the usage the API reported; at its most when the broker cannot price it. */
  cost(usage: unknown, price: Price, worst: number): number {
    // A field it cannot price makes it count the request at its worst, and its log says which, once
    // a field, so that a run that stops early shows why (the first run with the real key, on
    // 2026-11-16: output_tokens_details, which the broker did not then know).
    const unpriced = unpricedField(usage, this.limits);
    if (unpriced !== null) {
      const line = logLine(this.key);
      this.noteOnce(unpriced, "field" in unpriced ? line`the broker counts a request at its worst: it cannot price the usage field ${unpriced.field}` : line`the broker counts a request at its worst: it cannot price an answer without a usage object`);
    }
    return usageCost(usage, price, this.limits, worst);
  }

  /** The answer to one request line, as one line, with the key taken out of it. */
  async handle(line: string): Promise<string> {
    let id: unknown = null;
    const answer = (fields: object) => scrub(JSON.stringify({ id, ...fields }), this.key);
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return answer({ refused: "a request the broker cannot read" });
    }
    if (typeof request?.id === "number" || typeof request?.id === "string") id = request.id;
    // After the run's first anomaly nothing more is sent; the refusal names that anomaly, so that a
    // run whose requests race it fails for it, whichever answer the harness reads first.
    if (this.closed !== null) return answer({ refused: `the broker admits nothing more this run: ${anomalyWords(this.closed)}`, anomaly: this.closed });
    const shaped = shape(request?.body, this.limits);
    if ("refused" in shaped) return answer({ refused: shaped.refused });
    const bytes = utf8Length(shaped.text);
    if (bytes > this.limits.maxBodyBytes) return answer({ refused: `a body of ${bytes} bytes, past the ${this.limits.maxBodyBytes} of broker-limits.json` });
    if (this.inFlight >= this.limits.maxInFlight) return answer({ refused: `a request past the ${this.limits.maxInFlight} the broker sends at once` });
    const price = this.limits.models.get(shaped.model) as Price;
    const worst = worstCost(shaped.text, shaped.maxTokens, price, this.limits, shaped.thinking);
    // The run's limits reached: the answer says so, and the harness stops as at its budget.
    if (this.requests >= this.limits.maxRequests) return answer({ refused: `a request past the run's ${this.limits.maxRequests}`, exhausted: true });
    if (this.spent + this.reserved + worst > this.cap) return answer({ refused: `a request that could take the run past its $${this.cap}`, exhausted: true });
    this.requests += 1;
    this.reserved += worst;
    if (shaped.thinking > 0) {
      this.thinking.requests += 1;
      this.thinking.blocks += shaped.thinking;
      this.thinking.reserved += worst - worstCost(shaped.text, shaped.maxTokens, price, this.limits, 0);
    }
    this.inFlight += 1;
    let reply: Answer;
    try {
      reply = await this.post(this.limits.url, { "content-type": "application/json", "x-api-key": this.key, "anthropic-version": this.limits.version }, shaped.text);
    } catch (e) {
      // A lost answer may still have been billed, so it counts at its most.
      this.reserved -= worst;
      this.spent += worst;
      return answer({ status: -1, retryAfter: "", text: `the request failed: ${String(e)}` });
    } finally {
      this.inFlight -= 1;
    }
    this.reserved -= worst;
    // The API bills no answer but a success.
    if (reply.status < 200 || reply.status >= 300) return answer({ status: reply.status, retryAfter: reply.retryAfter, text: reply.text });
    let parsed: unknown;
    try {
      parsed = JSON.parse(reply.text);
    } catch {
      parsed = undefined;
    }
    const { model, usage } = (plain(parsed) ? parsed : {}) as { model?: unknown; usage?: unknown };
    // An answer from a model other than the one asked never reaches the harness: it would record
    // that model's work as the other's. It was billed, and counts at the requested model's worst,
    // which admission reserved, so that the run's cap holds: a mismatch makes the answer unusable,
    // and is no evidence that the API billed it otherwise (the review of b520209: counted at any
    // model's most, a Haiku request answered as Sonnet took $1.05 of a $0.05 cap). The run fails on
    // it, so the broker admits nothing more, and what such answers cost stops at what is in flight.
    // The harness counts it alike, and stops alike.
    const say = logLine(this.key);
    const wrong = wrongModel(model, shaped.model, this.limits);
    if (wrong !== null) {
      this.spent += worst;
      this.closed ??= "another model";
      const allowed = (this.limits.answeredAs.get(shaped.model) ?? []).join(", ");
      const why = "answered" in wrong ? say`the broker refuses an answer from the model ${wrong.answered} to a request for ${shaped.model}, which may come back only as ${allowed}` : say`the broker refuses an answer that names no model to a request for ${shaped.model}`;
      this.noteOnce({ requested: shaped.model, ...wrong }, why);
      return answer({ refused: why, anomaly: "another model", billed: true });
    }
    // A usage that costs more than the most its request could cannot be honest. The money is spent,
    // so the ledger counts what the usage says, and the run's cap may be passed by it alone; the run
    // fails on it, so the broker admits nothing more. The answer goes back, so that the harness
    // reckons the same cost from the same usage, fails alike, and records nothing of it.
    const cost = this.cost(usage, price, worst);
    this.spent += cost;
    if (cost > worst) {
      this.closed ??= "past its worst";
      this.noteOnce({ pastItsWorst: true }, say`the broker counted a request at $${cost}, past the $${worst} it reserved for it: no honest usage costs more, so it admits nothing more this run`);
    }
    return answer({ status: reply.status, retryAfter: reply.retryAfter, text: reply.text });
  }
}

/**
 * The one POST the broker makes, to the API, through `fetchWith`. It follows no redirect: a fetch
 * that follows one to another origin drops an Authorization header but sends x-api-key on, and with
 * it the key. A redirect fails the request, which the broker answers as lost.
 */
export function httpPost(fetchWith: typeof fetch = fetch): Post {
  return async (url, headers, body) => {
    if (url !== API_URL) throw new Error(`no request goes to ${url}`);
    const response = await fetchWith(url, { method: "POST", headers, body, redirect: "error" });
    return { status: response.status, retryAfter: response.headers.get("retry-after") ?? "", text: await response.text() };
  };
}

/** The key, once read, so that even an error on the way out never prints it. */
let held = "";

/** The arguments after the script's path: the one read of the command line (the workflow policy holds it). */
const ARGS = process.argv.slice(2);

/** The value of `--<name>`, or "". */
function option(name: string): string {
  const at = ARGS.indexOf(`--${name}`);
  return at >= 0 ? (ARGS.at(at + 1) ?? "") : "";
}

/**
 * A server for the broker at `socket`: one request a line on each connection, a line past the most a
 * request may hold refused and its connection closed, and no more than maxConnections connections
 * at once, so that what the broker holds in memory has a bound.
 */
export function serve(broker: Broker, socket: string, onError: (e: Error) => void): Promise<net.Server> {
  const limits = broker.limits;
  // A request line holds its body and an id: a little more than the most a body may hold.
  const maxLine = limits.maxBodyBytes + 1024;
  // Once the last connection closes, the harness's at the run's end, the log says what the run's
  // requests carried back of the model's thinking and what was reserved for it, once for each tally.
  let open = 0;
  const server = net.createServer((conn) => {
    open += 1;
    conn.on("close", () => {
      open -= 1;
      if (open === 0) broker.noteOnce({ thinking: { ...broker.thinking } }, broker.thinkingLine());
    });
    conn.setEncoding("utf8");
    conn.on("error", () => conn.destroy());
    const feed = lineReader(
      maxLine,
      (line) => {
        broker
          .handle(line)
          .catch((e) => scrub(JSON.stringify({ id: null, refused: `the broker failed: ${String(e)}` }), broker.key))
          .then((out) => conn.write(`${out}\n`));
      },
      () => {
        conn.end(`${JSON.stringify({ id: null, refused: `a line past ${maxLine} characters` })}\n`);
        conn.destroySoon();
      },
    );
    conn.on("data", (chunk: string) => feed(chunk));
  });
  server.maxConnections = limits.maxConnections;
  server.on("error", onError);
  return new Promise((done) => server.listen(socket, () => done(server)));
}

/** Reads the key, then serves each connection to the socket, one request a line, until stopped. */
async function main(): Promise<void> {
  const socket = option("socket");
  if (socket === "") throw new Error("no socket: pass --socket <path>");
  held = readFileSync(0, "utf8").trim();
  const limits = readLimits(readFileSync(new URL("./broker-limits.json", import.meta.url), "utf8"));
  const broker = new Broker(held, limits, Number(option("budget")), httpPost());
  await serve(broker, socket, (e) => {
    console.error(logLine(held)`the broker cannot listen at ${socket}: ${String(e)}`);
    process.exit(1);
  });
  console.error(logLine(held)`the broker listens at ${socket}, within $${broker.cap}, ${limits.maxRequests} requests, ${limits.maxInFlight} at once and ${limits.maxConnections} connections`);
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(logLine(held)`the broker stops: ${String(e)}`);
    process.exit(1);
  });
}
