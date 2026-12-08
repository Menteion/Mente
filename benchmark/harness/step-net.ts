// The one door to sockets for every module of a secret step (Step 3b, S1 and T4, in the gate
// classes' design): the runtime's hook resolves `node:net` for this file alone (`netFiles` in
// benchmark/harness/permission.json). It exports the client of the broker alone, which connects to
// the socket the step's line names (`--broker`) and creates no file; no secret step listens. The
// harness's side of the broker, its refusals and its errors, is brokered.ts, which imports no
// builtin.
import net from "node:net";
import { isAbsolute } from "node:path";
import type { Answer } from "./broker-rules.ts";
import { BrokerBroken, refusalOf, type BrokerLink } from "./brokered.ts";
/**
 * Connects to the broker at `path`, or fails saying it is not there. `path` must be a string that is
 * an absolute path, a socket's: net.connect takes a host and a port too, which would make the door to
 * the broker a door to the network (the Fable final pass of PR 260, L6).
 */
export function connectBroker(path: string, timeoutMs = 20 * 60_000): Promise<BrokerLink> {
  if (typeof path !== "string" || !isAbsolute(path)) return Promise.reject(new BrokerBroken(`the broker is reached only at a socket's absolute path, not ${JSON.stringify(path)}`));
  return new Promise((ready, failed) => {
    const conn = net.connect(path);
    const waiting = new Map<number, { done: (a: Answer) => void; fail: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
    let next = 1;
    let open = false;
    let broken: Error | null = null;
    let pending = "";
    const breakAll = (e: Error) => {
      if (broken) return;
      broken = e;
      for (const w of waiting.values()) {
        clearTimeout(w.timer);
        w.fail(e);
      }
      waiting.clear();
      conn.destroy();
    };
    const receive = (line: string) => {
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        breakAll(new BrokerBroken(`the broker answered what the harness cannot read: ${line.slice(0, 200)}`));
        return;
      }
      const w = typeof r?.id === "number" ? waiting.get(r.id) : undefined;
      if (!w) {
        breakAll(new BrokerBroken(`the broker answered no request the harness sent: ${line.slice(0, 200)}`));
        return;
      }
      waiting.delete(r.id);
      clearTimeout(w.timer);
      if (typeof r.refused === "string") w.fail(refusalOf(r));
      else if (typeof r.status === "number" && typeof r.text === "string") w.done({ status: r.status, retryAfter: String(r.retryAfter ?? ""), text: r.text });
      else breakAll(new BrokerBroken(`the broker answered what the harness cannot read: ${line.slice(0, 200)}`));
    };
    const post = (body: object) =>
      new Promise<Answer>((done, fail) => {
        if (broken) {
          fail(broken);
          return;
        }
        const id = next++;
        const timer = setTimeout(() => {
          waiting.delete(id);
          fail(new BrokerBroken(`the broker gave no answer in ${timeoutMs / 1000} s`));
        }, timeoutMs);
        waiting.set(id, { done, fail, timer });
        conn.write(`${JSON.stringify({ id, body })}\n`);
      });
    conn.setEncoding("utf8");
    conn.on("connect", () => {
      open = true;
      // Closing the link destroys the connection, whether or not the broker reads to its end, and
      // fails a request still waiting, which nothing answers any more.
      ready({ post, close: () => breakAll(new BrokerBroken("the harness closed its link to the broker")) });
    });
    conn.on("data", (chunk: string) => {
      pending += chunk;
      for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        if (line.trim() !== "") receive(line);
      }
    });
    conn.on("error", (e: NodeJS.ErrnoException) => {
      const err = new BrokerBroken(open ? `the broker's connection failed: ${e.code ?? e.message}` : `the broker is not there at ${path}: ${e.code ?? e.message}`);
      if (open) breakAll(err);
      else failed(err);
    });
    conn.on("close", () => breakAll(new BrokerBroken("the broker is gone: its connection closed")));
  });
}
