import { Database } from "bun:sqlite";
import { FIREWORKS_BRAIN_MODEL } from "../packages/brain-operator/src/index.ts";
import { FIREWORKS_ENDPOINT, tapSseTelemetry } from "./trial-brain-vision.ts";

// Integer microdollars. Keep $0.25 of this lane's $9.50 ceiling unallocated.
// Upper bounds before each attempt, including send-backs and failed transports.
// Fireworks 128k input + 8192 output at $1.20/$4.80 per million, uncached.
// Each speech-wake trial has an 85s watchdog. Reserve two minutes active
// ($0.05/min) plus two hours of disconnected standby ($0.02/min).
// Unconfirmed hangups keep the reservation and stop the batch.
const limits = { brain: 200_000, live: 2_500_000, decisions: 10_000 };
const ceiling = 9_250_000;

export class Meter {
  private db: Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.exec("CREATE TABLE IF NOT EXISTS attempts (kind TEXT, micros INTEGER NOT NULL) STRICT");
  }
  get micros() {
    return this.db.query<{ n: number }, []>("SELECT coalesce(sum(micros),0) n FROM attempts").get()!
      .n;
  }
  reserve(kind: keyof typeof limits) {
    const limit = limits[kind];
    const id = this.db
      .transaction(() => {
        if (this.micros + limit > ceiling) throw new Error("Budget exhausted");
        return this.db.query("INSERT INTO attempts VALUES (?,?)").run(kind, limit).lastInsertRowid;
      })
      .immediate();
    // Failure, interrupted streams and missing usage keep their entire reservation.
    return (micros: number) => {
      if (!Number.isSafeInteger(micros) || micros < 1 || micros > limit) return;
      this.db
        .query("UPDATE attempts SET micros=? WHERE rowid=? AND micros=?")
        .run(micros, id, limit);
    };
  }
  [Symbol.dispose]() {
    this.close();
  }
  close() {
    this.db.close();
  }
}

export function brainMeter(meter: Meter, transport: typeof fetch) {
  type Sample = Awaited<ReturnType<typeof tapSseTelemetry>["done"]>;
  const calls: Promise<Sample | null>[] = [];
  const starts: number[] = [];
  const fetcher = (async (input, init) => {
    if (
      String(input) !== FIREWORKS_ENDPOINT ||
      init?.method !== "POST" ||
      typeof init.body !== "string"
    )
      throw new Error("Unexpected network destination");
    const body = JSON.parse(init.body);
    if (
      body.model !== FIREWORKS_BRAIN_MODEL ||
      body.reasoning_effort !== "high" ||
      body.stream !== true ||
      body.max_tokens !== 8192 ||
      starts.length >= 8
    )
      throw new Error("Unexpected Brain route or request count");
    const settle = meter.reserve("brain");
    const start = performance.now();
    const index = starts.push(start);
    calls.push(Promise.resolve(null));
    const tap = tapSseTelemetry(
      await transport(input, { ...init, redirect: "error" }),
      index,
      start,
    );
    calls[index - 1] = tap.done
      .then((t) => {
        const { promptTokens: p, completionTokens: c } = t;
        if (
          p &&
          c &&
          Number.isSafeInteger(p) &&
          Number.isSafeInteger(c) &&
          p > 0 &&
          c > 0 &&
          p + c === t.totalTokens
        )
          settle(Math.ceil((12 * p + 48 * c) / 10));
        return t;
      })
      .catch(() => null);
    return tap.response;
  }) as typeof fetch;
  return {
    fetcher,
    get attempts() {
      return starts.length;
    },
    async telemetry(from: number, since: number) {
      const rows = await Promise.all(calls.slice(from));
      const first = rows[0]?.firstProviderTokenMs;
      const answer = rows.at(-1)?.firstFinalAnswerAt;
      return {
        providerCalls: starts.length - from,
        firstProviderTokenMs: first == null ? null : Math.round(first),
        firstProviderTokenFromStartMs:
          first == null ? null : Math.round(starts[from]! + first - since),
        firstProviderAnswerMs: answer == null ? null : Math.round(answer - since),
        usage: rows.map(
          (row) =>
            row && { promptTokens: row.promptTokens, completionTokens: row.completionTokens },
        ),
      };
    },
  };
}
