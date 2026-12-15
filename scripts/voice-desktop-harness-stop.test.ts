import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOptions } from "./voice-desktop-harness-evidence.ts";
import {
  budget,
  CLOSE_SESSIONS,
  endCall,
  READ_SESSIONS,
  receiptsOf,
  stopControl,
  unconfirmed,
  untilStopped,
  WATCH_SESSIONS,
} from "./voice-desktop-harness-stop.ts";

const directory = mkdtempSync(join(tmpdir(), "overseer-joe-stop-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const never = () => new Promise<never>(() => undefined);

const options = (...more: string[]) =>
  parseOptions(`--app /a --partner /b --fixture /c --keys - --evidence /d`.split(" ").concat(more))
    .limits;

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
    expect(page.click(1, 1)).rejects.toThrow("signal");
    expect(page.evaluate("after")).rejects.toThrow("signal");
    expect(done).toEqual(["before"]);
  });
});

/** A page with the two sessions' channels, whose provider answers as `answers` says. */
function callPage(answers: { kate: boolean; partner: boolean }) {
  const sent: string[] = [];
  const window: Record<string, unknown> = {};
  class Connection {
    createDataChannel(label: string) {
      const listeners: Array<(message: { data: string }) => void> = [];
      const who = window["__partner"] === this ? "partner" : "kate";
      return {
        label,
        readyState: "open",
        addEventListener: (_: string, listen: (typeof listeners)[number]) =>
          void listeners.push(listen),
        send(data: string) {
          sent.push(`${who} ${data}`);
          const event = {
            type: "session.closed",
            session: { id: "sess_1" },
            usage: { seconds: 9 },
          };
          if (answers[who])
            setTimeout(() => listeners.forEach((each) => each({ data: JSON.stringify(event) })), 5);
        },
      };
    }
  }
  const run = (expression: string) =>
    new Function("window", "RTCPeerConnection", `return ${expression}`)(window, Connection);
  run(WATCH_SESSIONS);
  new Connection().createDataChannel("oai-events");
  const partner = new Connection();
  Object.assign(window, { __partner: partner });
  partner.createDataChannel("oai-events");
  return {
    sent,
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

describe("ending the call", () => {
  const both = { kate: true, partner: true };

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
