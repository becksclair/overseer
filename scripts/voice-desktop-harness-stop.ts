/**
 * How a packaged desktop voice run (voice-desktop-harness.ts) ends, on time or early: what it may
 * spend, one stop with a deadline, and closing both provider sessions with proof that they closed.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { partnerWork, type PartnerLineReceipt } from "./desktop-partner-cues.ts";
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

// Published Priority rates on 2026-12-15. Count all input uncached and price an
// unmetered request at the route's 128K input and 8192 output ceilings, rounded up.
const TERRA_PRICE = { input: 2, output: 10, unpricedRequest: 340_000 };

/** Only completed lines speak for the newest request. A partial write waits for the next poll. */
export function readPartnerWork(path: string | undefined, joinedAtMs: number) {
  if (!path || !existsSync(path)) return { actingSinceMs: null };
  const text = readFileSync(path, "utf8");
  const events: Parameters<typeof partnerWork>[0] = [];
  for (const line of text.split("\n").slice(0, -1)) {
    try {
      const row = JSON.parse(line);
      if (!Number.isSafeInteger(row?.atMs) || typeof row.kind !== "string") throw new Error();
      events.push(row);
    } catch {
      throw new Error("Cannot determine interruption timing from desktop trace");
    }
  }
  return partnerWork(events, joinedAtMs);
}

/**
 * The older condition, kept beside the judged interruptions so that takes can be compared: by the
 * transcript, each line fell while input was under way. It proves no cut-off and passes no run.
 */
export function interruptedBoth(
  lines: readonly Pick<PartnerLineReceipt, "label" | "interrupted" | "complete">[],
) {
  return ["move.correction", "stop"].every((label) =>
    lines.some((line) => line.label === label && line.interrupted === true && line.complete),
  );
}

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
export function budget(
  paths: { trace: string; ledger: string },
  limits: Limits,
  arm?: "terra" | "deepseek",
) {
  const price = arm === "terra" ? TERRA_PRICE : PRICE;
  const priceOf = ({ input, output, unpriced }: Spend) =>
    input * price.input + output * price.output + unpriced * price.unpricedRequest;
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
        micros + price.unpricedRequest >= limits.maxUsd * 1_000_000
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
  | "system-alert"
  | "alert-monitor-unavailable"
  | "error";

/** Stops that are a fault of the guest. They score nobody. */
const INFRASTRUCTURE: Partial<Record<StopReason, string>> = {
  "system-alert":
    "Sky Box saw a system alert in this guest run; clear it and repeat the off-camera preflight",
  "alert-monitor-unavailable":
    "this run's folder could not be checked for a system alert, so whether there was one is unknown; start a new guest run",
};
export const isInfrastructure = (reason: StopReason | undefined) =>
  reason !== undefined && reason in INFRASTRUCTURE;

export const stopMessage = (reason: StopReason) =>
  `The run was stopped: ${reason}${
    isInfrastructure(reason) ? ` (infrastructure: ${INFRASTRUCTURE[reason]})` : ""
  }`;

/** Where Sky Box stages each run in the guest, in a folder named by the run's ID. */
const GUEST_RUNS = "/Users/admin/sky-box";

/**
 * Says whether Sky Box has seen a system alert in this run. While it records, it leaves an empty
 * file in the run's folder, and clears it in its own off-camera preflight. This only looks for the
 * name: it never reads or removes the file.
 *
 * The ID is set by hand when the harness is started by hand, and a wrong one would watch a folder
 * where no alert ever shows. So the harness must be started from inside the folder the ID names.
 *
 * Only a missing file in that same folder means there is no alert. If the folder cannot be searched,
 * is gone or was replaced, the returned function throws.
 */
export function systemAlert(
  env: Record<string, string | undefined>,
  cwd: string,
  root = GUEST_RUNS,
): () => boolean {
  const id = env.SKY_BOX_RUN_ID ?? "";
  if (!/^[0-9a-f]{32}$/u.test(id))
    throw new Error("SKY_BOX_RUN_ID is not a Sky Box run ID (32 lowercase hex digits)");
  const run = join(root, id);
  const identity = () => {
    const { dev, ino } = lstatSync(run, { bigint: true });
    return `${dev}:${ino}`;
  };
  const original = attempt(identity);
  if (
    original === undefined ||
    attempt(() => realpathSync(run)) !== run ||
    !`${cwd}${sep}`.startsWith(`${run}${sep}`)
  )
    throw new Error("Start the harness from inside this run's own folder in the Sky Box guest");
  const marker = join(run, ".sky-box-system-alert");
  return () => {
    // False only if it is missing. Undefined if the look itself failed.
    const found = attempt(() => lstatSync(marker, { throwIfNoEntry: false }) !== undefined);
    // Checked after the look, so that a folder replaced just before it is noticed.
    if (found === undefined || attempt(identity) !== original)
      throw new Error("The harness cannot tell whether Sky Box saw a system alert in this run");
    return found;
  };
}

/**
 * Stops the run when the alert shows, or when `present` throws because it cannot tell. `look` never
 * throws. It also notes either in a run that is already stopping, whose first reason stays.
 */
export function watchAlert(present: () => boolean, stop: Pick<Stop, "request">, everyMs = 250) {
  let seenAt: number | null = null;
  let unavailableAt: number | null = null;
  const look = () => {
    if (seenAt !== null) return;
    try {
      if (!present()) return;
    } catch {
      unavailableAt ??= Date.now();
      stop.request("alert-monitor-unavailable");
      return;
    }
    seenAt = Date.now();
    stop.request("system-alert");
  };
  const timer = setInterval(look, everyMs);
  return {
    look,
    end: () => clearInterval(timer),
    /** When this driver first saw it, which can be after it appeared. */
    get seenAt() {
      return seenAt;
    },
    /** When a look first failed. It says nothing about an alert. */
    get unavailableAt() {
      return unavailableAt;
    },
  };
}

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
    if (first) throw new Error(stopMessage(first.reason));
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
      stopped.reject(new Error(stopMessage(reason)));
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
 * that the session closed. After a spoken goodbye the app hangs up by itself: it closes Kate's
 * channel before the daemon asks for the close, so no answer can arrive. This only notes when, and
 * never holds the app up.
 */
export const WATCH_SESSIONS = `(() => {
  const sessions = (window.__sessions = {});
  const { createDataChannel } = RTCPeerConnection.prototype;
  RTCPeerConnection.prototype.createDataChannel = function (...options) {
    const channel = createDataChannel.apply(this, options);
    if (options[0] !== "oai-events") return channel;
    const session = { channel, sentAt: null, appClosedAt: null, closedAt: null, usage: null };
    sessions[this === window.__partner ? "partner" : "kate"] = session;
    const { close } = channel;
    channel.close = () => {
      session.appClosedAt ??= Date.now();
      return close.call(channel);
    };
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

type Closing = Pick<Receipt, "sentAt" | "appClosedAt" | "closedAt"> & { usage: unknown };
/** What is known of each session's close. Nothing in it identifies the session. */
export const READ_SESSIONS = `Object.fromEntries(
  Object.entries(window.__sessions ?? {}).map(([name, { sentAt, appClosedAt, closedAt, usage }]) => [
    name,
    { sentAt, appClosedAt, closedAt, usage },
  ]),
)`;

export type Receipt = {
  /** When this driver asked for the close. */
  sentAt: number | null;
  /** When the app closed the channel as it hung up. The daemon then asks, on its own connection. */
  appClosedAt: number | null;
  closedAt: number | null;
  /** Which connection the provider's answer came on: the page's channel or the daemon's. */
  closedOn: "page" | "daemon" | null;
  /**
   * `confirmed` only by the provider's own `session.closed`, on either of that session's
   * connections.
   * `recording-complete` is less: the daemon was given a recording as long as the call.
   */
  state: "confirmed" | "recording-complete" | "unconfirmed" | "not-started";
  /** The length of the provider's recording, if there is one. */
  recordingMs: number | null;
  usage: Record<string, number> | null;
};

export const receiptsOf = (
  started: Record<Session, boolean>,
  seen: Partial<Record<Session, Closing>> = {},
) =>
  Object.fromEntries(
    SESSIONS.map((name): [Session, Receipt] => {
      const { sentAt = null, appClosedAt = null, closedAt = null, usage } = seen[name] ?? {};
      const state = closedAt !== null ? "confirmed" : started[name] ? "unconfirmed" : "not-started";
      const counted = usage ? usageNumbers(usage) : null;
      const closedOn = closedAt === null ? null : ("page" as const);
      const times = { sentAt, appClosedAt, closedAt, closedOn };
      return [name, { ...times, state, recordingMs: null, usage: counted }];
    }),
  ) as Record<Session, Receipt>;

/** Sessions with no proof that they closed, whatever else speaks for it. */
export const unconfirmed = (receipts: Record<Session, Receipt>) =>
  SESSIONS.filter((name) => !["confirmed", "not-started"].includes(receipts[name].state));

/** How far the provider's recording may be from the call's length and still be all of it. */
const RECORDING_SLACK_MS = 3_000;

/**
 * Adds what the daemon heard. When the app hangs up it closes Kate's channel first, so the provider
 * can only answer on the daemon's connection. The line names no session, so it counts only when the
 * run had one session of hers and one such answer. `at` is when each line was read.
 */
export function withDaemonClose(
  receipt: Receipt,
  sessions: number,
  at: readonly number[],
): Receipt {
  if (receipt.state === "confirmed" || receipt.state === "not-started") return receipt;
  if (sessions !== 1 || at.length !== 1) return receipt;
  return { ...receipt, closedAt: at[0]!, closedOn: "daemon", state: "confirmed" };
}

/** How long the daemon listens for the provider's answer after it asks for the close, and a margin. */
const DAEMON_ANSWER_MS = 6_000;

/**
 * Gives the daemon that long, from when the app hung up, before it is stopped. A recording can be
 * ready sooner. `canWait` is the run's own limit, which this never extends.
 */
export async function awaitDaemonAnswer(
  receipt: Receipt,
  heard: () => boolean,
  canWait: () => boolean,
) {
  if (receipt.state !== "unconfirmed" && receipt.state !== "recording-complete") return;
  const until = (receipt.appClosedAt ?? Date.now()) + DAEMON_ANSWER_MS;
  while (!heard() && canWait() && Date.now() < until) await Bun.sleep(100);
}

/** Adds what the provider's recording says. The daemon asks for it only after it has hung up. */
export function withRecording(
  receipt: Receipt,
  call: { startedAt: number; endedAt: number; recordingMs: number },
): Receipt {
  const { startedAt, endedAt, recordingMs } = call;
  const whole = Math.abs(recordingMs - (endedAt - startedAt)) <= RECORDING_SLACK_MS;
  const state = receipt.state === "unconfirmed" && whole ? "recording-complete" : receipt.state;
  return { ...receipt, recordingMs, state };
}

/** The length of a WAV file. A header written before the audio may not know it, so the size rules. */
export function wavMs(wav: Buffer): number | undefined {
  const data = wav.indexOf("data", 12, "latin1");
  const header = wav.subarray(0, 4).toString("latin1") === "RIFF" && wav.length >= 44;
  const bytesPerSecond = header ? wav.readUInt32LE(28) : 0;
  if (!bytesPerSecond || data < 0 || data + 8 > wav.length) return undefined;
  const bytes = Math.min(wav.readUInt32LE(data + 4), wav.length - data - 8);
  return Math.round((bytes / bytesPerSecond) * 1_000);
}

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
