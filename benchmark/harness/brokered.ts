// The harness's side of the broker (benchmark/harness/broker.ts): the benchmark, the preliminary
// run and the syntax probe hold no API key, and send each request to the broker over its socket,
// one JSON line each way. A broker that is not there, that goes away, or that answers what the
// harness cannot read fails the run with a message saying so, and so does one that refuses a
// request it does not send or for a run's anomaly (an answer from another model than the one
// asked, and every request after an anomaly); one that refuses a request past the run's limits
// ends the run as its budget would.
import { anomalyOf, type Anomaly, type Answer } from "./broker-rules.ts";

/** A connection to the broker: one request out, its answer back. */
export interface BrokerLink {
  post(body: object): Promise<Answer>;
  close(): void;
}

/**
 * A request the broker refused: one it does not send; or, when `exhausted`, one past the run's
 * limits, which ends the run as its budget would; or, with an `anomaly`, one for the run's anomaly,
 * which fails the run: an answer from another model, which was `billed`, or any request after the
 * run's first anomaly, which was not sent.
 */
export class BrokerRefused extends Error {
  exhausted: boolean;
  anomaly: Anomaly | null;
  billed: boolean;

  constructor(message: string, exhausted: boolean, anomaly: Anomaly | null = null, billed = false) {
    super(message);
    this.exhausted = exhausted;
    this.anomaly = anomaly;
    this.billed = billed;
  }
}

/** The refusal a broker's answer line holds, read the one way the harness reads it. */
export function refusalOf(r: { refused: string; exhausted?: unknown; anomaly?: unknown; billed?: unknown }): BrokerRefused {
  return new BrokerRefused(`the broker refused the request: ${r.refused}`, r.exhausted === true, anomalyOf(r.anomaly), r.billed === true);
}

/** The broker is not there, is gone, gave no answer in time, or answered what cannot be read. */
export class BrokerBroken extends Error {}
