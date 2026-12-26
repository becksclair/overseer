import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onOwnClock } from "../packages/test-support/src/clock.ts";
import { arrival, until } from "../packages/test-support/src/index.ts";
import { parseOptions } from "./voice-desktop-harness-evidence.ts";
import {
  awaitDaemonAnswer,
  budget,
  CLOSE_SESSIONS,
  endCall,
  isInfrastructure,
  READ_SESSIONS,
  receiptsOf,
  stopControl,
  systemAlert,
  unconfirmed,
  untilStopped,
  watchAlert,
  WATCH_SESSIONS,
  wavMs,
  withDaemonClose,
  withRecording,
} from "./voice-desktop-harness-stop.ts";

const directory = mkdtempSync(join(tmpdir(), "overseer-joe-stop-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const never = () => new Promise<never>(() => undefined);

const required = [
  ..."--app /a --partner /b --fixture /c --keys - --evidence /d".split(" "),
  "--sky-cua-manifest-sha256",
  "d".repeat(64),
];
const options = (...more: string[]) => parseOptions([...required, ...more]).limits;

test("requests are always limited, and cost only when asked", () => {
  expect(options()).toEqual({ maxRequests: 140, maxUsd: undefined });
  expect(options("--max-requests", "240").maxRequests).toBe(240);
  expect(options("--max-usd", "25").maxUsd).toBe(25);
  expect(options("--max-requests", "20", "--max-usd", "0.5")).toEqual({
    maxRequests: 20,
    maxUsd: 0.5,
  });
  for (const [name, value] of [
    ["--max-requests", "241"],
    ["--max-requests", "0"],
    ["--max-requests", "1.5"],
    ["--max-usd", "Infinity"],
    ["--max-usd", "0"],
    ["--max-usd", "lots"],
  ] as const)
    expect(() => options(name, value)).toThrow(name);
});

const files = (trace: object[] | undefined, answers?: Array<object | null>) => {
  const folder = mkdtempSync(join(directory, "budget-"));
  const paths = { trace: join(folder, "trace.jsonl"), ledger: join(folder, "eval.sqlite") };
  if (trace)
    writeFileSync(
      paths.trace,
      // The last line is still being written.
      `${trace.map((row) => JSON.stringify(row)).join("\n")}\n{"kind":"usage","inp`,
    );
  if (answers) {
    const ledger = new Database(paths.ledger, { create: true });
    ledger.exec("CREATE TABLE brain_transcript_entries (kind TEXT, payload TEXT)");
    const add = ledger.query("INSERT INTO brain_transcript_entries VALUES ('message', ?)");
    for (const usage of answers)
      add.run(JSON.stringify({ message: { role: "assistant", ...(usage && { usage }) } }));
    ledger.close();
  }
  return paths;
};

const used = (inputTokens: number, outputTokens: number) => ({
  kind: "usage",
  inputTokens,
  outputTokens,
  cachedTokens: inputTokens,
});

describe("the budget", () => {
  const idle = { voiceMs: 0, decisions: 0, working: false };
  test("only explicit synthetic comparison arms adjust the estimate, never the default", () => {
    expect(parseOptions(required).arm).toBeUndefined();
    expect(() => parseOptions([...required, "--compare", "automatic"])).toThrow();
    for (const arm of ["terra", "deepseek"] as const) {
      const o = parseOptions([...required, "--compare", arm]);
      expect(o.arm).toBe(arm);
      const b = budget(files([used(100_000, 5_000)]), o.limits, o.arm);
      expect(b.check(0, idle)).toBeUndefined();
      expect(b.report(0)).toMatchObject({
        maxUsd: null,
        estimatedUsd: arm === "terra" ? 0.25 : 0.15,
      });
    }
  });

  test("a longer scene still stops a single task at 140, including unattributed calls", () => {
    const limits = { maxRequests: 240 };
    const rows = (id: string, count: number) =>
      Array.from({ length: count }, () => ({
        ...used(10, 1),
        id,
      }));
    const run = (trace: object[], total = 0) =>
      budget(files(trace, Array(total).fill(null)), limits).check(0, idle);
    expect(run(rows("file", 140))).toBe("request-limit");
    expect(run([], 140)).toBe("request-limit");
    expect(run([...rows("file", 51), ...rows("draw", 102)], 157)).toBeUndefined();
    expect(run([...rows("file", 51), ...rows("draw", 139)], 191)).toBe("request-limit");
    expect(run([...rows("file", 51), ...rows("draw", 139), used(10, 1)])).toBe("request-limit");
    expect(run([...rows("file", 101), ...rows("draw", 139)])).toBe("request-limit");
  });

  test("stops at the request limit by whichever count is higher", () => {
    const limits = { maxRequests: 3, maxUsd: 4 };
    const row = used(10, 1);
    const answer = { input: 4, cacheRead: 6, output: 1 };
    const reason = (...from: Parameters<typeof files>) =>
      budget(files(...from), limits).check(0, idle);
    expect(reason([row, row, { kind: "action" }], [answer])).toBeUndefined();
    expect(reason([row, row, row], [answer])).toBe("request-limit");
    expect(reason([row], [answer, answer, answer])).toBe("request-limit");
  });

  test("prices cached input in full, unpriced requests at their most, and voice and Decisions", () => {
    const limits = { maxRequests: 140, maxUsd: 4 };
    const spend = budget(
      files([used(1_000_000, 100_000)], [{ input: 1, cacheRead: 999_999, output: 100_000 }, null]),
      limits,
    );
    expect(spend.check(0, { voiceMs: 120_000, decisions: 5, working: true })).toBeUndefined();
    // 1.20 + 0.48 + 0.20 unpriced + 0.10 voice + 0.05 Decisions
    expect(spend.report(1)).toEqual({
      ...limits,
      requests: 2,
      unpricedRequests: 1,
      estimatedUsd: 2.03,
      unconfirmedUsd: 2.5,
    });
  });

  test("leaves room for the request being made", () => {
    for (const [input, reason] of [
      [3_100_000, undefined],
      [3_200_000, "cost-limit"],
    ] as const) {
      const spend = budget(files([used(input, 0)]), { maxRequests: 140, maxUsd: 4 });
      expect(spend.check(0, idle)).toBe(reason);
    }
  });

  test("without a cost limit only requests stop the run, and the cost is still reported", () => {
    const limits = { maxRequests: 3 };
    const large = used(50_000_000, 0);
    const spend = budget(files([large, large]), limits);
    expect(spend.check(0, idle)).toBeUndefined();
    expect(spend.report(0)).toMatchObject({ maxRequests: 3, maxUsd: null, estimatedUsd: 120 });
    expect(budget(files([large, large, large]), limits).check(0, idle)).toBe("request-limit");
  });

  test("stops when nothing can be read for ten seconds of work, and not before", () => {
    const paths = files(undefined);
    const spend = budget(paths, { maxRequests: 140, maxUsd: 4 });
    const working = { ...idle, working: true };
    expect(spend.check(0, idle)).toBeUndefined();
    expect(spend.check(50_000, working)).toBeUndefined();
    expect(spend.check(59_000, working)).toBeUndefined();
    writeFileSync(paths.trace, "");
    expect(spend.check(59_500, working)).toBeUndefined();
    rmSync(paths.trace);
    expect(spend.check(60_500, working)).toBeUndefined();
    expect(spend.check(70_500, working)).toBe("usage-unreadable");
  });
});

describe("stopping", () => {
  test("keeps the first reason, and only a second signal skips steps", async () => {
    const stop = stopControl(() => undefined, 60_000);
    expect(stop.within(90_000, 10_000)).toBe(90_000);
    stop.request("request-limit");
    stop.request("cost-limit");
    stop.request("signal");
    expect(stop.reason).toBe("request-limit");
    expect(await stop.stopped.catch((error: Error) => error.message)).toBe(
      "The run was stopped: request-limit",
    );
    expect(stop.within(90_000, 10_000)).toBe(10_000);
    expect(await stop.step("fine", 1_000, async () => undefined)).toBe("ok");
    const waiting = stop.step("waiting", 30_000, never);
    stop.request("signal");
    expect(await waiting).toBe("skipped");
    expect(await stop.step("later", 30_000, never)).toBe("skipped");
  });

  test("a step that hangs or throws does not stop the next", async () => {
    const stop = stopControl(() => undefined);
    await stop.step("hangs", 20, never);
    await stop.step("throws", 20, () => {
      throw new Error("private words");
    });
    await stop.step("works", 20, async () => undefined);
    expect(stop.steps.map(({ name, result }) => [name, result])).toEqual([
      ["hangs", "timed-out"],
      ["throws", "failed"],
      ["works", "ok"],
    ]);
    expect(JSON.stringify(stop.steps)).not.toContain("private words");
  });

  test("the conversation does nothing more to the page", async () => {
    const done: string[] = [];
    const stop = stopControl(() => undefined);
    const page = untilStopped(
      {
        async evaluate<T>(what: string) {
          done.push(what);
          return undefined as T;
        },
        async click() {
          done.push("click");
        },
      },
      stop,
    );
    await page.evaluate("before");
    stop.request("signal");
    await expect(page.click(1, 1)).rejects.toThrow("signal");
    await expect(page.evaluate("after")).rejects.toThrow("signal");
    expect(done).toEqual(["before"]);
  });
});

/** A page with the two sessions' channels, whose provider answers as `answers` says. */
function callPage(answers: { kate: boolean; partner: boolean }) {
  const sent: string[] = [];
  const shut: string[] = [];
  const closed: Record<string, () => void> = {};
  const window: Record<string, unknown> = {};
  class Connection {
    close() {
      shut.push(window["__partner"] === this ? "partner" : "kate");
    }
    createDataChannel(label: string) {
      const listeners: Array<(message: { data: string }) => void> = [];
      const who = window["__partner"] === this ? "partner" : "kate";
      const event = { type: "session.closed", session: { id: "sess_1" }, usage: { seconds: 9 } };
      closed[who] = () => listeners.forEach((each) => each({ data: JSON.stringify(event) }));
      const channel = {
        close() {
          channel.readyState = "closing";
          shut.push(`${who} channel`);
        },
        label,
        readyState: "open",
        addEventListener: (_: string, listen: (typeof listeners)[number]) =>
          void listeners.push(listen),
        send(data: string) {
          sent.push(`${who} ${data}`);
          if (answers[who]) setTimeout(closed[who]!, 5);
        },
      };
      return channel;
    }
  }
  const run = (expression: string) =>
    new Function("window", "RTCPeerConnection", `return ${expression}`)(window, Connection);
  run(WATCH_SESSIONS);
  const kate = new Connection();
  const channel = kate.createDataChannel("oai-events");
  const partner = new Connection();
  Object.assign(window, { __partner: partner });
  partner.createDataChannel("oai-events");
  return {
    sent,
    shut,
    closed,
    /** As the app hangs up: its channel, then its connection. */
    appHangsUp() {
      channel.close();
      kate.close();
    },
    page: {
      evaluate: async <T>(expression: string) => run(expression) as T,
      click: async () => undefined,
    },
  };
}

const steps = (order: string[]) => ({
  off: async () => void order.push("off"),
  hangUp: async () => void order.push("hang up"),
  finishCapture: async () => void order.push("finish"),
});

const both = { kate: true, partner: true };
const hungUp = (appClosedAt: number) => ({ ...receiptsOf(both).kate, appClosedAt });
const took = async (...of: Parameters<typeof awaitDaemonAnswer>) => {
  const from = Date.now();
  await awaitDaemonAnswer(...of);
  return Date.now() - from;
};
const yes = () => true;
const no = () => false;

describe("ending the call", () => {
  test("stops desktop work, closes both sessions with proof, then hangs up", async () => {
    const { page, sent } = callPage(both);
    const order: string[] = [];
    const stop = stopControl(() => undefined);
    const watched = {
      ...page,
      async evaluate<T>(expression: string) {
        if (expression === CLOSE_SESSIONS) order.push("close");
        return page.evaluate<T>(expression);
      },
    };
    const receipts = await endCall(stop, watched, both, steps(order));
    expect(order).toEqual(["off", "close", "hang up", "finish"]);
    expect(sent).toEqual(['kate {"type":"session.close"}', 'partner {"type":"session.close"}']);
    for (const receipt of Object.values(receipts)) {
      expect(receipt).toMatchObject({ state: "confirmed", usage: { seconds: 9 } });
      expect(receipt.closedAt!).toBeGreaterThanOrEqual(receipt.sentAt!);
    }
    expect(JSON.stringify(receipts)).not.toContain("sess_1");
    await page.evaluate(CLOSE_SESSIONS);
    expect(sent).toHaveLength(2);
  });

  test("the app's own hang-up is noted and goes through at once, with nothing sent", async () => {
    const { page, sent, shut, appHangsUp } = callPage(both);
    appHangsUp();
    expect(shut).toEqual(["kate channel", "kate"]);
    const receipts = await endCall(
      stopControl(() => undefined),
      page,
      both,
      steps([]),
    );
    expect(receipts.kate).toMatchObject({ state: "unconfirmed", sentAt: null, closedAt: null });
    expect(receipts.kate.appClosedAt).toBeNumber();
    expect(receipts.partner.appClosedAt).toBeNull();
    expect(sent).toEqual(['partner {"type":"session.close"}']);
  });

  test("a close the provider announces first is a receipt, though nobody here asked", async () => {
    const { page, sent, closed, appHangsUp } = callPage(both);
    closed.kate!();
    appHangsUp();
    const receipts = await endCall(
      stopControl(() => undefined),
      page,
      both,
      steps([]),
    );
    expect(receipts.kate).toMatchObject({ state: "confirmed", sentAt: null });
    expect(sent).toEqual(['partner {"type":"session.close"}']);
  });

  test("the provider's answer to the daemon confirms her session, and only a clear one does", () => {
    const { kate, partner } = receiptsOf(both, {
      kate: { sentAt: null, appClosedAt: 1_000, closedAt: null, usage: null },
    });
    expect(withDaemonClose(kate, 1, [1_700])).toMatchObject({
      state: "confirmed",
      appClosedAt: 1_000,
      closedAt: 1_700,
      closedOn: "daemon",
    });
    // No answer, two of them, or a call that was started again: none says which session closed.
    for (const [sessions, at] of [
      [1, []],
      [1, [1_700, 1_800]],
      [2, [1_700]],
      [0, [1_700]],
    ] as const)
      expect(withDaemonClose(kate, sessions, at)).toEqual(kate);
    expect(unconfirmed({ kate: withDaemonClose(kate, 1, [1_700]), partner })).toEqual(["partner"]);
    // The page's own proof stands, and a session that never was cannot have closed.
    const seen = { sentAt: 1, appClosedAt: null, closedAt: 2, usage: null };
    const onPage = receiptsOf(both, { kate: seen }).kate;
    expect(withDaemonClose(onPage, 1, [9])).toMatchObject({ closedAt: 2, closedOn: "page" });
    const unstarted = receiptsOf({ kate: false, partner: false }).kate;
    expect(withDaemonClose(unstarted, 1, [9]).state).toBe("not-started");
    // It also settles a session whose recording was all there.
    const whole = withRecording(kate, { startedAt: 0, endedAt: 9_000, recordingMs: 9_000 });
    expect(withDaemonClose(whole, 1, [1_700]).state).toBe("confirmed");
  });

  test("the daemon gets time to hear the answer, but no more than the run has", () =>
    onOwnClock(async () => {
      // Until the answer comes, or the time since the app hung up is over.
      const at = Date.now() + 150;
      expect(await took(hungUp(Date.now()), () => Date.now() >= at, yes)).toBeWithin(100, 1_000);
      expect(await took(hungUp(Date.now() - 5_800), no, yes)).toBeWithin(100, 1_000);
      // A run out of time, a close already confirmed and a session that never was do not wait.
      expect(await took(hungUp(Date.now()), no, no)).toBeLessThan(90);
      const confirmed = withDaemonClose(hungUp(Date.now()), 1, [Date.now()]);
      expect(await took(confirmed, no, yes)).toBeLessThan(90);
      const unstarted = receiptsOf({ kate: false, partner: false }).kate;
      expect(await took(unstarted, no, yes)).toBeLessThan(90);
    }));

  test("a finished recording is its own state, never a confirmed close", () => {
    const [startedAt, endedAt] = [1_000_000, 1_522_410];
    const open = receiptsOf(both).kate;
    const read = (recordingMs: number, receipt = open) =>
      withRecording(receipt, { startedAt, endedAt, recordingMs });
    expect(read(522_600)).toMatchObject({ state: "recording-complete", recordingMs: 522_600 });
    // Cut short, or still going after the call.
    expect(read(500_000)).toMatchObject({ state: "unconfirmed", recordingMs: 500_000 });
    expect(read(530_000).state).toBe("unconfirmed");
    const confirmed = { ...open, closedAt: 1, state: "confirmed" as const };
    expect(read(522_600, confirmed).state).toBe("confirmed");
    const sessions = { ...receiptsOf(both), kate: read(522_600) };
    expect(unconfirmed(sessions)).toEqual(["kate", "partner"]);
  });

  test("the length of a recording comes from its header", () => {
    const wav = Buffer.alloc(44 + 96_000);
    wav.write("RIFF", 0);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt32LE(96_000, 28);
    wav.write("data", 36);
    wav.writeUInt32LE(96_000, 40);
    expect(wavMs(wav)).toBe(1_000);
    wav.writeUInt32LE(0xffffffff, 40);
    expect(wavMs(wav)).toBe(1_000);
    expect(wavMs(Buffer.from("not a recording"))).toBeUndefined();
  });

  test("an unanswered close stays unconfirmed, and everything after it still happens", async () => {
    const { page } = callPage({ kate: false, partner: true });
    const order: string[] = [];
    const stop = stopControl(() => undefined, 400);
    stop.request("signal");
    const receipts = await endCall(stop, page, both, { ...steps(order), off: never });
    expect(stop.steps.map(({ name }) => name)).toEqual([
      "computer-use-off",
      "close-sessions",
      "end-voice",
      "finish-capture",
    ]);
    expect(order).toContain("hang up");
    expect(order).toContain("finish");
    expect(unconfirmed(receipts)).toContain("kate");
  });

  test("a page that never answers ends with nothing confirmed", async () => {
    const stop = stopControl(() => undefined, 100);
    stop.request("signal");
    const page = { evaluate: never, click: never };
    const receipts = await endCall(stop, page, both, { hangUp: never, finishCapture: never });
    expect(unconfirmed(receipts)).toEqual(["kate", "partner"]);
  });

  test("a session that was never asked for is not reported as open", () => {
    const receipts = receiptsOf({ kate: true, partner: false });
    expect(receipts.partner.state).toBe("not-started");
    expect(unconfirmed(receipts)).toEqual(["kate"]);
  });

  test("the page scripts are whole expressions", () => {
    for (const script of [WATCH_SESSIONS, CLOSE_SESSIONS, READ_SESSIONS])
      expect(() => new Function(`return ${script}`)).not.toThrow();
  });
});

/** As Sky Box does it: whole at once. */
const raise = (marker: string) => {
  writeFileSync(`${marker}.new`, "");
  renameSync(`${marker}.new`, marker);
};

describe("a system alert seen by Sky Box", () => {
  const ALERT = ".sky-box-system-alert";
  const [id, other] = ["0123456789abcdef0123456789abcdef", "f".repeat(32)];
  /** A guest with two runs, launched from where the harness normally is. */
  const guest = () => {
    const root = realpathSync(mkdtempSync(join(directory, "guest-")));
    const cwd = join(root, id, "dist/desktop-qa/computer-use");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(root, other));
    const present = systemAlert({ SKY_BOX_RUN_ID: id }, cwd, root);
    return { root, cwd, present, marker: join(root, id, ALERT) };
  };

  test("only this run's own marker counts, and it is left as it was", () => {
    const { root, cwd, present, marker } = guest();
    // Another run's alert, and what else Sky Box and an ordinary dialog leave behind.
    raise(join(root, other, ALERT));
    raise(join(root, ALERT));
    raise(join(cwd, ALERT));
    for (const name of ["app.ready", "app.log", `${ALERT}.tmp`])
      writeFileSync(join(root, id, name), "a dialog");
    expect(present()).toBeFalse();
    writeFileSync(marker, "private words", { mode: 0o000 });
    expect(present()).toBeTrue();
    expect(existsSync(marker)).toBeTrue();
  });

  test("a run that cannot be tied to its own folder is refused, and never by its path", () => {
    const { root, cwd } = guest();
    const check = (run: string | undefined, from = cwd) => {
      try {
        systemAlert({ SKY_BOX_RUN_ID: run }, from, root);
      } catch (error) {
        return (error as Error).message;
      }
      return undefined;
    };
    expect(check(id)).toBeUndefined();
    expect(check(id, join(root, id))).toBeUndefined();
    for (const bad of [undefined, "", "run", id.toUpperCase(), `${id}0`, `${id}\n`, `../${id}`])
      expect(check(bad)).toContain("SKY_BOX_RUN_ID");
    const missing = "a".repeat(32);
    const linked = "b".repeat(32);
    symlinkSync(join(root, id), join(root, linked));
    mkdirSync(join(root, `${id}-copy`));
    for (const [run, from] of [
      [other, cwd],
      [missing, cwd],
      [linked, cwd],
      [id, root],
      [id, join(root, `${id}-copy`)],
      [id, directory],
    ] as const) {
      expect(check(run, from)).toContain("this run's own folder");
      expect(check(run, from)).not.toContain(root);
    }
  });

  /** What can keep the harness from knowing whether there is an alert, with the marker in place. */
  const failures: Array<[string, (run: string) => void]> = [
    ["cannot be searched", (run) => chmodSync(run, 0o000)],
    ["is gone", (run) => rmSync(run, { recursive: true })],
    [
      "is now a file",
      (run) => {
        rmSync(run, { recursive: true });
        writeFileSync(run, "");
      },
    ],
    [
      "was replaced by an empty one",
      (run) => {
        renameSync(run, `${run}-old`);
        mkdirSync(run);
      },
    ],
    [
      "was replaced by one with an alert",
      (run) => {
        renameSync(run, `${run}-old`);
        mkdirSync(run);
        raise(join(run, ALERT));
      },
    ],
    [
      "is now a link to where it went",
      (run) => {
        renameSync(run, `${run}-old`);
        symlinkSync(`${run}-old`, run);
      },
    ],
  ];

  test.each(failures)("a folder that %s is neither clear nor an alert", async (_, spoil) => {
    const { root, present } = guest();
    const run = join(root, id);
    const stop = stopControl(() => undefined);
    const began = Date.now();
    const alert = watchAlert(present, stop, 5);
    expect(present()).toBeFalse();
    spoil(run);
    try {
      let message = "";
      try {
        present();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("cannot tell");
      expect(message).not.toContain(root);
      // The timer finds it by itself, and an error thrown there would fail this test.
      const stopped = await arrival(
        stop.stopped.catch((error: Error) => error.message),
        "the stop",
      );
      expect(stopped).toContain("The run was stopped: alert-monitor-unavailable");
      expect(stopped).toContain("infrastructure");
      expect(stopped).not.toContain("saw a system alert");
      expect(stop.reason).toBe("alert-monitor-unavailable");
      expect(alert.seenAt).toBeNull();
      expect(alert.unavailableAt).toBeWithin(began, Date.now() + 1);
    } finally {
      alert.end();
      if (existsSync(run)) chmodSync(run, 0o700);
    }
  });

  test("only a fault of the guest is infrastructure", () => {
    expect(isInfrastructure("system-alert")).toBeTrue();
    expect(isInfrastructure("alert-monitor-unavailable")).toBeTrue();
    for (const reason of [undefined, "signal", "wall-limit", "usage-unreadable", "error"] as const)
      expect(isInfrastructure(reason)).toBeFalse();
  });

  test("a failed look ends the call the normal way, and a later alert is still noted", async () => {
    const { root, present, marker } = guest();
    const { page } = callPage({ kate: true, partner: false });
    const order: string[] = [];
    const stop = stopControl(() => undefined, 400);
    const alert = watchAlert(present, stop, 5);
    const run = join(root, id);
    renameSync(run, `${run}-away`);
    await stop.stopped.catch(() => undefined);
    const at = stop.at;
    const receipts = await endCall(stop, page, both, steps(order));
    expect(order).toEqual(["off", "hang up", "finish"]);
    expect(receipts.kate.state).toBe("confirmed");
    const { unavailableAt } = alert;
    expect(unavailableAt).toBeNumber();

    renameSync(`${run}-away`, run);
    raise(marker);
    alert.look();
    alert.end();
    expect(alert.seenAt).toBeNumber();
    expect(alert.unavailableAt).toBe(unavailableAt);
    expect(stop).toMatchObject({ reason: "alert-monitor-unavailable", at });
  });

  test("a failed look after another stop is noted, and renames neither it nor an alert", () => {
    for (const first of ["signal", "system-alert"] as const) {
      const { root, present, marker } = guest();
      const stop = stopControl(() => undefined);
      const alert = watchAlert(present, stop);
      alert.end();
      if (first === "signal") stop.request(first);
      else raise(marker);
      alert.look();
      const { at } = stop;
      rmSync(join(root, id), { recursive: true });
      alert.look();
      expect(stop).toMatchObject({ reason: first, at });
      // An alert that was seen stands, so nothing more is looked for.
      if (first === "signal") expect(alert.unavailableAt).toBeNumber();
      else expect(alert.unavailableAt).toBeNull();
    }
  });

  test("a folder lost during collection is found by the last look", () => {
    const { root, present } = guest();
    const stop = stopControl(() => undefined);
    const alert = watchAlert(present, stop);
    alert.look();
    alert.end();
    rmSync(join(root, id), { recursive: true });
    expect(stop.reason).toBeUndefined();
    alert.look();
    expect(stop.reason).toBe("alert-monitor-unavailable");
    expect(alert.seenAt).toBeNull();
  });

  test("one already there stops the run at the first look, with a fixed reason", () => {
    const { present, marker } = guest();
    raise(marker);
    const began = Date.now();
    const stop = stopControl(() => undefined);
    const alert = watchAlert(present, stop);
    alert.look();
    alert.end();
    expect(stop.reason).toBe("system-alert");
    expect(() => stop.check()).toThrow("The run was stopped: system-alert");
    expect(() => stop.check()).toThrow("infrastructure");
    expect(alert.seenAt).toBeWithin(began, Date.now() + 1);
  });

  test("without one nothing is stopped", async () => {
    const { present } = guest();
    const stop = stopControl(() => undefined);
    const alert = watchAlert(present, stop, 5);
    await Bun.sleep(40);
    alert.look();
    alert.end();
    expect(stop.reason).toBeUndefined();
    expect(alert.seenAt).toBeNull();
    expect(stop.within(90_000, 10_000)).toBe(90_000);
  });

  test("one raised during the call ends it the normal way, and proves no close by itself", async () => {
    const { present, marker } = guest();
    const { page } = callPage({ kate: true, partner: false });
    const order: string[] = [];
    const stop = stopControl(() => undefined, 400);
    const receipts = await onOwnClock(async () => {
      const alert = watchAlert(present, stop, 5);
      setTimeout(() => raise(marker), 20);
      expect(await stop.stopped.catch((error: Error) => error.message)).toContain("system-alert");
      const ended = await endCall(stop, page, both, steps(order));
      alert.end();
      return ended;
    });
    expect(order).toEqual(["off", "hang up", "finish"]);
    expect(receipts.kate.state).toBe("confirmed");
    expect(unconfirmed(receipts)).toEqual(["partner"]);
    // Limits and the host's first signal after it change nothing.
    stop.request("request-limit");
    stop.request("signal");
    expect(stop.reason).toBe("system-alert");
    expect(await stop.step("later", 1_000, async () => undefined)).toBe("ok");
  });

  test("one raised after another stop is noted, and neither renames nor hurries it", async () => {
    const { present, marker } = guest();
    const stop = stopControl(() => undefined);
    const alert = watchAlert(present, stop, 5);
    stop.request("signal");
    const at = stop.at;
    raise(marker);
    await until(() => alert.seenAt !== null);
    alert.end();
    expect(stop).toMatchObject({ reason: "signal", at });
    expect(await stop.step("later", 1_000, async () => undefined)).toBe("ok");
  });

  test("one raised during collection is found by the last look, not before", async () => {
    const { present, marker } = guest();
    const stop = stopControl(() => undefined);
    const alert = watchAlert(present, stop, 5);
    alert.end();
    raise(marker);
    await Bun.sleep(40);
    expect(stop.reason).toBeUndefined();
    alert.look();
    expect(stop.reason).toBe("system-alert");
  });
});

const program = (folder: string, hangs: boolean) => `
  import { partialRecording } from ${JSON.stringify(join(import.meta.dir, "voice-desktop-harness-capture.ts"))};
  import { stopControl } from ${JSON.stringify(join(import.meta.dir, "voice-desktop-harness-stop.ts"))};
  import { writeFileSync } from "node:fs";
  const partial = partialRecording(${JSON.stringify(folder)});
  const save = (by) => writeFileSync(${JSON.stringify(join(folder, "report.json"))}, JSON.stringify({ by, steps: stop.steps }));
  const stop = stopControl(() => { save("deadline"); process.exit(1); }, 500);
  process.on("SIGTERM", () => stop.request("signal"));
  let at = 0;
  const timer = setInterval(() => {
    const side = { pcm: Buffer.alloc(320, 7).toString("base64"), buffers: [[at, 160, at]], attachedAt: 0, endedAt: null };
    partial.add({ caller: side, assistant: side, clock: [[1000 + at, at]], playout: [], startAt: 0, endAt: null, errors: 0 });
    if (at === 50) console.log("ready");
    at += 10;
  }, 10);
  await stop.stopped.catch(() => undefined);
  await stop.step("close", 50, () => new Promise(() => {}));
  if (${hangs}) await new Promise(() => {});
  save("run");
  process.exit(3);
`;

/** The real signals, on a process that does what the harness does with them. */
const kill = async (signal: "SIGTERM" | "SIGKILL", hangs = false) => {
  const folder = mkdtempSync(join(directory, "killed-"));
  const script = join(folder, "run.ts");
  writeFileSync(script, program(folder, hangs));
  const child = Bun.spawn([process.execPath, "--no-env-file", script], { stdout: "pipe" });
  await child.stdout.getReader().read();
  child.kill(signal);
  await child.exited;
  const wav = readFileSync(join(folder, "recording-partial.wav"));
  expect(wav.readUInt32LE(40)).toBeGreaterThanOrEqual(60 * 16 * 4);
  expect(wav.length).toBeGreaterThanOrEqual(44 + wav.readUInt32LE(40));
  const report = () => JSON.parse(readFileSync(join(folder, "report.json"), "utf8"));
  return { code: child.exitCode, report };
};

describe("a killed run", () => {
  test("SIGTERM saves the report past a step that hangs", async () => {
    const { code, report } = await kill("SIGTERM");
    expect(code).toBe(3);
    expect(report()).toMatchObject({ by: "run", steps: [{ name: "close", result: "timed-out" }] });
  });

  test("the deadline ends a run that hangs for good", async () => {
    const { code, report } = await kill("SIGTERM", true);
    expect(code).toBe(1);
    expect(report().by).toBe("deadline");
  });

  test("SIGKILL leaves the audio so far", async () => {
    expect((await kill("SIGKILL")).report).toThrow();
  });
});
