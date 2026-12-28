/**
 * Spoken phrases through the real gateway, runtime, desktop binding and screen service adapter.
 * Only the Mac service and the model are fixtures. Nothing native is reached.
 */

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import { BrainOperatorManager, FIREWORKS_PROVIDER } from "@overseer/brain-operator";
import { startCompletionsFixture } from "@overseer/brain-operator/testing/completions";
import {
  FIREWORKS_BRAIN_MODEL,
  type OperatorAction,
  type OperatorContract,
} from "@overseer/operator-contract";
import { OpenAiLiveGateway, type DesktopPhrase, type TurnIntent } from "@overseer/provider-openai";
import type { DesktopPreviewWindow } from "./desktop-preview.ts";
import { desktopStatusEvidence, desktopTelemetry } from "./desktop-telemetry.ts";
import type { FinderScope } from "./finder-files.ts";
import { Ledger } from "./ledger.ts";
import { recordedSources } from "./source-labels.ts";
import { BRAIN_PROJECT_ID, DEFAULT_BRAIN_MODEL, OperatorDrivers } from "./operator-drivers.ts";
import { createOperatorRuntime, type OperatorRuntimeOptions } from "./runtime.ts";
import { skyDesktop } from "./sky-desktop.ts";
import type {
  MacOperation,
  SkyElement,
  SkyNative,
  SkyOutcome,
  SkyWindow,
} from "./sky-desktop-native.ts";
import { until } from "@overseer/test-support";

const scroll = (direction: "up" | "down", amount: "step" | "half" | "page"): DesktopPhrase => ({
  kind: "scroll",
  direction,
  amount,
});
const key = (command: Extract<DesktopPhrase, { kind: "key" }>["command"]): DesktopPhrase => ({
  kind: "key",
  command,
});
/**
 * What the turn judge names for each simple request in these tests. The fixture stands in for
 * the model, which reads the words; the host only runs the structured command it is given.
 */
const named: Record<string, DesktopPhrase> = {
  "Scroll down.": scroll("down", "step"),
  "Scroll up.": scroll("up", "step"),
  "Scroll down half a page.": scroll("down", "half"),
  "Scroll down a page.": scroll("down", "page"),
  "Kate, scroll up by a page, please.": scroll("up", "page"),
  "Next tab.": key("next_tab"),
  "Previous tab.": key("previous_tab"),
  "Go back.": key("back"),
  "Forward.": key("forward"),
  "Reload.": key("reload"),
  "Again.": { kind: "again" },
  "Again, please.": { kind: "again" },
};

const cleanups: (() => unknown)[] = [];
const previousTrace = process.env.OVERSEER_DESKTOP_EVAL_TRACE;
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  if (previousTrace === undefined) delete process.env.OVERSEER_DESKTOP_EVAL_TRACE;
  else process.env.OVERSEER_DESKTOP_EVAL_TRACE = previousTrace;
});

/** A real image, because the Brain re-encodes what it is sent. The digest carries the change. */
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const SAFARI = "com.apple.Safari";
const element = (index: number, role: string, rest: Partial<SkyElement> = {}): SkyElement => ({
  element_index: index,
  role,
  name: `private-${role}`,
  state_flags: [],
  semantic_actions: [],
  ...rest,
});

/** One Mac with one front window. Inputs move `position`, which is all the picture shows. */
function fakeMac() {
  const mac = {
    window: {
      pid: 10,
      windowId: 20,
      appId: SAFARI,
      app: "private-app",
      title: "private-title",
      focused: true,
      hidden: false,
    } as SkyWindow,
    elements: [element(0, "window")] as SkyElement[],
    complete: true,
    position: 0,
    inputs: [] as MacOperation[],
    captures: 0,
    /** Every picture handed out, to check that it was erased. */
    pictures: [] as Uint8Array[],
    /** Runs as an input arrives. Its outcome replaces a confirmed one that moved the page. */
    onInput: undefined as ((count: number) => SkyOutcome | void | Promise<void>) | undefined,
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
    screen: () => Promise.reject(new Error("A phrase never looks at the whole display")),
    menu: () => Promise.reject(new Error("A phrase never reads the menu bar")),
    async capture() {
      mac.captures++;
      await mac.onCapture?.();
      const picture = new Uint8Array(png);
      mac.pictures.push(picture);
      return {
        png: picture,
        digest: String(mac.position),
        width: 800,
        height: 600,
        title: mac.window.title,
        bounds: "0,0,800,600",
        elements: mac.elements,
        accessibility: mac.complete ? "complete" : "partial",
        appshotId: "appshot",
        snapshotId: "snapshot",
        capabilities: new Set<string>(),
      };
    },
    async input(_window, _shot, operation, live) {
      // The client's last check before the socket write.
      const allowed = !live.signal.aborted && live.isCurrent();
      live.input?.onInputCheck?.(allowed);
      if (!allowed) return { kind: "not_sent" };
      mac.inputs.push(operation);
      const outcome = await mac.onInput?.(mac.inputs.length);
      if (outcome) return outcome;
      mac.position++;
      return { kind: "confirmed", codes: [] };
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

/** The Brain as a daemon has it that opens the ledger at `path`. */
function brainOn(path: string, keyFile: string, baseUrl: string) {
  const ledger = new Ledger(path);
  ledger.operatorDriver = "brain";
  const manager = new BrainOperatorManager({
    fireworksKeyFile: keyFile,
    fireworksTestBaseUrl: baseUrl,
    systemPrompt: "Phrase fixture",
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
      foreground: { provider: FIREWORKS_PROVIDER, model: FIREWORKS_BRAIN_MODEL },
      model: DEFAULT_BRAIN_MODEL,
    },
    (id, generation) => ledger.operatorGenerationDriver(id, generation),
  );
  return { ledger, manager, operators };
}

/** `onDispatch` stands between the runtime and the operator. */
async function call({
  on = true,
  onDispatch,
}: {
  on?: boolean;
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
    join(profile, "ledger.sqlite"),
    keyFile,
    brain.baseUrl,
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
  const gateway = new OpenAiLiveGateway({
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
    classify: async ({ dialogue, desktopPhrases, onDesktopPhrase }) => {
      const text = dialogue.at(-1)!.text;
      judged.push(text);
      const phrase = named[text];
      if (!desktopPhrases || !phrase) return state.intent;
      onDesktopPhrase?.(phrase);
      return "desktop";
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
    allowDesktopPhrase: (request) => runtime.allowDesktopPhrase(request),
  });

  const { mac, native } = fakeMac();
  const files = {
    opened: 0,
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
        files.opened++;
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
    await Bun.sleep(10);
    return outcomes().at(-1);
  };
  return {
    profile,
    keyFile,
    brain,
    ledger,
    identity,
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
    delegate: (id: string) =>
      push!({ type: "session.delegation.created", delegation: { id, type: "delegation" } }),
    speech: (phase: "start" | "end") =>
      phase === "start" ? gateway.desktopSpeechStarted(ids) : gateway.desktopSpeechEnded(ids),
    reports: () => sent.filter(({ content }) => content?.includes("<<<desktop")),
    trace: () => (existsSync(trace) ? readFileSync(trace, "utf8") : ""),
    rows: () =>
      (existsSync(trace) ? readFileSync(trace, "utf8") : "")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}
type Call = Awaited<ReturnType<typeof call>>;

/** Only the turn judge was asked, once per request. The Brain never took a turn. */
function expectNoBrain({ prompts }: Call) {
  expect(prompts).toEqual([]);
}

const scrolls = (direction: "up" | "down", count: number): MacOperation[] =>
  Array.from({ length: count }, () => ({ kind: "scroll", direction, x: 400, y: 300 }));

test.each<[string, MacOperation[], string]>([
  ["Scroll down.", scrolls("down", 3), "Scrolled down."],
  ["Scroll up.", scrolls("up", 3), "Scrolled up."],
  ["Scroll down half a page.", scrolls("down", 4), "Scrolled down."],
  ["Kate, scroll up by a page, please.", scrolls("up", 7), "Scrolled up."],
  ["Next tab.", [{ kind: "press_key", key: "Cmd+Shift+]" }], "Moved to the next tab."],
  ["Previous tab.", [{ kind: "press_key", key: "Cmd+Shift+[" }], "Moved to the previous tab."],
  ["Go back.", [{ kind: "press_key", key: "Cmd+[" }], "Went back."],
  ["Forward.", [{ kind: "press_key", key: "Cmd+]" }], "Went forward."],
  ["Reload.", [{ kind: "press_key", key: "Cmd+R" }], "I sent the reload."],
])("%j acts once, without a Brain turn", async (text, inputs, answer) => {
  const c = await call();
  c.mac.onInput = () => void (c.mac.window = { ...c.mac.window, title: "private-next" });
  expect(await c.ask(text)).toBe(answer);
  expect(c.mac.inputs).toEqual(inputs);
  expectNoBrain(c);
  expect(c.judged).toEqual([text]);
  // The folder is read ahead once while the request is judged; the action itself opens nothing.
  expect(c.files.opened).toBe(1);
  expect(c.reports()).toHaveLength(1);
  expect(c.reports()[0]!.content).toContain(answer);
});

test("an action the daemon stopped after is not offered again as one that never happened", async () => {
  const c = await call();
  // The Brain has a thread, and knows nothing about the phrase that follows.
  await c.ask("Describe this window.");
  const path = join(c.profile, "stopped.sqlite");
  c.mac.onInput = () => void (c.mac.window = { ...c.mac.window, title: "private-next" });
  c.mac.onCapture = () => {
    if (c.mac.inputs.length && !existsSync(path)) c.ledger.database.run("VACUUM INTO ?", [path]);
  };
  await c.ask("Next tab.");
  expect(c.mac.inputs).toHaveLength(1);

  const { ledger, operators } = brainOn(path, c.keyFile, c.brain.baseUrl);
  const events = () => ledger.replay("voice", 0).events;
  const runtime = await createOperatorRuntime({ ledger, operators, authenticate });
  try {
    await until(() => events().at(-1)?.type === "TaskFailed", "the end of the phrase");
    expect(events().at(-1)?.payload).toMatchObject({
      message: expect.stringContaining("It may already be done"),
      retryable: false,
    });
  } finally {
    await runtime.close();
    ledger.close();
  }
});

test("the action keeps the usual history and telemetry, and neither holds the words or screen", async () => {
  const c = await call();
  await c.ask("Next tab.");
  // The caller's words stay private to the call, like every other Mac request.
  const task = c.events().filter(({ taskId }) => taskId);
  expect(task.map(({ type }) => type)).toEqual(["TaskAccepted", "TaskCompleted"]);
  expect(task.at(-1)).toMatchObject({ ingestionPolicy: "eligible" });
  expect(recordedSources(c.ledger.database, "voice", task[0]!.taskId!)).toEqual([
    { kind: "shown" },
  ]);
  expect(JSON.stringify(task)).not.toContain("private-");

  const rows = c.rows();
  const kinds = rows.map(({ kind, operation }) => (operation ? `${kind}:${operation}` : kind));
  expect(kinds).toEqual(
    expect.arrayContaining([
      "hold:start",
      "hold:replace",
      "route:instant",
      "request",
      "capture:observe",
      "input_check:press_key",
      "action:press_key",
      "readback:press_key",
      "delivery",
    ]),
  );
  const ids = new Set(rows.filter(({ kind }) => kind !== "route").map(({ id }) => id));
  ids.delete(undefined);
  expect(ids.size).toBe(1);
  expect(c.trace()).not.toMatch(/next tab|private-|Safari/iu);
});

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
    await until(
      () => c.sent.slice(before).some(({ type }) => type === "session.commentary.append"),
      "the status",
    );
    return c.sent.at(-1)!.content!;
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

test("a handoff before, during or after the phrase never adds a second action", async () => {
  for (const when of ["before", "during", "after"] as const) {
    const c = await call();
    c.speech("start");
    if (when === "before") c.delegate("handoff");
    c.mac.onInput = () => {
      if (when === "during" && c.mac.inputs.length === 1) c.delegate("handoff");
    };
    c.hear("Scroll down.");
    c.speech("end");
    await until(() => c.outcomes().length > 0, "the scroll");
    if (when === "after") c.delegate("handoff");
    await Bun.sleep(80);
    expect(c.outcomes()).toEqual(["Scrolled down."]);
    expect(c.mac.inputs).toHaveLength(3);
    expectNoBrain(c);
  }
});

test("with Computer Use off a phrase sends nothing", async () => {
  const c = await call({ on: false });
  c.hear("Scroll down.");
  await until(
    () => c.sent.some(({ content }) => content?.includes("Computer Use is off")),
    "the refusal",
  );
  await Bun.sleep(20);
  expect(c.mac.inputs).toEqual([]);
  expect(c.mac.captures).toBe(0);
  expect(c.prompts).toEqual([]);
});

test("turning Computer Use off during a scroll stops the rest of it", async () => {
  const c = await call();
  const sent = Promise.withResolvers<void>();
  c.mac.onInput = (count) => {
    if (count !== 1) return;
    c.computerUse(false);
    return sent.promise;
  };
  expect(await c.ask("Scroll down a page.")).toBe("cancelled");
  sent.resolve();
  await Bun.sleep(40);
  expect(c.mac.inputs).toHaveLength(1);
  expect(c.outcomes()).toEqual(["cancelled"]);
  expect(c.reports()).toEqual([]);
  expect(c.prompts).toEqual([]);
});

test("Stop during a scroll prevents every later step, and a new phrase then works", async () => {
  const c = await call();
  c.state.intent = "cancel";
  const stopped = Promise.withResolvers<void>();
  c.mac.onInput = (count) => {
    if (count !== 1) return;
    c.speech("start");
    c.hear("Stop.");
    c.speech("end");
    return stopped.promise;
  };
  expect(await c.ask("Scroll down a page.")).toBe("cancelled");
  expect(c.judged).toEqual(["Scroll down a page.", "Stop."]);

  // The first input has still not returned, so the next request has to wait for it.
  c.mac.onInput = undefined;
  c.hear("Scroll up.");
  await Bun.sleep(60);
  expect(c.mac.inputs).toEqual(scrolls("down", 1));
  stopped.resolve();
  await until(() => c.outcomes().length === 2, "the next scroll");
  expect(c.outcomes()).toEqual(["cancelled", "Scrolled up."]);
  expect(c.mac.inputs).toEqual([...scrolls("down", 1), ...scrolls("up", 3)]);
  expect(c.prompts).toEqual([]);
});

test("speech before the input holds it until the caller has finished", async () => {
  const c = await call();
  c.state.intent = "none";
  c.mac.onCapture = () => {
    if (c.mac.captures === 1) c.speech("start");
  };
  c.hear("Next tab.");
  await until(() => c.mac.captures > 0, "the first look");
  await Bun.sleep(50);
  expect(c.mac.inputs).toEqual([]);
  c.hear("That's a nice photo.");
  c.speech("end");
  await until(() => c.outcomes().length > 0, "the held action");
  expect(c.outcomes()).toEqual(["I sent that, but I couldn't tell whether it worked."]);
  expect(c.mac.inputs).toHaveLength(1);
  expect(c.prompts).toEqual([]);
});

test("speech inside a scroll holds the remaining steps and is never repeated", async () => {
  const c = await call();
  c.state.intent = "none";
  c.mac.onInput = (count) => {
    if (count === 1) c.speech("start");
  };
  c.hear("Scroll down a page.");
  await until(() => c.mac.inputs.length > 0, "the first step");
  await Bun.sleep(50);
  expect(c.mac.inputs).toHaveLength(1);
  c.hear("Nice photo.");
  c.speech("end");
  await until(() => c.outcomes().length > 0, "an outcome");
  // The page moved and the caller spoke since, so the rest is not sent blind.
  expect(c.mac.inputs).toHaveLength(1);
  expect(c.outcomes()[0]).toStartWith("failed: ");
  expect(c.reports().at(-1)!.content).toContain("couldn't confirm");
  expect(c.prompts).toEqual([]);
});

test("a phrase during a running Mac task is judged as a correction", async () => {
  const c = await call();
  const release = Promise.withResolvers<void>();
  c.mac.onCapture = () => release.promise;
  c.hear("Read me the headline.");
  await until(() => c.mac.captures > 0, "the running task");
  c.state.intent = "desktop_followup";
  c.hear("Scroll down.");
  await Bun.sleep(60);
  release.resolve();
  await until(() => c.outcomes().length === 2, "both outcomes");
  expect(c.judged).toEqual(["Read me the headline.", "Scroll down."]);
  expect(c.outcomes()[0]).toBe("cancelled");
  expect(c.prompts.at(-1)).toContain("Scroll down.");
  expect(c.mac.inputs).toEqual([]);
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
    () => rows("request").filter(({ status }) => status === "start").length === 2,
    "the correction",
  );
  await Bun.sleep(60);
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

test("again repeats the last scroll while the same window is in front", async () => {
  const c = await call();
  await c.ask("Scroll down half a page.");
  expect(await c.ask("Again.")).toBe("Scrolled down.");
  expect(await c.ask("Again, please.")).toBe("Scrolled down.");
  expect(c.mac.inputs).toEqual(scrolls("down", 12));
  expectNoBrain(c);

  c.mac.window = { ...c.mac.window, windowId: 21 };
  expect(await c.ask("Again.")).toBe("The Brain answered.");
  expect(c.mac.inputs).toHaveLength(12);
  expect(c.judged).toEqual(["Scroll down half a page.", "Again.", "Again, please.", "Again."]);
});

test.each(["Next tab.", "Read me the headline."])("again does not follow %j", async (between) => {
  const c = await call();
  await c.ask("Scroll down.");
  await c.ask(between);
  const inputs = c.mac.inputs.length;
  expect(await c.ask("Again.")).toBe("The Brain answered.");
  expect(c.judged.at(-1)).toBe("Again.");
  expect(c.mac.inputs).toHaveLength(inputs);
});

test("again does not reach past a phrase that the Brain had to take", async () => {
  const c = await call();
  await c.ask("Scroll down.");
  c.mac.elements.push(element(1, "dialog"));
  expect(await c.ask("Scroll up.")).toBe("The Brain answered.");
  c.mac.elements.pop();
  expect(await c.ask("Again.")).toBe("The Brain answered.");
  expect(c.mac.inputs).toEqual(scrolls("down", 3));
});

test("a window that changes after the check sends nothing for again and goes to the Brain", async () => {
  const c = await call();
  await c.ask("Scroll down.");
  const front = c.mac.preview();
  c.mac.preview = () => front;
  c.mac.window = { ...c.mac.window, windowId: 21 };
  expect(await c.ask("Again.")).toBe("The Brain answered.");
  expect(c.mac.inputs).toHaveLength(3);
  expect(c.judged).toEqual(["Scroll down.", "Again."]);
});

test.each(["Go back.", "Forward.", "Reload.", "Next tab."])(
  "%j is left to the judge unless a known app is in front",
  async (text) => {
    const c = await call();
    c.mac.window = { ...c.mac.window, appId: "com.example.Unknown" };
    expect(await c.ask(text)).toBe("The Brain answered.");
    expect(c.judged).toEqual([text]);
    expect(c.mac.inputs).toEqual([]);
  },
);

test("Finder and Terminal have tabs but no pages", async () => {
  for (const appId of ["com.apple.finder", "com.apple.Terminal"]) {
    const c = await call();
    c.mac.window = { ...c.mac.window, appId };
    await c.ask("Next tab.");
    expect(c.mac.inputs).toEqual([{ kind: "press_key", key: "Cmd+Shift+]" }]);
    await c.ask("Go back.");
    expect(c.mac.inputs).toHaveLength(1);
    expect(c.judged).toEqual(["Next tab.", "Go back."]);
  }
});

test("a phrase never drives Overseer's own window", async () => {
  const c = await call();
  c.mac.window = { ...c.mac.window, appId: "com.heliasar.overseer" };
  expect(await c.ask("Scroll down.")).toBe("The Brain answered.");
  expect(c.judged).toEqual(["Scroll down."]);
  expect(c.mac.inputs).toEqual([]);
});

// The last look decides. When it doesn't fit, nothing was sent, so the same task goes on as usual.
test.each<[string, string, (mac: Call["mac"]) => void]>([
  [
    "another app came to the front",
    "Go back.",
    (mac) => {
      const front = mac.preview();
      mac.preview = () => front;
      mac.window = { ...mac.window, appId: "com.example.Unknown" };
    },
  ],
  ["a dialog is open", "Scroll down.", (mac) => mac.elements.push(element(1, "dialog"))],
  [
    "the caller is editing a page",
    "Go back.",
    (mac) =>
      mac.elements.push(
        element(1, "text", { state_flags: ["focused"], semantic_actions: ["set_value"] }),
      ),
  ],
  ["the page's fields are unknown", "Reload.", (mac) => void (mac.complete = false)],
  ["no window has the focus", "Scroll down.", (mac) => void (mac.window.focused = false)],
])("when %s, one Brain task takes the request", async (_name, text, change) => {
  const c = await call();
  change(c.mac);
  await c.ask(text);
  expect(c.mac.inputs).toEqual([]);
  expect(c.prompts.length).toBeGreaterThan(0);
  // Once read ahead while judged, and once more for the Brain's own turn.
  expect(c.files.opened).toBe(2);
  expect(c.outcomes()).toHaveLength(1);
  expect(c.events().filter(({ type }) => type === "TaskAccepted")).toHaveLength(1);
  const routes = c.rows().filter(({ kind }) => kind === "route");
  expect(routes.map(({ operation }) => operation)).toEqual(["instant", "action"]);
});

test.each<[string, SkyOutcome, string]>([
  [
    "refused",
    { kind: "refused", code: "PermissionRequired" },
    "The Mac desktop service doesn't have the permission it needs.",
  ],
  [
    "covered",
    { kind: "refused", code: "ActionRequiresPhysicalInput", cause: "covered" },
    "The Mac refused that input. I couldn't confirm the change.",
  ],
  ["uncertain", { kind: "unknown", code: "lost" }, "couldn't confirm the result"],
])("a %s input is explained once and never handed to the Brain", async (_name, outcome, words) => {
  const c = await call();
  c.mac.onInput = () => outcome;
  expect(await c.ask("Next tab.")).toStartWith("failed: ");
  await Bun.sleep(40);
  expect(c.mac.inputs).toHaveLength(1);
  expectNoBrain(c);
  expect(c.reports()).toHaveLength(1);
  expect(c.reports()[0]!.content).toContain(words);
});

const tabs = (selected: number) => [
  element(0, "window"),
  ...[1, 2].map((index) =>
    element(index, "tab", {
      name: `Tab ${index}`,
      state_flags: index === selected ? ["selected"] : [],
    }),
  ),
];

test("a picture that changed by itself does not prove where a key led", async () => {
  const c = await call();
  const unsure = "I sent that, but I couldn't tell whether it worked.";
  c.mac.elements = tabs(1);
  expect(await c.ask("Next tab.")).toBe(unsure);
  expect(await c.ask("Go back.")).toBe(unsure);
  c.mac.onInput = () => void (c.mac.elements = tabs(2));
  expect(await c.ask("Next tab.")).toBe("Moved to the next tab.");
  expectNoBrain(c);
});

test("reaching the end of a page is reported, not claimed as a scroll", async () => {
  const c = await call();
  c.mac.onInput = () => ({ kind: "confirmed", codes: ["ScrollBoundaryReached"] });
  expect(await c.ask("Scroll down.")).toBe("It doesn't scroll any further that way.");
  c.mac.onInput = () => ({ kind: "confirmed", codes: [] });
  expect(await c.ask("Scroll down.")).toBe("I sent that, but nothing changed on screen.");
  expectNoBrain(c);
  // Nothing moved, so there is nothing to repeat.
  expect(await c.ask("Again.")).toBe("The Brain answered.");
});

/** The Brain replies to its first request, so every picture it got was the host's. */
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
  using timers = stoppedClock();
  const c = await call();
  const verdict = Promise.withResolvers<TurnIntent>();
  c.state.intent = verdict.promise;
  answerAtOnce(c);
  c.hear("Tidy up the private drawing.");
  await timers.until(() => c.mac.pictures.length === 1, "the early look");
  await timers.pass(20);
  // Nobody has decided what she wants yet, so nothing has been asked, saved or logged.
  expect(c.prompts).toEqual([]);
  expect(c.events().filter(({ taskId }) => taskId)).toEqual([]);

  verdict.resolve("desktop");
  await timers.until(() => c.outcomes().length > 0, "the answer");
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
  await Bun.sleep(5);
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
  await Bun.sleep(20);
  expect(ahead(c)).toEqual([]);
  expect(c.mac.captures).toBe(0);
});
