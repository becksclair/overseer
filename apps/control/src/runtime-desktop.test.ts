/**
 * Spoken desktop requests through the real gateway, runtime, desktop binding and screen service adapter.
 * Only the Mac service and the model are fixtures. Nothing native is reached.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import {
  ANTHROPIC_PROVIDER,
  BrainOperatorManager,
  type BrainOperatorOptions,
  FIREWORKS_PROVIDER,
} from "@overseer/brain-operator";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import {
  fixtureAnthropicCredentials,
  startAnthropicFixture,
} from "@overseer/brain-operator/testing/anthropic";
import { startCompletionsFixture } from "@overseer/brain-operator/testing/completions";
import {
  FIREWORKS_BRAIN_MODEL,
  type OperatorAction,
  type OperatorContract,
} from "@overseer/operator-contract";
import { OpenAiLiveGateway, type TurnIntent } from "@overseer/provider-openai";
import type { DesktopPreviewWindow } from "./desktop-preview.ts";
import { desktopStatusEvidence, desktopTelemetry } from "./desktop-telemetry.ts";
import type { FinderScope } from "./finder-files.ts";
import { Ledger } from "./ledger.ts";
import {
  BRAIN_PROJECT_ID,
  type BrainDriver,
  DEFAULT_BRAIN_MODEL,
  OperatorDrivers,
} from "./operator-drivers.ts";
import { createOperatorRuntime, type OperatorRuntimeOptions } from "./runtime.ts";
import { skyDesktop } from "./sky-desktop.ts";
import type { MacOperation, SkyNative, SkyWindow } from "./sky-desktop-native.ts";

let timers: ReturnType<typeof stoppedClock>;
beforeEach(() => {
  timers = stoppedClock();
});
const until: typeof timers.until = (ready, what) => timers.until(ready, what);

const cleanups: (() => unknown)[] = [];
const previousTrace = process.env.OVERSEER_DESKTOP_EVAL_TRACE;
afterEach(async () => {
  timers[Symbol.dispose]();
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  if (previousTrace === undefined) delete process.env.OVERSEER_DESKTOP_EVAL_TRACE;
  else process.env.OVERSEER_DESKTOP_EVAL_TRACE = previousTrace;
});

/** A real image, because the Brain re-encodes what it is sent. */
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

/** One front window with a synthetic picture and accessibility tree. */
function fakeMac() {
  const mac = {
    window: {
      pid: 10,
      windowId: 20,
      appId: "com.apple.Safari",
      app: "private-app",
      title: "private-title",
      focused: true,
      hidden: false,
    } as SkyWindow,
    inputs: [] as MacOperation[],
    captures: 0,
    /** Every picture handed out, to check that it was erased. */
    pictures: [] as Uint8Array[],
    onCapture: undefined as (() => void | Promise<void>) | undefined,
    preview: (): DesktopPreviewWindow => ({
      pid: mac.window.pid,
      windowId: mac.window.windowId,
      appId: mac.window.appId,
      observedAtMs: Date.now(),
    }),
  };
  const native: SkyNative = {
    async listWindows() {
      return [{ ...mac.window }];
    },
    screen: () => Promise.reject(new Error("No whole display in this fixture")),
    menu: () => Promise.reject(new Error("Unexpected menu read")),
    async capture() {
      mac.captures++;
      await mac.onCapture?.();
      const picture = new Uint8Array(png);
      mac.pictures.push(picture);
      return {
        png: picture,
        digest: "window",
        width: 800,
        height: 600,
        title: mac.window.title,
        bounds: "0,0,800,600",
        elements: [
          {
            element_index: 0,
            role: "window",
            name: "private-window",
            state_flags: [],
            semantic_actions: [],
          },
        ],
        accessibility: "complete",
        appshotId: "appshot",
        snapshotId: "snapshot",
        capabilities: new Set<string>(),
      };
    },
    async input(_window, _shot, operation) {
      mac.inputs.push(operation);
      return { kind: "not_sent" };
    },
    accessibility: () => Promise.reject(new Error("Unexpected control input")),
    sequence: () => Promise.reject(new Error("Unexpected sequence")),
    activate: () => Promise.reject(new Error("Unexpected activation")),
    launch: () => Promise.reject(new Error("Unexpected launch")),
  };
  return { mac, native };
}

const authenticate: OperatorRuntimeOptions["authenticate"] = () => ({
  kind: "admin",
  ownedDesktop: true,
});

type Dispatch = OperatorContract["dispatch"];

type Foreground = BrainDriver["foreground"];

/** Other models that look once and then answer, and how many requests they got. */
const OTHER_MODELS = {
  async claude() {
    const server = startAnthropicFixture();
    cleanups.push(() => server.stop());
    server.callToolOnce("desktop_observe");
    server.answer(() => "[observed] The Brain answered.");
    return {
      options: {
        anthropicKeyFile: await fixtureAnthropicCredentials(),
        anthropicTestBaseUrl: server.baseUrl,
      },
      foreground: { provider: ANTHROPIC_PROVIDER, model: "claude-sonnet-5-6" } as Foreground,
      asked: () => server.requests.length,
    };
  },
  async plan() {
    const server = startCodexSseFixture();
    cleanups.push(() => server.stop());
    const steps = [[{ name: "desktop_observe", args: "{}" }], "[observed] The Brain answered."];
    server.script(() => steps.shift() ?? "Nothing left.");
    return {
      options: { credentialsFile: await fixtureCredentials(), baseUrl: server.baseUrl },
      foreground: undefined,
      asked: () => server.requests.length,
    };
  },
};

function brainOn(
  options: Partial<BrainOperatorOptions>,
  foreground: Foreground = { provider: FIREWORKS_PROVIDER, model: FIREWORKS_BRAIN_MODEL },
) {
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  const manager = new BrainOperatorManager({
    ...options,
    systemPrompt: "Desktop fixture",
    projectId: BRAIN_PROJECT_ID,
    transcripts: ledger.brainTranscripts.transcripts,
  });
  const operators = new OperatorDrivers(
    {
      deleteTarget: async (target) => ({ kind: "verified-absent", target }),
      catalog: async () => ({ providers: [] }),
    },
    {
      manager,
      ...(!options.credentialsFile && { foreground }),
      model: DEFAULT_BRAIN_MODEL,
    },
    (id, generation) => ledger.operatorGenerationDriver(id, generation),
  );
  return { ledger, manager, operators };
}

/** `onDispatch` stands between the runtime and the operator. */
async function call({
  on = true,
  other,
  onDispatch,
}: {
  on?: boolean;
  /** Runs on this model instead of Fireworks. */
  other?: Awaited<ReturnType<(typeof OTHER_MODELS)[keyof typeof OTHER_MODELS]>>;
  onDispatch?: (action: OperatorAction, send: () => ReturnType<Dispatch>) => ReturnType<Dispatch>;
} = {}) {
  const profile = mkdtempSync(join(tmpdir(), "overseer-desktop-eval-"));
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  const trace = join(profile, "trace.jsonl");
  process.env.OVERSEER_DESKTOP_EVAL_TRACE = trace;
  const keyFile = join(profile, "key");
  writeFileSync(keyFile, "fw_synthetic\n", { mode: 0o600 });

  const brain = startCompletionsFixture();
  cleanups.push(() => brain.stop());
  const prompts: string[] = [];
  brain.inspect((messages) => {
    prompts.push(JSON.stringify(messages));
    const first = prompts.length % 2 === 1;
    brain.end(first ? { toolCall: "desktop_observe" } : {});
    brain.answer(() => (first ? "" : "[observed] The Brain answered."));
  });

  const { ledger, manager, operators } = brainOn(
    other?.options ?? { fireworksKeyFile: keyFile, fireworksTestBaseUrl: brain.baseUrl },
    other?.foreground,
  );
  if (onDispatch) {
    const create = manager.create.bind(manager);
    manager.create = async (...args) => {
      const operator = await create(...args);
      const dispatch = operator.dispatch.bind(operator);
      operator.dispatch = (action, context) => onDispatch(action, () => dispatch(action, context));
      return operator;
    };
  }
  let runtime: Awaited<ReturnType<typeof createOperatorRuntime>>;
  let push: ((event: object) => void) | undefined;
  const state = { intent: "desktop" as TurnIntent | Promise<TurnIntent> };
  const judged: string[] = [];
  const sent: { type: string; content?: string }[] = [];
  const observations: unknown[] = [];
  const gateway = new OpenAiLiveGateway({
    onDiagnostic(event) {
      if (event.type === "owner.speech") observations.push(event);
    },
    apiKey: "fixture",
    fetch: async () =>
      Response.json({ session: { id: "live" }, transport: { sdp: "v=0\r\nanswer" } }),
    socketFactory: async () => ({
      on(event, handler) {
        if (event === "open") queueMicrotask(handler);
        if (event === "message") push = (frame) => handler({ data: JSON.stringify(frame) });
      },
      send: (data) => void sent.push(JSON.parse(data)),
      close() {},
    }),
    timing: { userTurnGapMs: 15, orphanDelegationMs: 15, missedDelegationMs: 15, ackWindowMs: 0 },
    workingNudges: "off",
    classify: async ({ dialogue }) => {
      judged.push(dialogue.at(-1)!.text);
      return state.intent;
    },
    onTurn: (turn) => runtime.recordVoiceTurn(turn),
    onFunctionCall: () => Promise.reject(new Error("Unexpected ordinary work")),
    activeTask: (id) => runtime.activeTaskInstruction(id),
    desktopMode: (id, live) => runtime.desktopMode(id, live),
    waitingTask: (id) => runtime.waitingTask(id),
    onDesktopSpeech: (edge) => runtime.desktopSpeech(edge),
    onDesktopJudging: (turn) => runtime.desktopJudging(turn),
    onDesktopRoute: (operation) => desktopTelemetry({ kind: "route", operation }),
    onDesktopRequest: (request) => runtime.handleDesktopRequest(request),
    desktopWaiting: (id) => runtime.desktopWaiting(id),
    onDesktopStatus: desktopStatusEvidence,
    onVisualQuestion: (question) => runtime.handleVisualQuestion(question),
  });

  const { mac, native } = fakeMac();
  const files = {
    /** The folder in front, pinned by the first lookup that finds it. */
    folder: undefined as FinderScope["reopen"],
    lookups: 0,
    /** Holds every lookup back until it settles. */
    ready: undefined as Promise<void> | undefined,
  };
  let watching = false;
  runtime = await createOperatorRuntime({
    ledger,
    operators,
    authenticate,
    openAiRealtime: gateway,
    backgroundChecksEnabled: false,
    desktop: {
      installed: () => true,
      open: () => skyDesktop(native),
      files: async ({ fileScope }) => {
        await files.ready;
        if (files.folder && fileScope && fileScope.reopen === undefined) {
          files.lookups++;
          fileScope.reopen = files.folder;
        }
        return fileScope?.reopen?.(fileScope);
      },
      preview: {
        start: () => void (watching = true),
        stop: () => void (watching = false),
        latest: () => mac.preview(),
      },
    },
  });
  cleanups.push(async () => {
    await runtime.close();
    ledger.close();
  });

  const sessionId = "voice";
  const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`);
  cleanups.push(() => socket.close());
  await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
  const epoch = Promise.withResolvers<number>();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.type === "session") epoch.resolve(message.connectionEpoch);
  });
  const post = (message: object) => socket.send(JSON.stringify(message));
  post({ sessionId, provider: "openai", type: "start", owner: "desktop" });
  const identity = { sessionId, connectionEpoch: await epoch.promise };
  const computerUse = (enabled: boolean) =>
    post({ ...identity, type: "client.computer-use", enabled });
  if (on) {
    computerUse(true);
    await until(() => watching, "Computer Use");
  }
  const offer = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...identity, sdp: "v=0\r\n" }),
  });
  expect(offer.status).toBe(200);
  await until(() => !!push, "the voice call");

  const ids = { voiceSessionId: sessionId, providerSessionId: "live" };
  let said = 0;
  const hear = (delta: string) => {
    said += 1_000;
    push!({
      type: "session.input_transcript.delta",
      delta,
      start_ms: said,
      end_ms: said + 500,
    });
  };
  const events = () => ledger.replay(sessionId, 0).events;
  const readTrace = () => (existsSync(trace) ? readFileSync(trace, "utf8") : "");
  const outcomes = () =>
    events().flatMap((event) =>
      event.type === "TaskCompleted"
        ? [event.payload.summary]
        : event.type === "TaskFailed"
          ? [`failed: ${event.payload.message}`]
          : event.type === "TaskCancelled"
            ? ["cancelled"]
            : [],
    );
  /** Says one request and waits for its task to end. */
  const ask = async (text: string) => {
    const before = outcomes().length;
    hear(text);
    await until(() => outcomes().length > before, `an outcome for ${text}`);
    return outcomes().at(-1);
  };
  return {
    brain,
    ledger,
    identity,
    post,
    observations,
    mac,
    state,
    judged,
    prompts,
    sent,
    files,
    hear,
    ask,
    events,
    outcomes,
    computerUse,
    speech: (phase: "start" | "end") =>
      phase === "start" ? gateway.desktopSpeechStarted(ids) : gateway.desktopSpeechEnded(ids),
    reports: () => sent.filter(({ content }) => content?.includes("<<<desktop")),
    trace: readTrace,
    rows: () =>
      readTrace()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}
type Call = Awaited<ReturnType<typeof call>>;

test("a status question during Brain work is answered from what the host already holds", async () => {
  const c = await call();
  c.brain.inspect((messages) => {
    c.prompts.push(JSON.stringify(messages));
    c.brain.end({ toolCall: "desktop_observe" });
    c.brain.answer(() => "");
    // The second request stays open, so the work is under way while the caller asks.
    if (c.prompts.length === 2) c.brain.hold();
  });
  c.hear("Tidy up the private drawing.");
  await until(() => c.prompts.length === 2, "the work to be under way");
  const captures = c.mac.captures;
  c.state.intent = "status";
  const ask = async () => {
    const before = c.sent.length;
    c.hear("How's that coming along?");
    return until(
      () => c.sent.slice(before).find(({ type }) => type === "session.commentary.append")?.content,
      "the status",
    );
  };
  const active = await ask();
  expect(active).toContain("is in progress");
  expect(active).toContain('"Tidy up the private drawing."');
  expect(active).toContain('working in "private-app"');
  expect(active).not.toContain("private-title");

  const { taskId } = c.events().find(({ type }) => type === "TaskAccepted")!;
  c.ledger.appendEvent(c.identity.sessionId, c.identity.connectionEpoch, {
    eventId: "approval",
    source: "operator",
    ingestionPolicy: "exclude",
    taskId,
    type: "TaskApprovalRequired",
    payload: { approvalId: "approval", prompt: "Allow?" },
  } as never);
  expect(await ask()).toContain("is waiting for her approval");

  expect(c.prompts).toHaveLength(2);
  expect(c.mac.captures).toBe(captures);
  expect(c.trace()).not.toMatch(/private-|drawing/iu);
});

test.each(["claude", "plan"] as const)("a session on %s can use the desktop", async (name) => {
  const other = await OTHER_MODELS[name]();
  const c = await call({ other });
  expect(await c.ask("Read me the headline.")).toBe("The Brain answered.");
  expect(other.asked()).toBe(2);
  expect(c.prompts).toEqual([]);
  expect(c.mac.captures).toBeGreaterThan(0);
  expect(c.mac.pictures.some((picture) => picture.some(Boolean))).toBe(false);
});

/** A correction heard while the first request's prompt is still on its way to the operator. */
async function correctDuringSend(refuseCancel = false) {
  const admitted = Promise.withResolvers<void>();
  let prompts = 0;
  const c = await call({
    onDispatch: async (action, send) => {
      if (action.kind === "prompt" && ++prompts === 1) await admitted.promise;
      if (action.kind === "abort" && refuseCancel)
        return { kind: "rejected", commandId: action.commandId, reason: "Refused" };
      return send();
    },
  });
  const rows = (kind: string) => c.rows().filter((row) => row.kind === kind);
  c.hear("Read me the headline.");
  await until(() => prompts === 1, "the first send");
  c.state.intent = "desktop_followup";
  c.hear("Scroll down.");
  await until(
    () =>
      rows("request").filter(({ status }) => status === "start").length === 2 &&
      rows("cancellation").length > 0,
    "the correction to start cancelling the first request",
  );
  expect(c.reports()).toEqual([]);
  expect(rows("cancellation").map(({ status }) => status)).toEqual(["start"]);
  admitted.resolve();
  await until(() => rows("cancellation").length === 2, "the end of the first task");
  return { c, cancellation: rows("cancellation")[1]!.status };
}

test("a correction waits for the task it replaces while that task is still being sent", async () => {
  const { c, cancellation } = await correctDuringSend();
  expect(cancellation).toBe("cancelled");
  await until(() => c.outcomes().length === 2, "both outcomes");
  expect(c.outcomes()).toEqual(["cancelled", "The Brain answered."]);
  expect(c.prompts.at(-1)).toContain("Scroll down.");
});

test("a deferred cancel the operator refuses is not reported as cancelled", async () => {
  const { c, cancellation } = await correctDuringSend(true);
  expect(cancellation).toBe("failed");
  expect(c.outcomes()).not.toContain("cancelled");
});

function answerAtOnce({ brain, prompts }: Call) {
  brain.inspect((messages) => {
    prompts.push(JSON.stringify(messages));
    brain.end({});
    brain.answer(() => "[observed] The Brain answered.");
  });
}
const erased = (c: Call) => c.mac.pictures.every((picture) => picture.every((byte) => byte === 0));
const ahead = (c: Call) =>
  c
    .rows()
    .filter(({ kind }) => kind === "ahead")
    .map(({ status }) => status);

test("the Mac is read while a request is judged, and the Brain starts from that one look", async () => {
  const c = await call();
  const verdict = Promise.withResolvers<TurnIntent>();
  c.state.intent = verdict.promise;
  answerAtOnce(c);
  c.hear("Tidy up the private drawing.");
  await until(() => c.mac.pictures.length === 1, "the early look");
  await timers.pass(20);
  // Nobody has decided what she wants yet, so nothing has been asked, saved or logged.
  expect(c.prompts).toEqual([]);
  expect(c.events().filter(({ taskId }) => taskId)).toEqual([]);

  verdict.resolve("desktop");
  await until(() => c.outcomes().length > 0, "the answer");
  expect(c.prompts).toHaveLength(1);
  expect(c.prompts[0]).toContain("private-window");
  expect(c.mac.captures).toBe(1);
  expect(ahead(c)).toEqual(["start", "ok"]);
  expect(erased(c)).toBe(true);
  expect(c.trace()).not.toMatch(/private-/u);
});

test.each<[string, (c: Call, decide: (intent: TurnIntent) => void) => void | Promise<void>]>([
  ["it was only talk", (_, decide) => decide("none")],
  ["it was ordinary work", (_, decide) => decide("delegate")],
  ["the judge is unsure", (_, decide) => decide("unsure")],
  ["she said to stop", (_, decide) => decide("cancel")],
  ["she speaks again", (c) => void c.speech("start")],
  ["Computer Use is turned off", (c) => c.computerUse(false)],
])("a look made while judging is erased unread when %s", async (_, end) => {
  const c = await call();
  const verdict = Promise.withResolvers<TurnIntent>();
  c.state.intent = verdict.promise;
  c.hear("What a private day this was.");
  await until(() => c.mac.pictures.length === 1, "the early look");
  await end(c, verdict.resolve);
  await until(() => ahead(c).length === 2, "the look to end");
  await until(() => erased(c), "the picture to be erased");
  expect(ahead(c)).toEqual(["start", "cancelled"]);
  expect(c.prompts).toEqual([]);
  expect(c.mac.inputs).toEqual([]);
  expect(JSON.stringify([c.events(), c.sent])).not.toMatch(/private-(?:app|title|window)/u);
  expect(c.trace()).not.toMatch(/private-/u);
  verdict.resolve("none");
});

test("a look still being taken when the verdict rules it out is erased as it arrives", async () => {
  const c = await call();
  const verdict = Promise.withResolvers<TurnIntent>();
  c.state.intent = verdict.promise;
  const shutter = Promise.withResolvers<void>();
  c.mac.onCapture = () => shutter.promise;
  c.hear("What a private day this was.");
  await until(() => c.mac.captures === 1, "the early look");
  verdict.resolve("none");
  await until(() => ahead(c).length === 2, "the look to end");
  shutter.resolve();
  await until(() => c.mac.pictures.length === 1, "the late picture");
  await until(() => erased(c), "the picture to be erased");
  expect(c.prompts).toEqual([]);
});

test("a request never starts from an early look at a window that is no longer in front", async () => {
  const c = await call();
  const verdict = Promise.withResolvers<TurnIntent>();
  c.state.intent = verdict.promise;
  answerAtOnce(c);
  c.hear("Tidy up the private drawing.");
  await until(() => c.mac.pictures.length === 1, "the early look");
  c.mac.window = { ...c.mac.window, windowId: 21, title: "private-second" };
  verdict.resolve("desktop");
  await until(() => c.outcomes().length > 0, "the answer");
  expect(c.mac.captures).toBe(2);
  expect(c.prompts[0]).toContain("private-second");
  expect(c.prompts[0]).not.toContain("private-title");
  expect(erased(c)).toBe(true);
});

test("a request held by new speech starts from the screen as it is afterwards", async () => {
  const c = await call();
  const lookup = Promise.withResolvers<void>();
  c.files.ready = lookup.promise;
  const verdict = Promise.withResolvers<TurnIntent>();
  c.state.intent = verdict.promise;
  answerAtOnce(c);
  c.hear("Tidy up the private drawing.");
  await until(() => c.mac.pictures.length === 1, "the early look");
  verdict.resolve("desktop");
  await until(() => ahead(c).includes("ok"), "the request to take the early look");

  // She talks before the request has used it, and it turns out to be nothing to do with it.
  c.state.intent = "none";
  c.speech("start");
  c.hear("What a private day this was.");
  c.speech("end");
  lookup.resolve();
  await until(() => c.outcomes().length > 0, "the answer");
  expect(c.mac.captures).toBe(2);
  expect(erased(c)).toBe(true);
});

test("a look the opening skipped is never served to the Brain later", async () => {
  const c = await call();
  const verdict = Promise.withResolvers<TurnIntent>();
  c.state.intent = verdict.promise;
  const { window } = c.mac;
  const { pid, windowId: window_id } = window;
  c.brain.inspect((messages) => {
    c.prompts.push(JSON.stringify(messages));
    const first = c.prompts.length === 1;
    c.mac.window = window;
    const toolArguments = JSON.stringify({ pid, window_id });
    c.brain.end(first ? { toolCall: "desktop_observe", toolArguments } : {});
    c.brain.answer(() => (first ? "" : "[observed] The Brain answered."));
  });
  c.hear("Tidy up the private drawing.");
  await until(() => c.mac.pictures.length === 1, "the early look");
  c.mac.window = { ...window, appId: "com.heliasar.overseer" };
  verdict.resolve("desktop");
  await until(() => c.outcomes().length > 0, "the answer");
  expect(c.prompts).toHaveLength(2);
  expect(c.mac.captures).toBe(2);
});

test("stopping a request leaves the next one free to read ahead", async () => {
  const c = await call();
  c.brain.inspect((messages) => {
    c.prompts.push(JSON.stringify(messages));
    // Still thinking when she stops it.
    return new Response(new ReadableStream(), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  c.hear("Tidy up the private drawing.");
  await until(() => c.prompts.length === 1, "the first Brain request");
  c.state.intent = "cancel";
  c.speech("start");
  c.hear("Stop.");
  c.speech("end");
  await until(() => c.outcomes().length === 1, "the request to stop");

  const before = ahead(c).length;
  c.state.intent = "desktop";
  answerAtOnce(c);
  await c.ask("Tidy up the private drawing again.");
  expect(ahead(c).slice(before)).toEqual(["start", "ok"]);
});

test("the folder found while judging is the request's folder, and is looked up once", async () => {
  const c = await call();
  const scopes: unknown[] = [];
  let disposed = 0;
  c.files.folder = (scope) => {
    scopes.push(scope);
    return {
      tools: [],
      sourceKey: () => undefined,
      invoke: () => Promise.reject(new Error("Unexpected file work")),
      dispose: () => void disposed++,
    };
  };
  c.state.intent = "none";
  c.hear("What a private day this was.");
  await until(() => ahead(c).length === 2, "the first verdict");
  expect(c.files.lookups).toBe(1);

  c.state.intent = "desktop";
  await c.ask("Tidy up the private drawing.");
  // Once for the small talk, once for the request. Neither shares the other's grant.
  expect(c.files.lookups).toBe(2);
  expect(scopes).toHaveLength(3);
  expect(new Set(scopes).size).toBe(3);
  await until(() => disposed >= 3, "every folder to be closed");
});

test.each(["com.heliasar.overseer", "com.1password.1password"])(
  "no picture is taken early with %s in front",
  async (appId) => {
    const c = await call();
    c.mac.window = { ...c.mac.window, appId };
    c.state.intent = "none";
    c.hear("What a private day this was.");
    await until(() => ahead(c).length === 2, "the verdict");
    expect(c.mac.captures).toBe(0);
  },
);

test("nothing is read early with Computer Use off", async () => {
  const c = await call({ on: false });
  c.state.intent = "none";
  c.hear("What a private day this was.");
  await until(() => c.judged.length > 0, "the verdict");
  expect(ahead(c)).toEqual([]);
  expect(c.mac.captures).toBe(0);
});

test("speech from the control socket reaches only diagnostics with Computer Use off", async () => {
  const c = await call({ on: false });
  const before = c.sent.length;
  const events = c.events().length;
  c.post({
    ...c.identity,
    type: "client.owner-speech",
    phase: "start",
    atMs: 200,
    detectedAtMs: 260,
  });
  c.post({
    ...c.identity,
    type: "client.owner-speech",
    phase: "end",
    atMs: 900,
    detectedAtMs: 1200,
  });
  await until(() => c.observations.length === 2, "both speech diagnostics");
  expect(c.observations).toMatchObject([
    { phase: "start", atMs: 200, starts: 1, ends: 0 },
    { phase: "end", atMs: 900, starts: 1, ends: 1 },
  ]);
  expect(c.sent).toHaveLength(before);
  expect(c.events()).toHaveLength(events);
  expect(c.mac.captures).toBe(0);
});
