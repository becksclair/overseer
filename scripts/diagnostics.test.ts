import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { GIVE_UP_MS } from "../packages/test-support/src/index.ts";
import { DesktopAccess } from "../apps/control/src/desktop-access.ts";
import { bindDesktop } from "../apps/control/src/desktop-binding.ts";
import { noteBrain, noteLive } from "../apps/control/src/diagnostic-sources.ts";
import { withToolDiagnostics } from "../apps/control/src/diagnostic-tools.ts";
import { openDiagnostics } from "../apps/control/src/diagnostics.ts";
import { skyNative } from "../apps/control/src/sky-desktop-native.ts";
import { skyDesktopTools } from "../apps/control/src/sky-desktop-tools.ts";
import type { SkyDesktop } from "../apps/control/src/sky-desktop.ts";
import { FIREWORKS_PROVIDER } from "../packages/brain-operator/src/index.ts";
import { OwnersManager } from "../packages/brain-operator/src/testing/owners-manager.ts";
import { startCompletionsFixture } from "../packages/brain-operator/src/testing/completions-fixture.ts";
import { FIREWORKS_BRAIN_MODEL } from "../packages/operator-contract/src/index.ts";
import { OpenAiLiveGateway } from "../packages/provider-openai/src/index.ts";
import { callsIn, type LogEvent, parseLog, read, timeline } from "./diagnostics.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

function dataFolder() {
  const root = mkdtempSync(join(tmpdir(), "overseer-diagnostics-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function openLog(root: string) {
  const log = openDiagnostics({
    ledgerPath: join(root, "overseer.sqlite"),
    environment: {},
    macApp: true,
    version: "9.9.9",
  })!;
  cleanups.push(() => log.close());
  return log;
}

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const raw = (root: string) =>
  readdirSync(join(root, "diagnostics"))
    .map((name) => readFileSync(join(root, "diagnostics", name), "utf8"))
    .join("");
const only = (events: LogEvent[], type: string) => events.filter((event) => event.type === type);
const task = { sessionId: "voice", commandId: "command", taskId: "task" };

/** A Mac service that refuses every input, over its real socket protocol. */
async function refusingService(root: string, code: string, message: string) {
  const path = join(root, "service.sock");
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    createInterface({ input: socket }).on("line", () =>
      socket.write(`${JSON.stringify({ type: "error", code, message })}\n`),
    );
  });
  await once(server.listen(path), "listening");
  chmodSync(path, 0o600);
  cleanups.push(() => server.close());
  return skyNative(path, async () => undefined);
}

/** One spoken request that the Mac refuses, through the real gateway, Brain and desktop binding. */
async function failingCall(root: string, log: boolean) {
  const typed = "Dear Robin, see you at noon";
  const keyFile = join(root, "key");
  writeFileSync(keyFile, "fw_synthetic\n", { mode: 0o600 });
  const service = await refusingService(
    root,
    "ActionRequiresPhysicalInput",
    "the pointer would miss macOS window 7 at (1, 2)",
  );
  const fixture = startCompletionsFixture();
  cleanups.push(() => fixture.stop());
  fixture.inspect(() => {
    const step = fixture.requests.length;
    const next =
      step === 1
        ? { toolCall: "desktop_observe", toolArguments: JSON.stringify({ app: "Notes" }) }
        : step === 2
          ? {
              toolCall: "desktop_type_text",
              toolArguments: JSON.stringify({ observation: "0a1b2c3d-1", text: typed }),
            }
          : {};
    fixture.end(next);
    fixture.answer(() => (step > 2 ? "I typed the note." : ""));
  });
  const records: { kind: string; payload: string }[] = [];
  const brain = new OwnersManager({
    systemPrompt: "Fixture",
    fireworksKeyFile: keyFile,
    fireworksTestBaseUrl: fixture.baseUrl,
    transcripts: { load: () => [], commit: (_thread, record) => void records.push(record) },
    ...(log && { onDiagnostic: noteBrain }),
  });
  cleanups.push(() => brain.close());
  const operator = await brain.create("voice", 1, {
    instanceId: FIREWORKS_PROVIDER,
    model: FIREWORKS_BRAIN_MODEL,
    options: [{ id: "reasoningEffort", value: "high" }],
  });
  const live = { signal: new AbortController().signal, isCurrent: () => true };
  const native: SkyDesktop = {
    tools: skyDesktopTools,
    async invoke(name) {
      if (name === "desktop_observe")
        return {
          kind: "observation",
          observation: {
            id: "0a1b2c3d-1",
            window: {
              app: "Notes",
              bundle_id: "com.example.Notes",
              pid: 42,
              window_id: 7,
              title: "Draft for Robin",
              focused: true,
              hidden: false,
            },
            width: 1,
            height: 1,
            elements: [{ id: 1, role: "text", label: "Body", states: ["focused"] }],
            omitted: 0,
            accessibility: "complete",
            png: new Uint8Array(pixel),
          },
        };
      const answer = await service.activate({ windowId: 7, pid: 42 } as never, live as never);
      return {
        kind: "refused",
        code: "code" in answer ? answer.code : "ServiceUnavailable",
        reason: "Something covers that point, so nothing was sent.",
      } as never;
    },
    isLatest: () => true,
    dispose() {},
  };

  const access = new DesktopAccess({
    preview: { start() {}, stop() {}, latest: () => undefined },
    available: () => true,
    invalidate() {},
    interrupt() {},
  });
  const owner = {
    sessionId: "voice",
    ownerId: "owner",
    connectionEpoch: 1,
    threadGeneration: 1,
    contextEpoch: 1,
  } as never;
  access.attach(
    owner,
    () => true,
    () => {},
  );
  access.set(owner, true);

  const socket = {
    readyState: 1,
    onopen: null as (() => void) | null,
    onclose: null,
    onmessage: null as ((event: { data: string }) => void) | null,
    send() {},
    close() {},
  };
  const done = Promise.withResolvers<void>();
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "sk-synthetic-synthetic-synthetic",
    fetch: async (url) =>
      String(url).endsWith("/decisions")
        ? Response.json({
            answers: [
              {
                choice: "desktop",
                confidence: 0.93,
                probabilities: [{ value: "desktop", probability: 0.93 }],
              },
            ],
          })
        : Response.json({ session: { id: "live_fixture" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    timing: { userTurnGapMs: 15, assistantTurnGapMs: 5, missedDelegationMs: 5, ackWindowMs: 0 },
    desktopMode: () => "on",
    snapshotConnectionEpoch: () => 1,
    onFunctionCall() {},
    onVisualQuestion() {},
    ...(log && { onDiagnostic: noteLive }),
    async onDesktopRequest(request) {
      const run = access.begin(owner, "command", "on")!;
      const tools = bindDesktop(native, run, {
        readOnly: false,
        admitted: Promise.resolve(true),
        current: () => true,
        progress() {},
        stopped() {},
      });
      const events = await operator.events(AbortSignal.timeout(GIVE_UP_MS));
      await operator.dispatch(
        { kind: "prompt", commandId: "command", text: request.question },
        { tools: withToolDiagnostics(tools, task) },
      );
      let summary = "";
      for await (const event of events) {
        if (event.kind === "failed") summary = event.message;
        if (["completed", "failed", "cancelled"].includes(event.kind)) break;
      }
      run.finish();
      gateway.deliverVisualAnswer({
        voiceSessionId: "voice",
        providerSessionId: "live_fixture",
        turnId: request.turnId,
        summary: summary || "Finished.",
      });
      done.resolve();
    },
  });
  cleanups.push(() => gateway.closeAll());
  await gateway.createCall({
    voiceSessionId: "voice",
    sdp: "v=0\r\na=ice-pwd:private-ice-password\r\n",
    callDevice: { kind: "desktop" },
    persona: { effectiveLiveInstructions: "Fixture", voice: "marin", assistantName: "Kate" },
  });
  socket.onmessage?.({
    data: JSON.stringify({
      type: "session.input_transcript.delta",
      delta: "Type a note to Robin in Notes",
      start_ms: 100,
      end_ms: 900,
    }),
  });
  await done.promise;
  gateway.closeCall("voice");
  access.close();
  return { typed, records, bodies: fixture.requests };
}

test("a failed Mac call can be explained from the log alone", async () => {
  const root = dataFolder();
  const log = openLog(root);
  const { typed } = await failingCall(root, true);
  await log.flushed();
  const { events } = parseLog([raw(root)]);
  // Before the checks below: the matchers rewrite the events they match.
  const [first, ...rest] = callsIn(events);
  expect(rest).toEqual([]);
  const shown = timeline(first!);
  if (process.env.OVERSEER_PRINT_TIMELINE) console.log(shown);

  expect(only(events, "turn")[0]).toMatchObject({
    session: "voice",
    role: "user",
    text: "Type a note to Robin in Notes",
    startMs: 100,
    endMs: 900,
  });
  expect(only(events, "turn.verdict")[0]).toMatchObject({
    intent: "desktop",
    choice: "desktop",
    confidence: 0.93,
    latencyMs: expect.any(Number),
  });
  expect(only(events, "turn.route").map(({ reason }) => reason)).toContain("action");
  expect(only(events, "computer_use.state").map(({ enabled }) => enabled)).toEqual([false, true]);
  expect(only(events, "brain.action")[0]).toMatchObject({
    session: "voice",
    task: "command",
    text: expect.stringContaining("Type a note to Robin"),
  });

  const observed = only(events, "tool").find(({ name }) => name === "desktop_observe")!;
  expect(observed).toMatchObject({ session: "voice", task: "command", step: expect.any(String) });
  expect(JSON.stringify(observed.result)).toContain("Draft for Robin");
  const refused = only(events, "tool").find(({ name }) => name === "desktop_type_text")!;
  expect(refused).toMatchObject({
    args: { observation: "0a1b2c3d-1", text: typed },
    outcome: "refused",
    code: "ActionRequiresPhysicalInput",
    reason: "Something covers that point, so nothing was sent.",
    durationMs: expect.any(Number),
  });
  expect(only(events, "service.refused")[0]).toMatchObject({
    task: "command",
    step: refused.step,
    code: "ActionRequiresPhysicalInput",
    reason: "the pointer would miss macOS window 7 at (1, 2)",
  });
  expect(only(events, "model.end").length).toBeGreaterThanOrEqual(3);
  expect(only(events, "model.first_token").length).toBeGreaterThan(0);
  expect(only(events, "report.withheld")[0]).toMatchObject({ task: "command" });
  expect(only(events, "brain.run_end")[0]).toMatchObject({ outcome: "failed" });
  expect(only(events, "call.end")).toHaveLength(1);

  // The proposal is logged before its target is known, so only the tool's own event has the text.
  expect(JSON.stringify(only(events, "model.end"))).not.toContain(typed);
  expect(raw(root)).not.toMatch(/fw_synthetic|sk-synthetic|private-ice-password|a=ice-pwd/u);

  for (const part of [
    "Caller: Type a note to Robin in Notes",
    "judged desktop (desktop 0.93)",
    "desktop_type_text(",
    "refused ActionRequiresPhysicalInput",
    "Mac service refused",
    "report WITHHELD",
  ])
    expect(shown).toContain(part);
});

test("the conversation record the model remembers is the same with the log on", async () => {
  const shape = ({ records }: Awaited<ReturnType<typeof failingCall>>) =>
    records.map(({ kind, payload }) => [
      kind,
      payload
        .replaceAll(/"(?:timestamp|durationMs)":[\d.]+/gu, "")
        .replaceAll(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}|\b[0-9a-f]{8}\b|call_\w+|chatcmpl\w+/gu,
          "id",
        ),
    ]);
  const off = await failingCall(dataFolder(), false);
  const root = dataFolder();
  openLog(root);
  const on = await failingCall(root, true);
  expect(shape(on)).toEqual(shape(off));
  expect(JSON.stringify(on.records)).not.toContain(on.typed);
});

const event = (at: number, type: string, fields: object = {}) => ({
  at: new Date(Date.UTC(2026, 0, 1) + at).toISOString(),
  t: at,
  run: "run",
  seq: at,
  v: "9.9.9",
  type,
  ...fields,
});
const text = (...events: object[]) => events.map((row) => JSON.stringify(row) + "\n").join("");

test("a log cut off mid-line still reads, and repeated events count once", () => {
  const start = event(1, "call.start", { session: "a" });
  const whole = text(start, event(2, "turn", { session: "a", role: "user", text: "Hi" }));
  const { events, unreadable } = parseLog([whole + '{"at":"2026-01-01T00:0', whole]);
  expect(events.map(({ type }) => type)).toEqual(["call.start", "turn"]);
  expect(unreadable).toBe(1);
});

test("calls are told apart, and shared events go to the call they fell in", () => {
  const { events } = parseLog([
    text(
      event(1, "computer_use.state", { session: "a" }),
      event(2, "call.start", { session: "a" }),
      event(3, "judge", { questions: ["register"] }),
      event(4, "call.end", { session: "a" }),
      event(5, "judge", { questions: ["between calls"] }),
      event(6, "call.start", { session: "a" }),
      event(7, "call.end", { session: "a" }),
    ),
  ]);
  expect(callsIn(events).map((call) => call.events.map(({ seq }) => seq))).toEqual([
    [1, 2, 3, 4],
    [6, 7],
  ]);
});

test("the reader picks calls by number, session or file, and says what is missing", async () => {
  const root = dataFolder();
  const name = "diagnostics-20260101T000000Z-1-0.jsonl";
  writeFileSync(
    join(root, name),
    text(
      event(1, "call.start", { session: "a" }),
      event(2, "turn", { session: "a", role: "user", text: "First" }),
      event(3, "call.start", { session: "b" }),
      event(1500, "turn", {
        session: "b",
        role: "assistant",
        text: "x".repeat(900),
        truncated: { text: { length: 5000, kept: 900 } },
      }),
    ) + '{"cut',
  );
  const last = await read([], root);
  expect(last).toContain("Call b");
  expect(last).not.toContain("Call a");
  expect(last).toContain("    1.497s  Assistant: xxx");
  expect(last).toContain("[900 characters, --all prints them]");
  expect(last).toContain("[text: 900 of 5000 kept in the log]");
  expect(last).toContain("1 incomplete line skipped.");
  // A desktop that only connected is no call.
  const connected = join(root, "diagnostics-20260102T000000Z-1-0.jsonl");
  writeFileSync(connected, text(event(9000, "computer_use.state", { session: "c" })));
  expect(await read([], root)).toContain("Call b");
  expect(await read(["--session", "c"], root)).toContain("Call c");
  expect(await read(["--last", "2"], root)).toContain("Caller: First");
  expect(await read(["--session", "a"], root)).not.toContain("Call b");
  expect(await read(["--file", join(root, name), "--all"])).toContain("x".repeat(900));
  expect(await read(["--session", "none"], root)).toContain("No matching call.");
  await expect(read(["--last", "0"], root)).rejects.toThrow("whole number");
});
