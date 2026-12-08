// The pure rules of the broker (broker.ts): how a run's limits are read, how a request and an
// answer are priced, and the anomalies that end a run. They import no builtin, so that a step that
// prices or names what the broker did (api.ts, brokered.ts, report.ts) reads them without importing
// broker.ts, the one process that holds the API key, its socket server and its file reads; the
// policy refuses broker.ts in any secret step's files (docs/gate-classes-design.md, S1).
/**
 * A model's prices, in US dollars per million tokens, and, for a model priced by the length of
 * its prompt, the factor every price takes when the prompt holds more than `above` tokens.
 */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  longPrompt?: { above: number; factor: number };
}

/** What a run may spend, from broker-limits.json. */
export interface Limits {
  url: string;
  version: string;
  maxTokens: number;
  maxRequests: number;
  maxInFlight: number;
  maxConnections: number;
  maxBodyBytes: number;
  maxDollars: number;
  cacheWrite: number;
  /** Fields of a usage the broker does not price, each with the one value at which it costs nothing more. */
  standardUsage: Map<string, string>;
  models: Map<string, Price>;
  /** For each model, the names an answer to a request for it may carry in its model field. */
  answeredAs: Map<string, string[]>;
}

/** What the API answered: its status, its retry-after header, and its body as text. */
export interface Answer {
  status: number;
  retryAfter: string;
  text: string;
}

/** One POST to the API. */
export type Post = (url: string, headers: Record<string, string>, body: string) => Promise<Answer>;

/** The one address the broker sends anything to. */
export const API_URL = "https://api.anthropic.com/v1/messages";

/** Whether a value is a plain object, not null nor an array. */
export const plain = (v: unknown): v is object => v !== null && typeof v === "object" && !Array.isArray(v);

/** The keys of an object beyond those allowed. */
export const extraKeys = (o: object, allowed: string[]): string[] => Object.keys(o).filter((k) => !allowed.includes(k));

/** The limits of broker-limits.json, or an error naming what is wrong with them. */
export function readLimits(text: string): Limits {
  const raw = JSON.parse(text);
  const positive = (value: unknown, what: string): number => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error(`broker-limits.json: ${what} is no positive number`);
    return value;
  };
  const whole = (value: unknown, what: string): number => {
    if (!Number.isInteger(positive(value, what))) throw new Error(`broker-limits.json: ${what} is no whole number`);
    return value as number;
  };
  if (raw?.url !== API_URL) throw new Error(`broker-limits.json: url is not ${API_URL}`);
  if (typeof raw.version !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.version)) throw new Error("broker-limits.json: version is no API version");
  // A cache write costs at least an input token, so that pricing every byte of a body as a cache
  // write bounds a request's input, whatever of it is cached.
  const cacheWrite = positive(raw.cacheWrite, "cacheWrite");
  if (cacheWrite < 1) throw new Error("broker-limits.json: cacheWrite is below 1, so a cache write would cost less than an input token");
  const models = new Map<string, Price>();
  const answeredAs = new Map<string, string[]>();
  for (const [id, price] of Object.entries(raw.models ?? {})) {
    const p = price as Price & { answeredAs?: unknown };
    const names = p?.answeredAs;
    if (!Array.isArray(names) || names.length === 0 || !names.every((n) => typeof n === "string" && n !== "") || new Set(names).size !== names.length) {
      throw new Error(`broker-limits.json: ${id}'s answeredAs is no list of the distinct names an answer to it may carry`);
    }
    answeredAs.set(id, names as string[]);
    const read: Price = { input: positive(p?.input, `${id}'s input price`), output: positive(p?.output, `${id}'s output price`), cacheRead: positive(p?.cacheRead, `${id}'s cache-read price`) };
    if (read.cacheRead > read.input * cacheWrite) throw new Error(`broker-limits.json: ${id}'s cache read costs more than a cache write`);
    if (p.longPrompt !== undefined) {
      const factor = positive(p.longPrompt?.factor, `${id}'s long-prompt factor`);
      if (factor < 1) throw new Error(`broker-limits.json: ${id}'s long-prompt factor is below 1`);
      read.longPrompt = { above: whole(p.longPrompt?.above, `${id}'s long-prompt threshold`), factor };
    }
    models.set(id, read);
  }
  if (models.size === 0) throw new Error("broker-limits.json: no model");
  const standardUsage = new Map<string, string>();
  for (const [field, value] of Object.entries(raw.standardUsage ?? {})) {
    if (typeof value !== "string") throw new Error(`broker-limits.json: standardUsage.${field} is no string`);
    standardUsage.set(field, value);
  }
  if (standardUsage.size === 0) throw new Error("broker-limits.json: no standardUsage");
  return {
    url: raw.url,
    version: raw.version,
    maxTokens: whole(raw.maxTokens, "maxTokens"),
    maxRequests: whole(raw.maxRequests, "maxRequests"),
    maxInFlight: whole(raw.maxInFlight, "maxInFlight"),
    maxConnections: whole(raw.maxConnections, "maxConnections"),
    maxBodyBytes: whole(raw.maxBodyBytes, "maxBodyBytes"),
    maxDollars: positive(raw.maxDollars, "maxDollars"),
    cacheWrite,
    standardUsage,
    models,
    answeredAs,
  };
}

/** A text with every occurrence of the key replaced. */
export function scrub(text: string, key: string): string {
  return key === "" ? text : text.split(key).join("[the API key]");
}

/** The most a line of the broker's log may hold, in characters. */
export const LOG_LINE_MAX = 400;

/**
 * The one way a line reaches the broker's log, which the job's last step prints into the Actions
 * log: a template whose words are the broker's own, with every value it did not author written as
 * JSON, a number aside, so that no newline, control character or workflow command a value holds
 * starts a line of its own; with the key taken out; and with at most LOG_LINE_MAX characters.
 *
 *   logLine(key)`the broker cannot listen at ${socket}: ${error}`
 */
export function logLine(key: string): (words: TemplateStringsArray, ...values: unknown[]) => string {
  return (words, ...values) => {
    let text = "";
    for (const [k, w] of words.entries()) {
      text += w;
      if (k < values.length) {
        const value = values.at(k);
        text += typeof value === "number" ? String(value) : JSON.stringify(String(value));
      }
    }
    text = scrub(text, key);
    return text.length > LOG_LINE_MAX ? `${text.slice(0, LOG_LINE_MAX - 3)}...` : text;
  };
}

/** A text's length in UTF-8 bytes. */
export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The factor a model's prices take for a prompt of `tokens` tokens: its long-prompt factor above its threshold, else 1. */
const factorFor = (tokens: number, price: Price): number => (price.longPrompt !== undefined && tokens > price.longPrompt.above ? price.longPrompt.factor : 1);

/**
 * The thinking blocks of a request's earlier replies. With preserved thinking each is billed as
 * input at the reasoning it stands for, which its signature's bytes do not bound; it came from one
 * reply, so it stands for at most maxTokens tokens.
 */
export function thinkingBlocks(body: unknown): number {
  if (!plain(body)) return 0;
  const { messages } = body as { messages?: unknown };
  if (!Array.isArray(messages)) return 0;
  let n = 0;
  for (const m of messages) {
    const { role, content } = (plain(m) ? m : {}) as { role?: unknown; content?: unknown };
    if (role !== "assistant" || !Array.isArray(content)) continue;
    for (const b of content) {
      const { type } = (plain(b) ? b : {}) as { type?: unknown };
      if (type === "thinking" || type === "redacted_thinking") n += 1;
    }
  }
  return n;
}

/**
 * The most a request can cost: every byte of its body billed as an input token written to the
 * cache, since no token of text is shorter than a byte, and maxTokens more for each thinking block
 * of its earlier replies, at the prices of a prompt that long, and its most output. A bound, not an
 * estimate, so that what is reserved for the requests in flight covers what they are billed.
 */
export function worstCost(bodyText: string, maxTokens: number, price: Price, limits: Pick<Limits, "cacheWrite" | "maxTokens">, thinking: number): number {
  const input = utf8Length(bodyText) + thinking * limits.maxTokens;
  return (factorFor(input, price) * (input * price.input * limits.cacheWrite + maxTokens * price.output)) / 1e6;
}

/**
 * Why the broker refuses an answer the API billed: the model it names is not one the requested
 * model may come back as (answeredAs in broker-limits.json), or it names none. Null when it is one
 * of them. A result is the work of the model it is recorded for, or no result at all: in the second
 * run with the real key (2026-11-16), Haiku's one answer had Sonnet's text and usage to the token,
 * and nothing read or recorded which model had written it.
 */
export type WrongModel = { answered: string } | { noModel: true } | null;

/** Why the broker refuses an answer from `said`, the model the answer names, to a request for `requested`, or null (WrongModel). */
export function wrongModel(said: unknown, requested: string, limits: Pick<Limits, "answeredAs">): WrongModel {
  if (typeof said !== "string") return { noModel: true };
  return (limits.answeredAs.get(requested) ?? []).includes(said) ? null : { answered: said };
}

/**
 * What makes a run fail and the broker admit nothing more for the rest of it: an answer from another
 * model than the one asked (WrongModel), or an answer whose usage cost more than the most its request
 * could, which no honest usage does (the re-check of 2ead2d4: 200,000 output tokens against a
 * max_tokens of 16,000 spent $0.10 of a $0.05 cap).
 */
export type Anomaly = "another model" | "past its worst";

/**
 * Each anomaly as a run's record and the broker's refusals say it, naming no task. Read by
 * comparison, never by a computed key, which the policy lets only benchmark/own.mjs read and the
 * broker's permission flags leave it no import of.
 */
export function anomalyWords(anomaly: Anomaly): string {
  return anomaly === "another model" ? "an answer came from another model than the one asked" : "an answer was billed past the most its request could cost";
}

/** An anomaly named by a value from elsewhere, a refusal line or an error, or null when it names none. */
export function anomalyOf(value: unknown): Anomaly | null {
  return value === "another model" || value === "past its worst" ? value : null;
}

/** The fields of a usage the broker prices. */
const PRICED =["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"];

/**
 * Whether a field of a usage that the broker does not price costs nothing as the API reported it:
 * empty, the 5-minute cache's breakdown, the share of the output tokens that were thinking, which
 * output_tokens already counts (exactly {thinking_tokens: N}, N a whole number no larger than
 * output_tokens), server tools never used, and the one value of each field of standardUsage in
 * broker-limits.json (the standard tier, speed and place of inference). Anything else, a 1-hour
 * cache write, a web search, fast mode, inference held in one region, or a field the broker does not
 * know, makes it count the request at its worst.
 */
function costsNothing(key: string, value: unknown, standard: Map<string, string>, usage: object): boolean {
  if (value === null || value === 0) return true;
  if (key === "output_tokens_details") {
    if (!plain(value) || extraKeys(value, ["thinking_tokens"]).length > 0) return false;
    const thinking = (value as { thinking_tokens?: unknown }).thinking_tokens;
    const output = (usage as { output_tokens?: unknown }).output_tokens;
    return typeof thinking === "number" && Number.isInteger(thinking) && thinking >= 0 && typeof output === "number" && thinking <= output;
  }
  if (key === "cache_creation") {
    if (!plain(value) || extraKeys(value, ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"]).length > 0) return false;
    const hour = (value as { ephemeral_1h_input_tokens?: unknown }).ephemeral_1h_input_tokens;
    return hour === undefined || hour === null || hour === 0;
  }
  if (key === "server_tool_use") return plain(value) && Object.values(value).every((v) => v === 0 || v === null);
  return standard.has(key) && standard.get(key) === value;
}

/**
 * Why the broker cannot price a usage, which makes it count the request at its worst: the first
 * field it does not know or that the API reported at a value that costs more, whatever its name,
 * the empty one and one named usage among them; or no usage object to read. Null when it can price
 * it all: no name a field can take means that.
 */
export type Unpriced = { field: string } | { noUsage: true } | null;

/** Why the broker cannot price a usage, or null when it can price it all (Unpriced). */
export function unpricedField(usage: unknown, limits: Pick<Limits, "standardUsage">): Unpriced {
  if (!plain(usage)) return { noUsage: true };
  for (const [key, value] of Object.entries(usage)) if (!PRICED.includes(key) && !costsNothing(key, value, limits.standardUsage, usage)) return { field: key };
  return null;
}

/** What a request cost by the usage the API reported, or its worst case when the broker cannot price all of it. */
export function usageCost(usage: unknown, price: Price, limits: Pick<Limits, "cacheWrite" | "standardUsage">, worst: number): number {
  if (unpricedField(usage, limits) !== null) return worst;
  const cacheWrite = limits.cacheWrite;
  const u = usage as { input_tokens?: unknown; output_tokens?: unknown; cache_creation_input_tokens?: unknown; cache_read_input_tokens?: unknown };
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : Number.NaN);
  const input = n(u.input_tokens);
  const written = n(u.cache_creation_input_tokens ?? 0);
  const read = n(u.cache_read_input_tokens ?? 0);
  const output = n(u.output_tokens);
  // A prompt's length counts every input token, cached or not.
  const total = (factorFor(input + written + read, price) * (input * price.input + written * price.input * cacheWrite + read * price.cacheRead + output * price.output)) / 1e6;
  return Number.isFinite(total) ? total : worst;
}
