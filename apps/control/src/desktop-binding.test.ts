import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIVE_UP_MS, until } from "@overseer/test-support";
import { FIREWORKS_PROVIDER } from "@overseer/brain-operator";
import { OwnersManager } from "@overseer/brain-operator/testing/owners-manager";
import { startCompletionsFixture } from "@overseer/brain-operator/testing/completions";
import { OpenAiLiveGateway, type TurnIntent, type VisualQuestion } from "@overseer/provider-openai";
import {
  consumeComputerObservation,
  FIREWORKS_BRAIN_MODEL,
  type OperatorEvent,
  type OperatorToolBinding,
} from "@overseer/operator-contract";
import { DesktopAccess } from "./desktop-access.ts";
import { bindDesktop } from "./desktop-binding.ts";
import { desktopFileTools } from "./desktop-files-tools.ts";
import type { DesktopFilesResult } from "./desktop-files.ts";
import { parseSkyDesktopCall, skyDesktopTools } from "./sky-desktop-tools.ts";
import type { PortableMcpCallAuthorization } from "./portable-mcp-pool.ts";
import type { SkyCause } from "./sky-desktop-native.ts";
import type {
  SkyDesktop,
  SkyDesktopElement,
  SkyDesktopProof,
  SkyDesktopResult,
} from "./sky-desktop.ts";
import { owner } from "./sky-desktop-fixture.ts";
import type { WrittenFile, WrittenFiles } from "./written-files.ts";

const cleanups: (() => void | Promise<void>)[] = [];
const previousTrace = process.env.OVERSEER_DESKTOP_EVAL_TRACE;
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  if (previousTrace === undefined) delete process.env.OVERSEER_DESKTOP_EVAL_TRACE;
  else process.env.OVERSEER_DESKTOP_EVAL_TRACE = previousTrace;
});

/** The real binding, tool schemas and Brain against a loopback model. Nothing native is reached. */
async function setup(
  toolCall: string,
  args: object,
  bound?: OperatorToolBinding,
  repeatMalformed = false,
  script: [string, object][] = [[toolCall, args]],
  answer: string | ((round: number) => string | [string, object]) = "The list is ready.",
  request = "Which windows are open?",
) {
  const profile = mkdtempSync(join(tmpdir(), "overseer-desktop-eval-"));
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  const trace = join(profile, "trace.jsonl");
  process.env.OVERSEER_DESKTOP_EVAL_TRACE = trace;
  const keyFile = join(profile, "key");
  writeFileSync(keyFile, "fw_synthetic\n", { mode: 0o600 });

  const fixture = startCompletionsFixture();
  cleanups.push(() => fixture.stop());
  const wire: string[] = [];
  fixture.inspect((messages, tools) => {
    wire.push(JSON.stringify({ messages, tools }));
    const next =
      script[repeatMalformed ? 0 : fixture.requests.length - 1] ??
      (typeof answer === "function" ? answer(fixture.requests.length - script.length) : answer);
    fixture.end(
      typeof next === "string" ? {} : { toolCall: next[0], toolArguments: JSON.stringify(next[1]) },
    );
    fixture.answer(() => (typeof next === "string" ? next : ""));
  });
  const manager = new OwnersManager({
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
  const failures: string[] = [];
  const listing = bindDesktop(
    native,
    {
      id: "private-run",
      mode: "on",
      signal: stop.signal,
      current: () => true,
      ready: async () => true,
      dispatchable: () => true,
      speechEpoch: () => 0,
      preview: () => undefined,
      finish() {},
      cancel() {},
    },
    {
      readOnly: true,
      admitted: Promise.resolve(true),
      current: () => true,
      progress() {},
      stopped(message) {
        failures.push(message);
      },
    },
  );

  const events: OperatorEvent[] = [];
  const stream = await operator.events(
    AbortSignal.any([stop.signal, AbortSignal.timeout(GIVE_UP_MS)]),
  );
  const sent = await operator.dispatch(
    { kind: "prompt", commandId: "look", text: request },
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
  return { calls, events, rows, text, fixture, notices: failures, wire };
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
  const { calls, events, rows, text, fixture } = await setup("desktop_list_windows", args);
  expect(fixture.requests.map((request) => request.parallelToolCalls)).toEqual([true, true]);
  expect(calls).toEqual([{ name: "desktop_list_windows", args: { app } }]);
  expect(events.at(-1)?.kind).toBe("completed");
  expect(rows.filter(({ kind }) => kind === "failure")).toEqual([]);
  const turns = rows.filter(({ kind }) => kind === "model" || kind === "usage");
  expect(turns.map(({ kind, status, attempt }) => [kind, status, attempt])).toEqual([
    ["model", "start", 1],
    ["model", "progress", 1],
    ["usage", undefined, undefined],
    ["model", "start", 2],
    ["model", "progress", 2],
    ["usage", undefined, undefined],
  ]);
  expect(new Set(turns.map(({ id }) => id)).size).toBe(1);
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
  const { calls, events, rows, text, fixture, notices } = await setup(name, args, undefined, true);
  expect(notices).toEqual(["I couldn't prepare a valid Mac step, so I stopped before sending it."]);
  expect(calls).toEqual([]);
  expect(events.at(-1)?.kind).toBe("failed");
  // The rejected proposal gets one private correction. Neither attempt reaches the Mac.
  expect(fixture.requests).toHaveLength(2);
  expect(JSON.stringify(fixture.requests.at(-1))).not.toContain("private-extra");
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

test("resolving an ambiguous app spends no part of the one-image read", async () => {
  const stop = new AbortController();
  const png = new Uint8Array([5]);
  let calls = 0;
  const binding = bindDesktop(
    {
      tools: skyDesktopTools,
      isLatest: () => true,
      dispose() {},
      async invoke() {
        if (++calls === 1)
          return { kind: "refused", code: "AmbiguousApp", reason: "Choose one window." };
        return {
          kind: "observation",
          observation: {
            id: "frame",
            png,
            elements: [],
            window: draft,
            width: 1,
            height: 1,
            omitted: 0,
            accessibility: "complete",
          },
        };
      },
    },
    {
      id: "read",
      mode: "read",
      signal: stop.signal,
      current: () => true,
      ready: async () => true,
      dispatchable: () => true,
      speechEpoch: () => 0,
      preview: () => undefined,
      finish() {},
      cancel() {},
    },
    { readOnly: true, admitted: Promise.resolve(true), current: () => true, progress() {} },
  );
  const observe = (args: object) =>
    binding.invoke("desktop_observe", args, {
      signal: stop.signal,
      toolCallId: "observe-" + calls,
    });
  const first = await observe({ app: "Finder" });
  await consumeComputerObservation(
    first,
    async (frame) => {
      expect(frame.png).toBeUndefined();
      expect(frame.data).toMatchObject({ code: "AmbiguousApp" });
    },
    "desktop",
  );
  const second = await observe({ pid: 5, window_id: 7 });
  await consumeComputerObservation(
    second,
    async (frame) => {
      expect(frame.png).toBe(png);
    },
    "desktop",
  );
  expect(png[0]).toBe(0);
  const third = await inspectStep(await observe({ pid: 5, window_id: 8 }));
  expect(third!.data).toMatchObject({ kind: "refused", code: "ReadLimit" });
  expect(calls).toBe(2);
});

type Action = Extract<SkyDesktopResult, { kind: "action" }>;
const draft = {
  pid: 1,
  window_id: 7,
  app: "Notes",
  bundle_id: "test.app",
  title: "Draft",
  focused: true,
  hidden: false,
};

function proposalFixture(
  invoke: SkyDesktop["invoke"],
  readOnly = false,
  lookFirst = false,
  readFiles?: () => DesktopFilesResult,
  mode: "read" | "on" = readOnly ? "read" : "on",
  written?: WrittenFiles,
  authorize?: PortableMcpCallAuthorization,
) {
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
  if (mode === "on") access.set(owner, true);
  const run = access.begin(owner, "private-run", mode)!;
  const state = {
    latest: undefined as string | undefined,
    stopped: [] as string[],
    scopes: [] as string[],
    blocked: [] as ("drag" | "input" | undefined)[],
    progress: [] as string[],
    deliver: undefined as ((text: string, silent?: boolean) => boolean) | undefined,
    places: [] as unknown[],
  };
  const binding = bindDesktop(
    { tools: skyDesktopTools, invoke, isLatest: (id) => id === state.latest, dispose() {} },
    run,
    {
      admitted: Promise.resolve(true),
      current: () => true,
      readOnly,
      lookFirst,
      files: readFiles && {
        tools: desktopFileTools,
        sourceKey: () => undefined,
        invoke: async () => readFiles(),
        dispose() {},
      },
      progress(text, silent) {
        if (state.deliver?.(text, silent) === false) return false;
        if (!silent) state.progress.push(text);
        return true;
      },
      stopped: (reason) => state.stopped.push(reason),
      reportScope: (scope) => state.scopes.push(scope),
      blockedInput: (input) => state.blocked.push(input),
      workingIn: (place) => state.places.push(place),
      written,
      authorize,
    },
  );
  function batch(steps: [string, object][]) {
    return steps.map(([name, args], index) =>
      binding.invoke(name, args, {
        signal: run.signal,
        toolCallId: "step-" + index,
        desktopBatch: { index, size: steps.length },
      }),
    );
  }
  return { binding, batch, access, state, run };
}

test.each<
  [
    string,
    { mode?: "read"; question?: true; front?: string; files?: boolean; correcting?: boolean },
    string[],
  ]
>([
  ["nothing known in front", {}, ["desktop_look"]],
  ["an app in front", { front: "com.example.Notes" }, ["desktop_look", "desktop_observe"]],
  [
    "an app in front and a folder open",
    { front: "com.example.Notes", files: true },
    ["desktop_look", "desktop_observe", "desktop_list_folder"],
  ],
  [
    "Finder in front of its open folder",
    { front: "com.apple.finder", files: true },
    ["desktop_look", "desktop_list_folder"],
  ],
  [
    "Finder without an open folder",
    { front: "com.apple.finder" },
    ["desktop_look", "desktop_observe"],
  ],
  ["its own window in front", { front: "com.heliasar.overseer" }, ["desktop_look"]],
  ["a password manager in front", { front: "com.1password.1password" }, ["desktop_look"]],
  [
    "a question",
    { question: true, front: "com.example.Notes" },
    ["desktop_look", "desktop_observe"],
  ],
  ["a question with Computer Use off", { mode: "read", front: "com.example.Notes" }, []],
  ["a correction of a finished file change", { files: true, correcting: true }, []],
])("the opening reads with %s", (_name, { mode, question, front, files, correcting }, expected) => {
  const latest = () =>
    front ? { pid: 1, windowId: 2, appId: front, observedAtMs: Date.now() } : undefined;
  const { signal } = new AbortController();
  const binding = bindDesktop(
    {
      tools: skyDesktopTools,
      invoke: () => Promise.reject(new Error("Not a lookup")),
      isLatest: () => false,
      dispose() {},
    },
    {
      id: "run",
      mode: mode ?? "on",
      signal,
      ...(correcting && { fileScope: { correcting: [] } }),
      current: () => true,
      ready: async () => true,
      dispatchable: () => true,
      speechEpoch: () => 0,
      preview: latest,
      finish() {},
      cancel() {},
    },
    {
      readOnly: question ?? mode === "read",
      ...(files && {
        files: {
          tools: desktopFileTools,
          sourceKey: () => undefined,
          invoke: () => Promise.reject(new Error("Not a lookup")),
          dispose() {},
        },
      }),
      lookFirst: true,
      admitted: Promise.resolve(true),
      current: () => true,
      progress() {},
    },
  );
  const opening = binding.desktop!.openWith!();
  expect(opening.map(({ name }) => name)).toEqual(expected);
  // Each one has to pass as an ordinary proposal.
  for (const { name, arguments: args } of opening)
    expect(
      binding.tools.find((tool) => tool.name === name)!.inputSchema.safeParse(args).success,
    ).toBe(true);
});

const screen = (windows: object[]) =>
  ({
    kind: "screen",
    omitted: 0,
    screen: {
      display: 0,
      width: 1440,
      height: 810,
      displays: [{ index: 0, primary: true }],
      windows,
      png: new Uint8Array(pixels),
    },
  }) as Extract<SkyDesktopResult, { kind: "screen" }>;

describe("a question with Computer Use on", () => {
  const terminal = { ...draft, pid: 2, window_id: 20, app: "Terminal", title: "zsh" };
  const browser = {
    ...draft,
    pid: 3,
    window_id: 30,
    app: "Browser",
    title: "Videos",
    focused: false,
  };
  function asking() {
    let views = 0;
    const p = proposalFixture(
      async (name, args) => {
        if (name === "desktop_look") {
          p.state.latest = undefined;
          return screen([terminal, browser]);
        }
        if (name === "desktop_list_windows")
          return { kind: "windows", windows: [terminal, browser], omitted: 0 };
        const { app } = args as { app?: string };
        const window = [terminal, browser].find((item) => item.app === app);
        if (!window)
          return {
            kind: "refused",
            code: "WindowNotFound",
            reason: "",
            windows: [terminal, browser],
          };
        p.state.latest = "view-" + ++views;
        return {
          kind: "observation",
          observation: {
            id: p.state.latest,
            window,
            width: 10,
            height: 10,
            elements: [],
            omitted: 0,
            accessibility: "complete",
            png: new Uint8Array(pixels),
          },
        };
      },
      true,
      true,
      undefined,
      "on",
    );
    const step = async (name: string, args: object = {}) =>
      inspectStep(await p.batch([[name, args]])[0]);
    return { ...p, step };
  }

  test("looks at a second window after the first", async () => {
    const { binding, step, state } = asking();
    expect((await step("desktop_list_windows"))!.data).toMatchObject({ kind: "windows" });
    expect((await step("desktop_observe", { app: "Terminal" }))!.data).toMatchObject({
      observation: { window: { app: "Terminal" } },
    });
    expect((await step("desktop_list_windows"))!.data).toMatchObject({ kind: "windows" });
    expect((await step("desktop_observe", { app: "Browser" }))!.data).toMatchObject({
      observation: { window: { app: "Browser" } },
    });
    expect(binding.desktop!.canReport!()).toBe(true);
    expect(state.stopped).toEqual([]);
  });

  test("sees the whole display and gets no input tool", async () => {
    const { binding, step } = asking();
    const seen = await step("desktop_look");
    expect(seen).toMatchObject({
      current: true,
      data: { kind: "screen", screen: { display: 0, windows: [{ pid: 2 }, { pid: 3 }] } },
    });
    expect(JSON.stringify(seen!.data)).not.toContain("png");
    expect(binding.desktop!.canReport!()).toBe(true);
    // Writing a picture out as JSON would hold up the call's own sound for a second or more.
    const written = spyOn(JSON, "stringify");
    await step("desktop_look");
    const pictures = written.mock.calls.filter(([value]) => value?.screen?.png);
    written.mockRestore();
    expect(pictures).toEqual([]);
    expect(binding.tools.map(({ name }) => name).toSorted()).toEqual([
      "desktop_inspect_elements",
      "desktop_list_menu_commands",
      "desktop_list_windows",
      "desktop_look",
      "desktop_observe",
    ]);
  });

  test("is told to settle once it has looked many times", async () => {
    const { step } = asking();
    for (const app of ["Terminal", "Browser", "Terminal", "Browser"])
      expect((await step("desktop_observe", { app }))!.data).not.toHaveProperty("advice");
    expect((await step("desktop_look"))!.data).not.toHaveProperty("advice");
    expect((await step("desktop_observe", { app: "Browser" }))!.data).toMatchObject({
      advice: expect.stringContaining("looked 6 times"),
    });
  });

  test("can answer honestly after a misheard name finds nothing", async () => {
    const { binding, step, state } = asking();
    expect((await step("desktop_observe", { app: "break" }))!.data).toMatchObject({
      code: "WindowNotFound",
    });
    expect(binding.desktop!.canReport!()).toBe(true);
    expect(state.stopped).toEqual([]);
  });

  test("keeps a window observed after the display in the same proposal", async () => {
    const { batch, binding } = asking();
    binding.desktop!.openWith!();
    const frames = await Promise.all(
      (
        await Promise.all(
          batch([
            ["desktop_look", {}],
            ["desktop_observe", { app: "Terminal" }],
          ]),
        )
      ).map(inspectStep),
    );
    expect(frames.map((frame) => frame!.current)).toEqual([true, true]);
  });
});

const launched: SkyDesktopResult = {
  kind: "action",
  action: "desktop_launch_app",
  completed: true,
  effect: "verified",
  proof: { kind: "app_window", observed: "com.example.Notes" },
};
const movedFile: DesktopFilesResult = {
  kind: "action",
  action: "desktop_move_file",
  completed: true,
  effect: "verified",
  proof: { kind: "file_moved", folder: "folder", name: "report.txt", sourceAbsent: true },
};

test.each([
  ["look", "desktop_observe", "PermissionRequired"],
  ["look", "desktop_observe", "DesktopBusy"],
  ["listing", "desktop_list_folder", "StaleEntry"],
] as const)(
  "a refused opening %s (%s, %s) never holds back a verified change, and the Brain's own does",
  async (_, refusedRead, code) => {
    for (const [change, args] of [
      ["desktop_launch_app", { bundle_id: "com.example.Notes" }],
      ["desktop_move_file", { source: "source", folder: "folder" }],
    ] as const)
      for (const opening of [true, false]) {
        const refusal = { kind: "refused", code, reason: "" } as const;
        const answer = (name: string) => {
          if (name === refusedRead) return refusal;
          if (name === "desktop_list_windows") return { kind: "windows", windows: [], omitted: 0 };
          if (name === "desktop_look") return screen([]);
          if (name === "desktop_observe") return refusal;
          if (name === "desktop_launch_app") return launched;
          if (name === "desktop_move_file") return movedFile;
          const root = { handle: "root", name: "Root", type: "folder" };
          return {
            kind: "entries",
            root,
            folder: "root",
            folderName: "Root",
            entries: [],
            truncated: false,
            complete: true,
          };
        };
        const { signal } = new AbortController();
        const binding = bindDesktop(
          {
            tools: skyDesktopTools,
            invoke: async (name) => answer(name) as SkyDesktopResult,
            isLatest: () => true,
            dispose() {},
          },
          {
            id: "run",
            mode: "on",
            signal,
            current: () => true,
            ready: async () => true,
            dispatchable: () => true,
            speechEpoch: () => 0,
            preview: () => ({ pid: 1, windowId: 2, appId: "com.example.Notes", observedAtMs: 0 }),
            finish() {},
            cancel() {},
          },
          {
            readOnly: false,
            files: {
              tools: desktopFileTools,
              sourceKey: () => "source",
              invoke: async (name) => answer(name) as DesktopFilesResult,
              dispose() {},
            },
            lookFirst: true,
            admitted: Promise.resolve(true),
            current: () => true,
            progress() {},
          },
        );
        const reads = binding.desktop!.openWith!();
        // The same reads, as the host's guess or as a later proposal from the Brain.
        if (!opening)
          await binding.invoke("desktop_list_windows", {}, { signal, toolCallId: "first" });
        await Promise.all(
          reads.map(({ name, arguments: input }, index) =>
            binding.invoke(name, input, {
              signal,
              toolCallId: "read-" + index,
              desktopBatch: { index, size: reads.length },
            }),
          ),
        );
        await binding.invoke(change, args, { signal, toolCallId: "change" });
        // A launch settles a refused look, and a move settles no refusal of the Brain's own.
        const settled = change === "desktop_launch_app" && refusedRead === "desktop_observe";
        expect(binding.desktop!.canReport!("effect")).toBe(opening || settled);
      }
  },
);

test("a refused opening look uses none of the Brain's own attempts", async () => {
  let reached = 0;
  const busy = { kind: "refused", code: "DesktopBusy", reason: "" } as const;
  const { binding, batch } = proposalFixture(async () => (reached++, busy), false, true);
  const look = () => Promise.allSettled(batch([["desktop_look", {}]]));
  expect(binding.desktop!.openWith!()).toHaveLength(1);
  await look();
  for (let attempt = 1; attempt <= 3; attempt++) await look();
  expect(reached).toBe(4);
  await look();
  expect(reached).toBe(4);
});

test.each<[string, boolean, string[]]>([
  ["nothing else is known", false, ["I couldn't reach the Mac desktop service."]],
  ["the Mac has answered since", true, []],
])(
  "a Brain that gives up after a refused opening look says why when %s",
  async (_, later, said) => {
    const answers: SkyDesktopResult[] = [
      { kind: "refused", code: "ServiceUnavailable", reason: "" },
      { kind: "windows", windows: [], omitted: 0 },
    ];
    const { binding, batch, state } = proposalFixture(async () => answers.shift()!, false, true);
    binding.desktop!.openWith!();
    await Promise.all(batch([["desktop_list_windows", {}]]));
    if (later) await Promise.all(batch([["desktop_list_windows", {}]]));
    expect(binding.desktop!.canReport!("effect")).toBe(false);
    expect(state.stopped).toEqual(said);
  },
);

test("a folder read later settles a refused opening look, and one made alongside it doesn't", async () => {
  const root = { handle: "root", name: "Root", type: "folder" } as const;
  for (const alongside of [true, false]) {
    const { binding, batch, state } = proposalFixture(
      async () => ({ kind: "refused", code: "ServiceUnavailable", reason: "" }),
      false,
      true,
      () => ({
        kind: "entries",
        root,
        folder: "root",
        folderName: "Root",
        entries: [],
        truncated: false,
        complete: true,
      }),
    );
    const read: [string, object] = ["desktop_list_folder", { folder: "root" }];
    binding.desktop!.openWith!();
    await Promise.all(
      batch(alongside ? [["desktop_list_windows", {}], read] : [["desktop_list_windows", {}]]),
    );
    if (!alongside) await Promise.all(batch([read]));
    expect(binding.desktop!.canReport!("effect")).toBe(false);
    expect(state.stopped).toEqual(alongside ? ["I couldn't reach the Mac desktop service."] : []);
  }
});

const inspectStep = async (token: unknown) =>
  consumeComputerObservation(
    token,
    async (lease) => ({
      current: lease.isCurrent(),
      data: lease.data,
    }),
    "desktop",
  );

test("unchanged lookup evidence can finish only with current reportable state", async () => {
  const { binding, batch, state } = proposalFixture(async () => ({
    kind: "windows",
    windows: [],
    omitted: 0,
  }));
  const host = binding.desktop!;
  const checks = [{ name: "desktop_list_windows", arguments: { app: "Finder" } }];
  expect(host.finishOnRepeat!(checks, true)).toBe(false);
  await Promise.all(batch([["desktop_list_windows", { app: "Finder" }]]));
  expect(host.finishOnRepeat!(checks)).toBe(false);
  expect(host.finishOnRepeat!(checks, true)).toBe(true);
  expect(host.finishOnRepeat!(checks, true)).toBe(false);
  expect(host.canReport!("effect")).toBe(false);
  expect(host.canReport!("observed")).toBe(true);
  expect(state.stopped).toHaveLength(1);
  await expect(Promise.all(batch([["desktop_list_windows", {}]]))).rejects.toThrow("live grant");
});

test.each([
  [{}, true],
  [{ wait_seconds: 30 }, false],
])("a command that shows nothing new can be waited for: %j", async (args, repeats) => {
  const { binding, batch, state } = proposalFixture(async () => ({
    kind: "observation",
    observation: {
      id: (state.latest = crypto.randomUUID()),
      window: draft,
      width: 10,
      height: 10,
      elements: [],
      omitted: 0,
      accessibility: "complete",
      png: new Uint8Array(pixels),
    },
  }));
  for (let i = 0; i < 3; i++)
    await Promise.all((await Promise.all(batch([["desktop_observe", args]]))).map(inspectStep));
  const again = [{ name: "desktop_observe", arguments: args }];
  expect(binding.desktop!.finishOnRepeat!(again)).toBe(repeats);
});

test("a repeat anywhere in concurrent discovery can report before any sibling starts", async () => {
  const looked = { name: "desktop_list_windows", arguments: { app: "Finder" } };
  const folder = { name: "desktop_list_folder", arguments: { folder: "root" } };
  const change = { name: "desktop_launch_app", arguments: { app: "Finder" } };
  let started = 0;
  const { binding, batch, state } = proposalFixture(async () => {
    started++;
    return { kind: "windows", windows: [], omitted: 0 };
  });
  const host = binding.desktop!;
  for (let i = 0; i < 3; i++) await Promise.all(batch([[looked.name, looked.arguments]]));
  expect(host.finishOnRepeat!([folder])).toBe(false);
  // A preceding input can change what the later read will see.
  expect(host.finishOnRepeat!([change, looked])).toBe(false);
  expect(host.finishOnRepeat!([folder, change, looked])).toBe(false);
  expect(host.finishOnRepeat!([folder, looked, change])).toBe(true);
  expect(host.canReport!("effect")).toBe(false);
  expect(host.canReport!("observed")).toBe(true);
  expect(host.finishOnRepeat!([looked])).toBe(false);
  await expect(Promise.all(batch([[looked.name, looked.arguments]]))).rejects.toThrow("live grant");
  expect(started).toBe(3);
  expect(state.stopped).toHaveLength(1);
});

test("independent calls overlap and conflicting effects run in the proposed order", async () => {
  const trace: string[] = [];
  const gate = Promise.withResolvers<void>();
  let count = 0,
    peak = 0;
  const p = proposalFixture(async (name, args) => {
    const app = (args as { app: string }).app;
    trace.push(app);
    peak = Math.max(peak, ++count);
    if (app === "A" || app === "B") await gate.promise;
    await Bun.sleep(4);
    count--;
    if (name === "desktop_list_windows") return { kind: "windows", windows: [], omitted: 0 };
    p.state.latest = app;
    return {
      kind: "action",
      action: "desktop_launch_app",
      completed: true,
      effect: "changed",
      observation: { id: app, window: {}, elements: [], png: new Uint8Array([1, 2, 3]) },
    } as unknown as Action;
  });
  const calls = p.batch([
    ["desktop_list_windows", { app: "A" }],
    ["desktop_list_windows", { app: "B" }],
    ["desktop_launch_app", { app: "C" }],
    ["desktop_launch_app", { app: "D" }],
  ]);
  await Bun.sleep(12);
  const started = trace.slice();
  gate.resolve();
  const results = await Promise.all(calls);
  expect(started).toEqual(["A", "B"]);
  expect(peak).toBe(2);
  expect(trace).toEqual(["A", "B", "C", "D"]);
  const views = await Promise.all(results.map(inspectStep));
  expect(views.map((r) => r?.current)).toEqual([true, true, true, true]);
  expect(p.binding.desktop!.canReport!()).toBe(true);
});

test("one proposal can finish encoding a frame while a later sibling replaces the native snapshot", async () => {
  const second = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const p = proposalFixture(async (_name, args) => {
    const app = (args as { app: string }).app;
    if (app === "second") {
      p.state.latest = "";
      second.resolve();
      await gate.promise;
    }
    p.state.latest = app;
    return {
      kind: "action",
      action: "desktop_launch_app",
      completed: true,
      effect: "changed",
      observation: { id: app, window: {}, elements: [], png: new Uint8Array([0, 2, 4]) },
    } as unknown as Action;
  });
  const [first, other] = p.batch([
    ["desktop_launch_app", { app: "first" }],
    ["desktop_launch_app", { app: "second" }],
  ]);
  const valid = await consumeComputerObservation(
    await first,
    async (view) => {
      await second.promise;
      const during = view.isCurrent();
      gate.resolve();
      const last = await inspectStep(await other);
      const after = view.isCurrent();
      p.state.latest = "external";
      return [during, after, last?.current, view.isCurrent()];
    },
    "desktop",
  );
  expect(valid).toEqual([true, true, true, false]);
});

test("preflighted siblings never issue an effect after uncertain input, a refusal, or Stop", async () => {
  for (const first of ["unknown", "blocked", "stop"]) {
    const trace: string[] = [];
    const gate = Promise.withResolvers<void>();
    const p = proposalFixture(async (name) => {
      trace.push(name);
      await gate.promise;
      if (first === "blocked")
        return { kind: "refused", code: "PermissionRequired", reason: "not allowed" };
      return {
        kind: "action",
        action: "desktop_launch_app",
        completed: false,
        effect: "unchanged",
      } as Action;
    });
    const results = Promise.allSettled(
      p.batch([
        ["desktop_launch_app", { bundle_id: "test.a" }],
        ["desktop_activate_window", { pid: 35, window_id: 6 }],
      ]),
    );
    await Bun.sleep(8);
    if (first === "stop") p.access.speech(owner, "cancel");
    gate.resolve();
    const pair = await results;
    expect(trace).toEqual(["desktop_launch_app"]);
    expect(p.binding.desktop!.canReport!()).toBe(false);
    expect(p.state.stopped).toEqual(
      first === "blocked" ? ["The Mac desktop service doesn't have the permission it needs."] : [],
    );
    if (first !== "stop") {
      expect(pair[1]!.status).toBe("fulfilled");
      const last = await inspectStep((pair[1] as PromiseFulfilledResult<unknown>).value);
      expect(last?.data).toMatchObject({ kind: "refused", code: "PriorStepIncomplete" });
      expect(await p.binding.desktop!.beforeSend()).toBe(true);
      expect(p.state.progress).toEqual(
        first === "unknown" ? ["One input could not be confirmed."] : [],
      );
    }
  }
});

test("a later launch without a view retires the input handle but keeps the earlier picture as evidence", async () => {
  for (const disabled of [true, false]) {
    const p = proposalFixture(async (name) => {
      if (name === "desktop_observe") {
        p.state.latest = "old";
        return {
          kind: "observation",
          observation: {
            id: "old",
            width: 42,
            height: 16,
            window: {
              app: "Notes",
              bundle_id: "test.a",
              pid: 1,
              window_id: 9,
              title: "Example",
              hidden: false,
              focused: true,
            },
            elements: [],
            omitted: 0,
            accessibility: "complete",
            png: new Uint8Array([5, 2]),
          },
        };
      }
      if (name === "desktop_list_windows") return { kind: "windows", windows: [], omitted: 0 };
      p.state.latest = undefined;
      return disabled
        ? { kind: "refused", code: "MacosAppLaunchDisabled", reason: "private reason" }
        : { kind: "action", action: "desktop_launch_app", completed: true, effect: "unknown" };
    });
    const [frame, ...rest] = await Promise.all(
      p.batch([
        ["desktop_observe", { app: "Notes" }],
        ["desktop_launch_app", { bundle_id: "test.a" }],
        ["desktop_list_windows", {}],
      ]),
    );
    const prior = await consumeComputerObservation(
      frame,
      async (view) => {
        const current = view.isCurrent();
        p.state.latest = "external";
        return [current, view.isCurrent()];
      },
      "desktop",
    );
    expect(prior).toEqual([true, false]);
    for (const step of rest) await inspectStep(step);
    expect(p.binding.desktop!.canReport!()).toBe(false);
    expect(p.state.stopped).toEqual(
      disabled ? ["Opening apps is disabled in the Mac desktop service."] : [],
    );
  }
});

test("a window list preserves the verified launch until the app has no window", async () => {
  const p = proposalFixture(async (name) => {
    if (name === "desktop_list_windows") return { kind: "windows", windows, omitted: 0 };
    return {
      kind: "action",
      action: "desktop_launch_app",
      completed: true,
      effect: "verified",
      proof: { kind: "app_window", observed: "Notes" },
    };
  });
  let windows = [draft];
  const list: [string, object] = ["desktop_list_windows", {}];
  await Promise.all(p.batch([["desktop_launch_app", { bundle_id: "test.app" }], list]));
  expect(p.binding.desktop!.canReport!()).toBe(true);
  expect(await p.binding.desktop!.beforeSend()).toBe(true);
  expect(p.state.progress).toEqual(["The app has a window open."]);
  await Promise.all(p.batch([list]));
  expect(p.binding.desktop!.canReport!()).toBe(true);
  windows = [];
  await Promise.all(p.batch([list]));
  expect(p.binding.desktop!.canReport!()).toBe(false);
});

/** One refused step, with or without its host-only cause. */
const refusedTyping = async (cause?: "protected") => {
  const p = proposalFixture(async (_name, _args, call) => {
    if (cause) call.onCause?.(cause);
    return { kind: "refused", code: "ActionUnsupportedForEnvironment", reason: "Fixed advice" };
  });
  const [token] = p.batch([["desktop_type_text", { observation: "before", text: "hi" }]]);
  return { view: await inspectStep(await token), state: p.state };
};

test("a native refusal's cause reaches only the private trace", async () => {
  const profile = mkdtempSync(join(tmpdir(), "overseer-desktop-eval-"));
  cleanups.push(() => rmSync(profile, { recursive: true, force: true }));
  const trace = join(profile, "trace.jsonl");
  process.env.OVERSEER_DESKTOP_EVAL_TRACE = trace;
  const told = await refusedTyping("protected");
  expect(told).toEqual(await refusedTyping());
  expect(JSON.stringify(told)).not.toContain("protected");

  const rows = readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const blocked = rows.filter(({ status }) => status === "blocked");
  expect(blocked).toHaveLength(2);
  expect(blocked[0]).toMatchObject({
    kind: "capture",
    operation: "type_text",
    refusal: "ActionUnsupportedForEnvironment",
    cause: "protected",
  });
  expect(rows.filter((row) => "cause" in row)).toEqual([blocked[0]]);
});

test("never-dispatched inputs have correlated refusals but no repetition history", async () => {
  let sent = 0;
  const p = proposalFixture(async () => {
    sent++;
    return { kind: "action", action: "desktop_press_key", completed: true, effect: "unchanged" };
  });
  const key: [string, object] = ["desktop_press_key", { observation: "before", key: "Cmd+C" }];
  const replies = await Promise.all(p.batch(Array.from({ length: 6 }, () => key)));
  const views = await Promise.all(replies.map(inspectStep));
  expect(sent).toBe(1);
  expect(views.slice(1).map((view) => (view?.data as { code: string } | undefined)?.code)).toEqual([
    "StaleObservation",
    ...Array(4).fill("PriorStepIncomplete"),
  ]);
  expect(p.binding.desktop!.canReport!()).toBe(false);
  await Promise.all(p.batch([["desktop_press_key", { observation: "fresh", key: "Cmd+C" }]]));
  expect(sent).toBe(2);
});

test.each([true, false])(
  "the latest element page keeps the same private grant and provides no new image (read %s)",
  async (reading) => {
    let lookups = 0;
    const p = proposalFixture(async (name, args) => {
      if (name === "desktop_observe") {
        lookups++;
        p.state.latest = "held";
        return {
          kind: "observation",
          observation: {
            id: "held",
            window: draft,
            width: 10,
            height: 10,
            accessibility: "complete",
            omitted: 1,
            elements: [],
            png: new Uint8Array(pixels),
          },
        };
      }
      if (name !== "desktop_inspect_elements") throw Error("Unexpected input");
      if ("cursor" in (args as object))
        return { kind: "refused", code: "UnknownCursor", reason: "Unknown continuation." };
      return {
        kind: "elements",
        observationId: "held",
        elements: [],
        remaining: 0,
      };
    }, reading);
    const read = "desktop_inspect_elements";
    expect(p.binding.tools.some((tool) => tool.name === read)).toBe(true);
    await inspectStep(await p.batch([["desktop_observe", { app: "Notes" }]])[0]);
    const pages = await Promise.all(
      p.batch([
        [read, { observation: "held", cursor: "bad" }],
        [read, { observation: "held" }],
      ]),
    );
    const [bad, current] = await Promise.all(pages.map(inspectStep));
    expect(bad!.data).toMatchObject({ kind: "refused", code: "UnknownCursor" });
    expect(current).toMatchObject({
      current: true,
      data: { kind: "elements", observationId: "held" },
    });
    expect(p.binding.desktop!.canReport!("observed")).toBe(true);
    expect(p.binding.desktop!.canReport!("effect")).toBe(reading);
    if (reading)
      expect((await inspectStep(await p.batch([["desktop_observe", {}]])[0]))!.data).toMatchObject({
        code: "ReadLimit",
      });
    const page = await p.batch([[read, { observation: "held" }]])[0];
    p.state.latest = "replacement";
    expect((await inspectStep(page))?.current).toBe(false);
    expect(p.binding.desktop!.canReport!("observed")).toBe(false);
    expect(p.state.progress).toHaveLength(0);
    expect(lookups).toBe(1);
    p.run.finish();
  },
);

test("a bad inspection cursor never lets a later sibling send input", async () => {
  const calls: string[] = [];
  const p = proposalFixture(async (name) => {
    calls.push(name);
    return { kind: "refused", code: "UnknownCursor", reason: "Unknown continuation." };
  });
  const result = await Promise.all(
    p.batch([
      ["desktop_inspect_elements", { observation: "held", cursor: "bad" }],
      ["desktop_press_key", { observation: "held", key: "cmd+s" }],
    ]),
  );
  expect(calls).toEqual(["desktop_inspect_elements"]);
  expect((await inspectStep(result[1]))?.data).toMatchObject({
    kind: "refused",
    code: "PriorStepIncomplete",
  });
});

test.each([
  ["a whole plan", { verified: [1, 2] }, false],
  [
    "a stopped plan",
    {
      verified: [1],
      stopped: { step: 2, code: "SnapshotStale", reason: "Changed." },
      notPressed: [2],
    },
    true,
  ],
])(
  "%s decides whether a later sibling may act and what can be claimed",
  async (_, plan, stopped) => {
    const calls: string[] = [];
    const p = proposalFixture(async (name) => {
      calls.push(name);
      p.state.latest = "after";
      return {
        kind: "action",
        action: name as Action["action"],
        completed: true,
        effect: "changed",
        ...(name === "desktop_press_plan" && { plan }),
        observation: {
          id: "after",
          png: new Uint8Array([1]),
          elements: [],
          window: draft,
          width: 1,
          height: 1,
          omitted: 0,
          accessibility: "complete",
        },
      };
    });
    p.state.latest = "held";
    const steps = [
      { element: 1, expect: { title: "One" } },
      { element: 2, expect: { title: "Two" } },
    ];
    const result = await Promise.all(
      p.batch([
        ["desktop_press_plan", { observation: "held", steps }],
        ["desktop_launch_app", { bundle_id: "test.other" }],
      ]),
    );
    expect(calls).toEqual(["desktop_press_plan", ...(stopped ? [] : ["desktop_launch_app"])]);

    // Sent by itself, a plan that stopped halfway is no more finished.
    const host = p.binding.desktop!;
    p.state.latest = "held";
    await Promise.all(p.batch([["desktop_press_plan", { observation: "held", steps }]]));
    expect(host.canReport!("effect")).toBe(!stopped);
    expect(host.canFinish!()).toBe(!stopped);
    expect(host.canReport!("observed")).toBe(true);
    expect((await inspectStep(result[1]))?.data).toMatchObject(
      stopped ? { kind: "refused", code: "PriorStepIncomplete" } : { kind: "action" },
    );
  },
);

test("a page already in hand is invalid when the owner stops the task", async () => {
  const p = proposalFixture(async () => ({
    kind: "elements",
    observationId: "held",
    elements: [],
    remaining: 0,
  }));
  p.state.latest = "held";
  const page = await p.batch([["desktop_inspect_elements", { observation: "held" }]])[0];
  p.access.speech(owner, "start");
  p.access.speech(owner, "cancel");
  expect((await inspectStep(page))?.current).toBe(false);
});

test("one-shot read instructions do not invite grouping multiple looks", () => {
  const p = proposalFixture(async () => {
    throw new Error("not called");
  }, true);
  const text = p.binding.tools.find((tool) => tool.name === "desktop_observe")?.description;
  expect(text).toContain("Observe one window once");
  expect(text).not.toContain("Group independent tools");
});

test("preflighted siblings cannot spend the same token twice or grant a second private view", async () => {
  for (const readOnly of [false, true]) {
    const names: string[] = [];
    const p = proposalFixture(async (name) => {
      names.push(name);
      p.state.latest = "new";
      return {
        kind: readOnly ? "observation" : "action",
        action: "desktop_click",
        completed: true,
        effect: "changed",
        observation: { id: "new", window: {}, elements: [], png: new Uint8Array([21]) },
      } as unknown as Action;
    }, readOnly);
    const step: [string, object] = readOnly
      ? ["desktop_observe", { app: "Notes" }]
      : ["desktop_click", { observation: "old", x: 1, y: 2 }];
    const results = await Promise.all(p.batch([step, step]));
    const outcomes = await Promise.all(results.map(inspectStep));
    expect(names).toEqual([step[0]]);
    expect(outcomes[1]?.data).toMatchObject({
      kind: "refused",
      code: readOnly ? "ReadLimit" : "StaleObservation",
    });
    // The one look that was allowed still answers a question.
    expect(p.binding.desktop!.canReport!()).toBe(readOnly);
  }
});

/** The real binding and speech hold, with one synthetic action result. */
function acting(
  outcome: Pick<Action, "effect"> & Partial<Action>,
  action: Action["action"] = "desktop_click",
) {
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
  const kept: string[] = [];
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
          ...outcome,
          observation:
            "observation" in outcome && !outcome.observation
              ? undefined
              : {
                  id: "view",
                  elements: [],
                  ...outcome.observation,
                  png: new Uint8Array([1, 2, 3]),
                },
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
      progress(text, silent) {
        if (!silent) said.push(text);
        else if (text) kept.push(text);
      },
    },
  );
  const call = new AbortController();
  const act = (args = {}) =>
    binding.invoke(action, args, { signal: call.signal, toolCallId: "step" });
  const send = () => Promise.resolve(binding.desktop!.beforeSend());
  const next = (result: typeof outcome) => {
    outcome = result;
  };
  return { access, run, state, said, kept, hooks, binding, call, act, send, next };
}

const proof = (kind: SkyDesktopProof["kind"], observed = "private-screen-text") => ({
  kind,
  observed,
});
const dialog = { id: "view", elements: [{ id: 0, role: "dialog", label: "private-label" }] };
type Outcome = Pick<Action, "effect"> & Partial<Action>;

test.each<[string, Outcome, string]>([
  ["app", { effect: "verified", proof: proof("app_window") }, "The app has a window open."],
  [
    "unconfirmed input",
    { effect: "unknown", completed: false, code: "private-code", note: "private-note" },
    "One input could not be confirmed.",
  ],
])("a readback that proves a milestone reports it once: %s", async (_name, outcome, expected) => {
  const { act, send, said } = acting(outcome);
  for (let step = 0; step < 8; step++) {
    await act({ x: step });
    expect(await send()).toBe(true);
  }
  expect(said).toEqual([expected]);
});

test.each<[string, Outcome, string]>([
  ["text", { effect: "verified", proof: proof("text") }, "Text that was typed is in its field."],
  [
    "value",
    { effect: "verified", proof: proof("value") },
    "A control now has the value it was set to.",
  ],
  ["toggle", { effect: "verified", proof: proof("state", "toggle_on") }, "An option was switched."],
  ["selection", { effect: "verified", proof: proof("state", "selected") }, "An item is selected."],
  ["closed window", { effect: "changed", proof: proof("window_closed") }, "A window closed."],
  ["dialog", { effect: "changed", observation: dialog as never }, "A dialog is open."],
])(
  "how the work gets done is kept for a question, never announced: %s",
  async (_name, outcome, fact) => {
    const { act, send, said, kept } = acting(outcome);
    for (let step = 0; step < 8; step++) {
      await act({ x: step });
      await send();
    }
    expect(said).toEqual([]);
    expect(kept).toEqual([fact]);
  },
);

test.each<[string, Outcome]>([
  ["a change alone", { effect: "changed" }],
  ["no visible change", { effect: "unchanged" }],
  ["an unread effect", { effect: "unknown", observation: undefined }],
  ["a claim without proof", { effect: "verified" }],
  ["proof that does not hold", { effect: "changed", proof: proof("text") }],
  ["window focus", { effect: "verified", proof: proof("window_focused") }],
  ["control focus", { effect: "verified", proof: proof("state", "focused") }],
  ["an unfamiliar state", { effect: "verified", proof: proof("state", "private-state") }],
  [
    "screen text that names a dialog",
    {
      effect: "changed",
      observation: { id: "view", elements: [{ id: 0, role: "text", label: "dialog" }] } as never,
    },
  ],
])("a noisy window says nothing for %s", async (_name, outcome) => {
  const { act, send, said } = acting(outcome);
  for (let step = 0; step < 12; step++) {
    await act({ x: step });
    await send();
  }
  expect(said).toEqual([]);
});

test("a task announces a fact once and keeps the latest one for a question", async () => {
  const work = acting({ effect: "changed" });
  const steps: Outcome[] = [
    { effect: "verified", proof: proof("app_window") },
    { effect: "changed" },
    { effect: "verified", proof: proof("text") },
    { effect: "verified", proof: proof("app_window") },
    { effect: "changed", observation: dialog as never },
    { effect: "verified", proof: proof("text") },
    { effect: "changed", proof: proof("window_closed") },
  ];
  for (const [x, outcome] of steps.entries()) {
    work.next(outcome);
    await work.act({ x });
    await work.send();
  }
  expect(work.said).toEqual(["The app has a window open."]);
  expect(work.kept).toEqual([
    "Text that was typed is in its field.",
    "The app has a window open.",
    "A dialog is open.",
    "Text that was typed is in its field.",
    "A window closed.",
  ]);
});

test("Live status follows the latest readback and never volunteers a dialog", async () => {
  const sent: { type: string; content: string }[] = [];
  const socket = {
    readyState: 1,
    onopen: null as (() => void) | null,
    onmessage: null as ((event: { data: string }) => void) | null,
    send(raw: string) {
      sent.push(JSON.parse(raw));
    },
    close() {},
  };
  let action: VisualQuestion | undefined;
  let intent: TurnIntent = "desktop";
  const gateway = new OpenAiLiveGateway({
    apiKey: "dummy",
    fetch: async () =>
      Response.json({ session: { id: "live_test" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    timing: { userTurnGapMs: 8, missedDelegationMs: 8 },
    desktopMode: () => "on",
    snapshotConnectionEpoch: () => owner.connectionEpoch,
    onDesktopRequest(request) {
      action = request;
    },
    onDesktopSpeech({ phase }) {
      if (action) p.access.speech(owner, phase);
    },
    onFunctionCall() {
      throw new Error("Unexpected ordinary work");
    },
    classify: async () => intent,
  });
  cleanups.push(() => gateway.closeAll());
  await gateway.createCall({
    voiceSessionId: owner.sessionId,
    sdp: "v=0\r\n",
    callDevice: { kind: "desktop" },
    persona: { effectiveLiveInstructions: "Test", voice: "marin" },
  });
  const speak = (delta: string) =>
    socket.onmessage?.({ data: JSON.stringify({ type: "session.input_transcript.delta", delta }) });
  speak("Open the export settings");
  await until(() => action, "the request");
  action!.onDesktopStep!("action");
  intent = "status";
  let elements = dialog.elements;
  let index = 0;
  let askDuringRead = false;
  const p = proposalFixture(async (name) => {
    const id = String(++index);
    p.state.latest = id;
    if (askDuringRead) speak("How is that going?");
    const observation = {
      id,
      elements,
      omitted: 0,
      accessibility: "complete",
      png: new Uint8Array([index]),
      window: { window_id: 1, pid: 7 },
    } as never;
    return name === "desktop_observe"
      ? { kind: "observation", observation }
      : {
          kind: "action",
          action: "desktop_click",
          completed: true,
          effect: "changed",
          observation,
        };
  });
  p.state.deliver = (summary, silent) =>
    gateway.deliverVisualAnswer({ ...action!, summary, partial: true, silent });
  const spoken = () => sent.filter(({ type }) => type === "session.commentary.append");
  const step = async (name: string, visible: boolean, held = false, find?: string) => {
    askDuringRead = held;
    const before = spoken().length;
    elements = visible ? dialog.elements : [];
    const [frame] = await Promise.all(p.batch([[name, { x: index, find }]]));
    await inspectStep(frame);
    expect(await p.binding.desktop!.beforeSend()).toBe(true);
    const count = held ? before : spoken().length;
    if (!held) speak("Any progress?");
    await until(() => spoken().length > count, "a status");
    await Bun.sleep(30);
    expect(spoken()).toHaveLength(count + 1);
    const status = spoken().at(-1)!.content;
    expect(status).toContain(visible ? "A dialog is open." : "Nothing is verified yet");
    if (!visible) expect(status).not.toContain("A dialog is open.");
  };
  await step("desktop_click", true);
  await step("desktop_click", false);
  await step("desktop_click", true);
  await step("desktop_observe", true);
  // Filtering can hide a dialog. Retire the claim without announcing a fresh opening.
  await step("desktop_observe", false, false, "button");
  await step("desktop_click", true);
  await step("desktop_observe", false, true);
  await step("desktop_click", true);
  await step("desktop_observe", false);
  await step("desktop_observe", true);
  expect(p.state.progress).toEqual([]);
  expect(JSON.stringify(sent)).not.toContain("private-label");
});

const excalidraw: SkyDesktop["invoke"] = async (name) => {
  if (name === "desktop_list_windows") return { kind: "windows", windows: [], omitted: 0 };
  if (name === "desktop_press_key") return { kind: "cancelled" } as never;
  return {
    kind: "observation",
    observation: {
      id: "seen",
      elements: [],
      png: new Uint8Array([1]),
      window: { pid: 7, window_id: 1, app: "Excalidraw", title: "private-title" },
    } as never,
  };
};

test("a step reports only the app it was seen working in, and a read-only look reports none", async () => {
  const p = proposalFixture(excalidraw);
  p.state.latest = "seen";
  await Promise.all(p.batch([["desktop_list_windows", {}]]));
  expect(p.state.places).toEqual([]);
  await Promise.all(p.batch([["desktop_observe", {}]]));
  expect(p.state.places).toEqual([{ app: "Excalidraw" }]);
  await expect(Promise.all(p.batch([["desktop_press_key", { key: "s" }]]))).rejects.toThrow();
  expect(p.state.places).toHaveLength(1);

  const look = proposalFixture(excalidraw, true);
  look.state.latest = "seen";
  await Promise.all(look.batch([["desktop_observe", {}]]));
  expect(look.state.places).toEqual([]);
});

test("a sibling observation cannot lend its freshness to an older pending status", async () => {
  const next = Promise.withResolvers<void>();
  const p = proposalFixture(async (_name, args) => {
    const id = (args as { app: string }).app;
    if (id === "second") await next.promise;
    p.state.latest = id;
    return {
      kind: "observation",
      observation: {
        id,
        elements: id === "first" ? dialog.elements : [],
        png: new Uint8Array([1]),
      } as never,
    };
  });
  const updates: string[] = [];
  p.state.deliver = (text) => {
    updates.push(text);
    return true;
  };
  const [first, second] = p.batch([
    ["desktop_observe", { app: "first" }],
    ["desktop_observe", { app: "second" }],
  ]);
  await inspectStep(await first);
  next.resolve();
  await inspectStep(await second);
  expect(await p.binding.desktop!.beforeSend()).toBe(true);
  expect(updates).toEqual([]);
});

test("a failed announcement can be retried on fresh proof without narrating each window", async () => {
  let count = 0;
  const p = proposalFixture(async () => {
    p.state.latest = String(++count);
    return {
      kind: "action",
      action: "desktop_launch_app",
      completed: true,
      effect: "verified",
      proof: proof("app_window"),
      observation: {
        id: p.state.latest,
        window: { window_id: count },
        elements: [],
        png: new Uint8Array([count]),
      } as never,
    };
  });
  p.state.deliver = () => count !== 1;
  for (let i = 0; i < 6; i++) {
    await Promise.all(p.batch([["desktop_launch_app", { app: String(i) }]]));
    await p.binding.desktop!.beforeSend();
  }
  expect(p.state.progress).toEqual(["The app has a window open."]);
});

test("a second refused gesture on the same window suggests checking for an obstruction without announcing one", async () => {
  const p = proposalFixture(async () => ({
    kind: "refused",
    code: "ActionRequiresPhysicalInput",
    reason: "That input was refused.",
    repeatedGesture: true,
  }));
  const [token] = await Promise.all(
    p.batch([
      [
        "desktop_drag",
        { observation: "private-observation", from_x: 23, from_y: 5, to_x: 77, to_y: 2 },
      ],
    ]),
  );
  const result = await inspectStep(token);
  expect(result?.data).toMatchObject({
    kind: "refused",
    repetition: expect.stringContaining("obstruction"),
  });
  expect(JSON.stringify(result?.data)).not.toContain("private-observation");
  expect(await p.binding.desktop!.beforeSend()).toBe(true);
  expect(p.state.progress).toEqual([]);
  expect(p.state.stopped).toEqual([]);
});

test("one refused operation does not imply the window is blocked", async () => {
  const work = acting({ effect: "changed" });
  for (const code of [
    "StaleObservation",
    "WindowNotFound",
    "private-code",
    "ActionRequiresPhysicalInput",
    "ActionRequiresPhysicalInput",
  ]) {
    work.next({ kind: "refused", code, reason: "private-reason", observation: undefined } as never);
    await work.act({ x: code });
    await work.send();
  }
  expect(work.said).toEqual([]);
  work.next({ effect: "verified", proof: proof("app_window") });
  await work.act({ x: 1 });
  await work.send();
  expect(work.said).toEqual(["The app has a window open."]);
});

test("returning to the same screen is reported as a detour, once", async () => {
  const work = acting({
    effect: "changed",
    observation: { id: "view", window: { window_id: 7 }, elements: [] } as never,
  });
  for (let step = 0; step < 4; step++) {
    await work.act({ x: step % 2 });
    await work.send();
    expect(work.said).toHaveLength(step < 3 ? 0 : 1);
  }
  await work.act({ x: 0 });
  await work.send();
  expect(work.said).toEqual(["The same steps led back to the same screen."]);
});

test("a milestone lost before delivery can still be reported when it is proven again", async () => {
  const work = acting({ effect: "verified", proof: proof("app_window") });
  await work.act({ x: 1 });
  work.state.latest = false;
  await work.send();
  expect(work.said).toEqual([]);
  work.state.latest = true;
  await work.send();
  expect(work.said).toEqual([]);
  await work.act({ x: 2 });
  await work.send();
  expect(work.said).toEqual(["The app has a window open."]);
});

const opened = { effect: "verified", proof: proof("app_window") } as const;

test("the Brain delivers held progress once, after speech resumes", async () => {
  const { access, hooks, binding, said } = acting(
    { ...opened, observation: undefined },
    "desktop_launch_app",
  );
  let held: string[] | undefined;
  hooks.invoked = () => {
    access.speech(owner, "start");
    setTimeout(() => {
      held = [...said];
      access.speech(owner, "resume");
    }, 100);
  };
  await setup("desktop_launch_app", { bundle_id: "com.example.App" }, binding);
  expect(held).toEqual([]);
  expect(said).toEqual(["The app has a window open."]);
});

test.each<[string, boolean, (held: ReturnType<typeof acting>) => void]>([
  ["the run is replaced", false, ({ access }) => access.speech(owner, "replace")],
  ["Computer Use is turned off", false, ({ access }) => access.set(owner, false)],
  ["the call loses authority", false, ({ state }) => (state.authorized = false)],
  ["the request is aborted", true, ({ call }) => call.abort()],
  ["a newer capture replaces the view", true, ({ state }) => (state.latest = false)],
])("held progress is dropped when %s", async (_name, sends, lose) => {
  const held = acting(opened, "desktop_launch_app");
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

/** Each native call produces a fresh handle, even when it leaves an identical screen. */
function repeatDesktop() {
  const view = { pid: 1, window_id: 7 };
  let frame = 11;
  let calls = 0;
  let stops = 0;
  const abort = new AbortController();
  const binding = bindDesktop(
    {
      tools: skyDesktopTools,
      async invoke(name) {
        calls++;
        return {
          kind: "action",
          action: name,
          completed: true,
          effect: "changed",
          observation: {
            id: "after-" + calls,
            window: view,
            elements: [],
            png: new Uint8Array([frame, 2, 3]),
          },
        } as unknown as Action;
      },
      isLatest: () => true,
      dispose() {},
    },
    {
      id: "loop-test",
      mode: "on",
      signal: abort.signal,
      current: () => true,
      dispatchable: () => true,
      speechEpoch: () => 0,
      ready: async () => true,
      preview: () => undefined,
      finish() {},
      cancel() {},
    },
    {
      readOnly: false,
      admitted: Promise.resolve(true),
      current: () => true,
      progress() {},
      stopped() {
        stops++;
      },
    },
  );
  const step = async (pixel: number, key = false) => {
    const observation = "before-" + calls;
    const args = key ? { observation, key: "Cmd+Up" } : { observation, x: pixel, y: 20 };
    const token = await binding.invoke(key ? "desktop_press_key" : "desktop_click", args, {
      toolCallId: "step-" + calls,
      signal: abort.signal,
    });
    return consumeComputerObservation(token, async ({ data }) => data, "desktop");
  };
  return {
    step,
    view,
    change: () => {
      frame++;
    },
    calls: () => calls,
    stops: () => stops,
    binding,
  };
}

test("a repeating input sequence gets a warning, then stops before the fourth identical pass", async () => {
  const { step, calls, stops, binding } = repeatDesktop();
  const cycle = async () => {
    await step(190);
    await step(211);
    await step(75);
    return step(0, true);
  };
  expect(await cycle()).not.toHaveProperty("repetition");
  expect(await cycle()).toHaveProperty("repetition");
  expect(stops()).toBe(0);
  await cycle();
  await expect(step(190)).rejects.toThrow("repeated");
  expect(calls()).toBe(12);
  expect(stops()).toBe(1);
  expect(binding.desktop!.canReport!()).toBe(false);
});

const stepData = async (step: Promise<unknown>) => (await inspectStep(await step))?.data;
/** Lists the menu and presses a command. The window looks the same after every press. */
function quietMenu() {
  let views = 0;
  const pressed: number[] = [];
  const fixture = proposalFixture(async (name, args) => {
    if (name === "desktop_list_menu_commands")
      return {
        kind: "menu",
        observationId: fixture.state.latest!,
        window: { pid: 1, window_id: 1 },
        commands: [{ id: 3, command: "File > Export" }],
        remaining: 0,
      };
    const id = (fixture.state.latest = "o" + ++views);
    if (name === "desktop_observe")
      return {
        kind: "observation",
        observation: {
          id,
          width: 1,
          height: 1,
          window: draft,
          elements: [],
          png: Uint8Array.of(1),
        },
        menuCommands: [{ id: 3, command: "File > Revert" }],
      } as unknown as SkyDesktopResult;
    pressed.push((args as { command: number }).command);
    return {
      kind: "action",
      action: name,
      completed: true,
      effect: "unchanged",
      observation: { id, width: 1, height: 1, window: draft, elements: [], png: Uint8Array.of(1) },
    } as unknown as SkyDesktopResult;
  });
  fixture.state.latest = "o0";
  const list = (): [string, object] => [
    "desktop_list_menu_commands",
    { observation: fixture.state.latest },
  ];
  const press = (): [string, object] => [
    "desktop_press_menu_command",
    { observation: fixture.state.latest, command: 3 },
  ];
  return { ...fixture, list, press, pressed };
}

test("a menu command that changes nothing is stopped like a repeated shortcut", async () => {
  const { batch, list, press, pressed, state } = quietMenu();
  const cycle = async () => {
    await stepData(batch([list()])[0]!);
    return stepData(batch([press()])[0]!);
  };
  expect(await cycle()).not.toHaveProperty("repetition");
  expect(await cycle()).toHaveProperty("repetition");
  await cycle();
  await expect(cycle()).rejects.toThrow("repeated");
  expect(pressed).toEqual([3, 3, 3]);
  expect(state.stopped).toHaveLength(1);
});

test("a command cannot be chosen from a list that was asked for in the same turn", async () => {
  const { batch, list, press, pressed } = quietMenu();
  const [listed, guessed] = batch([list(), press()]);
  expect(await stepData(listed!)).toMatchObject({ kind: "menu" });
  expect(await stepData(guessed!)).toMatchObject({ kind: "refused", code: "UnknownCommand" });
  expect(pressed).toEqual([]);
  expect(await stepData(batch([press()])[0]!)).toMatchObject({ kind: "action" });
});

test("nor from one that comes with a look in the same turn, even under a guessed id", async () => {
  const { batch, press, pressed } = quietMenu();
  const guess = { observation: "o1", command: 3 };
  const [, guessed] = batch([
    ["desktop_observe", {}],
    ["desktop_press_menu_command", guess],
  ]);
  expect(await stepData(guessed!)).toMatchObject({ kind: "refused", code: "UnknownCommand" });
  expect(pressed).toEqual([]);
  expect(await stepData(batch([press()])[0]!)).toMatchObject({ kind: "action" });
});

test("the same three-step menu route with changing pixels suggests replanning without blocking input", async () => {
  const { step, change, calls, stops } = repeatDesktop();
  const menu = async () => {
    change();
    await step(190);
    await step(211);
    return step(0, true);
  };
  expect(await menu()).not.toHaveProperty("repeatedRoute");
  expect(await menu()).toHaveProperty("repeatedRoute", true);
  await menu();
  await menu();
  expect(calls()).toBe(12);
  expect(stops()).toBe(0);
});

test("a changed screen, different input or new target can still advance", async () => {
  const { step, change, view, calls, stops } = repeatDesktop();
  for (let i = 0; i < 6; i++) {
    expect(await step(1)).not.toHaveProperty("repeatedRoute");
    change();
  }
  for (let i = 1; i <= 6; i++) await step(i);
  for (let i = 0; i < 6; i++) {
    view.window_id++;
    await step(50);
  }
  expect(calls()).toBe(18);
  expect(stops()).toBe(0);
});

test("an alternative after a repeated route stays available", async () => {
  const { step, calls, stops } = repeatDesktop();
  await step(1);
  await step(1);
  await step(1);
  await step(2);
  expect(calls()).toBe(4);
  expect(stops()).toBe(0);
});

test("returning to the same selection signals a replan despite pixel changes and extra copies", async () => {
  let title = "",
    selected = "",
    i = 0;
  const p = proposalFixture(async (name) => {
    p.state.latest = String(++i);
    return {
      kind: "action",
      action: name,
      completed: true,
      effect: "changed",
      observation: {
        id: String(i),
        window: {
          pid: 12,
          window_id: 43,
          bundle_id: "com.apple.finder",
          app: "Finder",
          title,
          hidden: false,
          focused: true,
        },
        elements: [
          { id: i, role: "row", states: ["selected"], label: selected, box: [20, i, 40, 20] },
          { id: i + 500, role: "text", label: "volatile-" + i },
        ],
        png: new Uint8Array([33, i]),
        width: 500,
        height: 300,
        omitted: 0,
        accessibility: "complete",
      },
    } as Action;
  });
  const act = async (folder: string, target: string, key?: string) => {
    title = folder;
    selected = target;
    const [frame] = await Promise.all(
      p.batch([
        key
          ? ["desktop_press_key", { observation: "n" + i, key }]
          : ["desktop_click", { observation: "n" + i, element: i }],
      ]),
    );
    const view = await inspectStep(frame);
    await p.binding.desktop!.beforeSend();
    return view?.data;
  };
  const home = "Summer",
    child = "Planning",
    file = "Run sheet";
  await act(home, child);
  await act(child, file);
  await act(child, file, "Cmd+C");
  await act(home, child, "Command+Up");
  await act(child, file);
  await act(child, file, "Cmd+C");
  await act(child, file, "cmd+c");
  await act(home, child, "Cmd+Up");
  const again = await act(child, file);
  expect(again).toHaveProperty("repetition");
  expect(JSON.stringify((again as { repetition: string }).repetition)).not.toContain(file);
  // Matching titles and selections say nothing about the rest of the screen.
  expect(p.state.progress).toEqual([]);
  expect(p.state.progress.join(" ")).not.toContain(file);
  expect(await act(home, "Reports")).not.toHaveProperty("repetition");
  expect(await act("Reports", file)).not.toHaveProperty("repetition");
  expect(p.state.stopped).toEqual([]);
});

test("returning between editors with different contents cannot create a spoken progress fact", async () => {
  let step = 0;
  const p = proposalFixture(async (name) => {
    const n = ++step;
    p.state.latest = String(n);
    return {
      kind: "action",
      action: name,
      completed: true,
      effect: "changed",
      observation: {
        id: String(n),
        window: {
          pid: 12,
          window_id: (n % 2) + 1,
          bundle_id: "com.example.editor",
          app: "Editor",
          title: n % 2 ? "Title A" : "Title B",
          hidden: false,
          focused: true,
        },
        elements: [],
        png: new Uint8Array([33, n]),
        width: 500,
        height: 300,
        omitted: 0,
        accessibility: "complete",
      },
    } as Action;
  });
  for (const [i, text] of ["", "one", "", "two", ""].entries()) {
    const [frame] = await Promise.all(
      p.batch([
        text
          ? ["desktop_type_text", { observation: "n" + i, text }]
          : ["desktop_activate_window", { window_id: 1 }],
      ]),
    );
    const result = await inspectStep(frame);
    if (i === 4) expect(result?.data).toHaveProperty("repetition");
    await p.binding.desktop!.beforeSend();
  }
  expect(p.state.progress).toEqual([]);
});

test("a new selection in each window and an identical looking view in another window are progress", async () => {
  let visits = 0;
  const p = proposalFixture(async (name) => {
    const n = visits++;
    p.state.latest = String(n);
    return {
      kind: "action",
      action: name,
      completed: true,
      effect: "changed",
      observation: {
        id: String(n),
        window: {
          pid: 12,
          window_id: n < 12 ? 40 : n,
          bundle_id: "com.example.editor",
          app: "Editor",
          title: n % 2 ? "Folder A" : "Folder B",
          hidden: false,
          focused: true,
        },
        elements: [
          {
            id: 2,
            role: "row",
            states: ["selected"],
            label: n < 12 ? "Project " + Math.floor(n / 2) : "Same",
            box: [20, 15, 40, 20],
          },
        ],
        png: new Uint8Array([33, n]),
        width: 500,
        height: 300,
        omitted: 0,
        accessibility: "complete",
      },
    } as Action;
  });
  for (let i = 0; i < 20; i++) {
    const [frame] = await Promise.all(
      p.batch([["desktop_click", { observation: "n" + i, element: 2 }]]),
    );
    expect((await inspectStep(frame))?.data).not.toHaveProperty("repetition");
  }
  expect(p.state.stopped).toEqual([]);
});

const other = { ...draft, pid: 2, window_id: 9, app: "Mail", bundle_id: "test.mail" };
const behind = { ...draft, focused: false };
const pixels = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

type Scene = [name: string, args: object, result: object];
const frame = (window = draft) => ({ window });
const look = (window = draft): Scene => [
  "desktop_observe",
  { app: window.app },
  { kind: "observation", observation: frame(window) },
];
const listing = (windows: object[], app?: string, omitted = 0): Scene => [
  "desktop_list_windows",
  { app },
  { kind: "windows", windows, omitted },
];
/** "last" stands for the handle of the newest view, as the model would copy it. */
const press = (key: string, result: object): Scene => [
  "desktop_press_key",
  { observation: "last", key },
  { kind: "action", action: "desktop_press_key", completed: true, ...result },
];
const closing = press("cmd+w", { effect: "changed", windows: [], proof: proof("window_closed") });
const copying = press("cmd+c", { effect: "unchanged", observation: frame() });
const unsure = press("cmd+w", { completed: false, effect: "unknown" });
const activating: Scene = [
  "desktop_activate_window",
  { pid: 1, window_id: 7 },
  {
    kind: "action",
    action: "desktop_activate_window",
    completed: true,
    effect: "verified",
    proof: proof("window_focused"),
    observation: frame(),
  },
];
const refuse = (name: string, args: object, code: string, more = {}): Scene => [
  name,
  args,
  { kind: "refused", code, reason: "private-reason", ...more },
];
const disabled = refuse("desktop_launch_app", { bundle_id: "test.app" }, "MacosAppLaunchDisabled");
const noPermission = refuse(
  "desktop_press_key",
  { observation: "last", key: "cmd+w" },
  "PermissionRequired",
);

/** The real binding over scripted native results. Each view gets a new handle, as the service does. */
function evidence(readOnly = false) {
  let next: object = {};
  let views = 0;
  const p = proposalFixture(async (name) => {
    const result = structuredClone(next) as { observation?: object };
    if (result.observation) {
      p.state.latest = "view-" + ++views;
      Object.assign(result.observation, {
        id: p.state.latest,
        width: 10,
        height: 10,
        elements: [],
        omitted: 0,
        accessibility: "complete",
        png: new Uint8Array(pixels),
      });
    } else if (name !== "desktop_list_windows" && (next as Action).kind === "action")
      p.state.latest = undefined;
    return result as SkyDesktopResult;
  }, readOnly);
  async function play(scenes: Scene[]) {
    const reports: boolean[] = [];
    for (const [name, args, result] of scenes) {
      next = result;
      const handle = "observation" in args && { observation: "view-" + views };
      await Promise.all(p.batch([[name, { ...args, ...handle }]]));
      reports.push(p.binding.desktop!.canReport!());
    }
    return reports;
  }
  return { ...p, play, queue: (result: object) => (next = result) };
}

/** Unsupported keyboard input, interleaved with the fresh searches seen in a signed trial. */
function refusedEditor() {
  let views = 0;
  let attempts = 0;
  let target = draft;
  let field = { id: 11, role: "text", states: ["focused", "password"] };
  let reply = "ActionUnsupportedForEnvironment";
  const p = proposalFixture(async (name) => {
    if (name === "desktop_list_windows") return { kind: "windows", windows: [target], omitted: 0 };
    if (name === "desktop_observe") {
      p.state.latest = "view-" + ++views;
      return {
        kind: "observation",
        observation: {
          id: p.state.latest,
          window: target,
          width: 640,
          height: 480,
          // A blinking insertion point changes the pixels on nearly every frame.
          png: new Uint8Array([views]),
          elements: [field],
          omitted: 0,
          accessibility: "complete",
        },
      };
    }
    attempts++;
    return { kind: "refused", code: reply, reason: "Synthetic refusal" };
  });
  const typing = () => ({
    name: "desktop_type_text",
    arguments: { observation: p.state.latest!, text: "private input" },
  });
  const observe = async () => {
    await Promise.all(p.batch([["desktop_observe", { app: target.app }]]));
  };
  const submit = async () => {
    const { name, arguments: args } = typing();
    await Promise.all(p.batch([[name, args]]));
  };
  const recheck = async () => {
    await observe();
    await submit();
    await Promise.all(p.batch([["desktop_list_windows", { app: "Editor" }]]));
    await observe();
    expect(p.binding.desktop!.finishOnRepeat!([typing()])).toBe(false);
    await submit();
    await Promise.all(p.batch([["desktop_list_windows", {}]]));
    await observe();
  };
  return {
    ...p,
    host: p.binding.desktop!,
    attempts: () => attempts,
    typing,
    observe,
    submit,
    recheck,
    field: (states: string[]) => {
      field = { ...field, states };
    },
    window: () => {
      target = other;
    },
    reason: (code: string) => {
      reply = code;
    },
  };
}

test("a confirmed unsupported editor does not get another identical input after renewed handles and a caret blink", async () => {
  const p = refusedEditor();
  await p.recheck();
  const next = p.typing();
  expect(p.state.blocked).toContain("input");
  expect(
    p.host.finishOnRepeat!([{ ...next, arguments: { ...next.arguments, text: "other" } }]),
  ).toBe(false);
  expect(
    p.host.finishOnRepeat!([{ ...next, arguments: { ...next.arguments, observation: "stale" } }]),
  ).toBe(false);
  expect(p.host.finishOnRepeat!([next])).toBe(true);
  expect(p.host.canReport!("observed")).toBe(true);
  expect(p.host.canReport!("effect")).toBe(false);
  expect(p.state.stopped).toHaveLength(1);
  expect(p.state.stopped[0]).not.toContain("private");
  await expect(p.submit()).rejects.toThrow("live grant");
  expect(p.attempts()).toBe(2);
});

test("a refused editor repeat does not withhold independent reads or dispatch a skipped input", async () => {
  const p = refusedEditor();
  await p.recheck();
  const next = p.typing();
  const read = { name: "desktop_list_windows", arguments: { app: "Other" } };
  expect(p.host.finishOnRepeat!([read, next])).toBe(false);
  expect(p.host.finishOnRepeat!([next, read])).toBe(false);
  const [fresh, skip] = await Promise.all(
    p.batch([
      [read.name, read.arguments],
      [next.name, next.arguments],
    ]),
  );
  expect((await inspectStep(fresh))?.data).toMatchObject({ kind: "windows" });
  expect((await inspectStep(skip))?.data).toMatchObject({
    kind: "refused",
    code: "PriorStepIncomplete",
  });
  expect(p.attempts()).toBe(2);
  expect(p.state.stopped).toEqual([]);
});

test.each([
  "changed window",
  "changed field",
  "different focus",
  "transient refusal",
  "ordinary pixel change",
])("%s preserves the next editor attempt", async (change) => {
  const p = refusedEditor();
  if (change === "transient refusal") p.reason("SnapshotStale");
  if (change === "ordinary pixel change") p.field(["focused"]);
  await p.recheck();
  if (change === "changed window") p.window();
  if (change === "changed field") p.field(["focused", "enabled"]);
  if (change === "different focus") p.field(["password"]);
  await p.observe();
  expect(p.host.finishOnRepeat!([p.typing()])).toBe(false);
  await p.submit();
  expect(p.attempts()).toBe(3);
});

/** Physical refusals on an unchanged save sheet, interleaved with lookups and failed focus. */
function refusedPhysical(
  initial: { name: "desktop_click" | "desktop_press_key"; args: object; cause?: SkyCause } = {
    name: "desktop_click",
    args: { element: 118 },
    cause: "front",
  },
) {
  let views = 0;
  let attempts = 0;
  let target = behind;
  let width = 640;
  let height = 480;
  let frameBytes = new Uint8Array([9, 8, 7]);
  let control = { id: 118, role: "button", label: "Save", states: ["enabled"] };
  let cause: SkyCause | undefined = initial.cause;
  let nextAction: SkyDesktopResult | undefined;
  const p = proposalFixture(async (name, args, call) => {
    const view = () => {
      p.state.latest = "sheet-" + ++views;
      return {
        id: p.state.latest,
        window: target,
        width,
        height,
        png: new Uint8Array(frameBytes),
        elements: [control],
        omitted: 0,
        accessibility: "complete" as const,
      };
    };
    if (name === "desktop_list_windows") return { kind: "windows", windows: [target], omitted: 0 };
    if (name === "desktop_observe") {
      if ((args as { app?: string }).app === "Missing")
        return { kind: "refused", code: "WindowNotFound", reason: "No open window matches." };
      return { kind: "observation", observation: view() };
    }
    if (nextAction) {
      const reply = nextAction;
      nextAction = undefined;
      if (reply.kind === "action" && "observation" in reply && reply.observation)
        return { ...reply, observation: view() };
      return reply;
    }
    attempts++;
    if (cause) call.onCause?.(cause);
    return {
      kind: "refused",
      code: "ActionRequiresPhysicalInput",
      reason: "The Mac refused that input.",
    };
  });
  const callFor = (override?: object, name = initial.name) => ({
    name,
    arguments: { observation: p.state.latest!, ...(override ?? initial.args) },
  });
  const observe = async (args: object = { pid: target.pid, window_id: target.window_id }) => {
    const [token] = await Promise.all(p.batch([["desktop_observe", args]]));
    return (await inspectStep(token))?.data;
  };
  const submit = async (override?: object, name = initial.name) => {
    const step = callFor(override, name);
    const [token] = await Promise.all(p.batch([[step.name, step.arguments]]));
    return (await inspectStep(token))?.data;
  };
  const recheck = async (options?: {
    secondArgs?: object;
    secondCause?: SkyCause;
    failedActivate?: boolean;
  }) => {
    await observe();
    const first = await submit();
    await Promise.all(p.batch([["desktop_list_windows", { app: "Excalidraw" }]]));
    await observe({ app: "Missing" });
    if (options?.failedActivate) {
      nextAction = {
        kind: "action",
        action: "desktop_activate_window",
        completed: true,
        effect: "unknown",
        observation: {} as never,
      };
      await Promise.all(
        p.batch([["desktop_activate_window", { pid: target.pid, window_id: target.window_id }]]),
      );
    } else {
      await observe();
    }
    expect(p.binding.desktop!.finishOnRepeat!([callFor(options?.secondArgs)])).toBe(false);
    if (options && "secondCause" in options) cause = options.secondCause;
    const second = await submit(options?.secondArgs);
    await Promise.all(p.batch([["desktop_list_windows", {}]]));
    await observe();
    return { first, second };
  };
  return {
    ...p,
    host: p.binding.desktop!,
    attempts: () => attempts,
    callFor,
    observe,
    submit,
    recheck,
    setWindow: (next: typeof target) => {
      target = next;
    },
    setViewport: (w: number, h: number) => {
      width = w;
      height = h;
    },
    setPixels: (bytes: number[]) => {
      frameBytes = new Uint8Array(bytes);
    },
    setControl: (next: Partial<typeof control>) => {
      control = { ...control, ...next };
    },
    setCause: (next: SkyCause | undefined) => {
      cause = next;
    },
    queueAction: (reply: SkyDesktopResult) => {
      nextAction = reply;
    },
  };
}

test.each([
  ["front click", "desktop_click" as const, { element: 118 }, "front" as const, { element: 124 }],
  [
    "dialog key",
    "desktop_press_key" as const,
    { key: "Cmd+Shift+G" },
    "dialog" as const,
    { key: "Escape" },
  ],
])(
  "a confirmed %s physical refusal warns on recheck and finishes on the next identical repeat",
  async (_label, name, args, cause, freshArgs) => {
    const p = refusedPhysical({ name, args, cause });
    const { first, second } = await p.recheck();
    expect(first).not.toHaveProperty("repetition");
    expect(second).toMatchObject({
      kind: "refused",
      code: "ActionRequiresPhysicalInput",
      repetition: expect.stringContaining("unchanged window"),
    });
    expect(JSON.stringify(second)).not.toMatch(/front|dialog|118|Cmd\+Shift\+G|system prompt/iu);
    expect(p.state.blocked).toContain("input");
    const next = p.callFor();
    expect(p.host.finishOnRepeat!([p.callFor(freshArgs)])).toBe(false);
    expect(
      p.host.finishOnRepeat!([{ ...next, arguments: { ...next.arguments, observation: "stale" } }]),
    ).toBe(false);
    expect(
      p.host.finishOnRepeat!([
        {
          name: "desktop_activate_window",
          arguments: { pid: behind.pid, window_id: behind.window_id },
        },
      ]),
    ).toBe(false);
    expect(p.host.finishOnRepeat!([next])).toBe(true);
    expect(p.host.canReport!("observed")).toBe(true);
    expect(p.host.canReport!("effect")).toBe(false);
    expect(p.state.stopped).toHaveLength(1);
    expect(p.state.stopped[0]).not.toMatch(/front|dialog|118|Cmd\+Shift\+G|system prompt/iu);
    await expect(p.submit()).rejects.toThrow("live grant");
    expect(p.attempts()).toBe(2);
  },
);

test("default click options match across rechecks while distinct buttons, clicks and failed activation stay exact", async () => {
  const p = refusedPhysical({
    name: "desktop_click",
    args: { element: 117, button: "left", clicks: 1 },
    cause: "front",
  });
  const { second } = await p.recheck({ secondArgs: { element: 117 }, failedActivate: true });
  expect(second).toHaveProperty("repetition");
  expect(p.host.finishOnRepeat!([p.callFor({ element: 117, button: "right" })])).toBe(false);
  expect(p.host.finishOnRepeat!([p.callFor({ element: 117, clicks: 2 })])).toBe(false);
  expect(p.host.finishOnRepeat!([p.callFor({ element: 117 })])).toBe(true);
  expect(p.attempts()).toBe(2);
});

test("a confirmed physical refusal preserves independent mixed reads and skips the duplicate input", async () => {
  const p = refusedPhysical();
  await p.recheck();
  const next = p.callFor();
  const read = { name: "desktop_list_windows", arguments: { app: "Other" } };
  expect(p.host.finishOnRepeat!([read, next])).toBe(false);
  expect(p.host.finishOnRepeat!([next, read])).toBe(false);
  const [fresh, skip] = await Promise.all(
    p.batch([
      [read.name, read.arguments],
      [next.name, next.arguments],
    ]),
  );
  expect((await inspectStep(fresh))?.data).toMatchObject({ kind: "windows" });
  expect((await inspectStep(skip))?.data).toMatchObject({
    kind: "refused",
    code: "PriorStepIncomplete",
    reason: expect.stringContaining("same window"),
  });
  expect(p.attempts()).toBe(2);
  expect(p.state.stopped).toEqual([]);
});

test("a confirmed physical refusal skips without dispatching even when an earlier readback blocks reporting", async () => {
  const p = refusedPhysical();
  p.queueAction({
    kind: "action",
    action: "desktop_launch_app",
    completed: false,
    effect: "unknown",
  });
  await Promise.all(p.batch([["desktop_launch_app", { bundle_id: "test.other" }]]));
  await p.recheck();
  expect(p.host.canReport!("observed")).toBe(false);
  expect(p.host.finishOnRepeat!([p.callFor()])).toBe(false);
  const skipped = await p.submit();
  expect(skipped).toMatchObject({ kind: "refused", code: "PriorStepIncomplete" });
  expect(p.attempts()).toBe(2);
});

test.each([
  "changed window",
  "changed viewport",
  "changed window focus",
  "changed control focus",
  "changed controls",
  "changed pixels",
  "password pixel change",
  "verified activation",
  "effective action",
  "different cause",
  "stale handle",
])("%s preserves the next physical input attempt", async (change) => {
  const p = refusedPhysical();
  if (change === "password pixel change") p.setControl({ states: ["focused", "password"] });
  await p.recheck(change === "different cause" ? { secondCause: "dialog" } : undefined);
  if (change === "changed window") p.setWindow(other);
  if (change === "changed viewport") p.setViewport(800, 600);
  if (change === "changed window focus") p.setWindow(draft);
  if (change === "changed control focus") p.setControl({ states: ["enabled", "focused"] });
  if (change === "changed controls") p.setControl({ label: "Export" });
  if (change === "changed pixels" || change === "password pixel change") p.setPixels([1, 2, 3]);
  if (change === "verified activation") {
    p.setWindow(draft);
    p.queueAction({
      kind: "action",
      action: "desktop_activate_window",
      completed: true,
      effect: "verified",
      proof: proof("window_focused"),
      observation: {} as never,
    });
    await Promise.all(
      p.batch([["desktop_activate_window", { pid: behind.pid, window_id: behind.window_id }]]),
    );
  } else if (change === "effective action") {
    p.queueAction({
      kind: "action",
      action: "desktop_set_value",
      completed: true,
      effect: "verified",
      proof: proof("value"),
      observation: {} as never,
    });
    await Promise.all(
      p.batch([["desktop_set_value", { observation: p.state.latest!, element: 121, value: "a" }]]),
    );
  } else if (change === "stale handle") {
    p.state.latest = "external";
  } else if (change !== "different cause") {
    await p.observe();
  }
  const next = p.callFor();
  expect(p.host.finishOnRepeat!([next])).toBe(false);
  await p.submit();
  expect(p.attempts()).toBe(3);
});

test.each([undefined, "covered"] as const)(
  "an ambiguous physical refusal (%s) warns on repeat without blocking the next attempt",
  async (cause) => {
    const p = refusedPhysical({ name: "desktop_click", args: { element: 118 }, cause });
    const { first, second } = await p.recheck();
    expect(first).not.toHaveProperty("repetition");
    expect(second).toMatchObject({
      kind: "refused",
      code: "ActionRequiresPhysicalInput",
      repetition: expect.stringContaining("unchanged window"),
    });
    expect(p.host.finishOnRepeat!([p.callFor()])).toBe(false);
    await p.submit();
    expect(p.attempts()).toBe(3);
    expect(p.state.stopped).toEqual([]);
  },
);

test("Stop, user correction and revoked access prevent finishing a confirmed physical refusal as a report", async () => {
  for (const mode of ["stop", "replace", "off"] as const) {
    const p = refusedPhysical();
    await p.recheck();
    if (mode === "stop") p.access.speech(owner, "cancel");
    else if (mode === "replace") p.access.speech(owner, "replace");
    else p.access.set(owner, false);
    expect(p.host.finishOnRepeat!([p.callFor()])).toBe(false);
    expect(p.host.canReport!("observed")).toBe(false);
  }
});

test("the Brain delivers a truthful observed terminal report after a confirmed physical refusal", async () => {
  let views = 0;
  let clicks = 0;
  const p = proposalFixture(async (name, _args, call) => {
    if (name === "desktop_list_windows") return { kind: "windows", windows: [behind], omitted: 0 };
    if (name === "desktop_observe") {
      p.state.latest = "sheet-" + ++views;
      return {
        kind: "observation",
        observation: {
          id: p.state.latest,
          window: behind,
          width: 640,
          height: 480,
          png: new Uint8Array(pixels),
          elements: [{ id: 118, role: "button", label: "Save", states: ["enabled"] }],
          omitted: 0,
          accessibility: "complete",
        },
      };
    }
    clicks++;
    call.onCause?.("front");
    return {
      kind: "refused",
      code: "ActionRequiresPhysicalInput",
      reason: "The window did not stay in front, so nothing was sent.",
    };
  });
  const report = "The Save sheet stayed open and macOS refused the click twice.";
  const script: [string, object][] = [
    ["desktop_observe", { pid: behind.pid, window_id: behind.window_id }],
    ["desktop_click", { observation: "sheet-1", element: 118 }],
    ["desktop_list_windows", { app: "Excalidraw" }],
    ["desktop_observe", { pid: behind.pid, window_id: behind.window_id }],
    ["desktop_click", { observation: "sheet-2", element: 118 }],
    ["desktop_list_windows", {}],
    ["desktop_observe", { pid: behind.pid, window_id: behind.window_id }],
    ["desktop_click", { observation: "sheet-3", element: 118 }],
  ];
  const { events, wire } = await setup("", {}, p.binding, false, script, `[observed] ${report}`);
  expect(clicks).toBe(2);
  expect(wire[5]).toContain("unchanged window");
  expect(events.at(-1)?.kind).toBe("completed");
  expect(JSON.stringify(events)).toContain(report);
  expect(JSON.stringify(events)).not.toContain("[observed]");
  expect(JSON.parse(wire.at(-1)!).tools).toEqual([]);
  expect(p.state.stopped).toHaveLength(1);
});

/** Valid 1x1 PNGs with distinct pixel bytes for cosmetic frame changes. */
const cosmeticPngs = [
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
    "base64",
  ),
];

function controlCycleFixture(options?: {
  onPhase?: (
    phase: "canvas" | "menu" | "dialog",
    pass: number,
  ) => {
    window?: typeof draft;
    elements: SkyDesktopElement[];
  };
}) {
  const browser = {
    ...draft,
    pid: 42,
    window_id: 901,
    app: "Brave Browser",
    bundle_id: "com.brave.Browser",
    title: "Excalidraw",
  };
  let views = 0;
  let actions = 0;
  let currentWindow = browser;
  let currentElements: SkyDesktopElement[] = [];
  let nextRefusal: { code: string; cause?: SkyCause } | undefined;
  const p = proposalFixture(async (name, _args, call) => {
    if (name === "desktop_list_windows")
      return { kind: "windows", windows: [currentWindow], omitted: 0 };
    if (name === "desktop_inspect_elements")
      return { kind: "elements", observationId: p.state.latest!, elements: [], remaining: 0 };
    if (nextRefusal) {
      const refusal = nextRefusal;
      nextRefusal = undefined;
      if (refusal.cause) call.onCause?.(refusal.cause);
      return { kind: "refused", code: refusal.code, reason: "private-refusal-reason" };
    }
    p.state.latest = "view-" + ++views;
    const png = new Uint8Array(cosmeticPngs[views % cosmeticPngs.length]!);
    const observation = {
      id: p.state.latest,
      window: currentWindow,
      width: 1280,
      height: 800,
      png,
      elements: currentElements,
      omitted: 0,
      accessibility: "complete" as const,
    };
    if (name === "desktop_observe") return { kind: "observation", observation };
    actions++;
    return {
      kind: "action",
      action: name,
      completed: true,
      effect: "changed",
      observation,
    } as Action;
  });

  const sceneFor = (phase: "canvas" | "menu" | "dialog", pass: number) => {
    if (options?.onPhase) return options.onPhase(phase, pass);
    const shift = pass * 5;
    const volatile = pass % 2 === 0 ? ["focused"] : ["hover"];
    if (phase === "canvas")
      return {
        window: browser,
        elements: [
          {
            id: 10 + shift,
            role: "button",
            label: "Main menu",
            states: volatile,
            actions: ["press"],
          },
          { id: 11 + shift, role: "text", label: "private-diagram-label", value: "private-secret" },
        ],
      };
    if (phase === "menu")
      return {
        window: browser,
        elements: [
          { id: 10 + shift, role: "button", label: "Main menu", actions: ["press"] },
          {
            id: 20 + shift,
            role: "menu_item",
            label: "Export image...",
            states: volatile,
            actions: ["press"],
          },
        ],
      };
    return {
      window: browser,
      elements: [
        { id: 30 + shift, role: "dialog", label: "Export image" },
        {
          id: 31 + shift,
          role: "checkbox",
          label: "Only selected",
          states: ["checked", ...volatile],
          actions: ["toggle"],
        },
        { id: 32 + shift, role: "button", label: "PNG", actions: ["press"] },
      ],
    };
  };

  const apply = (phase: "canvas" | "menu" | "dialog", pass: number) => {
    const next = sceneFor(phase, pass);
    currentWindow = next.window ?? browser;
    currentElements = next.elements;
  };
  const invoke = async (name: string, args: object) => {
    const [token] = await Promise.all(p.batch([[name, args]]));
    const data = (await inspectStep(token))?.data;
    await p.binding.desktop!.beforeSend();
    return data;
  };
  const observe = (phase: "canvas" | "menu" | "dialog", pass: number) => {
    apply(phase, pass);
    return invoke("desktop_observe", {
      pid: currentWindow.pid,
      window_id: currentWindow.window_id,
    });
  };
  const click = (element: number, phase: "canvas" | "menu" | "dialog", pass: number) => {
    apply(phase, pass);
    return invoke("desktop_click", { observation: p.state.latest!, element });
  };
  const pressKey = (key: string, phase: "canvas" | "menu" | "dialog", pass: number) => {
    apply(phase, pass);
    return invoke("desktop_press_key", { observation: p.state.latest!, key });
  };
  const listWindows = () => invoke("desktop_list_windows", { app: "Brave Browser" });
  const inspectElements = () =>
    invoke("desktop_inspect_elements", { observation: p.state.latest! });

  return {
    ...p,
    browser,
    host: p.binding.desktop!,
    actions: () => actions,
    observe,
    click,
    pressKey,
    listWindows,
    inspectElements,
    refuseNext: (code: string, cause?: SkyCause) => {
      nextRefusal = { code, cause };
    },
  };
}

test("repeated same-window menu/dialog/Escape cycle signals advisory repeatedRoute despite pixel, index and hover/focus shifts", async () => {
  const f = controlCycleFixture();
  expect(await f.observe("canvas", 0)).not.toHaveProperty("repeatedRoute");
  expect(await f.click(10, "menu", 0)).not.toHaveProperty("repeatedRoute");
  expect(await f.click(20, "dialog", 0)).not.toHaveProperty("repeatedRoute");
  expect(await f.pressKey("Escape", "canvas", 1)).not.toHaveProperty("repeatedRoute");

  // Intervening windows read and fresh observation with shifted IDs/pixels never emit dialog guidance.
  expect(await f.listWindows()).not.toHaveProperty("repeatedRoute");
  expect(await f.listWindows()).not.toHaveProperty("repeatedRoute");
  expect(await f.observe("canvas", 2)).not.toHaveProperty("repeatedRoute");

  expect(await f.click(20, "menu", 2)).not.toHaveProperty("repeatedRoute");
  expect(await f.click(30, "dialog", 2)).not.toHaveProperty("repeatedRoute");
  const looped = await f.pressKey("Escape", "canvas", 3);
  const repetition = (looped as { repetition: string }).repetition;
  expect(looped).toHaveProperty("repeatedRoute", true);
  expect(repetition).toMatch(/dialog.*use its controls/iu);
  expect(repetition).not.toMatch(/private-diagram-label|private-secret/u);
  // Advisory only: never speaks an exact-repeat milestone, never hard-blocks or finishes on repeat.
  expect(f.state.progress).not.toContain("The same steps led back to the same screen.");
  expect(f.state.progress.join(" ")).not.toMatch(/private-diagram-label|private-secret/u);
  expect(f.state.stopped).toEqual([]);
  expect(
    f.host.finishOnRepeat!([
      { name: "desktop_click", arguments: { observation: f.state.latest!, element: 25 } },
    ]),
  ).toBe(false);

  // Continuing to reopen still warns without blocking, and a real alternative clears it.
  expect(await f.click(25, "menu", 3)).toHaveProperty("repeatedRoute", true);
  expect(await f.click(35, "dialog", 3)).toHaveProperty("repeatedRoute", true);
  const alternative = await f.click(46, "dialog", 4);
  expect(alternative).not.toHaveProperty("repeatedRoute");
  expect(f.state.stopped).toEqual([]);
  expect(f.actions()).toBe(9);
});

test("repeated windows reads, observation polling and element inspection never emit repeatedRoute guidance", async () => {
  const f = controlCycleFixture();
  expect(await f.listWindows()).not.toHaveProperty("repeatedRoute");
  expect(await f.listWindows()).not.toHaveProperty("repeatedRoute");
  expect(await f.listWindows()).not.toHaveProperty("repetition");
  expect(await f.observe("canvas", 0)).not.toHaveProperty("repeatedRoute");
  expect(await f.observe("canvas", 0)).not.toHaveProperty("repeatedRoute");
  expect(await f.observe("canvas", 0)).not.toHaveProperty("repetition");
  expect(await f.inspectElements()).not.toHaveProperty("repeatedRoute");
  expect(await f.inspectElements()).not.toHaveProperty("repeatedRoute");
  expect(f.state.stopped).toEqual([]);
});

test.each([
  "changed control state",
  "changed control value",
  "changed ordering",
  "changed label",
  "distinct targets",
  "different window",
  "window focus change",
  "external change observed between passes",
  "single-step repeat with changing pixels",
] as const)("%s does not trigger a false structural cycle", async (scenario) => {
  const f = controlCycleFixture({
    onPhase(phase, pass) {
      const shift = pass * 5;
      const baseWindow = {
        ...draft,
        pid: 42,
        window_id: scenario === "different window" && pass >= 2 ? 902 : 901,
        app: "Brave Browser",
        bundle_id: "com.brave.Browser",
        title: "Excalidraw",
        focused: !(scenario === "window focus change" && pass >= 2),
      };
      if (phase === "canvas") {
        const buttons = [
          {
            id: 10 + shift,
            role: "button",
            label: "Main menu",
            value:
              scenario === "external change observed between passes" && pass === 2
                ? "saved"
                : undefined,
            actions: ["press"],
          },
          {
            id: 11 + shift,
            role: "button",
            label: scenario === "distinct targets" ? "Main menu" : "Tools",
            actions: ["press"],
          },
        ];
        return {
          window: baseWindow,
          elements: scenario === "changed ordering" && pass >= 2 ? buttons.toReversed() : buttons,
        };
      }
      if (phase === "menu")
        return {
          window: baseWindow,
          elements: [
            { id: 10 + shift, role: "button", label: "Main menu", actions: ["press"] },
            {
              id: 20 + shift,
              role: "menu_item",
              label:
                scenario === "changed label" && pass >= 2 ? "Export SVG..." : "Export image...",
              actions: ["press"],
            },
          ],
        };
      return {
        window: baseWindow,
        elements: [
          { id: 30 + shift, role: "dialog", label: "Export image" },
          {
            id: 31 + shift,
            role: "checkbox",
            label: "Only selected",
            states: scenario === "changed control state" && pass >= 2 ? [] : ["checked"],
            value:
              scenario === "changed control value" && pass >= 2 ? "diagram.png" : "untitled.png",
            actions: ["toggle"],
          },
        ],
      };
    },
  });

  if (scenario === "single-step repeat with changing pixels") {
    await f.observe("canvas", 0);
    for (let i = 0; i < 4; i++) {
      expect(await f.click(10 + i * 5, "canvas", i + 1)).not.toHaveProperty("repeatedRoute");
    }
    return;
  }

  await f.observe("canvas", 0);
  await f.click(10, "menu", 0);
  await f.click(20, "dialog", 0);
  await f.pressKey("Escape", "canvas", 1);
  if (scenario === "external change observed between passes") {
    expect(await f.observe("canvas", 2)).not.toHaveProperty("repeatedRoute");
    expect(await f.click(20, "menu", 3)).not.toHaveProperty("repeatedRoute");
    expect(await f.click(35, "dialog", 3)).not.toHaveProperty("repeatedRoute");
    expect(await f.pressKey("Escape", "canvas", 4)).not.toHaveProperty("repeatedRoute");
    return;
  }
  // In "distinct targets", pass 2 clicks the second "Main menu" button (occurrence 1).
  const firstMenu = scenario === "distinct targets" ? 16 : 15;
  expect(await f.click(firstMenu, "menu", 2)).not.toHaveProperty("repeatedRoute");
  expect(await f.click(30, "dialog", 2)).not.toHaveProperty("repeatedRoute");
  expect(await f.pressKey("Escape", "canvas", 3)).not.toHaveProperty("repeatedRoute");
  expect(f.state.stopped).toEqual([]);
});

test("structural cycle respects host refusal and Stop without weakening physical hard blocks", async () => {
  const f = controlCycleFixture();
  await f.observe("canvas", 0);
  await f.click(10, "menu", 0);
  await f.click(20, "dialog", 0);
  await f.pressKey("Escape", "canvas", 1);
  await f.click(15, "menu", 1);
  await f.click(25, "dialog", 1);
  expect(await f.pressKey("Escape", "canvas", 2)).toHaveProperty("repeatedRoute", true);

  // A host refusal keeps its own refusal boundary and never emits repeatedRoute.
  f.refuseNext("ActionRequiresPhysicalInput", "front");
  const refused = await f.click(20, "menu", 2);
  expect(refused).toMatchObject({ kind: "refused", code: "ActionRequiresPhysicalInput" });
  expect(refused).not.toHaveProperty("repeatedRoute");
  expect(f.state.blocked).toContain("input");

  // Stop immediately ends authority and reporting after a structural cycle.
  f.access.speech(owner, "cancel");
  expect(f.host.canReport!("observed")).toBe(false);
  await expect(f.click(20, "menu", 3)).rejects.toThrow("live grant");
});

test("the Brain receives non-cancelling dialog guidance after a structural cycle and completes a real alternative", async () => {
  const browser = {
    ...draft,
    pid: 42,
    window_id: 901,
    app: "Brave Browser",
    bundle_id: "com.brave.Browser",
    title: "Excalidraw",
  };
  const script: [string, object][] = [
    ["desktop_observe", { pid: browser.pid, window_id: browser.window_id }],
    ["desktop_click", { observation: "view-1", element: 10 }],
    ["desktop_click", { observation: "view-2", element: 20 }],
    ["desktop_press_key", { observation: "view-3", key: "Escape" }],
    ["desktop_click", { observation: "view-4", element: 15 }],
    ["desktop_click", { observation: "view-5", element: 25 }],
    ["desktop_press_key", { observation: "view-6", key: "Escape" }],
    ["desktop_click", { observation: "view-7", element: 20 }],
  ];
  const phases: ["canvas" | "menu" | "dialog", number][] = [
    ["canvas", 0],
    ["menu", 0],
    ["dialog", 0],
    ["canvas", 1],
    ["menu", 1],
    ["dialog", 1],
    ["canvas", 2],
    ["menu", 2],
  ];
  let step = 0;
  const p = proposalFixture(async (name) => {
    const [phase, pass] = phases[step++]!;
    const shift = pass * 5;
    const volatile = pass % 2 === 0 ? ["focused"] : ["hovered"];
    const elements =
      phase === "canvas"
        ? [
            { id: 10 + shift, role: "button", label: "Main menu", states: volatile },
            { id: 11 + shift, role: "text", label: "private-canvas-note" },
          ]
        : phase === "menu"
          ? [
              { id: 10 + shift, role: "button", label: "Main menu" },
              { id: 20 + shift, role: "menu_item", label: "Export image...", states: volatile },
            ]
          : [
              { id: 30 + shift, role: "dialog", label: "Export image" },
              { id: 31 + shift, role: "checkbox", label: "Only selected", states: ["checked"] },
            ];
    p.state.latest = "view-" + step;
    const observation = {
      id: p.state.latest,
      window: browser,
      width: 1280,
      height: 800,
      png: new Uint8Array(cosmeticPngs[step % cosmeticPngs.length]!),
      elements,
      omitted: 0,
      accessibility: "complete" as const,
    };
    if (name === "desktop_observe") return { kind: "observation", observation };
    return {
      kind: "action",
      action: name,
      completed: true,
      effect: "changed",
      observation,
    } as Action;
  });
  const { events, wire, fixture } = await setup(
    "",
    {},
    p.binding,
    false,
    script,
    "[observed] Export menu opened.",
  );
  expect(events.at(-1)?.kind).toBe("completed");
  expect(wire[6]).not.toContain("These controls look familiar");
  expect(wire[7]).toContain("These controls look familiar");
  expect(wire[7]).toMatch(/open dialog.*use its controls/iu);
  expect(wire[7]).not.toMatch(/cancel the dialog/iu);
  expect(fixture.requests.every((r) => r.tools > 0)).toBe(true);
  expect(JSON.stringify(events)).not.toContain("private-canvas-note");
  expect(p.state.stopped).toEqual([]);
});

test("a fresh window search cannot explain away the rejected drag, a successful input retires it", async () => {
  const { play, state } = evidence();
  await play([
    look(),
    refuse(
      "desktop_drag",
      {
        observation: "last",
        from_x: 1,
        from_y: 1,
        to_x: 9,
        to_y: 9,
      },
      "ActionRequiresPhysicalInput",
    ),
    listing([draft]),
    look(),
  ]);
  expect(state.blocked).toEqual(["drag"]);
  await play([activating]);
  expect(state.blocked).toEqual(["drag", undefined]);
});

test("a known input repeat is decidable after file lookups but not after a window read", async () => {
  const { binding, play, state } = evidence();
  await play([activating, activating, activating]);
  const host = binding.desktop!;
  const input = { name: activating[0], arguments: activating[1] };
  const lookup = { name: "desktop_list_folder", arguments: { folder: "root" } };
  const windows = { name: "desktop_list_windows", arguments: {} };
  expect(host.finishOnRepeat!([windows, input])).toBe(false);
  expect(host.finishOnRepeat!([lookup, windows, lookup, input])).toBe(false);
  expect(host.finishOnRepeat!([lookup, input])).toBe(true);
  expect(host.canReport!("observed")).toBe(true);
  expect(host.canReport!("effect")).toBe(false);
  expect(state.stopped).toHaveLength(1);
});

test.each<[string, Scene[], boolean[]]>([
  ["a fresh view can show that the goal is already met", [look()], [true]],
  ["a list can answer before any input", [listing([draft])], [true]],
  [
    "a pointless input unlocks nothing a view did not",
    [look(), copying, look()],
    [true, true, true],
  ],
  [
    "a closed window survives lists that do not show it",
    [look(), closing, listing([]), listing([other]), listing([], "Notes")],
    [true, true, true, true, true],
  ],
  [
    "a closed window that is listed again",
    [look(), closing, listing([draft]), listing([]), look()],
    [true, true, false, false, true],
  ],
  [
    "looking for the window that just closed",
    [
      look(),
      closing,
      refuse("desktop_observe", { app: "Notes" }, "WindowNotFound", { windows: [other] }),
    ],
    [true, true, true],
  ],
  [
    "not finding some other window",
    [
      look(),
      closing,
      refuse("desktop_observe", { app: "Music" }, "WindowNotFound", { windows: [other] }),
    ],
    [true, true, false],
  ],
  ["an active window that stays in front", [activating, listing([draft, other])], [true, true]],
  [
    "an active window that lost focus",
    [activating, listing([behind]), look(behind)],
    [true, false, true],
  ],
  ["an active window that disappeared", [activating, listing([other])], [true, false]],
  [
    "a list that could not have shown the window",
    [activating, listing([], "Mail"), listing([other], undefined, 3)],
    [true, true, true],
  ],
  [
    "a filter that names the missing window's app",
    [activating, listing([], "notes")],
    [true, false],
  ],
  [
    "an uncertain input needs a later look at its own window",
    [look(), unsure, listing([draft]), look(other), look()],
    [true, false, false, false, true],
  ],
  [
    "an uncertain close is settled once the window is gone",
    [look(), unsure, listing([other])],
    [true, false, true],
  ],
  [
    "a list after input is no evidence of its effect",
    [look(), press("cmd+s", { effect: "unknown" }), listing([draft]), look()],
    [true, false, false, true],
  ],
])("evidence: %s", async (_name, scenes, expected) => {
  const { play, state } = evidence();
  expect(await play(scenes)).toEqual(expected);
  expect(state.progress.join()).not.toContain("private");
});

test.each<[string, Scene[], boolean, string[]]>([
  [
    "a list after a disabled launch",
    [disabled, listing([other])],
    false,
    ["Opening apps is disabled in the Mac desktop service."],
  ],
  [
    "an unrelated view after a disabled launch",
    [disabled, look(other)],
    false,
    ["Opening apps is disabled in the Mac desktop service."],
  ],
  ["finding the app already open", [disabled, listing([draft])], true, []],
  [
    "a view after a denied input",
    [look(), noPermission, look()],
    false,
    ["The Mac desktop service doesn't have the permission it needs."],
  ],
  ["another input that worked", [look(), noPermission, activating], true, []],
])("a host refusal and %s", async (_name, scenes, reports, stopped) => {
  const { play, state, binding } = evidence();
  for (const scene of scenes.slice(0, -1)) await play([scene]);
  state.stopped.length = 0;
  await play(scenes.slice(-1));
  expect(state.stopped).toEqual(stopped);
  expect(binding.desktop!.canReport!()).toBe(reports);
});

test("evidence expires with its image, its owner or Stop", async () => {
  for (const lose of ["image", "off", "stop"]) {
    const { play, state, access, binding } = evidence();
    expect(await play([look(), listing([draft])])).toEqual([true, true]);
    await play([copying]);
    expect(binding.desktop!.canReport!()).toBe(true);
    if (lose === "image") state.latest = "external";
    else if (lose === "off") access.set(owner, false);
    else access.speech(owner, "cancel");
    expect(binding.desktop!.canReport!()).toBe(false);
  }
});

test("a missing closed window in a parallel lookup still supports a scoped answer", async () => {
  let phase = 0;
  const p = proposalFixture(async (name) => {
    if (phase === 0) {
      p.state.latest = "view-1";
      return {
        kind: "observation",
        observation: {
          id: "view-1",
          window: draft,
          width: 10,
          height: 10,
          elements: [],
          omitted: 0,
          accessibility: "complete",
          png: new Uint8Array(pixels),
        },
      } as SkyDesktopResult;
    }
    if (phase === 1) {
      p.state.latest = undefined;
      return closing[2] as SkyDesktopResult;
    }
    if (name === "desktop_list_windows") return { kind: "windows", windows: [other], omitted: 0 };
    return {
      kind: "refused",
      code: "WindowNotFound",
      reason: "No open window matches.",
      windows: [other],
    };
  });
  await Promise.all(p.batch([["desktop_observe", { app: "Notes" }]]));
  phase++;
  await Promise.all(p.batch([["desktop_press_key", { observation: "view-1", key: "cmd+w" }]]));
  phase++;
  await Promise.all(
    p.batch([
      ["desktop_observe", { app: "Notes" }],
      ["desktop_list_windows", {}],
    ]),
  );
  expect(p.binding.desktop!.canReport!("observed")).toBe(true);
  expect(p.binding.desktop!.canReport!("effect")).toBe(false);
});

const verifiedTyping = press("a", {
  effect: "verified",
  proof: proof("text"),
  observation: frame(),
});

test("verified input with a lost snapshot supports only a partial report after refusal", async () => {
  const { play, state, binding } = evidence();
  await play([look(), verifiedTyping]);
  state.latest = undefined;
  expect(binding.desktop!.canReport!("observed")).toBe(false);
  await play([disabled]);
  state.scopes.length = 0;
  expect(binding.desktop!.canReport!("observed")).toBe(true);
  expect(state.scopes).toEqual(["partial"]);
  expect(binding.desktop!.canReport!("effect")).toBe(false);
});

test.each([false, true])(
  "a refuted activation cannot support a partial report (separate input proof: %s)",
  async (typed) => {
    const { play, state, binding } = evidence();
    if (typed) await play([look(), verifiedTyping]);
    await play([activating, listing([behind]), disabled]);
    state.scopes.length = 0;
    expect(binding.desktop!.canReport!("observed")).toBe(typed);
    expect(state.scopes).toEqual(typed ? ["partial"] : []);
    expect(binding.desktop!.canReport!("effect")).toBe(false);
  },
);

test("an uncertain dispatch still blocks both scopes after a parallel refusal", async () => {
  const { play, binding } = evidence();
  await play([look(), unsure, disabled, look(other)]);
  expect(binding.desktop!.canReport!("observed")).toBe(false);
  expect(binding.desktop!.canReport!("effect")).toBe(false);
});

test.each([
  "[observed]State",
  "[observed]: State",
  "**[observed]** State",
  "_[OBSERVED]_ State [observed]still",
])("the protocol marker in %s stays out of the final result", async (report) => {
  const { binding, queue } = evidence();
  queue(look()[2]);
  const { events } = await setup(
    "",
    {},
    binding,
    false,
    [["desktop_observe", { app: "Notes" }]],
    report,
  );
  expect(events.at(-1)?.kind).toBe("completed");
  expect(JSON.stringify(events)).toContain("State");
  expect(JSON.stringify(events)).not.toMatch(/\[observed\]/iu);
});

test.each(["answer", "tool", "revoked", "stale", "unmarked"] as const)(
  "a stopped repeat can give one limited answer and cannot take another step (%s)",
  async (outcome) => {
    const { binding, queue, state } = evidence();
    queue(activating[2]);
    let invoked = 0;
    const invoke = binding.invoke;
    binding.invoke = (...args) => {
      invoked++;
      return invoke(...args);
    };
    const host = binding.desktop!;
    const ready = host.beforeSend;
    let sends = 0;
    host.beforeSend = async () => {
      if (++sends === 5) {
        if (outcome === "revoked") return false;
        if (outcome === "stale") state.latest = "other-window";
      }
      return ready();
    };
    const report = "The window is open. I couldn't verify the rest.";
    const script: [string, object][] = Array.from({ length: 4 }, () => [
      activating[0],
      activating[1],
    ]);
    const { events, fixture, wire } = await setup("", {}, binding, false, script, () => {
      if (outcome === "tool") return ["desktop_activate_window", { pid: 1, window_id: 8 }];
      return outcome === "unmarked" ? "Everything succeeded." : "[observed] " + report;
    });
    expect(invoked).toBe(3);
    expect(sends).toBe(5);
    expect(state.stopped).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain("Everything succeeded");
    if (outcome !== "revoked" && outcome !== "stale") {
      expect(fixture.requests).toHaveLength(5);
      expect(fixture.requests.at(-1)?.fields).toContain("tool_choice");
      const { messages, tools } = JSON.parse(wire.at(-1)!);
      expect(messages.at(-1)).toEqual({
        role: "system",
        content: expect.stringMatching(/^A repeated step was withheld/u),
      });
      expect(messages.at(-2).role).toBe("user");
      expect(messages.at(-2).content.at(-1).type).toBe("image_url");
      expect(JSON.stringify(messages.slice(0, -1))).not.toContain("A repeated step was withheld");
      expect(tools).toEqual([]);
      expect(JSON.parse(wire.at(-2)!).tools.length).toBeGreaterThan(0);
      expect(wire.slice(0, -1).join("")).not.toContain("A repeated step was withheld");
      expect(JSON.stringify(events)).not.toContain("A repeated step was withheld");
      expect(wire.at(-1)).not.toContain("tool_call_4");
      expect(wire[1]).not.toContain("These controls look familiar");
      expect(wire[2]).toContain("These controls look familiar");
      expect(wire.at(-1)).not.toContain("These controls look familiar");
    }
    if (outcome === "answer") {
      expect(events.at(-1)?.kind).toBe("completed");
      expect(JSON.stringify(events)).toContain(report);
      expect(JSON.stringify(events)).not.toContain("[observed]");
    } else expect(events.at(-1)?.kind).toBe("failed");
  },
);

test.each(["corrected", "repeated", "action", "revoked"] as const)(
  "a missing observation marker permits only a scoped text response: %s",
  async (outcome) => {
    const { binding, queue } = evidence();
    queue(look()[2]);
    let invoked = 0;
    const invoke = binding.invoke;
    binding.invoke = (...args) => {
      invoked++;
      return invoke(...args);
    };
    let checked = 0;
    const desktop = binding.desktop!;
    const before = desktop.beforeSend;
    desktop.beforeSend = async () => (++checked === 3 && outcome === "revoked" ? false : before());
    const first = "Unsupported claim about a private change.";
    const last = "The document is visible. No save is confirmed.";
    const { events, fixture, wire } = await setup(
      "",
      {},
      binding,
      false,
      [["desktop_observe", { app: "Notes" }]],
      (round) => {
        if (round === 1 || outcome === "repeated") return first;
        if (outcome === "action")
          return ["desktop_press_key", { key: "cmd+s", observation: "view-1" }];
        return "[observed] " + last;
      },
    );
    expect(invoked).toBe(1);
    expect(checked).toBe(3);
    expect(fixture.requests).toHaveLength(outcome === "revoked" ? 2 : 3);
    expect(wire.at(-1)).not.toContain(first);
    expect(JSON.stringify(events)).not.toContain(first);
    if (outcome !== "revoked") {
      const { messages, tools } = JSON.parse(wire.at(-1)!);
      expect(messages.at(-1)).toEqual({
        role: "system",
        content: expect.stringMatching(/^Answer from the current evidence only/u),
      });
      expect(JSON.stringify(messages.slice(0, -1))).not.toContain(
        "Answer from the current evidence only",
      );
      expect(tools).toEqual([]);
      expect(JSON.parse(wire.at(-2)!).tools.length).toBeGreaterThan(0);
      expect(JSON.stringify(events)).not.toContain("Answer from the current evidence only");
      expect(fixture.requests.at(-1)?.fields).toContain("tool_choice");
    }
    if (outcome === "corrected") {
      expect(events.at(-1)?.kind).toBe("completed");
      expect(JSON.stringify(events)).toContain(last);
    } else expect(events.at(-1)?.kind).toBe("failed");
  },
);

test.each<[string, Scene[], string, string[]]>([
  ["already done", [look()], "The note is already open.", []],
  ["deny unconfirmed after fresh unrelated read", [look(), unsure, look(other)], "", []],
  [
    "mixed permission",
    [look(), noPermission, look()],
    "I can see the note. I can't interact with it.",
    [],
  ],
  [
    "verified then refused",
    [activating, disabled, look()],
    "Notes is open. I couldn't launch the other app.",
    [],
  ],
  [
    "closed but not saved",
    [look(), closing, listing([])],
    "The window is closed. I can't tell whether the note was saved.",
    [],
  ],
  [
    "copied but not moved",
    [look(), copying],
    "I pressed copy and saw no change. Nothing has been moved.",
    [],
  ],
  ["active after a check", [activating, listing([draft])], "Notes is in front.", []],
  [
    "refused",
    [disabled, listing([other])],
    "",
    ["Opening apps is disabled in the Mac desktop service."],
  ],
  ["contradicted", [look(), closing, listing([draft])], "", []],
  ["uncertain", [look(), unsure], "", []],
  ["unsubstantiated move", [look()], "", []],
  ["unsubstantiated save", [look(), closing, listing([])], "", []],
  ["unsubstantiated move after copy", [look(), copying, look()], "", []],
])("the Brain's final answer: %s", async (_name, scenes, answer, stopped) => {
  const { binding, state, queue } = evidence();
  let step = 0;
  let views = 0;
  const script = scenes.map(([name, args, result]): [string, object] => {
    const handle = "observation" in args && { observation: "view-" + views };
    if ("observation" in result) views++;
    return [name, { ...args, ...handle }];
  });
  const invoke = binding.invoke;
  binding.invoke = (...call) => {
    queue(scenes[step++]![2]);
    return invoke(...call);
  };
  const { events, fixture } = await setup(
    "",
    {},
    binding,
    false,
    script,
    answer ? `[observed] ${answer}` : "All done.",
  );
  expect(JSON.stringify(events)).not.toContain("[observed]");
  expect(step).toBe(scenes.length);
  // Whatever could be answered from a view or a listing is asked for once more, as a description.
  const repair = _name.startsWith("unsubstantiated") || _name === "refused";
  expect(fixture.requests).toHaveLength(scenes.length + (repair ? 2 : 1));
  expect(state.stopped).toEqual(stopped);
  expect(events.at(-1)?.kind).toBe(answer ? "completed" : "failed");
  if (answer) expect(JSON.stringify(events)).toContain(answer);
  else expect(JSON.stringify(events)).not.toContain("All done.");
  expect(JSON.stringify(events)).not.toContain("private-");
});

test("alternating desktop_observe ping-pong across two windows with changing video pixels triggers replan then stops", async () => {
  const abort = new AbortController();
  let videoFrame = 0;
  let calls = 0;
  let stops = 0;
  let latest: string | undefined;
  const braveWindow = {
    pid: 11462,
    window_id: 99846,
    app: "Brave Browser Nightly",
    bundle_id: "com.brave.Browser.nightly",
    title: "YouTube",
    focused: false,
    hidden: false,
  };
  const rexWindow = {
    pid: 52109,
    window_id: 119386,
    app: "Rex",
    bundle_id: "com.superlogical.rex",
    title: "zsh ~/Downloads",
    focused: true,
    hidden: false,
  };
  const binding = bindDesktop(
    {
      tools: skyDesktopTools,
      async invoke(name, args) {
        calls++;
        const { pid, window_id } = args as { pid: number; window_id: number };
        const isBrave = pid === braveWindow.pid && window_id === braveWindow.window_id;
        const id = `obs-${calls}`;
        latest = id;
        return {
          kind: "observation",
          observation: {
            id,
            window: isBrave ? braveWindow : rexWindow,
            width: 1200,
            height: 800,
            elements: [{ id: 0, role: "window", label: isBrave ? "YouTube" : "zsh ~/Downloads" }],
            omitted: 0,
            accessibility: "complete",
            // Brave plays a live video so its PNG bytes change every capture.
            png: new Uint8Array([isBrave ? ++videoFrame : 1, 2, 3]),
          },
        };
      },
      isLatest: (id) => (id === undefined ? latest === undefined : latest === id),
      dispose() {},
    },
    {
      id: "observe-loop-test",
      mode: "on",
      signal: abort.signal,
      current: () => true,
      dispatchable: () => true,
      speechEpoch: () => 0,
      ready: async () => true,
      preview: () => undefined,
      finish() {},
      cancel() {},
    },
    {
      readOnly: false,
      admitted: Promise.resolve(true),
      current: () => true,
      progress() {},
      stopped() {
        stops++;
      },
    },
  );
  const obs = async (win: typeof braveWindow) => {
    const token = await binding.invoke(
      "desktop_observe",
      { pid: win.pid, window_id: win.window_id },
      { toolCallId: `call-${calls}`, signal: abort.signal },
    );
    return consumeComputerObservation(token, async ({ data }) => data, "desktop");
  };
  // Pass 1: no replan warning
  expect(await obs(braveWindow)).not.toHaveProperty("repeatedRoute");
  expect(await obs(rexWindow)).not.toHaveProperty("repeatedRoute");
  // Pass 2: identical controls across both windows despite changing video pixels -> replan hint
  expect(await obs(braveWindow)).not.toHaveProperty("repeatedRoute");
  expect(await obs(rexWindow)).toHaveProperty("repeatedRoute", true);
  // Pass 3: triggers repeated block on next attempt
  await obs(braveWindow);
  await obs(rexWindow);
  expect(
    binding.desktop!.finishOnRepeat!([
      {
        name: "desktop_observe",
        arguments: { pid: braveWindow.pid, window_id: braveWindow.window_id },
      },
    ]),
  ).toBe(true);
  expect(stops).toBe(1);
});

test.each(["saved", "clarify", "unfinished", "uncertain", "refused", "denied click"] as const)(
  "a refused Finder launch after Safari (%s)",
  async (scenario) => {
    const saved = scenario === "saved" || scenario === "clarify";
    const submitted = saved || scenario === "unfinished";
    let inputs = 0;
    const written: WrittenFiles = {
      input() {
        inputs++;
      },
      list: () => ({
        files: submitted
          ? [
              {
                name: "page.pdf",
                folder: "Desktop",
                bytes: 934,
                inputsSince: inputs - 1,
                ...(!saved && { unfinished: true as const }),
              },
            ]
          : [{ name: "private-unrelated.txt", folder: "Documents", inputsSince: 0 }],
        more: 0,
      }),
      async settle() {},
      dispose() {},
    };
    const p = proposalFixture(
      async (name) => {
        if (name === "desktop_launch_app") {
          // SkyDesktop clears all snapshots before asking the service to launch.
          p.state.latest = undefined;
          return { kind: "refused", code: "MacosAppLaunchDisabled", reason: "private-recovery" };
        }
        if (name === "desktop_click" && scenario === "denied click") {
          p.state.latest = undefined;
          return { kind: "refused", code: "PermissionRequired", reason: "private-recovery" };
        }
        const sheet = name === "desktop_observe";
        p.state.latest = sheet ? "sheet" : "after";
        const observation = {
          id: p.state.latest,
          window: { ...draft, app: "Safari", title: "private-title" },
          width: 10,
          height: 10,
          png: new Uint8Array(pixels),
          elements: sheet ? [{ id: 1, role: "dialog" }] : [],
          omitted: 0,
          accessibility: "complete" as const,
        };
        if (sheet) return { kind: "observation", observation };
        return {
          kind: "action",
          action: "desktop_click",
          completed: submitted,
          effect: submitted ? "changed" : "unknown",
          observation,
          ...(submitted && { filePanelSubmitted: "save" as const }),
        };
      },
      false,
      false,
      undefined,
      "on",
      written,
    );
    const script: [string, object][] = [["desktop_observe", { app: "Safari" }]];
    if (scenario !== "refused")
      script.push(["desktop_click", { observation: "sheet", x: 2, y: 3 }]);
    script.push(["desktop_launch_app", { bundle_id: "com.apple.finder" }]);
    const report =
      "The PDF is on your Desktop. I couldn't open Finder because app launches are disabled.";
    const { events, wire } = await setup(
      "",
      {},
      p.binding,
      false,
      script,
      (round) => (scenario === "clarify" && round === 1 ? "All done." : "[observed] " + report),
      "Export this Safari page as page.pdf on my Desktop.",
    );
    expect(p.state.stopped).toEqual(
      saved ? [] : ["Opening apps is disabled in the Mac desktop service."],
    );
    expect(events.at(-1)?.kind).toBe(saved ? "completed" : "failed");
    expect(p.state.scopes).toEqual(saved ? ["partial"] : []);
    if (scenario === "uncertain") expect(wire.at(-1)).toContain("private-unrelated.txt");
    if (scenario === "denied click") expect(wire.at(-1)).not.toContain("private-unrelated.txt");
    expect(JSON.stringify(events).includes(report)).toBe(saved);
    expect(JSON.stringify(events)).not.toMatch(/private-|All done|\[observed\]/u);
    if (saved) {
      expect(wire.at(-1)).toContain("filesWritten");
      expect(wire.at(-1)).toContain("934");
    }
    if (scenario === "clarify") expect(JSON.parse(wire.at(-1)!).tools).toEqual([]);
  },
);

describe("files written during a request", () => {
  const sheet = [{ id: 1, role: "dialog", label: "save" }];
  const png = Uint8Array.of(1);

  /** Answers each step with whether a dialog is open after it. */
  function saving(open: (boolean | "gone")[]) {
    const log: string[] = [];
    let files: WrittenFile[] = [];
    const written: WrittenFiles = {
      input: () => void log.push("input"),
      list: () => ({ files, more: 0 }),
      async settle() {
        log.push("settle");
        files = [{ name: "plan.txt", folder: "Desktop", bytes: 9, inputsSince: 0 }];
      },
      dispose: () => void log.push("dispose"),
    };
    const fixture = proposalFixture(
      async (name) => {
        log.push(name);
        const next = open.shift();
        const elements = next ? sheet : [];
        const observation =
          next === "gone"
            ? undefined
            : { id: "o", width: 1, height: 1, window: draft, elements, png };
        fixture.state.latest = "o";
        return name === "desktop_observe"
          ? ({ kind: "observation", observation } as unknown as SkyDesktopResult)
          : ({
              kind: "action",
              action: name,
              completed: true,
              effect: "changed",
              observation,
            } as unknown as SkyDesktopResult);
      },
      false,
      false,
      undefined,
      "on",
      written,
    );
    const step = async (name: string, args: object) => {
      const [sent] = fixture.batch([[name, args]]);
      const read = Promise.withResolvers<Record<string, unknown>>();
      await consumeComputerObservation(
        await sent,
        async ({ data }) => read.resolve(data as Record<string, unknown>),
        "desktop",
      );
      return (await read.promise).filesWritten;
    };
    return { step, log, run: fixture.run };
  }

  test("are reported from the first input that could save, and waited for once its sheet closes", async () => {
    const { step, log, run } = saving([false, false, true, false, false]);
    expect(await step("desktop_observe", {})).toBeUndefined();
    expect(await step("desktop_type_text", { observation: "o", text: "Buy milk" })).toBeUndefined();
    // The sheet is open, so nothing can be there yet. That is worth saying, and not worth a wait.
    expect(await step("desktop_press_key", { observation: "o", key: "cmd+s" })).toEqual({
      files: [],
      more: 0,
    });
    expect(log).not.toContain("settle");
    const saved = {
      files: [{ name: "plan.txt", folder: "Desktop", bytes: 9, inputsSince: 0 }],
      more: 0,
    };
    expect(await step("desktop_click", { observation: "o", x: 1, y: 1 })).toEqual(saved);
    expect(await step("desktop_observe", {})).toEqual(saved);
    expect(log).toEqual([
      "desktop_observe",
      "input",
      "desktop_type_text",
      "input",
      "desktop_press_key",
      "input",
      "desktop_click",
      "settle",
      "desktop_observe",
    ]);
    run.cancel();
    expect(log.at(-1)).toBe("dispose");
  });

  test("a dialog that takes its window with it is waited for too", async () => {
    const { step, log } = saving([true, "gone"]);
    await step("desktop_observe", {});
    expect(await step("desktop_click", { observation: "o", x: 1, y: 1 })).toMatchObject({
      files: [{ name: "plan.txt" }],
    });
    expect(log.at(-1)).toBe("settle");
  });

  test("a menu command that writes its file without a dialog is waited for too", async () => {
    const { step, log } = saving([false, false]);
    await step("desktop_observe", {});
    expect(
      await step("desktop_press_menu_command", { observation: "o", command: 3 }),
    ).toMatchObject({ files: [{ name: "plan.txt" }] });
    expect(log.slice(-3)).toEqual(["input", "desktop_press_menu_command", "settle"]);
  });

  test("an ordinary click waits for nothing", async () => {
    const { step, log } = saving([false, false]);
    await step("desktop_observe", {});
    await step("desktop_click", { observation: "o", x: 1, y: 1 });
    expect(log).not.toContain("settle");
  });
});

const PURCHASE = {
  shop: "Paper & Twine",
  items: [{ name: "Blue notebook, A5", quantity: 2 }],
  total: 23.4,
  currency: "EUR",
  delivery: "By post on Tuesday",
  pay_with: "the saved card",
  commits_to: "A yearly plan that renews on 3 March",
};
const askToBuy: [string, object] = ["desktop_ask_to_buy", PURCHASE];
const placeOrder = (page: number): [string, object] => [
  "desktop_click",
  { observation: `page-${page}`, element: 1 },
];
const seePage: [string, object] = ["desktop_observe", { app: "Browser" }];

/** A checkout page in a browser window. It counts how often its Buy button was clicked. */
function checkout(
  answer: PortableMcpCallAuthorization = async () => true,
  readOnly = false,
  outcome: "placed" | "failed" | "refused" | "unknown" = "placed",
  written?: WrittenFiles,
) {
  const shop = { clicks: 0, asked: 0 };
  let page = 0;
  const p = proposalFixture(
    async (name) => {
      if (name === "desktop_launch_app") {
        p.state.latest = undefined;
        return { kind: "refused", code: "MacosAppLaunchDisabled", reason: "private-recovery" };
      }
      const isClick = name === "desktop_click";
      if (isClick && outcome === "refused") {
        p.state.latest = undefined;
        return { kind: "refused", code: "PermissionRequired", reason: "private-recovery" };
      }
      if (isClick) shop.clicks++;
      const title = outcome === "failed" ? "Payment failed" : "Order placed";
      p.state.latest = `page-${++page}`;
      const observation = {
        id: p.state.latest,
        window: { ...draft, app: "Browser", title: isClick ? title : "Checkout" },
        width: 10,
        height: 10,
        elements: [{ index: 1, role: "button", label: isClick ? "Home" : "Place order" }],
        omitted: 0,
        accessibility: "complete",
        png: new Uint8Array(pixels),
      } as never;
      if (name === "desktop_type_text" || name === "desktop_activate_window")
        return {
          kind: "action",
          action: name,
          completed: true,
          effect: "verified",
          proof: proof(name === "desktop_type_text" ? "text" : "window_focused"),
          observation,
        };
      return isClick
        ? {
            kind: "action",
            action: "desktop_click",
            completed: outcome !== "unknown",
            effect: outcome === "unknown" ? "unknown" : "changed",
            observation,
          }
        : { kind: "observation", observation };
    },
    readOnly,
    false,
    undefined,
    undefined,
    written,
    async (call) => {
      shop.asked++;
      return answer(call);
    },
  );
  const step = async (call: [string, object]) =>
    (await inspectStep(await p.batch([call])[0]))!.data as Record<string, unknown>;
  return { ...p, shop, step };
}

describe("the last click of a purchase", () => {
  test("waits for the owner, and for a new look at the page after they answered", async () => {
    const { shop, step } = checkout();
    await step(seePage);
    expect(await step(askToBuy)).toMatchObject({ kind: "approved", clicks: 1 });
    expect(await step(placeOrder(1))).toMatchObject({ kind: "refused", code: "StaleObservation" });
    expect(shop).toEqual({ clicks: 0, asked: 1 });
    await step(seePage);
    expect(await step(placeOrder(2))).toMatchObject({ kind: "action" });
    expect(shop).toEqual({ clicks: 1, asked: 1 });
  });

  const launchFinder: [string, object] = ["desktop_launch_app", { bundle_id: "com.apple.finder" }];

  test.each(["placed", "failed"] as const)(
    "a refused launch leaves the checkout result to report (%s)",
    async (outcome) => {
      const { binding, shop, state } = checkout(undefined, false, outcome);
      const page = outcome === "placed" ? "Order placed" : "Payment failed";
      const report = page + ". I couldn't open Finder.";
      const { events, wire } = await setup(
        "",
        {},
        binding,
        false,
        [seePage, askToBuy, seePage, placeOrder(2), launchFinder],
        "[observed] " + report,
        "Buy the notebooks, then open Finder.",
      );
      expect(shop).toEqual({ clicks: 1, asked: 1 });
      expect(wire.at(-1)).toContain(page);
      expect(state.stopped).toEqual([]);
      expect(state.scopes).toEqual(["partial"]);
      expect(events.at(-1)?.kind).toBe("completed");
      expect(JSON.stringify(events)).toContain(report);
    },
  );

  for (const prior of [undefined, "typing", "activation"]) {
    test.each(["declined", "refused", "unknown", "handed over"] as const)(
      `a refused launch cannot turn a purchase answer into an order after ${prior ?? "a look"} (%s)`,
      async (outcome) => {
        const { binding, step, shop } = checkout(
          async (call) => {
            if (outcome === "handed over")
              call.answered?.({ outcome: "approved", says: "", handedOver: "Paper & Twine" });
            return outcome !== "declined";
          },
          false,
          outcome === "refused" ? "refused" : "unknown",
        );
        await step(seePage);
        if (prior === "typing")
          await step(["desktop_type_text", { observation: "page-1", text: "Address" }]);
        if (prior === "activation")
          await step(["desktop_activate_window", { pid: draft.pid, window_id: draft.window_id }]);
        const answer = await step(askToBuy);
        if (outcome === "handed over") expect(answer.says).toContain("handed over to you");
        await step(seePage);
        if (outcome === "refused" || outcome === "unknown") await step(placeOrder(prior ? 3 : 2));
        await step(launchFinder);
        expect(shop.clicks).toBe(outcome === "unknown" ? 1 : 0);
        expect(binding.desktop!.canReport!("observed")).toBe(false);
        expect(binding.desktop!.canReport!("effect")).toBe(false);
      },
    );
  }

  test("a checkout view does not cross a new question or a new request", async () => {
    const earlier = checkout(undefined, false, "placed", {
      input() {},
      list: () => ({
        files: [{ name: "unrelated.txt", folder: "Documents", inputsSince: 0 }],
        more: 0,
      }),
      async settle() {},
      dispose() {},
    });
    await earlier.step(seePage);
    await earlier.step(askToBuy);
    await earlier.step(seePage);
    await earlier.step(placeOrder(2));
    for (const { step, binding } of [earlier, checkout()]) {
      await step(askToBuy);
      await step(seePage);
      await step(launchFinder);
      expect(binding.desktop!.canReport!("observed")).toBe(false);
    }
  });

  const clicked = press("return", { effect: "changed", observation: frame() });
  test.each<[string, Scene[]]>([
    ["window disappeared", [clicked, listing([])]],
    ["another app after disappearance", [clicked, listing([]), look(other)]],
    ["another app", [clicked, look(other)]],
    ["closed without a view, then reopened", [closing, look()]],
    ["unknown effect with a view", [press("return", { effect: "unknown", observation: frame() })]],
  ])("a refused launch cannot restore a checkout view (%s)", async (_, scenes) => {
    const { play, state, binding } = evidence();
    await play([look(), ...scenes, disabled]);
    state.latest = undefined;
    expect(binding.desktop!.canReport!("observed")).toBe(false);
  });

  test("an external snapshot supersedes the last checkout readback", async () => {
    const { play, state, binding } = evidence();
    await play([look(), clicked, look(), disabled]);
    state.latest = undefined;
    expect(binding.desktop!.canReport!("observed")).toBe(true);
    state.latest = "external";
    expect(binding.desktop!.canReport!("observed")).toBe(false);
  });

  test("the answer ends the steps that were planned with the question", async () => {
    for (const answer of [false, true]) {
      const { batch, shop, step } = checkout(async () => answer);
      await step(seePage);
      const [asked, ...queued] = await Promise.all(
        batch([askToBuy, seePage, placeOrder(1)]).map(async (result) => inspectStep(await result)),
      );
      expect(asked!.data).toMatchObject({ kind: answer ? "approved" : "denied" });
      for (const later of queued)
        expect(later!.data).toMatchObject({
          kind: "refused",
          reason: expect.stringContaining("Read their answer first"),
        });
      expect(shop).toEqual({ clicks: 0, asked: 1 });
    }
  });

  test("a look at one window does not bring back what was seen of another before the answer", async () => {
    const { shop, step } = checkout(async () => false);
    await step(seePage);
    await step(askToBuy);
    await step(["desktop_observe", { app: "Notes" }]);
    for (const old of [placeOrder(1), ["desktop_inspect_elements", { observation: "page-1" }]])
      expect(await step(old as [string, object])).toMatchObject({
        kind: "refused",
        code: "StaleObservation",
      });
    expect(shop).toEqual({ clicks: 0, asked: 1 });
  });

  test("the question goes away with the run", async () => {
    const answered = Promise.withResolvers<boolean>();
    let signal: AbortSignal | undefined;
    const { access, step } = checkout((call) => {
      ({ signal } = call);
      signal!.addEventListener("abort", () => answered.resolve(false), { once: true });
      return answered.promise;
    });
    await step(seePage);
    const asking = step(askToBuy).catch(() => undefined);
    await until(() => signal !== undefined, "the question");
    access.set(owner, false);
    expect(await answered.promise).toBe(false);
    await asking;
  });

  test("a question about the screen cannot ask to buy", () => {
    for (const readOnly of [false, true])
      expect(
        checkout(undefined, readOnly).binding.tools.some(({ name }) => name === askToBuy[0]),
      ).toBe(!readOnly);
  });

  test("the Brain knows of the rule, and later still knows what was approved", async () => {
    const { binding, shop } = checkout();
    const { events, wire } = await setup(
      "",
      {},
      binding,
      false,
      [
        seePage,
        [
          "desktop_ask_to_buy",
          { ...PURCHASE, pay_with: "Visa 4242\u00a04242\u00a04242\u00a04242" },
        ],
        askToBuy,
        seePage,
        placeOrder(2),
        seePage,
      ],
      "[observed] The order is placed.",
    );
    expect(events.at(-1)?.kind).toBe("completed");
    expect(shop).toEqual({ clicks: 1, asked: 1 });
    expect(wire[0]).toContain("Right before the click, key or command that buys");
    expect(wire[2]).toContain("Leave out the number of the card");
    expect(wire[3]).toContain("for one click");
    expect(JSON.stringify(wire)).not.toContain("4242");
    // The answer itself is only shown to the next step.
    for (const later of wire.slice(4)) {
      expect(later).toContain('\\"effect\\":\\"approved\\"');
      for (const term of [PURCHASE.items[0]!.name, "on Tuesday", "the saved card", "on 3 March"])
        expect(later).toContain(term);
    }
  });
});
