/**
 * How a packaged desktop voice run (voice-desktop-harness.ts) ends, on time or early: what it may
 * spend, one stop with a deadline, and closing both provider sessions with proof that they closed.
 */
import { existsSync, readFileSync } from "node:fs";
import {
  ledgerSpend,
  MAX_TASK_REQUESTS,
  usageNumbers,
  type Spend,
} from "./voice-desktop-harness-evidence.ts";

/** A stopped run has this long to save its evidence. The host waits 75 seconds before it kills. */
export const STOP_MS = 60_000;
/** With Computer Use on, how long the run may go without being able to read what it has used. */
const UNREAD_MS = 10_000;

/**
 * Integer microdollars, as scripts/comparison-meter.ts bounds them. All input counts as uncached,
 * and a request with no usage costs the most one can.
 */
const PRICE = {
  input: 1.2,
  output: 4.8,
  unpricedRequest: 200_000,
  decision: 10_000,
  voiceMinute: 50_000,
  /** What a session may still cost if it was never shown to have closed. */
  unconfirmedSession: 2_500_000,
};

const priceOf = ({ input, output, unpriced }: Spend) =>
  input * PRICE.input + output * PRICE.output + unpriced * PRICE.unpricedRequest;

/** The desktop requests in the app's trace, or undefined if there is no trace yet. */
function traceSpend(path: string) {
  if (!existsSync(path)) return undefined;
  const spend: Spend = { requests: 0, unpriced: 0, input: 0, output: 0 };
  const tasks = new Map<string, number>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes('"usage"')) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // The line being written now is read next time.
      continue;
    }
    if (row.kind !== "usage") continue;
    if (typeof row.id === "string" && row.id) tasks.set(row.id, (tasks.get(row.id) ?? 0) + 1);
    const { inputTokens = 0, outputTokens = 0 } = usageNumbers(row);
    spend.requests += 1;
    spend.unpriced += inputTokens + outputTokens ? 0 : 1;
    spend.input += inputTokens;
    spend.output += outputTokens;
  }
  // Only calls positively attributed to *other* tasks may extend the default limit.
  // Charge any missing trace records to the busiest task, including ledger-only calls.
  const counts = [...tasks.values()];
  const otherTasks = counts.reduce((sum, n) => sum + n, 0) - Math.max(0, ...counts);
  return { ...spend, otherTasks };
}

/** A file that is being written, or is not there yet, says nothing this time. */
const attempt = <T>(read: () => T) => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

/** Without `maxUsd` the cost is still estimated and reported, but never stops the run. */
export type Limits = { maxRequests: number; maxUsd?: number };

/** Counts finished Brain requests and an upper estimate of the cost, from the run's own files. */
export function budget(paths: { trace: string; ledger: string }, limits: Limits) {
  let known: Spend[] = [];
  let unreadSince: number | undefined;
  let micros = 0;
  return {
    /** Why the run must stop now, if it must. `voiceMs` is the time of all sessions together. */
    check(now: number, use: { voiceMs: number; decisions: number; working: boolean }) {
      const trace = attempt(() => traceSpend(paths.trace));
      const readings = [attempt(() => ledgerSpend(paths.ledger)), trace].filter(
        (each) => each !== undefined,
      );
      if (readings.length) known = readings;
      // Both hold the desktop requests, so they are never added up.
      micros =
        Math.max(0, ...known.map(priceOf)) +
        use.decisions * PRICE.decision +
        (use.voiceMs / 60_000) * PRICE.voiceMinute;
      const requestLimit = Math.min(
        limits.maxRequests,
        MAX_TASK_REQUESTS + (trace?.otherTasks ?? 0),
      );
      if (Math.max(0, ...known.map(({ requests }) => requests)) >= requestLimit)
        return "request-limit";
      // The request being made now has no usage yet.
      if (
        limits.maxUsd !== undefined &&
        micros + PRICE.unpricedRequest >= limits.maxUsd * 1_000_000
      )
        return "cost-limit";
      unreadSince = readings.length || !use.working ? undefined : (unreadSince ?? now);
      return unreadSince !== undefined && now - unreadSince >= UNREAD_MS
        ? "usage-unreadable"
        : undefined;
    },
    report: (unconfirmedSessions: number) => ({
      maxRequests: limits.maxRequests,
      maxUsd: limits.maxUsd ?? null,
      requests: Math.max(0, ...known.map(({ requests }) => requests)),
      unpricedRequests: Math.max(0, ...known.map(({ unpriced }) => unpriced)),
      estimatedUsd: Math.ceil(micros / 10_000) / 100,
      /** On top of the estimate, for sessions that may still be open. */
      unconfirmedUsd: (unconfirmedSessions * PRICE.unconfirmedSession) / 1_000_000,
    }),
  };
}

export type StopReason =
  | "signal"
  | "wall-limit"
  | "request-limit"
  | "cost-limit"
  | "usage-unreadable"
  | "error";
type Step = { name: string; result: "ok" | "failed" | "timed-out" | "skipped"; ms: number };

/**
 * One stop for the run. The first reason is kept and starts the deadline; `onDeadline` then has to
 * end the process. A second signal skips the steps still waiting on the app or a provider; the
 * first may come from the host while the run is already stopping by itself.
 */
export function stopControl(onDeadline: () => void, deadlineMs = STOP_MS) {
  const stopped = Promise.withResolvers<never>();
  const hurried = Promise.withResolvers<"skipped">();
  stopped.promise.catch(() => undefined);
  const steps: Step[] = [];
  let first: { reason: StopReason; at: number } | undefined;
  let signals = 0;
  const check = () => {
    if (first) throw new Error(`The run was stopped: ${first.reason}`);
  };
  return {
    steps,
    /** Rejects once the run is to stop. */
    stopped: stopped.promise,
    check,
    get reason() {
      return first?.reason;
    },
    get at() {
      return first?.at;
    },
    /** What is left before the deadline, or `normalMs` in a run that was not stopped. */
    within: (normalMs: number, stoppedMs = normalMs) =>
      first ? Math.max(0, Math.min(stoppedMs, first.at + deadlineMs - Date.now())) : normalMs,
    request(reason: StopReason) {
      if (reason === "signal" && ++signals === 2) hurried.resolve("skipped");
      if (first) return;
      first = { reason, at: Date.now() };
      setTimeout(onDeadline, deadlineMs);
      stopped.reject(new Error(`The run was stopped: ${reason}`));
    },
    /** Runs one step for at most `ms`. It never throws, so the steps after it always run. */
    async step(name: string, ms: number, work: () => Promise<unknown>): Promise<Step["result"]> {
      const from = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result =
        signals > 1
          ? "skipped"
          : await Promise.race([
              Promise.resolve()
                .then(work)
                .then(
                  () => "ok" as const,
                  () => "failed" as const,
                ),
              new Promise<"timed-out">((done) => {
                timer = setTimeout(() => done("timed-out"), ms);
              }),
              hurried.promise,
            ]);
      clearTimeout(timer);
      steps.push({ name, result, ms: Date.now() - from });
      return result;
    },
  };
}
export type Stop = ReturnType<typeof stopControl>;

type Page = {
  evaluate<T>(expression: string): Promise<T>;
  click(x: number, y: number): Promise<void>;
};

/** The page for the conversation's own steps: after a stop it does nothing more. */
export const untilStopped = (page: Page, stop: Pick<Stop, "check">): Page => ({
  async evaluate(expression) {
    stop.check();
    return page.evaluate(expression);
  },
  async click(x, y) {
    stop.check();
    return page.click(x, y);
  },
});

const SESSIONS = ["kate", "partner"] as const;
type Session = (typeof SESSIONS)[number];

/**
 * Before the call: keeps hold of each session's own channel, and notes when the provider says on it
 * that the session closed. The app closes Kate's channel as it hangs up, before anyone could hear
 * that, so the driver has to ask first.
 */
export const WATCH_SESSIONS = `(() => {
  const sessions = (window.__sessions = {});
  const { createDataChannel } = RTCPeerConnection.prototype;
  RTCPeerConnection.prototype.createDataChannel = function (...options) {
    const channel = createDataChannel.apply(this, options);
    if (options[0] !== "oai-events") return channel;
    const session = { channel, sentAt: null, closedAt: null, usage: null };
    sessions[this === window.__partner ? "partner" : "kate"] = session;
    channel.addEventListener("message", ({ data }) => {
      try {
        const event = JSON.parse(data);
        if (event.type !== "session.closed") return;
        session.closedAt = Date.now();
        session.usage = event.usage ?? null;
      } catch {}
    });
    return channel;
  };
})()`;

/** Asks the provider to close each session that is still open, on the session's own channel. */
export const CLOSE_SESSIONS = `(() => {
  for (const session of Object.values(window.__sessions)) {
    if (session.sentAt !== null || session.channel.readyState !== "open") continue;
    try {
      session.channel.send('{"type":"session.close"}');
      session.sentAt = Date.now();
    } catch {}
  }
})()`;

type Closing = { sentAt: number | null; closedAt: number | null; usage: unknown };
/** What is known of each session's close. Nothing in it identifies the session. */
export const READ_SESSIONS = `Object.fromEntries(
  Object.entries(window.__sessions ?? {}).map(([name, { sentAt, closedAt, usage }]) => [
    name,
    { sentAt, closedAt, usage },
  ]),
)`;

export type Receipt = {
  sentAt: number | null;
  closedAt: number | null;
  /** `confirmed` only by the provider's own \`session.closed\` on that session's channel. */
  state: "confirmed" | "unconfirmed" | "not-started";
  usage: Record<string, number> | null;
};

export const receiptsOf = (
  started: Record<Session, boolean>,
  seen: Partial<Record<Session, Closing>> = {},
) =>
  Object.fromEntries(
    SESSIONS.map((name): [Session, Receipt] => {
      const { sentAt = null, closedAt = null, usage } = seen[name] ?? {};
      const state = closedAt !== null ? "confirmed" : started[name] ? "unconfirmed" : "not-started";
      return [name, { sentAt, closedAt, state, usage: usage ? usageNumbers(usage) : null }];
    }),
  ) as Record<Session, Receipt>;

export const unconfirmed = (receipts: Record<Session, Receipt>) =>
  SESSIONS.filter((name) => receipts[name].state === "unconfirmed");

/**
 * Ends the call: desktop work first, then both sessions, then the app's own hang-up, and the last
 * of the audio. Every step has its limit and runs whatever became of the one before.
 */
export async function endCall(
  stop: Pick<Stop, "step" | "within">,
  page: Page,
  started: Record<Session, boolean>,
  act: {
    /** Undefined when Computer Use is not on. */
    off?: () => Promise<unknown>;
    /** Presses End voice if the call is still up, and waits for the app to be done with it. */
    hangUp: () => Promise<unknown>;
    /** Closes the recording and takes what was left of it. */
    finishCapture: () => Promise<unknown>;
  },
): Promise<Record<Session, Receipt>> {
  let seen: Partial<Record<Session, Closing>> = {};
  const look = async () => {
    seen = await page.evaluate<typeof seen>(READ_SESSIONS);
  };
  if (act.off) await stop.step("computer-use-off", stop.within(10_000, 3_000), act.off);
  await stop.step("close-sessions", stop.within(5_000), async () => {
    await page.evaluate(CLOSE_SESSIONS);
    for (;;) {
      await look();
      if (!unconfirmed(receiptsOf(started, seen)).some((name) => seen[name]?.sentAt)) return;
      await Bun.sleep(100);
    }
  });
  await stop.step("end-voice", stop.within(20_000, 5_000), act.hangUp);
  await stop.step("finish-capture", stop.within(10_000, 3_000), async () => {
    await act.finishCapture();
    await look();
  });
  return receiptsOf(started, seen);
}
