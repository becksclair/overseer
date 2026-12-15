import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainOperatorManager, FIREWORKS_PROVIDER } from "@overseer/brain-operator";
import { startCompletionsFixture } from "@overseer/brain-operator/testing/completions";
import {
  FIREWORKS_BRAIN_MODEL,
  type OperatorEvent,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import { DesktopAccess } from "./desktop-access.ts";
import { bindDesktop } from "./desktop-binding.ts";
import { parseSkyDesktopCall, skyDesktopTools } from "./sky-desktop-tools.ts";
import type { SkyDesktop, SkyDesktopProof, SkyDesktopResult } from "./sky-desktop.ts";

const cleanups: (() => void | Promise<void>)[] = [];
const previousTrace = process.env.OVERSEER_DESKTOP_EVAL_TRACE;
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  if (previousTrace === undefined) delete process.env.OVERSEER_DESKTOP_EVAL_TRACE;
  else process.env.OVERSEER_DESKTOP_EVAL_TRACE = previousTrace;
});

/** The real binding, tool schemas and Brain against a loopback model. Nothing native is reached. */
async function setup(toolCall: string, args: object, bound?: OperatorToolBinding) {
  const profile = mkdtempSync(join(tmpdir(), "overseer-desktop-eval-"));
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  const trace = join(profile, "trace.jsonl");
  process.env.OVERSEER_DESKTOP_EVAL_TRACE = trace;
  const keyFile = join(profile, "key");
  writeFileSync(keyFile, "fw_synthetic\n", { mode: 0o600 });

  const fixture = startCompletionsFixture();
  cleanups.push(() => fixture.stop());
  fixture.inspect(() => {
    const first = fixture.requests.length === 1;
    fixture.end(first ? { toolCall, toolArguments: JSON.stringify(args) } : {});
    fixture.answer(() => (first ? "" : "The list is ready."));
  });
  const manager = new BrainOperatorManager({
    systemPrompt: "Desktop fixture",
    fireworksKeyFile: keyFile,
    fireworksTestBaseUrl: fixture.baseUrl,
  });
  cleanups.push(() => manager.close());
  const operator = await manager.create("session", 1, {
    instanceId: FIREWORKS_PROVIDER,
    model: FIREWORKS_BRAIN_MODEL,
    options: [{ id: "reasoningEffort", value: "high" }],
  });

  const calls: unknown[] = [];
  const native: SkyDesktop = {
    tools: skyDesktopTools,
    async invoke(name, received) {
      calls.push(parseSkyDesktopCall(name, received));
      return { kind: "windows", windows: [], omitted: 0 };
    },
    isLatest: () => true,
    dispose() {},
  };
  const stop = new AbortController();
  cleanups.push(() => stop.abort());
  const listing = bindDesktop(
    native,
    {
      id: "private-run",
      mode: "on",
      signal: stop.signal,
      current: () => true,
      ready: async () => true,
      dispatchable: () => true,
      preview: () => undefined,
      finish() {},
      cancel() {},
    },
    { readOnly: true, admitted: Promise.resolve(true), current: () => true, progress() {} },
  );

  const events: OperatorEvent[] = [];
  const stream = await operator.events(AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]));
  const sent = await operator.dispatch(
    { kind: "prompt", commandId: "look", text: "Which windows are open?" },
    { tools: bound ?? listing },
  );
  expect(sent.kind).toBe("accepted");
  for await (const event of stream) {
    events.push(event);
    if (["completed", "failed", "cancelled"].includes(event.kind)) break;
  }
  const text = existsSync(trace) ? readFileSync(trace, "utf8") : "";
  const rows = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { calls, events, rows, text, fixture };
}

test.each([
  [{}, undefined],
  [{ app: null }, undefined],
  [{ app: "" }, undefined],
  [{ app: " \n" }, undefined],
  [{ app: "Finder" }, "Finder"],
  [{ app: " Finder " }, " Finder "],
  [{ app: "null" }, "null"],
  [{ app: "all" }, "all"],
])("the Brain lists windows for %j", async (args, app) => {
  const { calls, events, rows, text } = await setup("desktop_list_windows", args);
  expect(calls).toEqual([{ name: "desktop_list_windows", args: { app } }]);
  expect(events.at(-1)?.kind).toBe("completed");
  expect(rows.filter(({ kind }) => kind === "failure")).toEqual([]);
  expect(text).not.toContain("Finder");
});

test.each([
  ["desktop_list_windows", { app: 42 }],
  ["desktop_list_windows", { app: "private-".repeat(26) }],
  ["desktop_list_windows", { app: null, extra: "private-extra" }],
  // Dropping this filter would observe the focused window instead.
  ["desktop_observe", { app: null }],
  ["desktop_observe", { app: "" }],
])("the Brain records only the stage when %s rejects %j", async (name, args) => {
  const { calls, events, rows, text, fixture } = await setup(name, args);
  expect(calls).toEqual([]);
  expect(events.at(-1)?.kind).toBe("failed");
  expect(fixture.requests).toHaveLength(1);
  const failures = rows.filter(({ kind }) => kind === "failure");
  expect(failures).toEqual([
    {
      atMs: expect.any(Number),
      kind: "failure",
      status: "failed",
      operation: "raw_arguments",
      id: expect.stringMatching(/^[a-f0-9]{20}$/),
    },
  ]);
  expect(text).not.toContain("private");
});

test("only the list tool accepts an empty filter, and its schema stays closed", () => {
  const schemas = Object.fromEntries(skyDesktopTools.map((tool) => [tool.name, tool.inputSchema]));
  const schema = schemas.desktop_list_windows!.toJSONSchema({ io: "input" });
  expect(schema).toMatchObject({
    type: "object",
    additionalProperties: false,
    properties: {
      app: {
        description: "Omit to list all windows. Otherwise use part of an app name or bundle ID.",
        anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }],
      },
    },
  });
  expect(schema.required ?? []).toEqual([]);
  for (const { name } of skyDesktopTools)
    if (name !== "desktop_list_windows")
      expect(parseSkyDesktopCall(name, { app: null })).toBeUndefined();
});

type Action = Extract<SkyDesktopResult, { kind: "action" }>;
const owner = {
  sessionId: "session",
  connectionEpoch: 1,
  ownerId: "owner",
  threadGeneration: 1,
  contextEpoch: 1,
};

/** The real binding and speech hold, with one synthetic action result. */
function acting(
  outcome: Pick<Action, "effect"> & Partial<Action>,
  action: Action["action"] = "desktop_click",
) {
  const png = new Uint8Array([1, 2, 3]);
  const access = new DesktopAccess({
    preview: { start() {}, stop() {}, latest: () => undefined },
    available: () => true,
    invalidate() {},
    interrupt() {},
  });
  access.attach(
    owner,
    () => true,
    () => {},
  );
  access.set(owner, true);
  const run = access.begin(owner, "private-run", "on")!;
  const state = { latest: true, authorized: true };
  const said: string[] = [];
  const hooks = { invoked() {} };
  const binding = bindDesktop(
    {
      tools: skyDesktopTools,
      async invoke() {
        hooks.invoked();
        return {
          kind: "action",
          action,
          completed: true,
          observation: { id: "view", png },
          ...outcome,
        } as Action;
      },
      isLatest: () => state.latest,
      dispose() {},
    },
    run,
    {
      readOnly: false,
      admitted: Promise.resolve(true),
      current: () => state.authorized,
      progress: (text) => said.push(text),
    },
  );
  const call = new AbortController();
  const act = () =>
    binding.invoke(action, {}, { signal: call.signal, toolCallId: "step" } as never);
  const send = () => Promise.resolve(binding.desktop!.beforeSend());
  return { access, run, state, said, hooks, binding, call, act, send };
}

const OPEN = " The task is still open.";
const proof = (kind: SkyDesktopProof["kind"]) => ({ kind, observed: "private-screen-text" });

test.each<[string, Action["action"], Pick<Action, "effect"> & Partial<Action>, string]>([
  [
    "focus",
    "desktop_activate_window",
    { effect: "verified", proof: proof("window_focused") },
    "The window is in front.",
  ],
  [
    "launch",
    "desktop_launch_app",
    { effect: "verified", proof: proof("app_window") },
    "The app has a window open.",
  ],
  [
    "typed text",
    "desktop_type_text",
    { effect: "verified", proof: proof("text") },
    "The typed text is in the field.",
  ],
  [
    "set value",
    "desktop_set_value",
    { effect: "verified", proof: proof("value") },
    "The control's value matches the one that was set.",
  ],
  [
    "control state",
    "desktop_element",
    { effect: "verified", proof: proof("state") },
    "The control is in the expected state.",
  ],
  [
    "closed window",
    "desktop_press_key",
    { effect: "changed", proof: proof("window_closed"), observation: undefined },
    "The window is no longer open.",
  ],
  [
    "closed window after partial input",
    "desktop_press_key",
    {
      effect: "unknown",
      completed: false,
      proof: proof("window_closed"),
      observation: undefined,
    },
    "The window is no longer open, but the last input is unconfirmed.",
  ],
  [
    "change only",
    "desktop_click",
    { effect: "changed" },
    "The window looks different, but the result is unconfirmed.",
  ],
  [
    "no change",
    "desktop_click",
    { effect: "unchanged" },
    "The window looks the same after the last input.",
  ],
  [
    "pending launch",
    "desktop_launch_app",
    { effect: "unknown", observation: undefined },
    "The app was asked to open, but no window is confirmed yet.",
  ],
  [
    "pending focus",
    "desktop_activate_window",
    { effect: "unknown" },
    "The window was asked to come forward, but that is unconfirmed.",
  ],
  [
    "pending input",
    "desktop_click",
    { effect: "unknown", observation: undefined },
    "The last input was sent, but its effect is unconfirmed.",
  ],
  [
    "unverified input",
    "desktop_click",
    { effect: "unknown", completed: false, code: "private-code", note: "private-note" },
    "The last input may not have gone through.",
  ],
  [
    "missing proof",
    "desktop_type_text",
    { effect: "verified" },
    "The last input was sent, but its effect is unconfirmed.",
  ],
])("progress states only the readback for %s", async (_name, action, outcome, expected) => {
  const { act, send, said } = acting(outcome, action);
  await act();
  expect(await send()).toBe(true);
  expect(said).toEqual([expected + OPEN]);
});

const focused = { effect: "verified", proof: proof("window_focused") } as const;

test("the Brain delivers held progress once, after speech resumes", async () => {
  const { access, hooks, binding, said } = acting(
    { ...focused, observation: undefined },
    "desktop_activate_window",
  );
  let held: string[] | undefined;
  hooks.invoked = () => {
    access.speech(owner, "start");
    setTimeout(() => {
      held = [...said];
      access.speech(owner, "resume");
    }, 100);
  };
  await setup("desktop_activate_window", { pid: 1, window_id: 1 }, binding);
  expect(held).toEqual([]);
  expect(said).toEqual([`The window is in front.${OPEN}`]);
});

test.each<[string, boolean, (held: ReturnType<typeof acting>) => void]>([
  ["the run is replaced", false, ({ access }) => access.speech(owner, "replace")],
  ["Computer Use is turned off", false, ({ access }) => access.set(owner, false)],
  ["the call loses authority", false, ({ state }) => (state.authorized = false)],
  ["the request is aborted", true, ({ call }) => call.abort()],
  ["a newer capture replaces the view", true, ({ state }) => (state.latest = false)],
])("held progress is dropped when %s", async (_name, sends, lose) => {
  const held = acting(focused, "desktop_activate_window");
  held.hooks.invoked = () => held.access.speech(owner, "start");
  await held.act();
  const sent = held.send();
  await Bun.sleep(5);
  expect(held.said).toEqual([]);

  lose(held);
  held.access.speech(owner, "resume");
  expect(await sent).toBe(sends);
  await held.send();
  expect(held.said).toEqual([]);
});

test("progress keeps its cadence and never repeats", async () => {
  const { act, send, said } = acting(focused, "desktop_activate_window");
  for (let step = 1; step <= 6; step++) {
    await act();
    await send();
    await send();
    expect(said).toHaveLength(step < 6 ? 1 : 2);
  }
});
