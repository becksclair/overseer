import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { skyNative } from "./sky-desktop-native.ts";
import {
  createSkyDesktop,
  skyDesktop,
  type SkyDesktop,
  type SkyDesktopElement,
  type SkyDesktopResult,
} from "./sky-desktop.ts";

const pixel = new Bun.Image(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
);
/** Two distinct synthetic screens of one size. */
const screens = [
  Buffer.from(await pixel.resize(200, 100).webp({ quality: 80 }).bytes()),
  Buffer.from(await pixel.resize(200, 100).webp({ quality: 10 }).bytes()),
] as const;

type Json = Record<string, any>;
type Answer = Json | "hang_up" | undefined;
type Action = { kind: string; [key: string]: any };

const stale = {
  type: "error",
  code: "SnapshotStale",
  message: "obtain a current macOS AppShot for this session and exact window",
};
const completed = { success: true, message: "Private message", code: "Completed", diagnostics: [] };

const element = (index: number, role: string, name: string, extra: Json = {}) => ({
  element_index: index,
  parent_index: null,
  role,
  name,
  description: null,
  value: null,
  state_flags: ["ax", "enabled"],
  semantic_actions: [],
  bounds: { x: 10, y: 10 + index * 20, width: 40, height: 10, space: "stream_pixels" },
  backend_ref: `ax:pid=42;gen=1;idx=${index}`,
  ...extra,
});

/** The service's evidence for one checked press. */
const verifiedReceipt = (revision: number) => ({
  outcome: "verified",
  possible_write: true,
  revision,
  reads: 1,
  fallback_reads: 0,
});

let root: string;
let copies: string;
let displays: string;
let service: Awaited<ReturnType<typeof startService>>;
/** The one text field in the default window. */
const editor = () => service.elements[1]!;
/** What the service would read back for this range. */
const selectRange = (offset: number, length: number) =>
  Object.assign(editor().text, {
    caret_offset: offset + length,
    selections: length ? [{ start_offset: offset, end_offset: offset + length }] : [],
  });
let desktop: SkyDesktop;
let previousTmpdir: string | undefined;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "overseer-sky-desktop-")));
  previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = root;
  copies = join(root, `sky-cua-uid-${process.geteuid?.()}`, "appshots");
  mkdirSync(copies, { recursive: true, mode: 0o700 });
  displays = join(copies, "../captures");
  mkdirSync(displays, { mode: 0o700 });
  service = await startService(join(root, "service.sock"));
  desktop = skyDesktop(skyNative(service.socketPath, async () => undefined));
});

afterEach(() => {
  desktop.dispose();
  service.stop();
  if (previousTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmpdir;
  rmSync(root, { recursive: true, force: true });
});

/** The parts of the sky-cua service that the driver relies on, over synthetic windows. */
async function startService(socketPath: string) {
  const fake = {
    socketPath,
    requests: [] as Json[],
    windows: [
      { window_id: "7", pid: 42, app_id: "com.example.Notes", wm_class: "Notes", title: "Draft" },
      { window_id: "8", pid: 43, app_id: "com.example.Paint", wm_class: "Paint", title: "Canvas" },
    ].map((window, index) =>
      Object.assign(window, { focused: index === 0, hidden: false }),
    ) as Json[],
    screen: screens[0] as Buffer,
    size: { width: 200, height: 100 },
    /** The service shows its own pointer, so it answers with a second file that has it drawn on. */
    pointer: false,
    bounds: { x: 0, y: 0, width: 100, height: 50, space: "desktop_logical" },
    complete: true,
    elements: [
      element(0, "button", "Send", { semantic_actions: ["click", "activate"] }),
      element(1, "text", "Subject", {
        value: "Hello",
        state_flags: ["ax", "enabled", "focused"],
        semantic_actions: ["set_value", "focus"],
      }),
      element(2, "check_box", "Urgent", {
        state_flags: ["ax", "toggle_off"],
        semantic_actions: ["toggle"],
      }),
      element(3, "text", "Passphrase", { state_flags: ["ax", "password"], value: "hunter2" }),
      element(4, "button", "Below", { bounds: null }),
    ] as Json[],
    /** The service's one newest snapshot, whoever captured it. */
    newest: "",
    capabilities: ["appshot_capture.v1"],
    capture: (_request: Json): Answer | Promise<Answer> => undefined,
    /** Two displays side by side. Runs before the picture of one is published. */
    beforeDisplay: undefined as (() => void | Promise<void>) | undefined,
    /** Applies an action. Returning an answer replaces the successful one. */
    act: (_action: Action, _peer: Socket): Answer | Promise<Answer> => undefined,
    /** The receipt of a checked press. */
    receipt: (_request: Json): Json | undefined => verifiedReceipt(1),
    /** Runs a sequence. `left` resolves once the caller closes its sending side. */
    sequence: (_plan: Json, _left: Promise<void>): Answer | Promise<Answer> => undefined,
    copy(prefix: string) {
      const filename = `${prefix}-${randomUUID()}.webp`;
      writeFileSync(join(copies, filename), fake.screen, { mode: 0o600 });
      return filename;
    },
    actions: () =>
      fake.requests.filter(({ type }) => type === "mac_action").map(({ operation }) => operation),
    stop: () => void server.close(),
  };

  async function answer(request: Json, peer: Socket): Promise<Answer> {
    switch (request.type) {
      case "health":
        return {
          type: "health",
          ok: true,
          service_socket: socketPath,
          protocol_version: 1,
          capabilities: fake.capabilities,
          desktop_env: {},
          browser_env: {
            SKY_CUA_CODEX_BROWSER_SOCKET_PATH: join(root, "sky-cua/codex-browser.sock"),
          },
        };
      case "list_windows":
        return { type: "list_windows", environment: {}, windows: fake.windows, diagnostics: [] };
      case "screenshot": {
        const index = request.display_target.display_index;
        if (index > 1) return { type: "error", code: "InvalidRequest", message: "Private" };
        await fake.beforeDisplay?.();
        fake.newest = randomUUID();
        const name = randomUUID();
        const plain = join(displays, `${name}.webp`);
        const path = fake.pointer ? join(displays, `${name}.agent-cursor.webp`) : plain;
        for (const file of new Set([plain, path]))
          writeFileSync(file, fake.screen, { mode: 0o644 });
        return {
          type: "screenshot",
          snapshot: {
            snapshot_id: fake.newest,
            environment: {
              displays: [
                { index: 0, primary: true },
                { index: 1, name: "Side", primary: false },
              ],
            },
            capture: {
              capture_scope: "display",
              display: { index },
              logical_rect: { x: index * 400, y: 0, width: 400, height: 200 },
              pixel_size: fake.size,
              inspection_image_path: path,
              model_image_format: "webp",
            },
          },
        };
      }
      case "mac_appshot":
        return (await fake.capture(request)) ?? appshot(request);
      case "mac_action":
        if (request.snapshot_id !== fake.newest) return stale;
        return (
          (await fake.act(request.operation, peer)) ?? {
            type: "mac_action",
            session_id: request.context.session_id,
            turn_id: request.context.turn_id,
            snapshot_id: request.snapshot_id,
            outcome: completed,
            ...(request.effect && { effect: fake.receipt(request) }),
          }
        );
      case "mac_sequence": {
        const left = Promise.withResolvers<void>();
        peer.once("end", () => left.resolve());
        const receipt = await fake.sequence(request.plan, left.promise);
        if (!receipt || receipt === "hang_up" || receipt.type) return receipt;
        return {
          type: "mac_sequence",
          session_id: request.context.session_id,
          turn_id: request.context.turn_id,
          snapshot_id: request.plan.snapshot_id,
          receipt,
        };
      }
      case "execute_action": {
        const { action, element_index, arguments: args, snapshot_id } = request.request;
        if (snapshot_id !== fake.newest) {
          const filename = fake.copy(`recovery-${randomUUID()}`);
          return {
            type: "app_shot_required",
            rejection: { code: "AppShotRequired", fresh_appshot: { image: { filename } } },
          };
        }
        const done = await fake.act({ kind: action, element_index, ...args }, peer);
        return done ?? { type: "execute_action", outcome: completed };
      }
      case "activate_window": {
        for (const window of fake.windows)
          window.focused = window.window_id === request.target.window_id;
        const filename = fake.copy(`destination-${randomUUID()}`);
        return {
          type: "activate_window",
          outcome: completed,
          destination_appshot: { image: { filename } },
        };
      }
      case "launch_installed_application":
        return (await fake.act({ kind: "launch", ...request }, peer)) ?? undefined;
    }
  }

  function appshot(request: Json): Json {
    const window = fake.windows.find(({ window_id }) => window_id === request.target.window_id);
    if (!window || window.pid !== request.target.pid)
      return { type: "error", code: "InvalidRequest", message: "Private title" };
    fake.newest = randomUUID();
    const filename = fake.copy(request.request_id);
    const image = { mime_type: "image/webp", size_bytes: fake.screen.length };
    return {
      type: "appshot_capture",
      result: {
        request_id: request.request_id,
        application: { name: "Fixture", ...window },
        image: { ...image, path: join(copies, filename), dimensions: fake.size },
        ax_status: "available",
        capture_scope: "window",
        capture_backend: "screen_capture_kit",
        appshot: {
          appshot_id: randomUUID(),
          surface: "desktop",
          consistency: "partial",
          window_id: window.window_id,
          title: window.title,
          bounds: fake.bounds,
          semantic_projection: { elements: fake.elements, accessibility: "available" },
          action_snapshot: {
            snapshot_id: fake.newest,
            session_id: request.context.session_id,
          },
          coverage: { semantics_complete: fake.complete },
          image: {
            ...image,
            filename,
            sha256: createHash("sha256").update(fake.screen).digest("hex"),
          },
        },
      },
    };
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let sequence = false;
    socket.on("error", () => undefined);
    // Only a sequence is still answered after its caller closed the sending side.
    socket.on("end", () => !sequence && socket.destroy());
    createInterface({ input: socket }).on("line", async (line) => {
      const request = JSON.parse(line) as Json;
      sequence = request.type === "mac_sequence";
      fake.requests.push(request);
      const response = await answer(request, socket);
      if (!response || response === "hang_up") socket.destroy();
      else socket.write(`${JSON.stringify(response)}\n`);
    });
  });
  await once(server.listen(socketPath), "listening");
  chmodSync(socketPath, 0o600);
  return fake;
}

const invoke = (name: string, args: object, signal?: AbortSignal, isCurrent = () => true) =>
  desktop.invoke(name, args, { ...(signal && { signal }), isCurrent });

async function timed(work: () => Promise<SkyDesktopResult>) {
  const from = performance.now();
  const { kind } = await work();
  return { kind, ms: performance.now() - from };
}

async function observe(args: object = {}) {
  const result = await invoke("desktop_observe", args);
  if (result.kind !== "observation") throw new Error(JSON.stringify(result));
  return result.observation;
}

function expectAction(result: SkyDesktopResult) {
  if (result.kind !== "action") throw new Error(JSON.stringify(result));
  return result;
}

const box = (y: number, x = 10, width = 100, height = 10) => ({
  bounds: { x, y, width, height, space: "stream_pixels" },
});

/** Two unlabelled rows whose neighbours look alike. */
const twinRows = (first: number, y: number) => [
  element(first, "check_box", "", { state_flags: ["ax", "toggle_on"], ...box(y) }),
  element(first + 1, "check_box", "", {
    state_flags: ["ax", "toggle_off"],
    semantic_actions: ["toggle"],
    ...box(y + 20),
  }),
  element(first + 2, "text", "", { value: "Paid", ...box(y + 40) }),
  element(first + 3, "text", "", {
    value: "Due",
    semantic_actions: ["set_value"],
    ...box(y + 60),
  }),
];

const boxAt = (x: number, y: number, width: number, height: number) => ({
  bounds: { x, y, width, height, space: "stream_pixels" },
});

const offscreen = { bounds: { x: 0, y: 500, width: 9, height: 9, space: "stream_pixels" } };

test("only the current Finder view can identify a single visible selected file", async () => {
  service.windows[0]!.app_id = "com.apple.finder";
  const file = element(0, "text", "ax_role=AXTextField", {
    value: "Report.png",
    state_flags: ["ax", "selected"],
  });
  service.elements = [file];
  const first = await observe();
  expect(desktop.fileContext?.(first.id, 0)).toEqual({
    kind: "finder",
    windowId: 7,
    name: "Report.png",
  });
  expect(desktop.fileContext?.(first.id, 1)).toBeUndefined();
  for (const other of [
    [file, { ...file, element_index: 1, value: "second.png" }],
    [{ ...file, state_flags: ["selected", "password"] }],
    [{ ...file, state_flags: ["selected", "hidden"] }],
    [{ ...file, state_flags: ["selected", "offscreen"] }],
    [{ ...file, text: { content_suppressed: true } }],
    [{ ...file, ...offscreen }],
    [{ ...file, state_flags: [] }],
  ]) {
    service.elements = other;
    expect(desktop.fileContext?.((await observe()).id, 0)).toBeUndefined();
  }
  expect(desktop.fileContext?.(first.id, 0)).toBeUndefined();
  service.elements = [file];
  service.windows[0]!.app_id = "com.example.Finder";
  desktop.invalidate?.();
  expect(desktop.fileContext?.((await observe()).id, 0)).toBeUndefined();
});

test("only Safari's visible HTTPS address can supply the private browser origin", async () => {
  service.windows[0]!.app_id = "com.apple.Safari";
  const chrome = [element(0, "window", ""), element(1, "tool_bar", "", { parent_index: 0 })];
  const field = element(2, "text", "Smart Search field in a private window", {
    parent_index: 1,
    value: "https://Example.org:443/doc?q=private",
  });
  service.elements = [...chrome, field];
  const result = await observe();
  expect(desktop.fileContext?.(result.id, 0)).toEqual({
    kind: "safari",
    originHash: createHash("sha256").update("https://example.org").digest("hex"),
  });
  expect(desktop.fileContext?.(result.id, 1)).toBeUndefined();
  for (const elements of [
    [field, { ...field, element_index: 3 }],
    [{ ...field, parent_index: 0 }],
    [{ ...field, parent_index: 4 }],
    [{ ...field, parent_index: 2 }],
    [
      element(2, "document", "", { parent_index: 1 }),
      { ...field, element_index: 3, parent_index: 2 },
    ],
    [
      element(2, "document", "", { parent_index: 0 }),
      element(3, "tool_bar", "", { parent_index: 2 }),
      { ...field, element_index: 4, parent_index: 3 },
    ],
    [{ ...field, value: "http://example.org" }],
    [{ ...field, value: "https://other@example.org" }],
    [{ ...field, state_flags: ["password"] }],
    [{ ...field, text: { truncated: true } }],
    [{ ...field, name: "Address" }],
    [{ ...field, ...offscreen }],
  ]) {
    service.elements = [...chrome, ...elements];
    expect(desktop.fileContext?.((await observe()).id, 0)).toBeUndefined();
  }
  service.elements = [...chrome, field];
  service.windows[0]!.app_id = "com.example.Safari";
  desktop.invalidate?.();
  expect(desktop.fileContext?.((await observe()).id, 0)).toBeUndefined();
});

const entry = (index: number, extra: Json = {}) =>
  element(index, "list_item", `Entry ${index} ${"x".repeat(24)}`, {
    semantic_actions: ["focus", "activate", "select"],
    bounds: { x: 1, y: index % 90, width: 90, height: 9, space: "stream_pixels" },
    ...extra,
  });
const byId = (elements: SkyDesktopElement[], id: number) => elements.find((item) => item.id === id);
const flags = (...states: string[]) => ({ state_flags: ["ax", "enabled", ...states] });
const textSize = (elements: object[]) => JSON.stringify(elements).length;
const tinyCell = (index: number) => element(index, "cell", "a", { bounds: null });

async function attempt(name: string, args: object) {
  const { id } = await observe();
  return expectAction(await invoke(name, { observation: id, ...args }));
}

/** Also collects what the host alone is told about a refusal. */
const withCause = async (name: string, args: object, signal?: AbortSignal) => {
  const causes: string[] = [];
  const result = await desktop.invoke(name, args, {
    ...(signal && { signal }),
    isCurrent: () => true,
    onCause: (cause) => void causes.push(cause),
  });
  return { causes, result };
};

const click = (observation: string) => invoke("desktop_click", { observation, x: 1, y: 1 });

async function inspect(args: object, input?: Parameters<SkyDesktop["invoke"]>[2]["input"]) {
  const result = await desktop.invoke("desktop_inspect_elements", args, {
    isCurrent: () => true,
    input,
  });
  if (result.kind !== "elements") throw new Error(JSON.stringify(result));
  return result;
}

/** Follows the cursors to the end, as a model would. */
async function inspectAll(observation: string, find?: string) {
  const pages = [await inspect({ observation, find })];
  for (let { next } = pages[0]!; next; { next } = pages.at(-1)!) {
    pages.push(await inspect({ observation, cursor: next }));
    if (pages.length > 500) throw new Error("The pages never end");
  }
  return pages;
}

const manyWindows = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    window_id: String(100 + i),
    pid: 43,
    app_id: "com.example.Paint",
    wm_class: "Paint",
    title: `Canvas ${i}`,
    focused: false,
    hidden: false,
  }));

async function until(condition: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out");
}

describe("parallel Mac reads", () => {
  test("window discovery overlaps, captures share the newest service snapshot, input waits", async () => {
    const native = skyNative(service.socketPath, async () => undefined);
    const paused = Promise.withResolvers<void>();
    let pending = 0,
      peak = 0,
      captures = 0,
      frames = 0,
      inputs = 0;
    const windows = native.listWindows;
    const capture = native.capture;
    desktop.dispose();
    desktop = skyDesktop({
      ...native,
      async listWindows(live) {
        pending++;
        peak = Math.max(peak, pending);
        try {
          await paused.promise;
          return await windows(live);
        } finally {
          pending--;
        }
      },
      async capture(window, live) {
        expect(captures++).toBe(0);
        frames++;
        try {
          return await capture(window, live);
        } finally {
          captures--;
        }
      },
    });
    service.act = () => {
      inputs++;
    };
    const reads = [
      observe({ app: "Notes" }),
      invoke("desktop_list_windows", {}),
      invoke("desktop_list_windows", { app: "Notes" }),
      observe({ app: "Notes" }),
    ];
    const action = invoke("desktop_launch_app", { bundle_id: "com.example.Notes" });
    await Bun.sleep(15);
    const first = [peak, frames, inputs];
    paused.resolve();
    const [before, list, scoped, after] = await Promise.all(reads);
    await action;
    expect(first).toEqual([4, 0, 0]);
    expect(list).toMatchObject({ kind: "windows" });
    expect(scoped).toMatchObject({ kind: "windows" });
    expect(before).toHaveProperty("id");
    expect(after).toHaveProperty("id");
    expect(frames).toBeGreaterThanOrEqual(2);
  });

  test("a focus change is a barrier for the next read, even if an earlier read is slow", async () => {
    const order: string[] = [];
    const pending = Promise.withResolvers<void>();
    const native = skyNative(service.socketPath, async () => undefined);
    desktop.dispose();
    desktop = skyDesktop({
      ...native,
      async listWindows(live) {
        order.push("list");
        if (order.length === 1) await pending.promise;
        return native.listWindows(live);
      },
      async launch() {
        order.push("launch");
        return { kind: "refused", code: "MacosAppLaunchDisabled" } as const;
      },
    });
    const batch = [
      invoke("desktop_list_windows", {}),
      invoke("desktop_launch_app", { bundle_id: "com.example.Notes" }),
      invoke("desktop_list_windows", {}),
    ];
    await Bun.sleep(10);
    expect(order).toEqual(["list"]);
    pending.resolve();
    await Promise.all(batch);
    expect(order).toEqual(["list", "launch", "list"]);
  });
});

describe("tools", () => {
  test("every tool has a closed object schema and reaches the driver", async () => {
    for (const { name, inputSchema } of desktop.tools) {
      const schema = inputSchema.toJSONSchema({ io: "input" });
      expect(schema).toMatchObject({ type: "object", additionalProperties: false });
      expect(await invoke(name, { command: "ls" })).toMatchObject({ code: "InvalidArguments" });
    }
    expect(await invoke("toString", {})).toMatchObject({ code: "InvalidArguments" });
    expect(service.requests).toEqual([]);
  });

  test("refuses an aim that is missing, partial or doubled", async () => {
    const { id } = await observe();
    for (const aim of [{}, { x: 1 }, { x: 1, y: 1, element: 0 }])
      expect(await invoke("desktop_click", { observation: id, ...aim })).toMatchObject({
        kind: "refused",
        code: "InvalidArguments",
      });
    expect(desktop.isLatest(id)).toBe(true);
  });
});

describe("selection", () => {
  test("lists every window without exclusions", async () => {
    const result = await invoke("desktop_list_windows", {});
    expect(result).toMatchObject({
      kind: "windows",
      omitted: 0,
      windows: [
        { pid: 42, window_id: 7, app: "Notes", bundle_id: "com.example.Notes", focused: true },
        { pid: 43, window_id: 8, app: "Paint" },
      ],
    });
    expect(await invoke("desktop_list_windows", { app: "paint" })).toMatchObject({
      windows: [{ window_id: 8 }],
    });
  });

  test("observes the focused window, then keeps the selected one", async () => {
    expect((await observe()).window.window_id).toBe(7);
    expect((await observe({ app: "Paint" })).window.window_id).toBe(8);
    expect((await observe()).window.window_id).toBe(8);
  });

  test("never substitutes another window for a wrong or reused identity", async () => {
    expect(await invoke("desktop_observe", { pid: 43, window_id: 7 })).toMatchObject({
      kind: "refused",
      code: "WindowNotFound",
    });
    await observe({ pid: 42, window_id: 7 });
    service.windows[0]!.pid = 99;
    expect(await invoke("desktop_observe", {})).toMatchObject({ code: "WindowNotFound" });
  });

  test("asks which window when an app has several", async () => {
    service.windows.push({ ...service.windows[1], window_id: "9", title: "Second" });
    expect(await invoke("desktop_observe", { app: "Paint" })).toMatchObject({
      kind: "refused",
      code: "AmbiguousApp",
      windows: [{ window_id: 8 }, { window_id: 9 }],
    });
  });

  test("a private image needs the complete request and copy identity", async () => {
    let foreign = "";
    service.copy = (prefix) => {
      foreign = `${prefix}-sample.webp`;
      writeFileSync(join(copies, foreign), service.screen, { mode: 0o600 });
      return foreign;
    };
    const result = await invoke("desktop_observe", {});
    expect(result.kind).toBe("refused");
    expect(readdirSync(copies)).toEqual([foreign]);
    expect(service.actions()).toEqual([]);
  });

  test("returns a transient image and bounded labels, without secure text", async () => {
    const observation = await observe();
    expect(Buffer.from(observation.png.subarray(1, 4)).toString()).toBe("PNG");
    expect(observation).toMatchObject({ width: 200, height: 100, accessibility: "complete" });
    expect(observation.elements.map(({ id }) => id)).toEqual([0, 1, 2, 3, 4]);
    expect(observation.elements[0]).toEqual({
      id: 0,
      role: "button",
      label: "Send",
      actions: ["click", "activate"],
      box: [10, 10, 40, 10],
    });
    expect(JSON.stringify(observation.elements)).not.toContain("hunter2");
    expect(readdirSync(copies)).toEqual([]);

    service.elements = Array.from({ length: 900 }, (_, i) =>
      element(i, "text", `${i} ${"x".repeat(i === 899 ? 5000 : 5)}`),
    );
    const dense = await observe();
    expect(JSON.stringify(dense.elements).length).toBeLessThanOrEqual(16_000);
    expect(dense.elements.length + dense.omitted).toBe(900);
    const found = await observe({ find: "899 " });
    expect(found.elements).toHaveLength(1);
    expect(found.elements[0]!.label!.length).toBeLessThan(210);
  });

  describe("a window with more elements than fit", () => {
    test("lists every row of a long list, the selected one in full", async () => {
      service.elements = Array.from({ length: 160 }, (_, i) =>
        entry(i, i === 158 ? { ...flags("selected"), ...offscreen } : {}),
      );
      const { elements, omitted, note } = await observe();
      expect(omitted).toBe(0);
      expect(elements.map(({ id }) => id)).toEqual(Array.from({ length: 160 }, (_, i) => i));
      expect(elements[158]).toMatchObject({ states: ["selected"], box: [0, 500, 9, 9] });
      expect(elements[158]!.brief).toBeUndefined();

      const brief = elements.filter((item) => item.brief);
      expect(brief.length).toBeGreaterThan(0);
      expect(brief.every((item) => item.label && !item.box && !item.actions)).toBe(true);
      expect(note).toContain("marked brief");
      expect(note).not.toContain("not listed");
      expect(textSize(elements)).toBeLessThanOrEqual(16_000);
    });

    test("a briefly listed element keeps its id and can be used without another look", async () => {
      service.elements = Array.from({ length: 160 }, (_, i) => entry(i));
      const { id, elements } = await observe();
      const captures = service.requests.filter(({ type }) => type === "mac_appshot").length;
      const brief = elements.findLast((item) => item.brief)!;
      expect(captures).toBe(1);
      await invoke("desktop_element", {
        observation: id,
        element: brief.id,
        operation: "activate",
      });
      const sent = service.requests.find(({ type }) => type === "execute_action")!.request;
      expect(sent.element_index).toBe(brief.id);
      expect(service.elements[sent.element_index]!.name).toBe(brief.label);
    });

    test.each(["selected", "focused"])(
      "keeps the %s element and dialogs, and counts what is left out",
      async (state) => {
        service.elements = Array.from({ length: 2000 }, (_, i) => entry(i));
        service.elements[1998] = entry(1998, { ...flags(state), ...offscreen });
        service.elements[1999] = element(1999, "dialog", "Save", offscreen);
        const { elements, omitted, note } = await observe();
        expect(elements.find(({ id }) => id === 1998)).toMatchObject({ states: [state] });
        expect(elements.find(({ id }) => id === 1999)).toMatchObject({ role: "dialog" });
        expect(omitted).toBe(2000 - elements.length);
        expect(omitted).toBeGreaterThan(0);
        expect(note).toContain(`${omitted} more elements are not listed`);
        expect(service.requests.filter(({ type }) => type === "mac_appshot")).toHaveLength(1);

        const found = await observe({ find: "Entry 1500 " });
        expect(found).toMatchObject({ omitted: 0, elements: [{ id: 1500 }] });
        expect(found.note).toBeUndefined();
      },
    );

    test("selecting everything leaves room for the visible controls", async () => {
      service.elements = [
        ...Array.from({ length: 2000 }, (_, i) => entry(i, { ...flags("selected"), ...offscreen })),
        element(2000, "button", "Move", { semantic_actions: ["click"] }),
      ];
      service.elements[2000]!.bounds = { x: 1, y: 1, width: 9, height: 9, space: "stream_pixels" };
      const { elements } = await observe();
      expect(elements.at(-1)).toMatchObject({ id: 2000, label: "Move" });
      expect(textSize(elements)).toBeLessThanOrEqual(16_000);
    });

    test("the count alone leaves nothing out, and one large element does not hide the rest", async () => {
      service.elements = Array.from({ length: 300 }, (_, i) => tinyCell(i));
      const all = await observe();
      expect(all).toMatchObject({ omitted: 0 });
      expect(all.elements).toHaveLength(300);
      expect(all.note).toBeUndefined();

      // Full budget but for a little space: the long labels do not fit, the short ones still do.
      service.elements = Array.from({ length: 400 }, (_, i) =>
        i < 390 ? element(i, "text", "y".repeat(180), { bounds: null }) : tinyCell(i),
      );
      const { elements, omitted } = await observe();
      expect(elements.some(({ label }) => label === "a")).toBe(true);
      expect(elements.length + omitted).toBe(400);
    });

    describe("with an open dialog", () => {
      const inWindow = { x: 5, y: 5, width: 50, height: 9, space: "stream_pixels" };
      const at = (parent: number | null, extra: Json = {}) => ({
        parent_index: parent,
        bounds: inWindow,
        ...extra,
      });
      /** A page that fills the budget, then a sheet with a file list before its last buttons. */
      function sheet({ page = 400, rows = 8, focus = true, extra = {} as Json } = {}) {
        const first = page + 1;
        const last = first + 5 + rows;
        service.elements = [
          element(0, "window", "Page"),
          ...Array.from({ length: page - 1 }, (_, i) => entry(i + 1, { parent_index: 0 })),
          element(page, "dialog", "", at(0)),
          element(first, "text", "Save As", {
            ...at(page),
            ...(focus && flags("focused")),
            value: "drawing.png",
            semantic_actions: ["focus", "set_value"],
          }),
          element(first + 1, "combo_box", "Where", {
            ...at(page),
            value: "Downloads",
            semantic_actions: ["click", "showmenu"],
          }),
          element(first + 2, "pane", "", at(page)),
          element(first + 3, "tree", "Files", at(first + 2)),
          ...Array.from({ length: rows }, (_, i) =>
            entry(first + 4 + i, { ...at(first + 3), role: "tree_item", ...extra }),
          ),
          element(last - 1, "button", "Cancel", { ...at(page), semantic_actions: ["click"] }),
          element(last, "button", "Save", { ...at(page), semantic_actions: ["click"] }),
        ];
        return { saveAs: first, where: first + 1, row: first + 4, cancel: last - 1, save: last };
      }
      const shown: SkyDesktopElement["box"] = [5, 5, 50, 9];

      async function expectControls(ids: ReturnType<typeof sheet>) {
        const view = await observe();
        expect(byId(view.elements, ids.saveAs)).toMatchObject({ value: "drawing.png", box: shown });
        expect(byId(view.elements, ids.where)).toMatchObject({
          value: "Downloads",
          actions: ["click", "showmenu"],
          box: shown,
        });
        for (const id of [ids.cancel, ids.save])
          expect(byId(view.elements, id)).toMatchObject({ actions: ["click"], box: shown });
        expect(textSize(view.elements)).toBeLessThanOrEqual(16_000);
        expect(view.elements.length + view.omitted).toBe(
          (await inspectAll(view.id)).flatMap(({ elements }) => elements).length,
        );
        const order = view.elements.map(({ id }) => id);
        expect(order).toEqual(order.toSorted((a, b) => a - b));
        return view;
      }

      test.each([
        ["a page of 164 elements", { page: 164, rows: 29 }],
        ["a page that fills the budget alone", {}],
        ["no focus in the dialog", { focus: false }],
        ["a very long file list", { rows: 1500 }],
        ["a whole file list selected", { rows: 1500, extra: flags("selected") }],
      ])("its controls come first and in full: %s", async (_, shape) => {
        await expectControls(sheet(shape));
      });

      test("the window behind it is still listed", async () => {
        const ids = sheet();
        const { elements } = await expectControls(ids);
        expect(elements.filter(({ id }) => id < 400).length).toBeGreaterThan(50);

        // Even when the dialog alone has more controls than fit in full.
        for (let i = 0; i < 80; i++)
          service.elements.push(
            element(ids.save + 1 + i, "button", `Choice ${i} ${"x".repeat(40)}`, {
              ...at(400),
              semantic_actions: ["click", "activate", "showmenu"],
            }),
          );
        const crowded = (await observe()).elements;
        expect(crowded.filter(({ id }) => id > ids.save)).toHaveLength(80);
        expect(crowded.some(({ id }) => id < 400)).toBe(true);
        expect(textSize(crowded)).toBeLessThanOrEqual(16_000);
      });

      test("a large selection behind it keeps its share", async () => {
        const ids = sheet();
        for (let i = 1; i < 400; i++)
          service.elements[i]!.state_flags = ["ax", "enabled", "selected"];
        const { elements } = await expectControls(ids);
        const held = elements.filter(({ states }) => states?.includes("selected"));
        expect(textSize(held)).toBeGreaterThan(7_000);
      });

      test("focus decides between two dialogs", async () => {
        const ids = sheet();
        const next = ids.save + 1;
        service.elements.push(
          element(next, "dialog", "Replace?", at(400)),
          ...Array.from({ length: 150 }, (_, i) =>
            element(next + 1 + i, "button", `Answer ${i} ${"x".repeat(60)}`, {
              ...at(next),
              semantic_actions: ["click"],
            }),
          ),
        );
        expect(byId((await observe()).elements, ids.save)?.box).toEqual(shown);
        service.elements[ids.saveAs]!.state_flags = ["ax", "enabled"];
        service.elements[next + 1]!.state_flags = ["ax", "enabled", "focused"];
        expect(byId((await observe()).elements, next + 1)?.box).toEqual(shown);
        expect(byId((await observe()).elements, next + 2)?.box).toEqual(shown);
        expect(byId((await observe()).elements, ids.save)?.box).toBeUndefined();
      });

      test.each<[string, (ids: ReturnType<typeof sheet>) => unknown]>([
        ["none", () => null],
        ["itself", ({ save }) => save],
        ["a later element", ({ save }) => save + 1],
        ["one that does not exist", () => 99_999],
      ])("a control whose parent is %s is treated as part of the window", async (_, parent) => {
        const ids = sheet();
        service.elements.push(element(ids.save + 1, "dialog", "Later", at(ids.save)));
        service.elements[ids.save]!.parent_index = parent(ids) as null;
        const { elements } = await observe();
        expect(byId(elements, ids.cancel)).toMatchObject({ box: shown });
        expect(byId(elements, ids.save)?.box).toBeUndefined();
      });

      test("hidden controls gain nothing, and protected text stays withheld", async () => {
        const ids = sheet();
        service.elements[ids.cancel]!.state_flags = ["ax", "enabled", "offscreen"];
        Object.assign(service.elements[ids.where]!, { ...flags("password"), value: "hunter2" });
        const view = await observe();
        expect(byId(view.elements, ids.cancel)?.box).toBeUndefined();
        expect(byId(view.elements, ids.save)).toMatchObject({ box: shown });
        expect(JSON.stringify({ ...view, png: undefined })).not.toContain("hunter2");
      });

      test("every element can still be reached by page, and the last control used", async () => {
        const ids = sheet();
        const { id } = await observe();
        const read = (await inspectAll(id)).flatMap(({ elements }) => elements);
        const labelled = service.elements.filter(({ name }) => name).map((e) => e.element_index);
        expect(read.map((item) => item.id)).toEqual(labelled);
        await invoke("desktop_element", {
          observation: id,
          element: ids.save,
          operation: "activate",
        });
        const sent = service.requests.find(({ type }) => type === "execute_action")!.request;
        expect(sent.element_index).toBe(ids.save);
      });
    });

    describe("with an open menu or popover", () => {
      const inWindow = { x: 5, y: 5, width: 50, height: 9, space: "stream_pixels" };
      const emptyBox = { x: 5, y: 5, width: 0, height: 0, space: "stream_pixels" };
      const shown: SkyDesktopElement["box"] = [5, 5, 50, 9];
      const at = (parent: number | null, extra: Json = {}) => ({
        parent_index: parent,
        bounds: inWindow,
        ...extra,
      });

      function crowdedWindow(page = 400) {
        return [
          element(0, "window", "Page"),
          ...Array.from({ length: page - 1 }, (_, i) =>
            i === 4
              ? element(5, "button", "Delete", { ...at(0), semantic_actions: ["click"] })
              : entry(i + 1, { parent_index: 0 }),
          ),
        ];
      }

      test.each<[string, boolean]>([
        ["with an explicit menu container", true],
        ["when an unnamed menu container was pruned", false],
      ])(
        "an open context menu ranks first in full and marks its layer (%s)",
        async (_, wrapped) => {
          const base = crowdedWindow();
          const start = base.length;
          const parent = wrapped ? start : 0;
          const first = wrapped ? start + 1 : start;
          service.elements = [
            ...base,
            ...(wrapped ? [element(start, "menu", "", at(0))] : []),
            element(first, "menu_item", "Rename", { ...at(parent), semantic_actions: ["click"] }),
            element(first + 1, "menu_item", "Delete", {
              ...at(parent),
              semantic_actions: ["click"],
            }),
            element(first + 2, "menu_item", "Move", { ...at(parent), semantic_actions: ["click"] }),
          ];

          const view = await observe();
          for (const id of [first, first + 1, first + 2])
            expect(byId(view.elements, id)).toMatchObject({
              actions: ["click"],
              box: shown,
              layer: "menu",
            });
          expect(byId(view.elements, 5)?.layer).toBeUndefined();
          expect(view.elements.filter(({ id }) => id < start).length).toBeGreaterThan(50);
          expect(textSize(view.elements)).toBeLessThanOrEqual(16_000);
          const inspected = (await inspectAll(view.id)).flatMap(({ elements }) => elements);
          expect(view.elements.length + view.omitted).toBe(inspected.length);
          expect(byId(inspected, first + 1)).toMatchObject({ label: "Delete", layer: "menu" });
          expect(byId(inspected, 5)?.layer).toBeUndefined();
        },
      );

      test.each<[string, Json, Json]>([
        ["offscreen container", flags("offscreen"), {}],
        ["hidden container", flags("hidden"), {}],
        ["collapsed container", flags("collapsed"), {}],
        ["zero-size container", { bounds: emptyBox }, {}],
        ["container with no visible items", { bounds: null }, flags("offscreen")],
      ])("a closed context menu is ignored (%s)", async (_, menuExtra, itemExtra) => {
        const base = crowdedWindow();
        const menu = base.length;
        service.elements = [
          ...base,
          element(menu, "menu", "Context", at(0, menuExtra)),
          element(menu + 1, "menu_item", "Delete", {
            ...at(menu, itemExtra),
            semantic_actions: ["click"],
          }),
        ];

        const { elements } = await observe();
        expect(byId(elements, menu + 1)?.box).toBeUndefined();
        expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
      });

      test.each<[string, boolean]>([
        ["with a menu container", true],
        ["with pruned menu container", false],
      ])("an open pop-up button menu ranks first and marks its items (%s)", async (_, wrapped) => {
        const base = crowdedWindow();
        const popup = base.length;
        const menu = popup + 1;
        const first = wrapped ? menu + 1 : menu;
        const itemParent = wrapped ? menu : popup;
        service.elements = [
          ...base,
          element(popup, "combo_box", "Format", {
            ...at(0),
            ...flags("expanded"),
            value: "PNG",
            semantic_actions: ["click", "collapse", "showmenu"],
          }),
          ...(wrapped ? [element(menu, "menu", "", at(popup))] : []),
          element(first, "menu_item", "PNG", { ...at(itemParent), semantic_actions: ["click"] }),
          element(first + 1, "menu_item", "JPEG", {
            ...at(itemParent),
            semantic_actions: ["click"],
          }),
          element(first + 2, "menu_item", "Delete", {
            ...at(itemParent),
            semantic_actions: ["click"],
          }),
        ];

        const { elements } = await observe();
        for (const id of [first, first + 1, first + 2])
          expect(byId(elements, id)).toMatchObject({
            actions: ["click"],
            box: shown,
            layer: "menu",
          });
        expect(byId(elements, popup)?.layer).toBeUndefined();
        expect(byId(elements, 5)?.layer).toBeUndefined();
      });

      test.each<[string, boolean, Json, Json]>([
        ["collapsed trigger with menu container", true, flags("collapsed"), {}],
        ["collapsed trigger with pruned menu", false, flags("collapsed"), {}],
        ["unexpanded trigger with offscreen menu", true, {}, flags("offscreen")],
        ["unexpanded trigger with zero-size menu", true, {}, { bounds: emptyBox }],
      ])(
        "a closed pop-up button menu is ignored (%s)",
        async (_, wrapped, triggerExtra, menuExtra) => {
          const base = crowdedWindow();
          const popup = base.length;
          const menu = popup + 1;
          const first = wrapped ? menu + 1 : menu;
          const itemParent = wrapped ? menu : popup;
          service.elements = [
            ...base,
            element(popup, "combo_box", "Format", {
              ...at(0, triggerExtra),
              value: "PNG",
              semantic_actions: ["click", "expand", "showmenu"],
            }),
            ...(wrapped ? [element(menu, "menu", "", at(popup, menuExtra))] : []),
            element(first, "menu_item", "PNG", { ...at(itemParent), semantic_actions: ["click"] }),
            element(first + 1, "menu_item", "JPEG", {
              ...at(itemParent),
              semantic_actions: ["click"],
            }),
          ];

          const { elements } = await observe();
          expect(byId(elements, first)?.box).toBeUndefined();
          expect(byId(elements, first + 1)?.box).toBeUndefined();
          expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
        },
      );

      test("an open popover ranks its own controls first, marks them, and ignores closed submenus inside it", async () => {
        const base = crowdedWindow();
        const pop = base.length;
        const list = pop + 1;
        const rowCount = 400;
        const after = list + 1 + rowCount;
        service.elements = [
          ...base,
          element(pop, "popover", "Inspector", at(0)),
          element(list, "list", "Presets", at(pop)),
          ...Array.from({ length: rowCount }, (_, i) =>
            entry(list + 1 + i, { ...at(list), role: "list_item" }),
          ),
          element(after, "combo_box", "Format", {
            ...at(pop),
            ...flags("collapsed"),
            value: "PNG",
            semantic_actions: ["click", "expand"],
          }),
          element(after + 1, "menu", "", at(after)),
          element(after + 2, "menu_item", "TIFF", {
            ...at(after + 1),
            semantic_actions: ["click"],
          }),
          element(after + 3, "text", "Secret", {
            ...at(pop),
            ...flags("password"),
            value: "hunter2",
            semantic_actions: ["focus", "set_value"],
          }),
          element(after + 4, "button", "Hidden", {
            ...at(pop),
            ...flags("hidden"),
            semantic_actions: ["click"],
          }),
          element(after + 5, "button", "Delete", { ...at(pop), semantic_actions: ["click"] }),
        ];

        const view = await observe();
        expect(byId(view.elements, after)).toMatchObject({
          label: "Format",
          box: shown,
          layer: "popover",
        });
        expect(byId(view.elements, after + 5)).toMatchObject({
          label: "Delete",
          actions: ["click"],
          box: shown,
          layer: "popover",
        });
        expect(byId(view.elements, after + 2)?.box).toBeUndefined();
        expect(byId(view.elements, after + 2)?.layer).toBeUndefined();
        expect(byId(view.elements, after + 4)?.box).toBeUndefined();
        expect(byId(view.elements, 5)?.layer).toBeUndefined();
        expect(JSON.stringify({ ...view, png: undefined })).not.toContain("hunter2");
      });

      test.each<[string, Json, Json, Json]>([
        ["hidden popover", {}, flags("hidden"), {}],
        ["offscreen popover", {}, flags("offscreen"), {}],
        ["collapsed popover", {}, flags("collapsed"), {}],
        ["collapsed anchor button", flags("collapsed"), {}, {}],
        ["zero-size popover", {}, { bounds: emptyBox }, {}],
        ["popover with only offscreen controls", {}, { bounds: null }, flags("offscreen")],
      ])("a closed popover is ignored (%s)", async (_, anchorExtra, popExtra, buttonExtra) => {
        const base = crowdedWindow();
        const anchor = base.length;
        const pop = anchor + 1;
        service.elements = [
          ...base,
          element(anchor, "button", "Info", {
            ...at(0, anchorExtra),
            semantic_actions: ["click"],
          }),
          element(pop, "popover", "Inspector", at(anchor, popExtra)),
          element(pop + 1, "button", "Apply", {
            ...at(pop, buttonExtra),
            semantic_actions: ["click"],
          }),
        ];

        const { elements } = await observe();
        expect(byId(elements, pop + 1)?.box).toBeUndefined();
        expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
      });

      test("a popover containing only a collapsed menu is not treated as open", async () => {
        const base = crowdedWindow();
        const pop = base.length;
        service.elements = [
          ...base,
          element(pop, "popover", `Inspector ${"x".repeat(40)}`, {
            ...at(0),
            semantic_actions: ["click"],
          }),
          element(pop + 1, "menu", "Format", at(pop, flags("collapsed"))),
          element(pop + 2, "menu_item", "PNG", { ...at(pop + 1), semantic_actions: ["click"] }),
        ];

        const { elements } = await observe();
        expect(byId(elements, pop)?.box).toBeUndefined();
        expect(byId(elements, pop + 2)?.box).toBeUndefined();
        expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
      });

      test("the permanent menu bar and its menus are ignored", async () => {
        const base = crowdedWindow();
        const bar = base.length;
        service.elements = [
          ...base,
          element(bar, "menu_bar", "", at(0)),
          element(bar + 1, "menu_item", "File", {
            ...at(bar),
            ...flags("selected"),
            semantic_actions: ["click"],
          }),
          element(bar + 2, "menu", "", at(bar + 1)),
          element(bar + 3, "menu_item", "Export", {
            ...at(bar + 2),
            semantic_actions: ["click"],
          }),
          element(bar + 4, "menu_item", "Edit", { ...at(bar), semantic_actions: ["click"] }),
        ];

        const { elements } = await observe();
        expect(byId(elements, bar + 3)?.box).toBeUndefined();
        expect(byId(elements, bar + 4)?.box).toBeUndefined();
        expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
      });

      test("when several overlays are open, the topmost goes first", async () => {
        // Nested submenu beats a crowded parent menu even when the parent item is selected.
        const base = crowdedWindow();
        const menu = base.length;
        const parentCount = 150;
        const sub = menu + 1 + parentCount;
        service.elements = [
          ...base,
          element(menu, "menu", "", at(0)),
          ...Array.from({ length: parentCount }, (_, i) =>
            element(menu + 1 + i, "menu_item", `Parent ${i} ${"x".repeat(60)}`, {
              ...at(menu),
              ...(i === parentCount - 1 && flags("selected")),
              semantic_actions: ["click"],
            }),
          ),
          element(sub, "menu", "", at(sub - 1)),
          element(sub + 1, "menu_item", "Copy Link", { ...at(sub), semantic_actions: ["click"] }),
          element(sub + 2, "menu_item", "AirDrop", { ...at(sub), semantic_actions: ["click"] }),
        ];
        const nested = (await observe()).elements;
        expect(byId(nested, sub + 1)).toMatchObject({ box: shown, layer: "menu" });
        expect(byId(nested, sub + 2)).toMatchObject({ box: shown, layer: "menu" });
        expect(byId(nested, menu + 1)?.box).toBeUndefined();

        // An open menu beats a crowded popover even while a field inside the popover holds focus.
        const pop = base.length;
        const popCount = 150;
        const ctx = pop + 1 + popCount;
        service.elements = [
          ...base,
          element(pop, "popover", "Options", at(0)),
          ...Array.from({ length: popCount }, (_, i) =>
            element(pop + 1 + i, i === 0 ? "text" : "button", `Option ${i} ${"x".repeat(60)}`, {
              ...at(pop),
              ...(i === 0 && flags("focused")),
              semantic_actions: ["click"],
            }),
          ),
          element(ctx, "menu", "", at(0)),
          element(ctx + 1, "menu_item", "Duplicate", { ...at(ctx), semantic_actions: ["click"] }),
          element(ctx + 2, "menu_item", "Delete", { ...at(ctx), semantic_actions: ["click"] }),
        ];
        const menuOverPop = (await observe()).elements;
        expect(byId(menuOverPop, ctx + 1)).toMatchObject({ box: shown, layer: "menu" });
        expect(byId(menuOverPop, ctx + 2)).toMatchObject({ box: shown, layer: "menu" });
        expect(byId(menuOverPop, pop + 1)?.layer).toBe("popover");
        expect(byId(menuOverPop, pop + 2)?.box).toBeUndefined();

        // Among two sibling popovers, focus wins; without focus, the later (topmost) one wins.
        const popA = base.length;
        const popB = popA + 1 + popCount;
        service.elements = [
          ...base,
          element(popA, "popover", "First", at(0)),
          ...Array.from({ length: popCount }, (_, i) =>
            element(popA + 1 + i, "button", `First ${i} ${"x".repeat(60)}`, {
              ...at(popA),
              semantic_actions: ["click"],
            }),
          ),
          element(popB, "popover", "Second", at(0)),
          element(popB + 1, "button", "Top Choice", { ...at(popB), semantic_actions: ["click"] }),
        ];
        const laterPop = (await observe()).elements;
        expect(byId(laterPop, popB + 1)).toMatchObject({ box: shown, layer: "popover" });
        expect(byId(laterPop, popA + 1)?.box).toBeUndefined();

        service.elements[popA + 1]!.state_flags = ["ax", "enabled", "focused"];
        const focusedPop = (await observe()).elements;
        expect(byId(focusedPop, popA + 1)).toMatchObject({ box: shown, layer: "popover" });
        expect(byId(focusedPop, popA + 2)).toMatchObject({ box: shown, layer: "popover" });
        expect(byId(focusedPop, popB + 1)?.box).toBeUndefined();

        // A nested popover beats its focused parent popover.
        service.elements[popB]!.parent_index = popA;
        const nestedPop = (await observe()).elements;
        expect(byId(nestedPop, popB + 1)).toMatchObject({ box: shown, layer: "popover" });
        expect(byId(nestedPop, popA + 2)?.box).toBeUndefined();

        // An open pop-up menu inside a dialog beats the dialog while leaving dialog controls unmarked.
        const dlg = base.length;
        const dlgMenu = dlg + 1 + popCount;
        service.elements = [
          ...base,
          element(dlg, "dialog", "Save", at(0)),
          ...Array.from({ length: popCount }, (_, i) =>
            element(dlg + 1 + i, i === 0 ? "text" : "button", `Field ${i} ${"x".repeat(60)}`, {
              ...at(dlg),
              ...(i === 0 && flags("focused")),
              semantic_actions: ["click"],
            }),
          ),
          element(dlgMenu, "menu", "", at(dlg)),
          element(dlgMenu + 1, "menu_item", "Downloads", {
            ...at(dlgMenu),
            semantic_actions: ["click"],
          }),
        ];
        const menuInDialog = (await observe()).elements;
        expect(byId(menuInDialog, dlgMenu + 1)).toMatchObject({ box: shown, layer: "menu" });
        expect(byId(menuInDialog, dlg + 1)?.layer).toBeUndefined();
        expect(byId(menuInDialog, dlg + 2)?.box).toBeUndefined();
      });

      test("label text never makes a plain control count as a menu or popover", async () => {
        const base = crowdedWindow();
        const decoy = base.length;
        service.elements = [
          ...base,
          element(decoy, "group", "menu", {
            ...at(0),
            description: "ax_role=AXPopover open menu popover",
          }),
          element(decoy + 1, "button", "open popover menu_item", {
            ...at(decoy),
            description: "ax_role=AXMenuItem",
            semantic_actions: ["click"],
          }),
        ];

        const { elements } = await observe();
        expect(byId(elements, decoy + 1)?.box).toBeUndefined();
        expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
      });
    });

    test("an unlabelled field is still told apart by its value when listed briefly", async () => {
      service.elements = Array.from({ length: 160 }, (_, i) =>
        entry(i, { name: null, value: `Value ${i} ${"v".repeat(24)}` }),
      );
      const { elements } = await observe();
      const brief = elements.find((item) => item.brief)!;
      expect(brief.value).toStartWith(`Value ${brief.id} `);
    });

    test("a brief entry never carries a secure value", async () => {
      service.elements = Array.from({ length: 160 }, (_, i) =>
        entry(i, { ...flags("password"), value: "hunter2" }),
      );
      const observation = await observe();
      expect(observation.elements.some(({ brief }) => brief)).toBe(true);
      expect(JSON.stringify({ ...observation, png: undefined })).not.toContain("hunter2");
    });
  });

  describe("reading on in the same capture", () => {
    test("reaches every element a large selection crowded out, without asking the service", async () => {
      service.elements = Array.from({ length: 2000 }, (_, i) =>
        entry(i, i < 1500 ? { ...flags("selected"), ...offscreen } : {}),
      );
      const { id, omitted, note } = await observe();
      expect(omitted).toBeGreaterThan(0);
      expect(note).toContain("desktop_inspect_elements");
      const before = service.requests.length;

      const pages = await inspectAll(id);
      const read = pages.flatMap(({ elements }) => elements);
      expect(read.map((item) => item.id)).toEqual(Array.from({ length: 2000 }, (_, i) => i));
      expect(read.every((item) => item.label && item.actions && item.box && !item.brief)).toBe(
        true,
      );
      expect(pages.every(({ elements }) => textSize(elements) <= 16_000)).toBe(true);
      expect(pages.at(-1)).toMatchObject({ remaining: 0 });
      let seen = 0;
      for (const { elements, remaining } of pages) {
        seen += elements.length;
        expect(remaining).toBe(2000 - seen);
      }
      expect(service.requests).toHaveLength(before);

      // Nothing was spent, so an element found this way can be used at once.
      expectAction(
        await invoke("desktop_element", { observation: id, element: 1999, operation: "activate" }),
      );
    });

    test("find narrows the pages, and its cursor keeps that filter", async () => {
      service.elements = Array.from({ length: 600 }, (_, i) =>
        entry(i, i % 2 ? { role: "cell" } : {}),
      );
      const { id } = await observe();
      const pages = await inspectAll(id, "CELL");
      expect(pages.length).toBeGreaterThan(1);
      expect(pages.flatMap(({ elements }) => elements).map((item) => item.id)).toEqual(
        Array.from({ length: 300 }, (_, i) => i * 2 + 1),
      );
      const cursor = pages[0]!.next;
      expect(await inspect({ observation: id, find: "CELL", cursor })).toEqual(pages[1]!);
      expect(
        await invoke("desktop_inspect_elements", { observation: id, find: "row", cursor }),
      ).toMatchObject({ kind: "refused", code: "UnknownCursor" });
    });

    test("gives a long filename whole where the observation shortens it", async () => {
      const name = `${"Quarterly report ".repeat(14)}final.pdf`;
      service.elements = [element(0, "list_item", name)];
      const { id, elements, note } = await observe();
      expect(elements[0]!.label).toEndWith("…");
      expect(note).toContain("Longer labels and values are cut");
      expect((await inspect({ observation: id })).elements[0]!.label).toBe(name);
    });

    test("an element larger than a page continues until its text and actions are complete", async () => {
      const value = `${'"quoted"\n😀'.repeat(4000)}end`;
      const actions = ["set_value", "focus"];
      service.elements = [
        element(0, "button", "Before"),
        element(1, "text", "Body", {
          text: { content: value, truncated: true },
          semantic_actions: actions,
        }),
        element(2, "button", "After"),
      ];
      const { id } = await observe();
      const pages = await inspectAll(id);
      const body = pages.flatMap(({ elements }) => elements).filter((item) => item.id === 1);
      expect(pages.every(({ elements }) => textSize(elements) <= 16_000)).toBe(true);
      expect(body.length).toBeGreaterThan(2);
      expect(body.every((item) => item.truncated)).toBe(true);
      expect(body.map((item) => item.value ?? "").join("")).toBe(value);
      expect(
        body.every((item) => !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(item.value ?? "")),
      ).toBe(true);
      expect(body.flatMap((item) => item.actions ?? [])).toEqual(actions);
      expect(body.map((item) => !!item.partial)).toEqual(body.map((_, i) => i < body.length - 1));
      expect(body.map((item) => !!item.continued)).toEqual(body.map((_, i) => i > 0));
      expect(pages.at(-1)!.elements.at(-1)).toMatchObject({ id: 2, label: "After" });
    });

    test("never shows or matches a secure value", async () => {
      service.elements = [
        element(0, "text", "Passphrase", {
          ...flags("password"),
          value: "hunter2",
          text: { truncated: true },
        }),
        element(1, "text", "Token", {
          text: { content: "hunter2", content_suppressed: true, truncated: true },
        }),
      ];
      const { id } = await observe();
      const { elements } = await inspect({ observation: id });
      expect(elements.map(({ label }) => label)).toEqual(["Passphrase", "Token"]);
      expect(JSON.stringify(elements)).not.toContain("hunter2");
      expect(elements.some((item) => item.truncated)).toBe(false);
      expect(await inspect({ observation: id, find: "hunter2" })).toMatchObject({
        elements: [],
        remaining: 0,
      });
    });

    test("a repeated cursor gives the same page, and one from another observation is refused", async () => {
      service.elements = Array.from({ length: 600 }, (_, i) => entry(i));
      const old = await observe();
      const { next: cursor } = await inspect({ observation: old.id });
      const page = await inspect({ observation: old.id, cursor });
      expect(await inspect({ observation: old.id, cursor })).toEqual(page);

      const { id } = await observe();
      for (const foreign of [cursor, "made-up"])
        expect(
          await invoke("desktop_inspect_elements", { observation: id, cursor: foreign }),
        ).toMatchObject({ kind: "refused", code: "UnknownCursor" });
      for (const observation of [old.id, "made-up"])
        expect(await invoke("desktop_inspect_elements", { observation, cursor })).toMatchObject({
          kind: "refused",
          code: "StaleObservation",
        });
    });

    test("an action before it in the same batch retires the observation", async () => {
      const { id } = await observe();
      const [, read] = await Promise.all([
        click(id),
        invoke("desktop_inspect_elements", { observation: id }),
      ]);
      expect(read).toMatchObject({ kind: "refused", code: "StaleObservation" });
    });

    test("cursors survive an action the service refused before input", async () => {
      service.elements = Array.from({ length: 600 }, (_, i) => entry(i));
      const { id } = await observe();
      const { next: cursor } = await inspect({ observation: id });
      service.act = () => ({ type: "error", code: "InvalidRequest", message: "Private" });
      expect(await invoke("desktop_press_key", { observation: id, key: "Nope" })).toMatchObject({
        kind: "refused",
      });
      expect((await inspect({ observation: id, cursor })).elements.length).toBeGreaterThan(0);
    });

    test("waits while the caller speaks, then answers from the same capture", async () => {
      const { id } = await observe();
      const before = service.requests.length;
      const quiet = Promise.withResolvers<boolean>();
      let answered = false;
      const reading = inspect(
        { observation: id },
        { ready: () => quiet.promise, dispatchable: () => true, speechEpoch: () => 1 },
      ).finally(() => (answered = true));
      await Bun.sleep(15);
      expect(answered).toBe(false);
      quiet.resolve(true);
      expect((await reading).elements).toHaveLength(5);
      expect(service.requests).toHaveLength(before);
    });

    test("gives nothing once the grant ends, even during a hold, and a retry can succeed", async () => {
      const { id } = await observe();
      const before = service.requests.length;
      let current = true;
      const quiet = Promise.withResolvers<boolean>();
      const held = desktop.invoke(
        "desktop_inspect_elements",
        { observation: id },
        {
          isCurrent: () => current,
          input: { ready: () => quiet.promise, dispatchable: () => true, speechEpoch: () => 0 },
        },
      );
      await Bun.sleep(5);
      current = false;
      quiet.resolve(true);
      expect(await held).toEqual({ kind: "cancelled", dispatched: false });
      expect(
        await invoke("desktop_inspect_elements", { observation: id }, AbortSignal.abort()),
      ).toEqual({ kind: "cancelled", dispatched: false });
      expect((await inspect({ observation: id })).elements).toHaveLength(5);
      expect(service.requests).toHaveLength(before);

      desktop.dispose();
      expect(await invoke("desktop_inspect_elements", { observation: id })).toEqual({
        kind: "cancelled",
        dispatched: false,
      });
    });
  });

  test("a long window list says what it leaves out and can be continued", async () => {
    service.windows = manyWindows(230);
    const refused = await invoke("desktop_observe", { app: "Paint" });
    expect(refused).toMatchObject({ code: "AmbiguousApp", windowsOmitted: 130 });

    const ids: number[] = [];
    const counts: number[] = [];
    for (let skip: number | undefined = 0; skip !== undefined;) {
      const page = await invoke("desktop_list_windows", { app: "Paint", skip });
      if (page.kind !== "windows") throw new Error(JSON.stringify(page));
      ids.push(...page.windows.map(({ window_id }) => window_id));
      counts.push(page.omitted);
      skip = page.next;
    }
    expect(ids).toEqual(Array.from({ length: 230 }, (_, i) => 100 + i));
    // The last page alone does not show every window, so it must not read as a complete list.
    expect(counts).toEqual([130, 130, 200]);
  });

  test("refuses an image of another window", async () => {
    service.capture = async () => {
      service.capture = () => undefined;
      const { pid, window_id } = service.windows[1]!;
      service.windows[0]!.window_id = window_id;
      service.windows[0]!.pid = pid;
      return undefined;
    };
    const result = await invoke("desktop_observe", {});
    expect(result).toMatchObject({ kind: "refused" });
    expect(JSON.stringify(result)).not.toContain("Private");
  });
});

describe("input", () => {
  test("sends each native operation to the exact observed window", async () => {
    service.elements[0]!.bounds = { x: -20, y: 80, width: 60, height: 60, space: "stream_pixels" };
    const calls: [string, object, Action[]][] = [
      [
        "desktop_click",
        { x: 5, y: 6, button: "right" },
        [{ kind: "click", x: 5, y: 6, mouse_button: "right", click_count: 1 }],
      ],
      [
        "desktop_click",
        { element: 0, clicks: 2 },
        [{ kind: "click", x: 20, y: 90, mouse_button: "left", click_count: 2 }],
      ],
      ["desktop_move", { x: 1, y: 2 }, [{ kind: "move", x: 1, y: 2 }]],
      [
        "desktop_drag",
        { from_x: 1, from_y: 2, to_x: 3, to_y: 4 },
        [{ kind: "drag", from_x: 1, from_y: 2, to_x: 3, to_y: 4 }],
      ],
      [
        "desktop_draw",
        {
          points: [
            { x: 1, y: 1 },
            { x: 9, y: 1 },
            { x: 9, y: 9 },
          ],
        },
        [
          { kind: "drag", from_x: 1, from_y: 1, to_x: 9, to_y: 1 },
          { kind: "drag", from_x: 9, from_y: 1, to_x: 9, to_y: 9 },
        ],
      ],
      [
        "desktop_scroll",
        { x: 4, y: 4, direction: "down", notches: 2 },
        Array.from({ length: 2 }, () => ({ kind: "scroll", x: 4, y: 4, direction: "down" })),
      ],
      ["desktop_press_key", { key: "Cmd+S" }, [{ kind: "press_key", key: "Cmd+S" }]],
      ["desktop_type_text", { text: "hi" }, [{ kind: "type_text", text: "hi" }]],
      [
        "desktop_set_value",
        { element: 1, value: "x" },
        [{ kind: "set_value", element_index: 1, value: "x" }],
      ],
    ];
    let { id } = await observe();
    for (const [name, args, operations] of calls) {
      const before = service.actions().length;
      const result = expectAction(await invoke(name, { observation: id, ...args }));
      expect(service.actions().slice(before)).toEqual(operations);
      expect(result).toMatchObject({ action: name, completed: true, effect: "unchanged" });
      id = result.observation!.id;
    }
    const sent = service.requests.filter(({ type }) => type === "mac_action");
    expect(sent.every(({ window }) => window.window_id === "7" && window.pid === 42)).toBe(true);
    expect(new Set(sent.map(({ context }) => context.session_id)).size).toBe(1);
    expect(new Set(sent.map(({ context }) => context.turn_id)).size).toBe(sent.length);
  }, 30_000);

  test("tells an attempt from a visible change and from a verified result", async () => {
    const first = await observe();
    const unchanged = expectAction(
      await invoke("desktop_click", { observation: first.id, x: 1, y: 1 }),
    );
    expect(unchanged).toMatchObject({ completed: true, effect: "unchanged" });
    expect(unchanged.proof).toBeUndefined();

    service.act = () => void (service.screen = screens[1]);
    const changed = expectAction(
      await invoke("desktop_click", { observation: unchanged.observation!.id, x: 1, y: 1 }),
    );
    expect(changed).toMatchObject({ completed: true, effect: "changed" });
    expect(changed.proof).toBeUndefined();

    service.act = ({ value }) => void (service.elements[1]!.value = value);
    const verified = expectAction(
      await invoke("desktop_set_value", {
        observation: changed.observation!.id,
        element: 1,
        value: "Bye",
      }),
    );
    expect(verified).toMatchObject({
      effect: "verified",
      proof: { kind: "value", observed: "Bye" },
    });
    expect(JSON.stringify({ ...verified, observation: undefined })).not.toContain("Private");
  });

  test("a value that differs from the requested one is not verified", async () => {
    service.act = () => void (service.elements[1]!.value = "Other");
    const { id } = await observe();
    expect(
      await invoke("desktop_set_value", { observation: id, element: 1, value: "Bye" }),
    ).toMatchObject({ completed: true, effect: "changed" });
  });

  test("compares numeric values as numbers", async () => {
    const slider: Json = element(0, "slider", "Volume", { numeric_value: { current: 20 } });
    service.elements = [slider];
    service.act = () => void (slider.numeric_value.current = 35);
    const { id } = await observe();
    expect(
      await invoke("desktop_set_value", { observation: id, element: 0, value: "35.0" }),
    ).toMatchObject({ effect: "verified", proof: { kind: "value", observed: "35" } });
  });

  test("verifies typed text only in the focused field that gained it", async () => {
    service.act = ({ text }) => void (service.elements[1]!.value += text);
    const { id } = await observe();
    const typed = expectAction(
      await invoke("desktop_type_text", { observation: id, text: " there" }),
    );
    expect(typed.proof).toEqual({ kind: "text", observed: "Hello there" });

    service.act = () => void (service.elements[0]!.name = "Sent there");
    expect(
      await invoke("desktop_type_text", { observation: typed.observation!.id, text: " there" }),
    ).toMatchObject({ effect: "changed" });
  });

  test("a list that slides its next row into place proves nothing about the changed row", async () => {
    // The app ignores the input while the list moves down by one row.
    service.act = () => {
      const loaded = [element(0, "image", "New", box(0)), element(1, "text", "Loaded", box(0))];
      service.elements = [...loaded, ...twinRows(2, 20)];
    };
    for (const [tool, args] of [
      ["desktop_element", { element: 1, operation: "toggle" }],
      ["desktop_set_value", { element: 3, value: "Paid" }],
    ] as const) {
      service.elements = twinRows(0, 0);
      const { id } = await observe();
      const { proof } = expectAction(await invoke(tool, { observation: id, ...args }));
      expect(proof).toBeUndefined();
    }
  });

  test("operates controls through Accessibility and verifies their state", async () => {
    service.act = ({ kind }) =>
      void (kind === "toggle_element" && (service.elements[2]!.state_flags = ["ax", "toggle_on"]));
    const { id } = await observe();
    const toggled = expectAction(
      await invoke("desktop_element", { observation: id, element: 2, operation: "toggle" }),
    );
    expect(toggled).toMatchObject({
      effect: "verified",
      proof: { kind: "state", observed: "toggle_on" },
    });
    await invoke("desktop_element", {
      observation: toggled.observation!.id,
      element: 0,
      operation: "perform",
      action: "increment",
    });
    const sent = service.requests.filter(({ type }) => type === "execute_action");
    expect(sent.map(({ request }) => request)).toMatchObject([
      { action: "toggle_element", element_index: 2, arguments: {} },
      { action: "perform_action", element_index: 0, arguments: { action_name: "increment" } },
    ]);
  });

  describe("selection evidence", () => {
    const plainFlags = ["ax", "enabled"];
    /** Two rows with the same label, a button in the first and a sidebar selection. */
    const rows = () => [
      element(0, "list_item", "sample.txt", { ...box(10), semantic_actions: ["select"] }),
      element(1, "text", "sample.txt", box(11, 12, 60, 8)),
      element(2, "button", "Remove", { ...box(10, 90, 20), semantic_actions: ["click"] }),
      element(3, "list_item", "sample.txt", { ...box(30), semantic_actions: ["select"] }),
      element(4, "list_item", "Sidebar", {
        ...box(60),
        state_flags: [...plainFlags, "selected"],
      }),
    ];
    const select = (...indexes: number[]): undefined => {
      service.screen = screens[1];
      for (const index of indexes)
        service.elements[index]!.state_flags = [...plainFlags, "selected"];
    };
    beforeEach(() => void (service.elements = rows()));

    const proven = { effect: "verified", proof: { kind: "state", observed: "selected" } };

    test.each<[string, string, object]>([
      ["the select operation", "desktop_element", { element: 0, operation: "select" }],
      ["the activate operation", "desktop_element", { element: 0, operation: "activate" }],
      ["a click on the row", "desktop_click", { element: 0 }],
      ["a click on its label", "desktop_click", { element: 1 }],
      ["a click at a point", "desktop_click", { x: 80, y: 15 }],
    ])("%s is verified by the same readback", async (_name, tool, args) => {
      service.act = () => select(0);
      const result = await attempt(tool, args);
      expect(result).toMatchObject(proven);
      expect(JSON.stringify(result.proof)).not.toContain("sample");
    });

    test("a selection that replaces another, or also marks the cell, is verified", async () => {
      service.act = () => {
        service.elements[4]!.state_flags = plainFlags;
        select(0, 1);
      };
      expect(await attempt("desktop_click", { element: 0 })).toMatchObject(proven);
    });

    test("the row is still recognized when selecting it adds other elements", async () => {
      service.act = () => {
        select(0);
        service.elements.unshift(element(0, "button", "Share", box(90)));
        for (const [index, item] of service.elements.entries()) item.element_index = index;
      };
      expect(await attempt("desktop_click", { element: 0 })).toMatchObject(proven);
    });

    test("an activation names its row, whatever control sits at the row's center", async () => {
      service.elements[2]!.bounds = box(10, 50, 20).bounds;
      service.act = () => select(0);
      expect(await attempt("desktop_element", { element: 0, operation: "activate" })).toMatchObject(
        proven,
      );

      // The same geometry stays ambiguous for a click, which would reach that control.
      service.elements = rows();
      service.elements[2]!.bounds = box(10, 50, 20).bounds;
      service.screen = screens[0];
      const clicked = await attempt("desktop_click", { element: 0 });
      expect(clicked.effect).toBe("changed");
      expect(clicked.proof).toBeUndefined();
    });

    test.each<[string, number, () => undefined]>([
      ["the control inside the row", 2, () => select(0)],
      ["another row", 0, () => select(3)],
      ["more rows than the one named", 0, () => select(0, 3)],
      ["a row that was already selected", 4, () => select()],
    ])("an activation proves nothing for %s", async (_name, target, change) => {
      service.act = change;
      const result = await attempt("desktop_element", { element: target, operation: "activate" });
      expect(result.effect).toBe("changed");
      expect(result.proof).toBeUndefined();
    });

    test.each<[string, object, () => undefined]>([
      ["only the pixels changed", { element: 0 }, () => select()],
      ["another row with the same label was selected", { element: 0 }, () => select(3)],
      ["more than the target was selected", { element: 0 }, () => select(0, 3)],
      ["the target was already selected", { element: 4 }, () => select()],
      ["a button in the row was the target", { element: 2 }, () => select(0)],
      ["the click asked to open it", { element: 0, clicks: 2 }, () => select(0)],
      ["the click asked for its menu", { element: 0, button: "right" }, () => select(0)],
      [
        "the row moved",
        { element: 0 },
        () => {
          select(0);
          service.elements[0]!.bounds = box(20).bounds;
        },
      ],
      [
        "another item took the row's place",
        { element: 0 },
        () => {
          select(0);
          service.elements[1]!.name = "other.txt";
        },
      ],
      [
        "the selected element was not there before",
        { x: 80, y: 80 },
        () => {
          select();
          service.elements.push(
            element(5, "list_item", "New", { ...box(75), state_flags: ["ax", "selected"] }),
          );
        },
      ],
    ])("a click proves nothing when %s", async (_name, args, change) => {
      service.act = change;
      const result = await attempt("desktop_click", args);
      expect(result.effect).toBe("changed");
      expect(result.proof).toBeUndefined();
    });

    test("a click that changes nothing is not a selection", async () => {
      const result = await attempt("desktop_click", { element: 0 });
      expect(result.effect).toBe("unchanged");
      expect(result.proof).toBeUndefined();
    });

    test("a key has no target, so a selection after it is only a change", async () => {
      service.act = () => select(0);
      const result = await attempt("desktop_press_key", { key: "Down" });
      expect(result.effect).toBe("changed");
      expect(result.proof).toBeUndefined();
    });

    test("a spent observation cannot claim the selection it caused", async () => {
      service.act = () => select(0);
      const { id } = await observe();
      expectAction(await invoke("desktop_click", { observation: id, element: 0 }));
      expect(await invoke("desktop_click", { observation: id, element: 0 })).toMatchObject({
        kind: "refused",
        code: "StaleObservation",
      });
      expect(service.actions()).toHaveLength(1);
    });
  });

  test("reports a window the action closed", async () => {
    service.act = () => void service.windows.shift();
    const { id } = await observe();
    const result = expectAction(
      await invoke("desktop_press_key", { observation: id, key: "Cmd+W" }),
    );
    expect(result).toMatchObject({
      effect: "changed",
      proof: { kind: "window_closed" },
      windows: [],
    });
    expect(result.observation).toBeUndefined();
  });

  test("reports a window the action opened", async () => {
    service.act = () =>
      void service.windows.push({ ...service.windows[0], window_id: "11", title: "Save" });
    const { id } = await observe();
    expect(await invoke("desktop_press_key", { observation: id, key: "Cmd+S" })).toMatchObject({
      effect: "unchanged",
      windows: [{ window_id: 7 }, { window_id: 11 }],
    });
  });

  test.each(["Cmd+Up", "Cmd+[", "Cmd+C", "Option+Cmd+V", "Cmd+Shift+G", "Backspace"])(
    "passes %s to the service unchanged, once per press",
    async (key) => {
      const { id } = await observe();
      expectAction(await invoke("desktop_press_key", { observation: id, key, times: 2 }));
      expect(service.actions()).toEqual([
        { kind: "press_key", key },
        { kind: "press_key", key },
      ]);
    },
  );

  test("says that a delivered key may have an effect the window does not show", async () => {
    const first = await observe();
    const quiet = expectAction(
      await invoke("desktop_press_key", { observation: first.id, key: "Cmd+C" }),
    );
    expect(quiet).toMatchObject({ completed: true, effect: "unchanged" });
    expect(quiet.note).toContain("was delivered");
    expect(quiet.proof).toBeUndefined();

    // A click that changes nothing, and a key that visibly did something, need no such note.
    const clicked = expectAction(await click(quiet.observation!.id));
    expect(clicked).toMatchObject({ effect: "unchanged" });
    expect(clicked.note).toBeUndefined();
    service.act = () => void (service.screen = screens[1]);
    const changed = expectAction(
      await invoke("desktop_press_key", { observation: clicked.observation!.id, key: "Down" }),
    );
    expect(changed.effect).toBe("changed");
    expect(changed.note).toBeUndefined();
  });

  test.each<[string, object, boolean]>([
    ["desktop_click", { element: 0 }, false],
    ["desktop_click", { x: 30, y: 15 }, true],
    ["desktop_element", { element: 0, operation: "activate" }, true],
  ])(
    "a button still present after %s can have an external effect (%j)",
    async (name, args, animated) => {
      const { id } = await observe();
      if (animated)
        service.act = () => {
          service.screen = screens[1];
          service.elements[0]!.state_flags = ["ax", "focused", "enabled"];
        };
      const sent = expectAction(await invoke(name, { observation: id, ...args }));
      expect(sent.effect).toBe(animated ? "changed" : "unchanged");
      expect(sent.proof).toBeUndefined();
      expect(sent.buttonStillVisible).toBe(true);
      expect(sent.note).toContain("download");
      expect(sent.note).not.toContain("Send");
      const sends = () =>
        service.requests.filter(({ type }) => type === "mac_action" || type === "execute_action");
      expect(sends()).toHaveLength(1);
      expect(await invoke(name, { observation: id, ...args })).toMatchObject({
        kind: "refused",
        code: "StaleObservation",
      });
      expect(sends()).toHaveLength(1);
    },
  );

  test.each([
    "different",
    "menu",
    "occluded",
    "offscreen",
    "hidden",
    "removed",
    "right",
    "other title",
  ])("no remaining-button hint with %s controls", async (change) => {
    if (change === "menu") service.elements[0]!.role = "menu_item";
    if (change === "occluded")
      service.elements.push(
        element(5, "button", "Other", {
          bounds: service.elements[0]!.bounds,
          semantic_actions: ["click"],
        }),
      );
    const { id } = await observe();
    service.act = () => {
      service.screen = screens[1];
      if (change === "different") service.elements[0]!.name = "Continue";
      if (change === "offscreen" || change === "hidden")
        service.elements[0]!.state_flags = [change];
      if (change === "removed") service.elements = [];
      if (change === "other title") service.windows[0]!.title = "Receipt";
    };
    const result = expectAction(
      await invoke("desktop_click", {
        observation: id,
        element: 0,
        ...(change === "right" && { button: "right" }),
      }),
    );
    expect(result.buttonStillVisible).toBeUndefined();
    expect(result.note).toBeUndefined();
  });

  test.each(["point", "element", "activation", "perform", "double"])(
    "an animated button cannot be pressed again by %s to check the outcome",
    async (kind) => {
      service.elements[0]!.name = "private-action";
      service.elements[1]!.value = "private-name";
      service.act = () => {
        service.screen = screens[1];
      };
      const sent = await attempt("desktop_click", { element: 0 });
      expect(sent.buttonStillVisible).toBe(true);
      await invoke("desktop_list_windows", {});
      const { id: other } = await observe({ app: "Paint" });
      expect(other).not.toEqual(sent.observation!.id);
      service.elements[0]!.state_flags = ["enabled", "focused"];
      service.screen = screens[0];
      const { id } = await observe({ app: "Notes" });
      const call =
        kind === "activation" || kind === "perform" ? "desktop_element" : "desktop_click";
      const args =
        kind === "activation"
          ? { element: 0, operation: "activate" }
          : kind === "perform"
            ? { element: 0, operation: "perform", action: "AXPress" }
            : kind === "element"
              ? { element: 0 }
              : { x: 29, y: 14, clicks: kind === "double" ? 2 : 1 };
      const blocked = await invoke(call, { observation: id, ...args });
      expect(blocked).toMatchObject({ kind: "refused", code: "ButtonAlreadyPressed" });
      expect(JSON.stringify(blocked)).not.toMatch(/private-|proof|success/iu);
      expect(
        service.requests.filter(({ type }) => type === "mac_action" || type === "execute_action"),
      ).toHaveLength(1);
      expect(desktop.isLatest(id)).toBe(true);
      const stalePress = await invoke(call, {
        observation: sent.observation!.id,
        ...args,
        repeat_for: "requested_repeat",
      });
      expect(stalePress).toMatchObject({ kind: "refused", code: "StaleObservation" });
      const denied = await invoke(
        call,
        { observation: id, ...args, repeat_for: "requested_repeat" },
        undefined,
        () => false,
      );
      expect(denied).toMatchObject({ kind: "cancelled", dispatched: false });
      expect(
        service.requests.filter(({ type }) => type === "mac_action" || type === "execute_action"),
      ).toHaveLength(1);
    },
  );

  test("button recognition survives renumbering and ignores changes to suppressed values", async () => {
    service.act = () => {
      service.screen = screens[1];
    };
    const sent = await attempt("desktop_click", { element: 0 });
    expect(sent.buttonStillVisible).toBe(true);
    service.elements[3]!.value = "do not trust this";
    service.elements[3]!.semantic_actions = ["set_value"];
    service.elements.unshift(tinyCell(0));
    for (const [index, item] of service.elements.entries()) item.element_index = index;
    const { id } = await observe();
    const result = await invoke("desktop_element", {
      element: 1,
      operation: "activate",
      observation: id,
    });
    expect(result).toMatchObject({ kind: "refused", code: "ButtonAlreadyPressed" });
    expect(JSON.stringify(result)).not.toContain("do not trust");
    expect(
      service.requests.filter(({ type }) => type === "mac_action" || type === "execute_action"),
    ).toHaveLength(1);
  });

  test("an uncertain button delivery stays uncertain after a new observation, with no silent retry", async () => {
    service.act = () => "hang_up";
    const uncertain = await attempt("desktop_click", { element: 0 });
    expect(uncertain).toMatchObject({ completed: false, effect: "unknown" });
    service.act = () => undefined;
    const { id } = await observe();
    const result = await invoke("desktop_click", { observation: id, x: 29, y: 14 });
    expect(result).toMatchObject({ kind: "refused", code: "ButtonDeliveryUncertain" });
    expect(JSON.stringify(result)).not.toContain("was already pressed");
    for (const repeat_for of ["requested_repeat", "verified_no_effect"]) {
      expect(
        await invoke("desktop_element", {
          observation: id,
          element: 0,
          operation: "activate",
          repeat_for,
        }),
      ).toMatchObject({ kind: "refused", code: "ButtonDeliveryUncertain" });
    }
    expect(service.actions()).toHaveLength(1);
  });

  test("an intentional button repeat must be distinct from another attempt to see what happened", async () => {
    const activated = await attempt("desktop_element", { element: 0, operation: "activate" });
    expect(activated.buttonStillVisible).toBe(true);
    const observation = activated.observation!.id;
    const press = (repeat_for?: string) =>
      invoke("desktop_click", { observation, element: 0, ...(repeat_for && { repeat_for }) });
    expect(await press()).toMatchObject({ code: "ButtonAlreadyPressed" });
    expect(await press("check_again")).toMatchObject({ code: "InvalidArguments" });
    expect(await press("requested_repeat")).toMatchObject({ kind: "action", completed: true });
    const id = (await observe()).id;
    expect(
      await invoke("desktop_element", {
        observation: id,
        element: 0,
        operation: "activate",
        repeat_for: "verified_no_effect",
      }),
    ).toMatchObject({ kind: "action", completed: true });
    const requests = service.requests.filter(
      ({ type }) => type === "mac_action" || type === "execute_action",
    );
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests)).not.toContain("repeat_for");
  });

  test("a verified checkbox change makes a new button operation, and switching back restores the guard", async () => {
    await attempt("desktop_click", { element: 0 });
    for (const setting of ["toggle_on", "toggle_off"]) {
      service.act = ({ kind }) => {
        if (kind === "toggle_element") service.elements[2]!.state_flags = ["ax", setting];
      };
      expect(await attempt("desktop_element", { element: 2, operation: "toggle" })).toMatchObject({
        effect: "verified",
        proof: { kind: "state", observed: setting },
      });
      const { id } = await observe();
      const sent = await invoke("desktop_click", { observation: id, element: 0 });
      expect(sent).toMatchObject(
        setting === "toggle_on"
          ? { kind: "action", completed: true }
          : { kind: "refused", code: "ButtonAlreadyPressed" },
      );
    }
    expect(service.actions()).toHaveLength(2);
    expect(service.requests.filter(({ type }) => type === "execute_action")).toHaveLength(2);
  });

  test("a new selected row changes a button operation, while focus and the button's own selection do not", async () => {
    const row = element(4, "row", "Second source", { semantic_actions: ["select"] });
    service.elements[4] = row;
    await attempt("desktop_click", { element: 0 });
    row.state_flags = ["ax", "focused"];
    service.elements[0]!.state_flags = ["enabled", "selected", "focused"];
    service.elements[3]!.state_flags = ["ax", "password", "selected", "toggle_on"];
    const { id } = await observe();
    expect(await invoke("desktop_click", { observation: id, element: 0 })).toMatchObject({
      kind: "refused",
      code: "ButtonAlreadyPressed",
    });
    row.state_flags = ["ax", "selected"];
    expect(await attempt("desktop_click", { element: 0 })).toMatchObject({ completed: true });
    expect(service.actions()).toHaveLength(2);
  });

  test("a changed field, title or window identifies a different button operation, even with identical pixels", async () => {
    await attempt("desktop_click", { element: 0 });
    service.elements[1]!.value = "new-name";
    await attempt("desktop_click", { element: 0 });
    service.windows[0]!.title = "other form";
    await attempt("desktop_click", { element: 0 });
    const { id } = await observe({ app: "Paint" });
    expectAction(await invoke("desktop_click", { observation: id, element: 0 }));
    expect(service.actions()).toHaveLength(4);
  });

  test("a refusal before delivery does not spend the button, and a fresh run has no old presses", async () => {
    const { id } = await observe();
    service.act = () => ({ type: "error", code: "PermissionRequired", message: "private" });
    expect(await invoke("desktop_click", { observation: id, element: 0 })).toMatchObject({
      code: "PermissionRequired",
    });
    service.act = () => undefined;
    expectAction(await invoke("desktop_click", { observation: id, element: 0 }));
    desktop.dispose();
    desktop = skyDesktop(skyNative(service.socketPath, async () => undefined));
    await attempt("desktop_click", { element: 0 });
    expect(service.actions()).toHaveLength(3);
  });

  test("a window that changed its title is read again before its contents are offered", async () => {
    const { id } = await observe();
    let reads = 0;
    service.act = () => {
      service.windows[0]!.title = "Parent";
      service.capture = () => {
        // The title arrives first. The old contents are still drawn under it.
        if (++reads === 2) service.elements = [element(0, "row", "Sibling")];
        return undefined;
      };
    };
    const result = expectAction(
      await invoke("desktop_press_key", { observation: id, key: "Cmd+Up" }),
    );
    expect(result).toMatchObject({
      effect: "changed",
      observation: { window: { window_id: 7, title: "Parent" }, elements: [{ label: "Sibling" }] },
    });
    expect(reads).toBe(2);
    expect(desktop.isLatest(result.observation!.id)).toBe(true);
    expect(await click(id)).toMatchObject({ code: "StaleObservation" });
    expectAction(await click(result.observation!.id));
  });

  test("a refused gesture can replan after a fresh view and changed coordinates without claiming a dialog", async () => {
    const denial = {
      type: "error",
      code: "ActionRequiresPhysicalInput",
      message: "private diagnostic",
    };
    service.act = () => denial;
    const first = await observe();
    const drag = (observation: string, x: number) =>
      invoke("desktop_drag", { observation, from_x: x, from_y: 10, to_x: x + 10, to_y: 30 });
    const result = await drag(first.id, 3);
    expect(result).toMatchObject({ kind: "refused", code: "ActionRequiresPhysicalInput" });
    expect(result).not.toHaveProperty("repeatedGesture");

    const next = await observe();
    const repeated = await invoke("desktop_draw", {
      observation: next.id,
      points: [
        { x: 12, y: 15 },
        { x: 39, y: 19 },
      ],
    });
    expect(repeated).toMatchObject({ kind: "refused", repeatedGesture: true });
    expect(JSON.stringify(repeated)).not.toContain("private diagnostic");
    expect(desktop.isLatest(next.id)).toBe(true);
    service.act = () => undefined;
    expectAction(await drag(next.id, 11));
    service.act = () => denial;
    expect(await drag((await observe()).id, 5)).not.toHaveProperty("repeatedGesture");
    desktop.invalidate?.();
    expect(await drag((await observe()).id, 5)).not.toHaveProperty("repeatedGesture");
    expect(service.actions()).toHaveLength(5);

    const other = await observe({ app: "Paint" });
    expect(await drag(other.id, 5)).not.toHaveProperty("repeatedGesture");
    service.act = () => ({ ...denial, code: "PermissionRequired" });
    expect(await drag(other.id, 5)).not.toHaveProperty("repeatedGesture");
    expect(await drag(other.id, 11)).toMatchObject({
      kind: "refused",
      code: "PermissionRequired",
      repeatedGesture: true,
    });
  });

  test("keeps the observation when the choice or the service refuses before input", async () => {
    const { id } = await observe();
    for (const [args, code] of [
      [{ x: 200, y: 1 }, "PointOutsideImage"],
      [{ element: 4 }, "ElementNotVisible"],
      [{ element: 5 }, "UnknownElement"],
    ] as const)
      expect(await invoke("desktop_click", { observation: id, ...args })).toMatchObject({ code });
    expect(service.actions()).toEqual([]);

    service.act = () => ({
      type: "error",
      code: "ActionRequiresPhysicalInput",
      message: "Private",
    });
    const blocked = await invoke("desktop_click", { observation: id, x: 1, y: 1 });
    expect(blocked).toMatchObject({
      kind: "refused",
      code: "ActionRequiresPhysicalInput",
      reason: expect.stringContaining("That input was refused"),
    });
    expect(JSON.stringify(blocked)).not.toContain("answer any dialog");
    service.act = () => ({ type: "error", code: "InvalidRequest", message: "Private" });
    const refusal = await invoke("desktop_press_key", { observation: id, key: "Nope" });
    expect(refusal).toMatchObject({
      kind: "refused",
      code: "InvalidRequest",
      reason: expect.stringContaining("key or chord"),
    });
    expect(await invoke("desktop_click", { observation: id, x: 1, y: 1 })).toMatchObject({
      code: "InvalidRequest",
      reason: expect.not.stringContaining("key"),
    });
    expect(JSON.stringify(refusal)).not.toContain("Private");
    service.act = () => undefined;
    expectAction(await invoke("desktop_press_key", { observation: id, key: "Tab" }));
  });
});

describe("the name field of a native save sheet", () => {
  const size = { width: 1440, height: 792 };
  const name = "quarterly-signal-map.excalidraw";
  const editable = ["focus", "set_value", "showmenu", "confirm"];
  const pressable = ["click", "focus", "activate"];
  let parts: Record<string, Json>;

  beforeEach(async () => {
    service.size = size;
    service.screen = Buffer.from(
      await pixel.resize(size.width, size.height).webp({ quality: 10 }).bytes(),
    );
    service.act = ({ value, text }) => void (parts.field!.value = value ?? text);
  });

  /** Adds a control in tree order. Its parent is named, so a later change cannot misplace it. */
  function add(key: string, parent: string | null, role: string, label: string, extra: Json = {}) {
    parts[key] = element(service.elements.length, role, label, {
      parent_index: parent && parts[parent]!.element_index,
      ...extra,
    });
    service.elements.push(parts[key]);
  }

  /** The control boxes come from an observed Brave sheet. The page behind it is synthetic. */
  function compact() {
    parts = {};
    service.elements = [];
    add("window", null, "window", "Drawing", boxAt(0, 0, 1440, 792));
    add("page", "window", "document", "Drawing", boxAt(0, 88, 1440, 704));
    add("pageText", "page", "text", "Behind the sheet", boxAt(560, 340, 300, 20));
    add("sheet", "window", "dialog", "save", boxAt(535, 291, 370, 210));
    add("whereLabel", "sheet", "text", "Where:", boxAt(574, 415, 54, 18));
    const where = { value: "Downloads", semantic_actions: pressable };
    add("where", "sheet", "combo_box", "Where:", { ...where, ...boxAt(634, 411, 200, 26) });
    add("expand", "sheet", "button", "", {
      ...boxAt(840, 411, 26, 26),
      semantic_actions: [...pressable, "expand"],
    });
    add("message", "sheet", "text", "", boxAt(554, 310, 181, 18));
    add("label", "sheet", "text", "Save As:", boxAt(574, 342, 54, 18));
    add("field", "sheet", "text", "ax_role=AXTextField", {
      ...boxAt(634, 338, 232, 26),
      value: "signal-dash-flow.excalidraw",
      state_flags: ["ax", "enabled", "focused"],
      semantic_actions: editable,
    });
    add("tagsLabel", "sheet", "text", "Tags:", boxAt(574, 378, 54, 18));
    add("tags", "sheet", "text", "", { ...boxAt(634, 374, 232, 27), semantic_actions: editable });
    add("cancel", "sheet", "button", "Cancel", {
      ...boxAt(728, 456, 76, 26),
      semantic_actions: pressable,
    });
    add("save", "sheet", "button", "Save", {
      ...boxAt(810, 456, 76, 26),
      semantic_actions: pressable,
    });
  }

  function expanded() {
    compact();
    const move = (key: string, ...place: Parameters<typeof boxAt>) =>
      Object.assign(parts[key]!, boxAt(...place));
    move("sheet", 320, 120, 800, 600);
    move("message", 340, 132, 181, 18);
    move("cancel", 944, 680, 76, 26);
    move("save", 1026, 680, 76, 26);
    add("split", "sheet", "pane", "", boxAt(320, 450, 800, 220));
    add("sidebar", "split", "tree", "Sidebar", boxAt(320, 450, 160, 220));
    add("favorite", "sidebar", "text", "Documents", boxAt(340, 460, 120, 18));
    add("files", "split", "table", "Files", boxAt(480, 490, 640, 180));
    add("file", "files", "text", "", { value: "old.excalidraw", ...boxAt(500, 500, 300, 18) });
    add("search", "split", "text", "Search", {
      ...boxAt(900, 455, 200, 26),
      semantic_actions: editable,
    });
    add("folder", "sheet", "button", "New Folder", {
      ...boxAt(340, 680, 100, 26),
      semantic_actions: pressable,
    });
  }

  /** The service's own words for each part, where the sheet's parts have identifiers. */
  const described = {
    sheet: "ax_role=AXSheet identifier=save-panel",
    label: "ax_role=AXStaticText identifier=nameFieldLabel",
    field: "ax_role=AXTextField identifier=saveAsNameTextField",
    cancel: "ax_role=AXButton identifier=CancelButton",
    save: "ax_role=AXButton identifier=OKButton",
  };

  /** The labels, text and boxes that Sky CUA 0.12.14 reported for a native sheet over a page. */
  function identified() {
    compact();
    for (const [key, description] of Object.entries(described))
      parts[key]!.description = description;
    const old = "signal-dash-flow.excalidraw";
    Object.assign(parts.field!, { name: null, value: old, text: { content: old } });
    service.act = ({ value, text }) => {
      const content = value ?? text;
      Object.assign(parts.field!, { value: content, text: { content, truncated: false } });
    };
  }

  async function set(key = "field", value = name) {
    const { id } = await observe();
    return expectAction(
      await invoke("desktop_set_value", {
        observation: id,
        element: parts[key]!.element_index,
        value,
      }),
    );
  }
  async function type(text = name) {
    const { id } = await observe();
    return expectAction(await invoke("desktop_type_text", { observation: id, text }));
  }

  /** Leaves only what is behind the sheet. */
  function dismiss() {
    service.elements = service.elements.slice(0, parts.sheet!.element_index);
  }
  async function press(args: object = {}, tool = "desktop_click", key = "save") {
    const { id } = await observe();
    const target = parts[key]!.element_index;
    return invoke(tool, { observation: id, element: target, ...args });
  }
  const pressOpen = (args: object = {}, tool = "desktop_click") => press(args, tool, "open");

  describe.each([
    ["compact", compact],
    ["expanded", expanded],
    ["identified", identified],
  ])("%s", (_kind, open) => {
    beforeEach(open);

    test("a set name is marked", async () => {
      expect((await set()).proof).toEqual({ kind: "value", observed: name, fileNameField: true });
    });

    test("a typed name that replaced the old one is marked", async () => {
      expect((await type()).proof).toEqual({ kind: "text", observed: name, fileNameField: true });
    });

    test("no other field is marked", async () => {
      for (const key of ["tags", ...(parts.search ? ["search"] : [])]) {
        service.act = ({ value, text }) => void (parts[key]!.value = value ?? text);
        expect((await set(key)).proof).toEqual({ kind: "value", observed: name });
        parts[key]!.value = null;
        parts.field!.state_flags = ["ax", "enabled"];
        parts[key]!.state_flags = ["ax", "enabled", "focused"];
        expect((await type()).proof).toEqual({ kind: "text", observed: name });
      }
    });
  });

  test("a set name is marked while a page button behind the sheet reports the focus", async () => {
    identified();
    add("pageButton", "page", "button", "Export", {
      ...boxAt(200, 600, 80, 30),
      state_flags: ["ax", "enabled", "focused"],
      semantic_actions: pressable,
    });
    expect((await set()).proof).toEqual({ kind: "value", observed: name, fileNameField: true });
    // Typing goes wherever the focus is, so two holders leave it unclear.
    expect((await type("other.excalidraw")).proof).toEqual({
      kind: "text",
      observed: "other.excalidraw",
    });
  });

  describe.each(Object.entries(described))("the description of the %s", (key, right) => {
    const [role, identifier] = right.split(" ");
    const wrong: [string, Json][] = [
      ["another identifier", { description: `${role} identifier=other` }],
      ["a longer identifier", { description: `${right}2` }],
      ["an empty identifier", { description: `${role} identifier=` }],
      ["another role", { description: `ax_role=AXGroup ${identifier}` }],
      ["only another role", { description: "ax_role=AXGroup" }],
      ["only the identifier", { description: identifier }],
      ["the reverse order", { description: `${identifier} ${role}` }],
      ["other letter case", { description: right.toLowerCase() }],
      ["a subrole", { description: `${role} subrole=AXSecureTextField ${identifier}` }],
      ["a placeholder", { description: `placeholder=Password ${right}` }],
      ["text before it", { description: `Password ${right}` }],
      ["text after it", { description: `${right} Password` }],
      ["a second line", { description: `${right}\n` }],
      ["its place taken by the name", { name: right, description: null }],
      ["the same words as the name", { name: right }],
      ...Object.entries(described)
        .filter(([other]) => other !== key)
        .map(([other, description]): [string, Json] => [`that of the ${other}`, { description }]),
    ];

    test.each(wrong)("does not count with %s", async (_what, change) => {
      identified();
      Object.assign(parts[key]!, change);
      for (const act of [set, type]) {
        Object.assign(parts.field!, { value: "old.txt", text: { content: "old.txt" } });
        const { effect, proof } = await act();
        expect(effect).toBe("verified");
        expect(proof).toEqual({ kind: act === set ? "value" : "text", observed: name });
      }
    });

    test("must count before and after", async () => {
      identified();
      const act = service.act;
      service.act = (...action) => {
        parts[key]!.description = `${role} identifier=other`;
        return act(...action);
      };
      expect((await set()).proof).toEqual({ kind: "value", observed: name });
    });
  });

  test.each(["label", "cancel", "save"] as const)(
    "a second %s with another identifier leaves the sheet unclear",
    async (key) => {
      identified();
      const { role, name: label } = parts[key]!;
      add("twin", "sheet", role, label, {
        ...boxAt(574, 440, 54, 18),
        description: described[key].replace(/=\w+$/u, "=other"),
      });
      expect((await set()).proof).toEqual({ kind: "value", observed: name });
    },
  );

  test.each([
    ["cut", { truncated: true }],
    ["withheld", { content_suppressed: true }],
    ["different", { content: "other.txt" }],
  ])("an identified field with %s text is not marked", async (_what, text) => {
    identified();
    parts.field!.text = { ...parts.field!.text, ...text };
    expect((await set()).proof?.fileNameField).toBeUndefined();
  });

  /** A row that loads above a part moves every later control down by one. */
  function shift(above: string) {
    const at = parts[above]!.element_index as number;
    const later = service.elements.slice(at);
    for (const part of service.elements)
      if (part.parent_index != null && part.parent_index >= at) part.parent_index += 1;
    for (const part of later) part.element_index += 1;
    const row = element(at, "text", "Drawings", {
      parent_index: parts.sheet!.element_index,
      ...boxAt(545, 470, 60, 18),
    });
    service.elements.splice(at, 0, row);
  }

  test("a set name keeps its receipt when a row loads above the field", async () => {
    identified();
    const act = service.act;
    service.act = (...action) => {
      shift("label");
      return act(...action);
    };
    const { effect, proof } = await set();
    expect(effect).toBe("verified");
    expect(proof).toEqual({ kind: "value", observed: name, fileNameField: true });
  });

  test("a shifted field has no receipt when two controls could be it, or none", async () => {
    identified();
    const act = service.act;
    service.act = (...action) => {
      shift("label");
      add("twin", "sheet", "text", parts.field!.name, { ...parts.field!, value: action[0].value });
      return act(...action);
    };
    expect((await set()).proof).toBeUndefined();
    identified();
    service.act = (...action) => {
      shift("label");
      Object.assign(parts.field!, boxAt(634, 360, 232, 26));
      return act(...action);
    };
    expect((await set()).proof).toBeUndefined();
  });

  test("an empty name can be filled while Save is still disabled", async () => {
    compact();
    parts.field!.value = "";
    parts.save!.state_flags = ["ax"];
    service.act = ({ text }) => {
      parts.field!.value = text;
      parts.save!.state_flags = ["ax", "enabled"];
    };
    expect((await type()).proof?.fileNameField).toBe(true);
  });

  test("a long name stays marked although its shown proof is cut", async () => {
    compact();
    const long = `${"a".repeat(240)}.txt`;
    const { proof } = await set("field", long);
    expect(proof).toEqual({
      kind: "value",
      observed: `${"a".repeat(200)}…`,
      fileNameField: true,
    });
  });

  /** Each leaves the action itself verified, so only the mark is lost. */
  const unproven: [string, () => void][] = [
    ["no sheet", () => (parts.sheet!.role = "pane")],
    ["another sheet", () => (parts.sheet!.name = "export settings")],
    ["a sheet outside a window", () => (parts.window!.role = "pane")],
    ["a page dialog", () => (parts.sheet!.parent_index = parts.page!.element_index)],
    [
      "a document in the sheet",
      () => {
        parts.message!.role = "document";
        parts.field!.parent_index = parts.message!.element_index;
      },
    ],
    ["a missing parent", () => (parts.field!.parent_index = null)],
    ["a forward parent", () => (parts.field!.parent_index = parts.save!.element_index)],
    ["a cyclic parent", () => (parts.sheet!.parent_index = parts.sheet!.element_index)],
    ["no label", () => (parts.label!.name = null)],
    ["another label", () => (parts.label!.name = "Password:")],
    ["a longer label", () => (parts.label!.name = "Save As: password")],
    ["a label with other text", () => (parts.label!.value = "Password:")],
    ["an editable label", () => (parts.label!.semantic_actions = editable)],
    ["a page label", () => (parts.label!.parent_index = parts.page!.element_index)],
    ["a contradictory label", () => (parts.label!.description = "Password:")],
    ["a hidden sheet", () => parts.sheet!.state_flags.push("hidden")],
    ["a hidden label", () => parts.label!.state_flags.push("hidden")],
    ["a label above", () => Object.assign(parts.label!, boxAt(634, 316, 54, 18))],
    ["a label on the next row", () => Object.assign(parts.label!, boxAt(574, 354, 54, 18))],
    ["a label on the right", () => Object.assign(parts.label!, boxAt(870, 342, 30, 18))],
    ["a distant label", () => Object.assign(parts.label!, boxAt(540, 342, 54, 18))],
    ["two labels", () => add("twin", "sheet", "text", "Save As:", boxAt(574, 440, 54, 18))],
    [
      "a second text on the row",
      () => add("other", "sheet", "text", "Tags:", boxAt(600, 342, 20, 18)),
    ],
    ["a field that names itself", () => (parts.field!.name = "Password")],
    ["a field described otherwise", () => (parts.field!.description = "Tags")],
    ["a secure field", () => (parts.field!.name = "ax_role=AXSecureTextField")],
    ["another role", () => (parts.field!.role = "combo_box")],
    ["a hidden field", () => parts.field!.state_flags.push("hidden")],
    ["an invisible field", () => parts.field!.state_flags.push("invisible")],
    ["an offscreen field", () => parts.field!.state_flags.push("offscreen")],
    ["a disabled field", () => (parts.field!.state_flags = ["ax", "focused"])],
    ["a field without a box", () => (parts.field!.bounds = null)],
    ["a cut-off field", () => (service.size = { ...size, width: 800 })],
    ["a field that cannot be set", () => (parts.field!.semantic_actions = ["focus"])],
    ["truncated text", () => (parts.field!.text = { truncated: true })],
    ["no Save button", () => (parts.save!.name = "Upload")],
    ["a disabled Save button", () => (parts.save!.state_flags = ["ax"])],
    ["two Save buttons", () => add("twin", "sheet", "button", "Save", boxAt(640, 456, 76, 26))],
    ["a disabled Cancel button", () => (parts.cancel!.state_flags = ["ax"])],
    ["no Cancel button", () => (parts.cancel!.role = "text")],
    ["a page's buttons", () => (parts.save!.parent_index = parts.page!.element_index)],
  ];

  test.each(unproven)("%s is not marked", async (what, change) => {
    compact();
    change();
    if (what === "a cut-off field")
      service.screen = Buffer.from(await pixel.resize(800, 792).webp({ quality: 10 }).bytes());
    for (const act of [set, type]) {
      parts.field!.value = "old.txt";
      const { effect, proof } = await act();
      expect(effect).toBe("verified");
      expect(proof).toEqual({ kind: act === set ? "value" : "text", observed: name });
    }
  });

  test.each([
    ["the sheet", () => (parts.sheet!.name = "open")],
    ["the label", () => (parts.label!.name = "Tags:")],
    ["the Save button", () => (parts.save!.name = "Send")],
  ])("%s must match before and after", async (_what, change) => {
    compact();
    service.act = ({ value }) => {
      parts.field!.value = value;
      change();
    };
    expect((await set()).proof).toEqual({ kind: "value", observed: name });

    // The sheet that is right now was something else when the action was chosen.
    compact();
    const right = structuredClone(service.elements);
    change();
    service.act = ({ value }) => {
      right[parts.field!.element_index]!.value = value;
      service.elements = right;
    };
    expect((await set()).proof?.fileNameField).toBeUndefined();
  });

  test("a moved sheet is another sheet", async () => {
    compact();
    service.act = ({ value }) => {
      parts.field!.value = value;
      parts.sheet!.bounds = { ...parts.sheet!.bounds, x: 500 };
    };
    expect((await set()).proof).toEqual({ kind: "value", observed: name });
  });

  test("typing needs one clear focus", async () => {
    for (const key of ["tags", "pageText", "save"]) {
      compact();
      parts[key]!.state_flags.push("focused");
      expect((await type()).proof).toEqual({ kind: "text", observed: name });
    }
    compact();
    // Containers of the focused field can report the focus as well.
    for (const key of ["window", "sheet"]) parts[key]!.state_flags.push("focused");
    expect((await type()).proof?.fileNameField).toBe(true);
  });

  test("only the whole name counts", async () => {
    compact();
    service.act = ({ text }) => void (parts.field!.value += text);
    expect(await type(" copy")).toMatchObject({ effect: "verified" });
    expect((await type(" copy")).proof?.fileNameField).toBeUndefined();

    // These are equal enough for the action's own proof.
    service.act = () => void (parts.field!.value = "cafe\u0301");
    expect((await set("field", "caf\u00e9")).proof).toEqual({
      kind: "value",
      observed: "cafe\u0301",
    });
    service.act = () => {
      parts.field!.value = "35";
      parts.field!.numeric_value = { current: 35 };
    };
    expect((await set("field", "35.0")).proof).toEqual({ kind: "value", observed: "35" });
  });

  test.each(["", "two\nlines", "tab\tbed"])("%j is not a file name", async (value) => {
    compact();
    expect((await set("field", value)).proof).toEqual({ kind: "value", observed: value });
  });

  test("a contradictory readback is not marked", async () => {
    compact();
    service.act = ({ value }) => void (parts.field!.text = { content: value });
    expect((await set()).proof).toEqual({ kind: "value", observed: name });
  });

  test.each([
    ["mismatched", () => (parts.field!.value = "other.txt")],
    ["missing", () => (parts.field!.value = null)],
    ["withheld", () => (parts.field!.text = { content_suppressed: true })],
    ["protected", () => parts.field!.state_flags.push("password")],
  ])("a %s readback proves nothing", async (_what, change) => {
    for (const act of [set, type]) {
      compact();
      service.act = () => void change();
      expect((await act()).proof).toBeUndefined();
    }
  });

  test("an incomplete tree is not marked", async () => {
    compact();
    service.complete = false;
    expect((await set()).proof).toEqual({ kind: "value", observed: name });
  });

  test("other actions in the sheet are not marked", async () => {
    compact();
    parts.field!.state_flags = ["ax", "enabled"];
    service.act = () => void parts.field!.state_flags.push("focused");
    const { id } = await observe();
    const focus = { observation: id, element: parts.field!.element_index, operation: "focus" };
    expect(expectAction(await invoke("desktop_element", focus)).proof).toEqual({
      kind: "state",
      observed: "focused",
    });
  });

  describe("a dismissed panel", () => {
    beforeEach(() => {
      identified();
      service.act = () => void dismiss();
    });

    test.each<[string, string, object]>([
      ["a click", "desktop_click", {}],
      ["an explicit single left click", "desktop_click", { button: "left", clicks: 1 }],
      ["an activation", "desktop_element", { operation: "activate" }],
      ["a press", "desktop_element", { operation: "perform", action: "AXPress" }],
    ])("is reported after %s on Save, and proves nothing", async (_what, tool, args) => {
      parts.field!.value = "private-name.png";
      parts.field!.text = { content: "private-name.png" };
      const result = expectAction(await press(args, tool));
      const { observation, ...rest } = result;
      expect(rest).toEqual({
        kind: "action",
        action: result.action,
        completed: true,
        effect: "changed",
        filePanelSubmitted: "save",
      });
      expect(observation!.elements.some(({ role }) => role === "dialog")).toBe(false);
      expect(JSON.stringify(result)).not.toMatch(/private-name|OKButton|save-panel/u);
    });

    test("is reported after a native press", async () => {
      service.capabilities = [...service.capabilities, "mac.press"];
      const result = await press({ operation: "activate" }, "desktop_element");
      expect(service.actions()).toEqual([
        { kind: "press", element_index: parts.save!.element_index },
      ]);
      expect(expectAction(result).filePanelSubmitted).toBe("save");
    });

    test("is reported in the larger panel, over a page button at the same point", async () => {
      expanded();
      for (const [key, description] of Object.entries(described))
        parts[key]!.description = description;
      add("pageButton", "page", "button", "Export", {
        ...boxAt(1000, 670, 200, 60),
        semantic_actions: pressable,
      });
      expect(expectAction(await press()).filePanelSubmitted).toBe("save");
    });

    test.each<[string, string, object, string]>([
      ["a point", "desktop_click", { x: 848, y: 469 }, "save"],
      ["a right click", "desktop_click", { button: "right" }, "save"],
      ["a double click", "desktop_click", { clicks: 2 }, "save"],
      ["Return", "desktop_press_key", { key: "Return" }, "save"],
      ["a focus", "desktop_element", { operation: "focus" }, "save"],
      ["another action", "desktop_element", { operation: "perform", action: "AXShowMenu" }, "save"],
      ["Cancel", "desktop_click", {}, "cancel"],
      ["an activated Cancel", "desktop_element", { operation: "activate" }, "cancel"],
      ["the name field", "desktop_click", {}, "field"],
      ["the sheet", "desktop_click", {}, "sheet"],
    ])("is not reported after %s", async (_what, tool, args, key) => {
      const { id } = await observe();
      const aim = "x" in args || "key" in args ? {} : { element: parts[key]!.element_index };
      const result = expectAction(await invoke(tool, { observation: id, ...aim, ...args }));
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });

    test.each<[string, () => void]>([
      ["a hidden Save", () => parts.save!.state_flags.push("hidden")],
      ["an invisible Save", () => parts.save!.state_flags.push("invisible")],
      ["a secure Save", () => parts.save!.state_flags.push("password")],
      ["a disabled Save", () => (parts.save!.state_flags = ["ax"])],
      [
        "a disabled Save without a name",
        () => {
          parts.save!.state_flags = ["ax"];
          Object.assign(parts.field!, { value: "", text: { content: "" } });
        },
      ],
      ["a Save without a press", () => (parts.save!.semantic_actions = ["focus"])],
      ["an unidentified Save", () => (parts.save!.description = null)],
      ["another Save", () => (parts.save!.description = "ax_role=AXButton identifier=other")],
      ["an unidentified sheet", () => (parts.sheet!.description = null)],
      ["another sheet", () => (parts.sheet!.description = "ax_role=AXSheet identifier=other")],
      ["a Replace button", () => (parts.save!.name = "Replace")],
      ["a hidden sheet", () => parts.sheet!.state_flags.push("hidden")],
      ["a secure field", () => parts.field!.state_flags.push("password")],
      ["a page dialog", () => (parts.sheet!.parent_index = parts.page!.element_index)],
      ["a page's Save", () => (parts.save!.parent_index = parts.page!.element_index)],
      ["a cyclic sheet", () => (parts.sheet!.parent_index = parts.sheet!.element_index)],
      ["two Save buttons", () => add("twin", "sheet", "button", "Save", boxAt(640, 456, 76, 26))],
      [
        "another button at the same point",
        () => add("cover", "sheet", "button", "Options", boxAt(800, 450, 100, 40)),
      ],
      [
        "a second sheet",
        () => add("second", "window", "dialog", "save", boxAt(535, 291, 370, 210)),
      ],
      ["a nested sheet", () => add("nested", "sheet", "dialog", "", boxAt(600, 320, 200, 100))],
      [
        "the sheet of an Open panel",
        () => {
          Object.assign(parts.sheet!, {
            name: "open",
            description: "ax_role=AXSheet identifier=open-panel",
          });
        },
      ],
      ["a partial tree", () => (service.complete = false)],
      ["a hidden window", () => (service.windows[0]!.hidden = true)],
    ])("is not reported with %s before", async (_what, change) => {
      change();
      service.act = () => {
        dismiss();
        service.complete = true;
        service.windows[0]!.hidden = false;
      };
      const result = expectAction(await press({}, "desktop_click"));
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });

    test.each<[string, () => unknown]>([
      ["the same sheet", () => parts.save!.state_flags.push("focused")],
      [
        "a Replace confirmation",
        () => {
          add("confirm", "sheet", "dialog", "", boxAt(600, 320, 200, 100));
          add("replace", "confirm", "button", "Replace", boxAt(620, 380, 76, 26));
        },
      ],
      [
        "another dialog",
        () => {
          dismiss();
          add("alert", "window", "dialog", "", boxAt(600, 320, 200, 100));
        },
      ],
      [
        "a dialog in the page",
        () => {
          dismiss();
          add("pageDialog", "page", "dialog", "Export", boxAt(600, 320, 200, 100));
        },
      ],
      ["a partial tree", () => (dismiss(), (service.complete = false))],
      ["an empty tree", () => (service.elements = [])],
      ["no window", () => (service.windows = service.windows.slice(1))],
      ["a hidden window", () => (dismiss(), (service.windows[0]!.hidden = true))],
      ["a failed window list", () => (dismiss(), service.windows.push({ window_id: 9 }))],
      ["a failed readback", () => (dismiss(), (service.capture = () => "hang_up"))],
      ["a reused window id", () => (dismiss(), (service.windows[0]!.app_id = "com.example.Other"))],
    ])("is not reported with %s afterwards", async (_what, change) => {
      service.act = () => void change();
      expect(expectAction(await press())).not.toHaveProperty("filePanelSubmitted");
    });

    test.each([
      ["a page button", "page", "button", "Save"],
      ["a text", "sheet", "text", "Save"],
      ["a button with another label", "sheet", "button", "Options"],
    ])("is not reported for %s that resembles Save", async (_what, parent, role, label) => {
      add("twin", parent, role, label, {
        ...boxAt(560, 456, 76, 26),
        description: described.save,
        semantic_actions: pressable,
      });
      const closed = service.elements.slice(parts.sheet!.element_index);
      expect(expectAction(await press({}, "desktop_click", "twin"))).not.toHaveProperty(
        "filePanelSubmitted",
      );

      // The panel itself is sound, so only the choice of button made the difference.
      service.elements = [...service.elements, ...closed];
      expect(expectAction(await press()).filePanelSubmitted).toBe("save");
    });

    test("is not reported when delivery is uncertain", async () => {
      service.act = () => {
        dismiss();
        return "hang_up";
      };
      const result = expectAction(await press());
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });

    test("is not reported for a spent observation or a sheet that left before input", async () => {
      const { id } = await observe();
      const save = { observation: id, element: parts.save!.element_index };
      await observe();
      expect(await invoke("desktop_click", save)).toMatchObject({ code: "StaleObservation" });

      const { id: current } = await observe();
      dismiss();
      service.newest = "";
      const refused = await invoke("desktop_click", { ...save, observation: current });
      expect(refused).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      expect(refused).not.toHaveProperty("filePanelSubmitted");
    });

    test("does not loosen the guard on repeated presses", async () => {
      service.act = () => void (parts.save!.state_flags = ["ax", "enabled", "focused"]);
      const first = expectAction(await press());
      expect(first.buttonStillVisible).toBe(true);
      expect(first).not.toHaveProperty("filePanelSubmitted");
      expect(await press()).toMatchObject({ kind: "refused", code: "ButtonAlreadyPressed" });
    });
  });

  describe("a dismissed Open panel", () => {
    /** The sheet and both buttons as Sky CUA 0.12.14 reported them. The rest is synthetic. */
    beforeEach(async () => {
      service.size = { width: 1440, height: 791 };
      service.screen = Buffer.from(await pixel.resize(1440, 791).webp({ quality: 10 }).bytes());
      parts = {};
      service.elements = [];
      add("window", null, "window", "Drawing", {
        ...boxAt(0, 0, 1440, 791),
        description: "ax_role=AXWindow subrole=AXStandardWindow",
      });
      add("page", "window", "document", "Drawing", boxAt(0, 88, 1440, 703));
      add("sheet", "window", "dialog", "open", {
        ...boxAt(280, 171, 880, 448),
        description: "ax_role=AXSheet identifier=open-panel",
        state_flags: [],
      });
      add("files", "sheet", "table", "Files", boxAt(440, 220, 720, 340));
      add("file", "files", "text", "private-name.png", {
        ...boxAt(460, 240, 300, 18),
        state_flags: ["enabled", "selected"],
      });
      add("cancel", "sheet", "button", "Cancel", {
        ...boxAt(983, 574, 76, 26),
        description: described.cancel,
        state_flags: ["enabled"],
        semantic_actions: ["click"],
      });
      add("open", "sheet", "button", "Open", {
        ...boxAt(1065, 574, 76, 26),
        description: described.save,
        state_flags: ["enabled"],
        semantic_actions: ["click"],
      });
      service.act = () => void dismiss();
    });

    test.each<[string, string, object]>([
      ["a click", "desktop_click", {}],
      ["an activation", "desktop_element", { operation: "activate" }],
      ["a press", "desktop_element", { operation: "perform", action: "AXPress" }],
    ])("is reported after %s on Open, and proves nothing", async (_what, tool, args) => {
      const result = expectAction(await pressOpen(args, tool));
      const { observation, ...rest } = result;
      expect(rest).toEqual({
        kind: "action",
        action: result.action,
        completed: true,
        effect: "changed",
        filePanelSubmitted: "open",
      });
      expect(observation!.elements.some(({ role }) => role === "dialog")).toBe(false);
      expect(JSON.stringify(result)).not.toMatch(/private-name|OKButton|open-panel/u);
    });

    test("is reported whatever its fields hold, and over a page button", async () => {
      add("search", "sheet", "text", "Search", {
        ...boxAt(900, 185, 200, 26),
        value: "private-name",
        semantic_actions: editable,
      });
      add("pageButton", "page", "button", "Open", {
        ...boxAt(1000, 560, 200, 60),
        semantic_actions: pressable,
      });
      expect(expectAction(await pressOpen()).filePanelSubmitted).toBe("open");
    });

    test.each<[string, string, object, string]>([
      ["a point", "desktop_click", { x: 1103, y: 587 }, "open"],
      ["a right click", "desktop_click", { button: "right" }, "open"],
      ["a double click", "desktop_click", { clicks: 2 }, "open"],
      ["Return", "desktop_press_key", { key: "Return" }, "open"],
      ["a focus", "desktop_element", { operation: "focus" }, "open"],
      ["Cancel", "desktop_click", {}, "cancel"],
      ["an activated Cancel", "desktop_element", { operation: "activate" }, "cancel"],
      ["a file", "desktop_click", {}, "file"],
      ["the sheet", "desktop_click", {}, "sheet"],
    ])("is not reported after %s", async (_what, tool, args, key) => {
      const { id } = await observe();
      const aim = "x" in args || "key" in args ? {} : { element: parts[key]!.element_index };
      const result = expectAction(await invoke(tool, { observation: id, ...aim, ...args }));
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });

    test.each<[string, () => unknown]>([
      ["nothing selected, so a disabled Open", () => (parts.open!.state_flags = [])],
      ["a hidden Open", () => parts.open!.state_flags.push("hidden")],
      ["a protected Open", () => parts.open!.state_flags.push("password")],
      ["an Open without a press", () => (parts.open!.semantic_actions = ["focus"])],
      ["an unidentified Open", () => (parts.open!.description = null)],
      ["another Open", () => (parts.open!.description = "ax_role=AXButton identifier=other")],
      ["a Save button", () => (parts.open!.name = "Save")],
      ["an unnamed Open", () => (parts.open!.name = "")],
      ["an Open with a value", () => (parts.open!.value = "1")],
      ["an Open with withheld text", () => (parts.open!.text = { content_suppressed: true })],
      [
        "an Open deeper in the sheet",
        () => (parts.open!.parent_index = parts.files!.element_index),
      ],
      ["a page's Open", () => (parts.open!.parent_index = parts.page!.element_index)],
      ["an Open outside the sheet", () => Object.assign(parts.open!, boxAt(1200, 574, 76, 26))],
      ["a disabled Cancel", () => (parts.cancel!.state_flags = [])],
      ["a hidden Cancel", () => parts.cancel!.state_flags.push("hidden")],
      ["an unidentified Cancel", () => (parts.cancel!.description = null)],
      ["a Cancel at the same point", () => (parts.cancel!.bounds = parts.open!.bounds)],
      ["two Open buttons", () => add("twin", "sheet", "button", "Open", boxAt(700, 574, 76, 26))],
      [
        "two buttons with Open's identifier",
        () =>
          add("twin", "sheet", "button", "Options", {
            ...boxAt(700, 574, 76, 26),
            description: described.save,
          }),
      ],
      [
        "two Cancel buttons",
        () =>
          add("twin", "sheet", "button", "Cancel", {
            ...boxAt(700, 574, 76, 26),
            description: described.cancel,
          }),
      ],
      [
        "a button over Open",
        () => add("cover", "sheet", "button", "Options", boxAt(1060, 570, 90, 40)),
      ],
      ["an unidentified sheet", () => (parts.sheet!.description = null)],
      ["another sheet", () => (parts.sheet!.description = "ax_role=AXSheet identifier=other")],
      ["the sheet of a Save panel", () => (parts.sheet!.description = described.sheet)],
      ["a sheet with another name", () => (parts.sheet!.name = "Choose")],
      ["a sheet with a value", () => (parts.sheet!.value = "open")],
      ["a hidden sheet", () => parts.sheet!.state_flags.push("hidden")],
      [
        "a sheet cut off by the image",
        () => Object.assign(parts.sheet!, boxAt(280, 400, 880, 448)),
      ],
      ["a page dialog", () => (parts.sheet!.parent_index = parts.page!.element_index)],
      ["a sheet without a window", () => (parts.sheet!.parent_index = null)],
      ["a cyclic sheet", () => (parts.sheet!.parent_index = parts.sheet!.element_index)],
      ["a second sheet", () => add("second", "window", "dialog", "", boxAt(535, 291, 370, 210))],
      ["a nested sheet", () => add("nested", "sheet", "dialog", "", boxAt(600, 320, 200, 100))],
      ["an unidentified window", () => (parts.window!.description = null)],
      [
        "a window of another kind",
        () => (parts.window!.description = "ax_role=AXWindow subrole=AXDialog"),
      ],
      ["a concealed window", () => parts.window!.state_flags.push("invisible")],
      ["a partial tree", () => (service.complete = false)],
      ["a hidden window", () => (service.windows[0]!.hidden = true)],
    ])("is not reported with %s before", async (_what, change) => {
      change();
      service.act = () => {
        dismiss();
        service.complete = true;
        service.windows[0]!.hidden = false;
      };
      const result = expectAction(await pressOpen());
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });

    test.each<[string, () => unknown]>([
      ["the same sheet", () => parts.open!.state_flags.push("focused")],
      [
        "a confirmation",
        () => {
          add("confirm", "sheet", "dialog", "", boxAt(600, 320, 200, 100));
          add("replace", "confirm", "button", "Open", boxAt(620, 380, 76, 26));
        },
      ],
      [
        "another dialog",
        () => {
          dismiss();
          add("alert", "window", "dialog", "", boxAt(600, 320, 200, 100));
        },
      ],
      ["a partial tree", () => (dismiss(), (service.complete = false))],
      ["an empty tree", () => (service.elements = [])],
      ["no window", () => (service.windows = service.windows.slice(1))],
      ["a hidden window", () => (dismiss(), (service.windows[0]!.hidden = true))],
      ["a failed window list", () => (dismiss(), service.windows.push({ window_id: 9 }))],
      ["a failed readback", () => (dismiss(), (service.capture = () => "hang_up"))],
      ["a reused window id", () => (dismiss(), (service.windows[0]!.app_id = "com.example.Other"))],
    ])("is not reported with %s afterwards", async (_what, change) => {
      service.act = () => void change();
      expect(expectAction(await pressOpen())).not.toHaveProperty("filePanelSubmitted");
    });

    test("is not reported when delivery is uncertain", async () => {
      service.act = () => {
        dismiss();
        return "hang_up";
      };
      const result = expectAction(await pressOpen());
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(result.observation).toBeDefined();
      expect(result).not.toHaveProperty("filePanelSubmitted");
    });
  });
});

/** A window with a form, a clock in its footer and a list whose rows look alike. */
const form = () => [
  element(0, "window", "Draft", box(0, 0, 200, 100)),
  element(1, "group", "Form", { parent_index: 0, ...box(0, 0, 100, 40) }),
  element(2, "button", "Send", {
    parent_index: 1,
    semantic_actions: ["click", "activate"],
    ...box(5, 5, 40, 10),
  }),
  element(3, "text", "Subject", {
    parent_index: 1,
    value: "Hello",
    semantic_actions: ["set_value"],
    ...box(20, 5, 80, 10),
  }),
  element(4, "group", "Footer", { parent_index: 0, ...box(80, 0, 200, 20) }),
  element(5, "text", "Clock", { parent_index: 4, value: "10:00", ...box(82, 5, 40, 10) }),
  element(6, "button", "Share", {
    parent_index: 0,
    semantic_actions: ["click"],
    ...box(60, 5, 40, 10),
  }),
  element(7, "text", "Ann", { parent_index: 0, ...box(60, 60, 40, 10) }),
  element(8, "list", "Files", { parent_index: 0, ...box(0, 110, 90, 60) }),
  element(9, "list_item", "One", { parent_index: 8, ...box(2, 110, 90, 10) }),
  element(10, "button", "Remove", {
    parent_index: 9,
    semantic_actions: ["click"],
    ...box(2, 150, 40, 10),
  }),
];
const named = (name: string) => service.elements.find((item) => item.name === name)!;
const insert = (at: number, ...added: Json[]) => {
  const moved = (index: number) => (index >= at ? index + added.length : index);
  for (const item of service.elements) {
    item.element_index = moved(item.element_index);
    if (item.parent_index != null) item.parent_index = moved(item.parent_index);
  }
  service.elements.splice(at, 0, ...added);
  added.forEach((item, index) => (item.element_index = at + index));
};

/** Everything in the window that has nothing to do with the control. */
const unrelated = () => {
  service.screen = screens[1];
  named("Clock").value = "10:01";
  insert(1, element(1, "image", "Spinner", { parent_index: 0, ...box(72, 150, 10, 6) }));
};

describe("stale observations", () => {
  test("only the newest observation acts, once", async () => {
    const old = await observe();
    const { id } = await observe();
    expect(desktop.isLatest(old.id)).toBe(false);
    expect(await click(old.id)).toMatchObject({ kind: "refused", code: "StaleObservation" });
    // Parallel calls from one model turn are ordered, so the second finds its observation spent.
    const [first, second] = await Promise.all([click(id), click(id)]);
    expectAction(first);
    expect(second).toMatchObject({ kind: "refused", code: "StaleObservation" });
    expect(service.actions()).toHaveLength(1);
  });

  for (const [name, args] of [
    ["desktop_click", { x: 1, y: 1 }],
    ["desktop_set_value", { element: 1, value: "x" }],
    ["desktop_element", { element: 0, operation: "activate" }],
  ] as const)
    test(`${name} survives another client's capture of an identical screen`, async () => {
      const acted: Action[] = [];
      service.act = (action) => void acted.push(action);
      const { id } = await observe();
      service.newest = "someone-else";
      expect(await invoke(name, { observation: id, ...args })).toMatchObject({ completed: true });
      expect(acted).toHaveLength(1);
      expect(readdirSync(copies)).toEqual([]);
    });

  test("returns a fresh observation instead of acting on a changed screen", async () => {
    const { id } = await observe();
    service.newest = "someone-else";
    service.elements[0]!.name = "Delete";
    const result = await invoke("desktop_click", { observation: id, element: 0 });
    if (result.kind !== "refused") throw new Error(JSON.stringify(result));
    expect(result.code).toBe("SnapshotStale");
    expect(result.observation!.elements[0]!.label).toBe("Delete");
    expect(desktop.isLatest(result.observation!.id)).toBe(true);
    // The first attempt was refused natively. Nothing followed it.
    expect(service.actions()).toHaveLength(1);
  });

  test.each(["same", "changed", "description", "actions"])(
    "after speech the last target is checked again even when its native snapshot is still current (%s)",
    async (scene) => {
      if (scene === "description")
        Object.assign(service.elements[0]!, { name: null, description: "Send" });
      const { id } = await observe();
      const last = service.newest;
      if (scene === "changed") service.elements[0]!.name = "Delete";
      if (scene === "description") Object.assign(service.elements[0]!, { description: "Delete" });
      if (scene === "actions") service.elements[0]!.semantic_actions = [];
      const result = await desktop.invoke(
        "desktop_click",
        { observation: id, element: 0 },
        {
          signal: new AbortController().signal,
          isCurrent: () => true,
          input: { ready: async () => true, dispatchable: () => true, speechEpoch: () => 1 },
        },
      );
      if (scene !== "same") {
        expect(service.actions()).toHaveLength(0);
        expect(result).toMatchObject({ kind: "refused", code: "SnapshotStale" });
        if (result.kind !== "refused") throw new Error("Missing observation");
        expect(result.observation!.elements[0]!.label).toBe(
          scene === "actions" ? "Send" : "Delete",
        );
        expect(desktop.isLatest(result.observation!.id)).toBe(true);
      } else {
        expect(service.actions()).toHaveLength(1);
        const sent = service.requests.find((r) => r.type === "mac_action")!;
        expect(sent.snapshot_id).toBeString();
        expect(sent.snapshot_id).not.toBe(last);
        expect(result).toMatchObject({ kind: "action", completed: true });
      }
      expect(readdirSync(copies)).toEqual([]);
    },
  );

  describe("an input aimed at a control", () => {
    const speaking = { ready: async () => true, dispatchable: () => true, speechEpoch: () => 1 };
    const sendAfter = async (change: () => void, name: string, args: object, spoke = false) => {
      const { id } = await observe();
      change();
      if (!spoke) service.newest = "someone-else";
      const result = await desktop.invoke(
        name,
        { observation: id, ...args },
        { isCurrent: () => true, ...(spoke && { input: speaking }) },
      );
      return { id, result };
    };
    const delivered = () =>
      service.requests.filter(
        ({ type, snapshot_id, request }) =>
          (type === "mac_action" || type === "execute_action") &&
          (snapshot_id ?? request.snapshot_id) === accepted,
      );
    let accepted = "";

    beforeEach(() => {
      service.capabilities = ["appshot_capture.v1", "mac.press", "mac.perform_action"];
      service.elements = form();
      service.act = () => void (accepted = service.newest);
      accepted = "";
    });

    test.each([
      ["a press", "desktop_element", { element: 2, operation: "activate" }, 3],
      ["a value", "desktop_set_value", { element: 3, value: "Bye" }, 4],
      ["a click", "desktop_click", { element: 2 }, undefined],
      ["a scroll", "desktop_scroll", { element: 8, direction: "down", notches: 1 }, undefined],
    ] as const)(
      "%s goes through once when only other things changed",
      async (_, name, args, index) => {
        for (const spoke of [false, true]) {
          service.elements = form();
          service.screen = screens[0];
          service.requests.length = 0;
          const { result } = await sendAfter(unrelated, name, args, spoke);
          expect(result).toMatchObject({ kind: "action", completed: true });
          const [sent, another] = delivered();
          expect(another).toBeUndefined();
          if (index !== undefined) expect(sent!.operation.element_index).toBe(index);
          else expect(sent!.operation).toMatchObject({ x: expect.any(Number) });
          desktop.dispose();
          desktop = skyDesktop(skyNative(service.socketPath, async () => undefined));
        }
        expect(readdirSync(copies)).toEqual([]);
      },
    );

    test.each([
      ["desktop_element", { element: 2, operation: "activate" }],
      ["desktop_set_value", { element: 3, value: "Bye" }],
    ] as const)(
      "%s reaches its own control when the window moves and then goes back",
      async (name, args) => {
        for (const first of ["capture", "speech"]) {
          service.elements = form();
          service.screen = screens[0];
          service.requests.length = 0;
          const { id } = await observe();
          if (first === "capture") service.newest = "someone-else";
          unrelated();
          let epoch = first === "speech" ? 1 : 0;
          let grants = 0;
          const result = await desktop.invoke(
            name,
            { observation: id, ...args },
            {
              isCurrent: () => true,
              input: {
                dispatchable: () => true,
                speechEpoch: () => epoch,
                // The first check finds the numbering moved. Then the caller speaks, and it is back.
                async ready() {
                  if (++grants === 2) {
                    service.elements = form();
                    service.screen = screens[0];
                    epoch++;
                  }
                  return true;
                },
              },
            },
          );
          expect(result).toMatchObject({ kind: "action", completed: true });
          expect(delivered().map(({ operation }) => operation.element_index)).toEqual([
            args.element,
          ]);
          desktop.dispose();
          desktop = skyDesktop(skyNative(service.socketPath, async () => undefined));
        }
      },
    );

    test.each<[string, () => void]>([
      ["moved", () => void (named("Send").bounds.x += 1)],
      ["renamed", () => void (named("Send").name = "Delete")],
      ["described differently", () => void (named("Send").description = "Delete")],
      ["disabled", () => void (named("Send").state_flags = ["ax"])],
      ["hidden", () => void named("Send").state_flags.push("offscreen")],
      ["focused", () => void named("Send").state_flags.push("focused")],
      ["given another value", () => void (named("Send").value = "2")],
      ["given other actions", () => void (named("Send").semantic_actions = ["click"])],
      ["moved to another parent", () => void (named("Send").parent_index = 4)],
      ["placed in a renamed parent", () => void (named("Form").name = "Danger")],
      [
        "duplicated in place",
        () =>
          insert(3, { ...structuredClone(named("Send")), backend_ref: "ax:pid=42;gen=1;idx=99" }),
      ],
      [
        "duplicated elsewhere",
        () => insert(3, { ...structuredClone(named("Send")), ...box(60, 150, 40, 10) }),
      ],
      [
        "covered",
        () => insert(11, element(11, "image", "Veil", { parent_index: 0, ...box(0, 0, 60, 20) })),
      ],
      [
        "behind a new dialog",
        () => insert(11, element(11, "dialog", "Sure?", { parent_index: 0, ...box(50, 0, 60, 9) })),
      ],
      [
        "behind a new menu",
        () => insert(11, element(11, "menu", "Edit", { parent_index: 0, ...box(50, 0, 60, 9) })),
      ],
      ["in a window with a new title", () => void (service.windows[0]!.title = "Other")],
      ["in a resized window", () => void (service.bounds = { ...service.bounds, width: 101 })],
      ["next to a changed field", () => void (named("Subject").value = "Goodbye")],
      ["below a new selection", () => void named("One").state_flags.push("selected")],
      ["in a tree that is no longer complete", () => void (service.complete = false)],
      ["gone", () => void service.elements.splice(2)],
    ])("sends nothing to a control that is %s", async (_, change) => {
      const both = () => {
        service.screen = screens[1];
        change();
      };
      for (const spoke of [false, true]) {
        service.elements = form();
        service.screen = screens[0];
        service.windows[0]!.title = "Draft";
        service.complete = true;
        service.bounds = { ...service.bounds, width: 100 };
        const { id, result } = await sendAfter(
          both,
          "desktop_element",
          { element: 2, operation: "activate" },
          spoke,
        );
        expect(result).toMatchObject({ kind: "refused", code: "SnapshotStale" });
        if (result.kind !== "refused") throw new Error("Not refused");
        expect(desktop.isLatest(id)).toBe(false);
        expect(desktop.isLatest(result.observation!.id)).toBe(true);
      }
      expect(delivered()).toHaveLength(0);
    });

    test.each([0, 8])(
      "the only button of a row is not pressed once the row holds something else (parent %p)",
      async (parent_index) => {
        insert(10, element(10, "cell", "", { parent_index: 9, ...box(2, 110, 40, 10) }));
        insert(11, element(11, "text", "Ann", { parent_index: 10, ...box(2, 110, 40, 10) }));
        insert(12, element(12, "cell", "", { parent_index: 9, ...box(2, 150, 40, 10) }));
        Object.assign(service.elements[9]!, { name: null, parent_index });
        service.elements[13]!.parent_index = 12;
        const { result } = await sendAfter(
          () => void (service.elements[11]!.name = "Bob"),
          "desktop_element",
          { element: 13, operation: "activate" },
        );
        expect(result).toMatchObject({ kind: "refused", code: "SnapshotStale" });
        expect(delivered()).toHaveLength(0);
      },
    );

    test("a control directly in the window depends on what is on its line", async () => {
      const share = { element: 6, operation: "activate" };
      const moved = await sendAfter(
        () => void (named("Ann").name = "Bob"),
        "desktop_element",
        share,
      );
      expect(moved.result).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      expect(delivered()).toHaveLength(0);
      const same = await sendAfter(unrelated, "desktop_element", share);
      expect(same.result).toMatchObject({ kind: "action", completed: true });
      expect(delivered()).toHaveLength(1);
    });

    test.each([
      ["one that looks like another", "Remove"],
      ["one without a label", ""],
    ])("%s is pressed only while every control is the same", async (_, name) => {
      const twins = () => {
        service.elements = form();
        Object.assign(service.elements[2]!, { name });
      };
      const press = { element: 2, operation: "activate" };
      twins();
      const caret = await sendAfter(
        () => void (service.screen = screens[1]),
        "desktop_element",
        press,
      );
      expect(caret.result).toMatchObject({ kind: "action", completed: true });
      twins();
      service.screen = screens[0];
      expect((await sendAfter(unrelated, "desktop_element", press)).result).toMatchObject({
        kind: "refused",
      });
      expect(delivered()).toHaveLength(1);
    });

    test.each([
      ["desktop_click", { x: 10, y: 8 }],
      ["desktop_move", { x: 10, y: 8 }],
      ["desktop_drag", { from_x: 1, from_y: 1, to_x: 20, to_y: 20 }],
      [
        "desktop_draw",
        {
          points: [
            { x: 1, y: 1 },
            { x: 20, y: 20 },
          ],
        },
      ],
      ["desktop_press_key", { key: "Return" }],
      ["desktop_type_text", { text: "hi" }],
    ] as const)("%s without a control still needs the identical screen", async (name, args) => {
      for (const spoke of [false, true]) {
        service.screen = screens[0];
        const { result } = await sendAfter(
          () => void (service.screen = screens[1]),
          name,
          args,
          spoke,
        );
        expect(result).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      }
      expect(delivered()).toHaveLength(0);
    });

    test("nothing follows a partial delivery on another screen", async () => {
      const { id } = await observe();
      let notches = 0;
      service.act = () => {
        if (++notches === 2) {
          service.screen = screens[1];
          return stale;
        }
      };
      const args = { observation: id, element: 8, direction: "down", notches: 3 };
      expect(await invoke("desktop_scroll", args)).toMatchObject({
        kind: "action",
        completed: false,
        effect: "unknown",
      });
      expect(service.actions()).toHaveLength(2);
    });

    test("an uncertain press after the recheck is not sent again", async () => {
      service.act = () => "hang_up";
      const press = { element: 2, operation: "activate" };
      const { result } = await sendAfter(unrelated, "desktop_element", press);
      expect(result).toMatchObject({ kind: "action", completed: false, effect: "unknown" });
      const sent = service.actions().length;
      const { id } = await observe();
      expect(
        await invoke("desktop_element", { observation: id, element: 3, operation: "activate" }),
      ).toMatchObject({ code: "ButtonDeliveryUncertain" });
      expect(service.actions()).toHaveLength(sent);
    });

    test("the readback follows the control to its new number", async () => {
      service.elements.push(
        element(11, "checkbox", "Urgent", {
          parent_index: 4,
          state_flags: ["ax", "enabled", "toggle_off"],
          semantic_actions: ["click", "toggle"],
          ...box(82, 60, 40, 10),
        }),
      );
      service.act = () => void (named("Urgent").state_flags = ["ax", "enabled", "toggle_on"]);
      const { result } = await sendAfter(
        () => {
          service.screen = screens[1];
          insert(1, element(1, "image", "Spinner", { parent_index: 0, ...box(72, 150, 10, 6) }));
        },
        "desktop_element",
        { element: 11, operation: "toggle" },
      );
      expect(result).toMatchObject({
        effect: "verified",
        proof: { kind: "state", observed: "toggle_on" },
      });
    });

    test("a refusal after the recheck comes with the numbers that now hold", async () => {
      const { id, result } = await sendAfter(
        () => {
          unrelated();
          service.act = () => refusal("ActionUnsupportedForEnvironment", "Private");
        },
        "desktop_element",
        { element: 2, operation: "activate" },
      );
      if (result.kind !== "refused") throw new Error(JSON.stringify(result));
      expect(result.code).toBe("ActionUnsupportedForEnvironment");
      expect(desktop.isLatest(id)).toBe(false);
      expect(desktop.isLatest(result.observation!.id)).toBe(true);
      expect(result.observation!.elements.find(({ label }) => label === "Send")!.id).toBe(3);
      expect(readdirSync(copies)).toEqual([]);
    });
  });

  test("gives up when captures keep replacing the snapshot", async () => {
    const { id } = await observe();
    service.newest = "someone-else";
    service.act = () => stale;
    expect(await invoke("desktop_click", { observation: id, x: 1, y: 1 })).toMatchObject({
      kind: "refused",
      code: "StaleObservation",
    });
    expect(service.actions()).toHaveLength(2);
  });
});

const refusal = (code: string, message: string) => ({ type: "error", code, message });
/** A successful native input whose outcome carries one diagnostic. */
const report = (code: string) => () => {
  const { context, snapshot_id } = service.requests.at(-1)!;
  return {
    type: "mac_action",
    session_id: context.session_id,
    turn_id: context.turn_id,
    snapshot_id,
    outcome: { ...completed, diagnostics: [{ code, message: "Private" }] },
  };
};
const accessibilityRequests = () =>
  service.requests.filter(({ type }) => type === "execute_action");

describe("sky-cua 0.12.14", () => {
  beforeEach(() => {
    service.capabilities = ["appshot_capture.v1", "mac.press", "mac.perform_action"];
  });

  test("a retired snapshot is refused before a value write, never left uncertain", async () => {
    service.act = () => refusal("SnapshotStale", "obtain the latest macOS AppShot");
    const { id } = await observe();
    expect(
      await invoke("desktop_set_value", { observation: id, element: 1, value: "x" }),
    ).toMatchObject({ kind: "refused", code: "StaleObservation" });
    expect(service.actions()).toHaveLength(2);
  });

  test("a value write that lost its element stays uncertain", async () => {
    service.act = () =>
      refusal("SnapshotStale", "macOS Accessibility AXValue failed: invalid element");
    expect(await attempt("desktop_set_value", { element: 1, value: "x" })).toMatchObject({
      completed: false,
      effect: "unknown",
    });
    expect(service.actions()).toHaveLength(1);
  });

  test.each([
    [{ operation: "activate" }, ["click", "activate"], { kind: "press" }],
    [{ operation: "toggle" }, ["click", "toggle"], { kind: "press" }],
    [{ operation: "perform", action: "AXPress" }, ["click"], { kind: "press" }],
    [{ operation: "show_menu" }, ["showmenu"], { kind: "perform_action", action: "show_menu" }],
    [
      { operation: "perform", action: "increment" },
      ["increment"],
      { kind: "perform_action", action: "increment" },
    ],
  ])("acts on the exact observed control for %j", async (args, semantic_actions, operation) => {
    service.elements[0]!.semantic_actions = semantic_actions;
    await attempt("desktop_element", { element: 0, ...args });
    expect(service.actions()).toEqual([{ element_index: 0, ...operation }]);
    expect(accessibilityRequests()).toHaveLength(0);
  });

  test.each([
    ["an older service", {}, ["appshot_capture.v1"]],
    ["a control out of view", { state_flags: ["ax", "enabled", "offscreen"] }, undefined],
    ["a control that is not reported enabled", { state_flags: ["ax"] }, undefined],
    ["a press the observation did not offer", { semantic_actions: ["activate"] }, undefined],
  ])("keeps the earlier Accessibility route for %s", async (_, change, capabilities) => {
    if (capabilities) service.capabilities = capabilities;
    Object.assign(service.elements[0]!, change);
    await attempt("desktop_element", { element: 0, operation: "activate" });
    expect(service.actions()).toHaveLength(0);
    expect(accessibilityRequests()).toHaveLength(1);
  });

  test("a refused press never takes another route", async () => {
    service.act = () => refusal("ActionUnsupportedForEnvironment", "Private");
    const { id } = await observe();
    expect(
      await invoke("desktop_element", { observation: id, element: 0, operation: "activate" }),
    ).toMatchObject({ kind: "refused" });
    expect(service.actions()).toHaveLength(1);
    expect(accessibilityRequests()).toHaveLength(0);
  });

  test("stopping withdraws a press that the service has not finished", async () => {
    const stop = new AbortController();
    const withdrawn = Promise.withResolvers<void>();
    service.act = async (_, peer) => {
      peer.once("close", () => withdrawn.resolve());
      stop.abort();
      await withdrawn.promise;
      return "hang_up";
    };
    const { id } = await observe();
    const args = { observation: id, element: 0, operation: "activate" };
    expect(await invoke("desktop_element", args, stop.signal)).toEqual({
      kind: "cancelled",
      dispatched: true,
    });
    await withdrawn.promise;
  });

  test.each([
    [
      "ActionRequiresPhysicalInput",
      "the pointer would miss macOS window 7 at (1, 2), so physical input was not sent; Private",
      "covers that point",
    ],
    [
      "ActionRequiresPhysicalInput",
      "a macOS dialog blocks the requested control; observe and target the dialog",
      "dialog blocks",
    ],
    [
      "ActionRequiresPhysicalInput",
      "macOS window 7 could not be brought to the front within 900 ms, Private",
      "desktop_activate_window",
    ],
    [
      "ActionUnsupportedForEnvironment",
      "background gestures require points inside one visible Chromium document",
      "covered page",
    ],
    [
      "ActionUnsupportedForEnvironment",
      "Cannot verify that the keyboard recipient is unprotected.",
      "another input method",
    ],
    [
      "ActionUnsupportedForEnvironment",
      "Secure input is active or a keyboard modifier is already held.",
      "modifier key",
    ],
  ])("%s explains its cause without the service's text: %s", async (code, message, advice) => {
    service.act = () => refusal(code, message);
    const { id } = await observe();
    const result = await click(id);
    expect(result).toMatchObject({
      kind: "refused",
      code,
      reason: expect.stringContaining(advice),
    });
    expect(JSON.stringify(result)).not.toContain("Private");
    expect(JSON.stringify(result)).not.toContain(message);
    expect(desktop.isLatest(id)).toBe(true);
  });

  test("a dialog on a window that isn't in front says to activate that window", async () => {
    service.act = () =>
      refusal(
        "ActionRequiresPhysicalInput",
        "a macOS dialog blocks the requested control; observe and target the dialog",
      );
    const { id } = await observe({ app: "Paint" });
    const behind = await withCause("desktop_press_key", { observation: id, key: "Meta+Shift+G" });
    expect(behind).toMatchObject({
      causes: ["dialog"],
      result: {
        kind: "refused",
        reason: expect.stringMatching(/separate dialog window.*desktop_activate_window/u),
        activate: { pid: 43, window_id: 8 },
      },
    });

    service.windows[1]!.focused = true;
    service.windows[0]!.focused = false;
    const front = await observe({ app: "Paint" });
    const told = await withCause("desktop_press_key", {
      observation: front.id,
      key: "Meta+Shift+G",
    });
    expect(told).toMatchObject({
      causes: ["dialog"],
      result: { kind: "refused", reason: expect.stringContaining("dialog blocks") },
    });
    expect(told.result).not.toHaveProperty("activate");
  });

  test("a window that lost the front is named so it can be activated", async () => {
    service.act = () =>
      refusal("ActionUnsupportedForEnvironment", "macOS window 7 lost focus before physical input");
    const { id } = await observe({ app: "Paint" });
    expect(await invoke("desktop_press_key", { observation: id, key: "Meta+S" })).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("desktop_activate_window"),
      activate: { pid: 43, window_id: 8 },
    });
  });

  describe("the host-only refusal cause", () => {
    test.each([
      ["covered", "the pointer would miss macOS window 7 at (1, 2)"],
      ["path", "the macOS gesture path is obstructed by"],
      ["dialog", "a macOS dialog blocks the requested control"],
      ["front", "macOS window 7 lost focus before physical input"],
      ["page", "background gestures require points inside one visible Chromium document"],
      ["element", "macOS Accessibility press was unavailable for the selected element"],
      ["protected", "Cannot verify that the keyboard recipient is unprotected."],
      ["modifier", "Secure input is active or a keyboard modifier is already held."],
      ["shortcut", "Cannot establish a unique enabled macOS text shortcut."],
      ["selection", "editor selection changed"],
      ["focus", "window lost keyboard focus"],
      ["range", "Select whole composed characters within the observed text"],
      ["occupied", "another element now occupies the observed point"],
    ])("is the fixed word %s, and the result stays the same", async (cause, message) => {
      service.act = () => refusal("ActionUnsupportedForEnvironment", `${message} Private title`);
      const args = { observation: (await observe()).id, text: "hi" };
      const plain = await invoke("desktop_type_text", args);
      const told = await withCause("desktop_type_text", args);
      expect(told.causes).toEqual([cause]);
      expect(told.result).toEqual(plain);
      expect(told.result).not.toHaveProperty("cause");
      expect(JSON.stringify(told)).not.toContain("Private");
    });

    test("is not invented for an unknown service text or a host refusal", async () => {
      service.act = () => refusal("ActionUnsupportedForEnvironment", "Private protected focus");
      const args = { observation: (await observe()).id, text: "hi" };
      expect(await withCause("desktop_type_text", args)).toMatchObject({
        causes: [],
        result: { kind: "refused" },
      });
      expect(await withCause("desktop_type_text", { ...args, observation: "old" })).toMatchObject({
        causes: [],
        result: { code: "StaleObservation" },
      });
    });

    test("survives a recapture that shows another screen", async () => {
      const { id } = await observe();
      service.act = () => {
        service.elements[1]!.name = "Something else";
        return refusal("SnapshotStale", "the macOS gesture path is obstructed by Private");
      };
      const drag = { observation: id, from_x: 1, from_y: 1, to_x: 20, to_y: 20 };
      expect(await withCause("desktop_drag", drag)).toMatchObject({
        causes: ["path"],
        result: { kind: "refused", code: "SnapshotStale" },
      });
    });

    test("covers a refused app launch", async () => {
      service.act = () =>
        refusal(
          "ActionUnsupportedForEnvironment",
          "macOS window 7 could not be brought to the front; Private",
        );
      const told = await withCause("desktop_launch_app", { bundle_id: "com.example.Clock" });
      expect(told).toMatchObject({ causes: ["front"], result: { kind: "refused" } });
      expect(JSON.stringify(told)).not.toContain("Private");
    });

    test("is left out once any input was delivered", async () => {
      let presses = 0;
      service.act = () =>
        ++presses > 1
          ? refusal(
              "ActionUnsupportedForEnvironment",
              "Cannot verify that the keyboard recipient is unprotected.",
            )
          : undefined;
      const args = { observation: (await observe()).id, key: "Tab", times: 2 };
      expect(await withCause("desktop_press_key", args)).toMatchObject({
        causes: [],
        result: { kind: "action", completed: false },
      });
    });

    test("is left out when Stop cancels the step", async () => {
      const stop = new AbortController();
      const withdrawn = Promise.withResolvers<void>();
      service.act = async (_, peer) => {
        peer.once("close", () => withdrawn.resolve());
        stop.abort();
        await withdrawn.promise;
        return "hang_up";
      };
      const args = { observation: (await observe()).id, text: "hi" };
      expect(await withCause("desktop_type_text", args, stop.signal)).toEqual({
        causes: [],
        result: { kind: "cancelled", dispatched: true },
      });
      await withdrawn.promise;
    });
  });

  test.each([
    ["keyboard recipient changed during validation", "keyboard focus"],
    ["shortcut recipient or selection changed", "single insertion point"],
    ["another element now occupies the observed point", "at that point"],
  ])("input whose recipient changed is not sent again: %s", async (message, advice) => {
    service.act = () => refusal("SnapshotStale", message);
    const { id } = await observe();
    expect(await invoke("desktop_type_text", { observation: id, text: "hi" })).toMatchObject({
      kind: "refused",
      code: "StaleObservation",
      reason: expect.stringContaining(advice),
    });
    expect(service.actions()).toHaveLength(1);
    expect(desktop.isLatest(id)).toBe(false);
  });

  test("typing is not sent again once the text selection moved on an identical image", async () => {
    const text = { content: "Hello", caret_offset: 5, selections: [] };
    service.elements[1]!.text = text;
    const { id } = await observe();
    service.newest = "someone-else";
    service.elements[1]!.text = { ...text, selections: [{ start_offset: 0, end_offset: 5 }] };
    expect(await invoke("desktop_type_text", { observation: id, text: "x" })).toMatchObject({
      kind: "refused",
      code: "SnapshotStale",
    });
    expect(service.actions()).toHaveLength(1);
  });

  test("an obstructed drag counts as a refused gesture instead of an old observation", async () => {
    service.act = () =>
      refusal(
        "SnapshotStale",
        "the macOS gesture path is obstructed or its target changed, observe again",
      );
    const { id } = await observe();
    const drag = { observation: id, from_x: 1, from_y: 1, to_x: 9, to_y: 9 };
    const first = await invoke("desktop_drag", drag);
    expect(first).toMatchObject({
      kind: "refused",
      code: "ActionRequiresPhysicalInput",
      reason: expect.stringContaining("in the way"),
    });
    expect(first).not.toHaveProperty("repeatedGesture");
    expect(service.actions()).toHaveLength(2);
    expect(desktop.isLatest(id)).toBe(true);
    expect(await invoke("desktop_drag", { ...drag, to_x: 20 })).toMatchObject({
      repeatedGesture: true,
    });
  });

  test("an ambiguous window is a refusal only where the service proves nothing was sent", async () => {
    service.act = () => refusal("AccessibilityCoverageLimited", "Private");
    const { id } = await observe();
    expect(await click(id)).toMatchObject({ kind: "refused" });
    expect(
      await invoke("desktop_scroll", { observation: id, x: 1, y: 1, direction: "down" }),
    ).toMatchObject({ kind: "action", effect: "unknown" });
    service.capabilities = ["appshot_capture.v1"];
    expect(await click((await observe()).id)).toMatchObject({ kind: "action", effect: "unknown" });
  });

  test("a selection the service read back is verified", async () => {
    service.act = report("ShortcutEffectVerified");
    const result = await attempt("desktop_press_key", { key: "Cmd+A" });
    expect(result).toMatchObject({
      effect: "verified",
      proof: { kind: "state", observed: "text selection" },
    });
    expect(result.note).toBeUndefined();
  });

  test("a quiet click in an unfocused window warns that the page can lag", async () => {
    service.act = report("ProcessTargetedInput");
    const result = await attempt("desktop_click", { x: 1, y: 1 });
    expect(result).toMatchObject({ completed: true, effect: "unchanged" });
    expect(result.note).toContain("not focused");
    expect(JSON.stringify(result)).not.toContain("Private");
  });

  describe("selecting text", () => {
    const name = "report 😀.txt";
    const stem = { element: 1, operation: "select_text", offset: 0, length: 9 };
    const request = (observation: string, args: object = {}) =>
      invoke("desktop_element", { observation, ...stem, ...args });

    beforeEach(() => {
      service.capabilities.push("mac.select_text");
      Object.assign(editor(), {
        name: "File name",
        value: null,
        text: { content: name, content_suppressed: false, caret_offset: 3, selections: [] },
        semantic_actions: ["set_value", "select_text"],
      });
      service.act = ({ kind, offset, length }) =>
        void (kind === "select_text" && selectRange(offset, length));
    });

    test("selects a filename stem and proves it, leaving the whole name as it was", async () => {
      const before = await observe();
      expect(before.elements[1]).toMatchObject({
        value: name,
        actions: ["set_value", "select_text"],
      });
      expect(before.elements[1]).not.toHaveProperty("selection");
      const result = expectAction(await request(before.id));
      expect(service.actions()).toEqual([
        { kind: "select_text", element_index: 1, offset: 0, length: 9 },
      ]);
      expect(result).toMatchObject({
        completed: true,
        effect: "verified",
        proof: { kind: "state", observed: "text selection" },
      });
      const selection = { offset: 0, length: 9 };
      expect(result.observation!.elements[1]).toMatchObject({ value: name });
      expect(result.observation!.elements[1]!.selection).toEqual(selection);
      expect((await inspect({ observation: result.observation!.id })).elements[1]).toMatchObject({
        selection,
      });
      expect(accessibilityRequests()).toHaveLength(0);
    });

    test("a length of 0 places the insertion point", async () => {
      const result = await attempt("desktop_element", { ...stem, length: 0 });
      expect(result).toMatchObject({ effect: "verified", proof: { observed: "text selection" } });
      expect(result.observation!.elements[1]).not.toHaveProperty("selection");
    });

    test.each<[string, () => void]>([
      ["another range", () => void selectRange(0, 4)],
      ["no change", () => undefined],
      ["changed text", () => void Object.assign(selectRange(0, 9), { content: "report 😀.pdf" })],
      [
        "a lost focus",
        () => {
          selectRange(0, 9);
          editor().state_flags = ["ax", "enabled"];
        },
      ],
      [
        "a second selection",
        () => void selectRange(0, 9).selections.push({ start_offset: 10, end_offset: 11 }),
      ],
      [
        "protected text",
        () => void Object.assign(selectRange(0, 9), { content: null, content_suppressed: true }),
      ],
    ])("the service's success is no proof when the readback shows %s", async (_, act) => {
      service.act = () => void act();
      const result = await attempt("desktop_element", stem);
      expect(result).toMatchObject({ completed: true });
      expect(result.effect).not.toBe("verified");
      expect(result.proof).toBeUndefined();
    });

    test.each<[string, () => void]>([
      ["a service without it", () => void service.capabilities.pop()],
      ["an editor that does not offer it", () => void (editor().semantic_actions = ["set_value"])],
      ["a protected editor", () => void editor().state_flags.push("password")],
      ["suppressed text", () => void (editor().text.content_suppressed = true)],
      ["cut text", () => void Object.assign(editor().text, { truncated: true })],
      ["an editor out of view", () => void editor().state_flags.push("offscreen")],
      ["a hidden editor", () => void editor().state_flags.push("hidden")],
      ["a disabled editor", () => void (editor().state_flags = ["ax", "focused"])],
    ])("neither offers nor sends it for %s", async (_, change) => {
      selectRange(0, 9);
      change();
      const { id, elements } = await observe();
      const item = elements.find(({ id: index }) => index === 1);
      expect(item?.actions ?? []).not.toContain("select_text");
      expect(item).not.toHaveProperty("selection");
      expect((await inspect({ observation: id })).elements.some((e) => e.selection)).toBe(false);
      expect(await request(id)).toMatchObject({
        kind: "refused",
        code: "ActionUnsupportedForEnvironment",
      });
      expect(service.actions()).toHaveLength(0);
      expect(accessibilityRequests()).toHaveLength(0);
      expect(desktop.isLatest(id)).toBe(true);
    });

    test("a selection past the shown part of a long value gives only its position", async () => {
      editor().text.content = `${"a".repeat(300)}SECRET`;
      selectRange(300, 6);
      const { elements } = await observe();
      expect(elements[1]!.selection).toEqual({ offset: 300, length: 6 });
      expect(JSON.stringify(elements)).not.toContain("SECRET");
      selectRange(300, 7);
      expect((await observe()).elements[1]).not.toHaveProperty("selection");
    });

    test("asks for focus first instead of moving it", async () => {
      editor().state_flags = ["ax", "enabled"];
      const { id } = await observe();
      expect(await request(id)).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("focus the field"),
      });
      expect(service.actions()).toHaveLength(0);
    });

    test.each([
      { offset: undefined },
      { length: undefined },
      { length: null },
      { offset: -1 },
      { length: 1.5 },
      { offset: "0" },
      { operation: "activate" },
      { operation: "focus", length: null },
    ])("rejects incomplete or misplaced ranges (%j)", async (args) => {
      const { id } = await observe();
      expect(await request(id, args)).toMatchObject({ code: "InvalidArguments" });
      expect(service.actions()).toHaveLength(0);
    });

    test("other operations accept an unused range left null", async () => {
      await attempt("desktop_element", {
        element: 0,
        operation: "activate",
        offset: null,
        length: null,
      });
      expect(service.actions()).toEqual([{ kind: "press", element_index: 0 }]);
    });

    test("the action name alone selects nothing", async () => {
      const { id } = await observe();
      expect(
        await invoke("desktop_element", {
          observation: id,
          element: 1,
          operation: "perform",
          action: "select_text",
        }),
      ).toMatchObject({ kind: "refused", reason: expect.stringContaining("offset") });
      expect(service.actions()).toHaveLength(0);
      expect(accessibilityRequests()).toHaveLength(0);
    });

    test("a range that splits a character can be corrected on the same observation", async () => {
      const { act } = service;
      service.act = () =>
        refusal(
          "InvalidRequest",
          "Select whole composed characters within the observed text using UTF-16 offset and length",
        );
      const { id } = await observe();
      expect(await request(id, { length: 8 })).toMatchObject({
        kind: "refused",
        code: "InvalidRequest",
        reason: expect.stringContaining("whole characters"),
      });
      service.act = act;
      expect(await request(id)).toMatchObject({ effect: "verified" });
    });

    test.each(["editor lost focus", "focus left the observed window", "editor became protected"])(
      "is not sent again or rerouted after: %s",
      async (message) => {
        service.act = () => refusal("SnapshotStale", message);
        const { id } = await observe();
        expect(await request(id)).toMatchObject({ kind: "refused", code: "StaleObservation" });
        expect(service.actions()).toHaveLength(1);
        expect(accessibilityRequests()).toHaveLength(0);
      },
    );

    test.each(["selection", "text"])("a changed %s needs a new choice", async (what) => {
      const { id } = await observe();
      service.newest = "someone-else";
      if (what === "selection") selectRange(2, 1);
      else editor().text.content = "other.txt";
      expect(await request(id)).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      expect(service.actions()).toHaveLength(1);
    });

    test.each(["SKY_CUA_ACTION_OUTCOME_UNKNOWN", "hang_up"])(
      "an uncertain selection is neither repeated nor proven (%s)",
      async (failure) => {
        service.act = () => (failure === "hang_up" ? "hang_up" : refusal(failure, "Private"));
        expect(await attempt("desktop_element", stem)).toMatchObject({
          completed: false,
          effect: "unknown",
        });
        expect(service.actions()).toHaveLength(1);
        expect(accessibilityRequests()).toHaveLength(0);
      },
    );

    test("stopping withdraws it", async () => {
      const stop = new AbortController();
      const withdrawn = Promise.withResolvers<void>();
      service.act = async (_, peer) => {
        peer.once("close", () => withdrawn.resolve());
        stop.abort();
        await withdrawn.promise;
        return "hang_up";
      };
      const { id } = await observe();
      expect(await invoke("desktop_element", { observation: id, ...stem }, stop.signal)).toEqual({
        kind: "cancelled",
        dispatched: true,
      });
      await withdrawn.promise;
    });
  });
});

const turn = (at: number, title: string) => ({ element: at, expect: { title } });
/** Four buttons that each put their own name in the title, a counter and two tabs. */
const panel = () => [
  element(0, "window", "Draft", box(0, 0, 200, 100)),
  element(1, "text", "Draft", { parent_index: 0, ...box(0, 80, 40, 8) }),
  element(2, "group", "Compass", { parent_index: 0, ...box(10, 0, 200, 12) }),
  ...["North", "South", "East", "West"].map((name, index) =>
    element(3 + index, "button", name, {
      parent_index: 2,
      semantic_actions: ["click"],
      ...box(11, 5 + index * 45, 40, 10),
    }),
  ),
  element(7, "button", "Plus", {
    parent_index: 0,
    semantic_actions: ["click"],
    ...box(30, 5, 40, 10),
  }),
  element(8, "text", "", { name: null, value: "0", parent_index: 0, ...box(45, 5, 40, 10) }),
  ...["Day", "Week"].map((name, index) =>
    element(9 + index, "tab", name, {
      parent_index: 0,
      semantic_actions: ["click"],
      state_flags: ["ax", "enabled", ...(index ? [] : ["selected"])],
      ...box(60, 5 + index * 45, 40, 10),
    }),
  ),
  element(11, "text", "Notes", {
    parent_index: 0,
    value: "free text",
    supports_editable_text: true,
    semantic_actions: ["set_value"],
    ...box(75, 5, 100, 10),
  }),
];
const titled = (title: string) => {
  service.windows[0]!.title = title;
  service.elements[0]!.name = title;
  Object.assign(named("Draft") ?? service.elements[1]!, { name: title });
};
/** The app's own reaction to a press. */
const react = ({ element_index }: Action): undefined => {
  const pressed = service.elements[element_index]!;
  if (pressed.role === "tab")
    for (const tab of service.elements.filter(({ role }) => role === "tab"))
      tab.state_flags = ["ax", "enabled", ...(tab === pressed ? ["selected"] : [])];
  else if (pressed.name === "Plus") {
    const counter = service.elements.find(({ role, name }) => role === "text" && !name)!;
    counter.value = String(Number(counter.value) + 1);
  } else {
    service.windows[0]!.title = pressed.name;
    service.elements[0]!.name = pressed.name;
    service.elements[1]!.name = pressed.name;
  }
  service.screen = service.screen === screens[0] ? screens[1] : screens[0];
};
const plan = async (steps: object[], input?: Parameters<SkyDesktop["invoke"]>[2]["input"]) => {
  const { id } = await observe();
  service.requests.length = 0;
  return desktop.invoke(
    "desktop_press_plan",
    { observation: id, steps },
    { isCurrent: () => true, input },
  );
};
const sent = (type: string) => service.requests.filter((request) => request.type === type);
const evidence = (id: number) => ({ id, elapsed_us: 21_000, effect: verifiedReceipt(id) });
const press = (steps: Json[]) => {
  for (const { element_index } of steps) react({ kind: "press", element_index });
};

const receipt = (stop: string, done: number, unsure = false): Json => ({
  stop,
  verified: [1, 2, 3, 4].slice(0, done).map(evidence),
  last_possible_write: done + Number(unsure) || null,
  skipped: [1, 2, 3, 4].slice(done + Number(unsure)),
  revision: done || null,
});

describe("sky-cua 0.12.15", () => {
  const checks = ["appshot_capture.v1", "mac.press", "mac.perform_action", "mac.effect.v1"];
  const north = { element: 3, operation: "activate", expect: { title: "North" } };

  beforeEach(() => {
    service.capabilities = checks;
    service.elements = panel();
    service.act = react;
  });

  describe("a checked press", () => {
    test("is confirmed by its receipt with a single look and no settling", async () => {
      // Without the receipt this window would be read twice, because its title changed.
      const { id } = await observe();
      service.requests.length = 0;
      const result = await invoke("desktop_element", { observation: id, ...north });
      expect(result).toMatchObject({
        kind: "action",
        completed: true,
        effect: "verified",
        proof: { kind: "state", observed: "window title" },
        observation: { window: { title: "North" } },
      });
      expect(sent("mac_action")).toMatchObject([
        {
          operation: { kind: "press", element_index: 3 },
          effect: { kind: "window_title", expected: "North" },
          post_action_sleep_ms: 0,
        },
      ]);
      expect(sent("mac_appshot")).toHaveLength(1);
    });

    test.each([
      [{ element: 7, expect: { element: 8, value: "1" } }, "value", 8, "1", "control value"],
      [{ element: 10, expect: { element: 10, selected: true } }, "selected", 10, true, "selected"],
      [{ element: 10, expect: { element: 9, selected: false } }, "selected", 9, false, "not sel"],
    ] as const)("can expect %j", async (args, kind, element_index, expected, observed) => {
      const result = await attempt("desktop_element", { operation: "activate", ...args });
      expect(sent("mac_action")[0]!.effect).toEqual({ kind, element_index, expected });
      expect(result).toMatchObject({
        effect: "verified",
        proof: { kind: "state", observed: expect.stringContaining(observed) },
      });
    });

    test.each<[string, () => void, object]>([
      ["an older service", () => void (service.capabilities = checks.slice(0, 3)), north],
      ["a window behind another", () => void (service.windows[0]!.focused = false), north],
      ["an open dialog", () => insert(12, element(12, "dialog", "Sure?")), north],
      ["a title that is already there", () => titled("North"), north],
      ["a title that is too long", () => {}, { ...north, expect: { title: "é".repeat(129) } }],
      ["an editor's text", () => {}, { ...north, expect: { element: 11, value: "other" } }],
      ["another operation", () => {}, { ...north, operation: "focus" }],
      ["no expectation", () => {}, { ...north, expect: null }],
      [
        "a checkbox, which reports no selected state",
        () => void (named("South").role = "checkbox"),
        { ...north, element: 4, expect: { element: 4, selected: true } },
      ],
      [
        "a switch, which reports no selected state",
        () => void named("South").state_flags.push("toggle_off"),
        { ...north, element: 4, expect: { element: 4, selected: true } },
      ],
      [
        "an empty expectation",
        () => {},
        { ...north, expect: { title: null, element: null, value: "", selected: null } },
      ],
    ])("keeps today's readback with %s", async (_, change, args) => {
      change();
      const { id } = await observe({ app: "Notes" });
      service.requests.length = 0;
      expectAction(await invoke("desktop_element", { observation: id, ...args }));
      for (const request of sent("mac_action")) {
        expect(request).not.toHaveProperty("effect");
        expect(request.post_action_sleep_ms).toBe(80);
      }
      expect(sent("mac_action").length + sent("execute_action").length).toBe(1);
    });

    test.each<[string, Json | undefined]>([
      ["no receipt", undefined],
      ["a receipt without a write", { ...verifiedReceipt(1), possible_write: false }],
      ["an unverified receipt", { ...verifiedReceipt(1), outcome: "pending" }],
      ["a receipt without a read", { ...verifiedReceipt(1), reads: 0 }],
    ])("stays uncertain with %s and is not repeated", async (_, answer) => {
      service.receipt = () => answer;
      service.act = () => undefined;
      const result = await attempt("desktop_element", north);
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      const { id } = await observe();
      expect(await invoke("desktop_element", { observation: id, ...north })).toMatchObject({
        code: "ButtonDeliveryUncertain",
      });
      expect(sent("mac_action")).toHaveLength(1);
    });

    test("an effect that never came is uncertain, not a failure to press again", async () => {
      service.act = () => ({
        type: "error",
        code: "SKY_CUA_ACTION_OUTCOME_UNKNOWN",
        message: "Private",
      });
      const result = await attempt("desktop_element", north);
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(JSON.stringify(result)).not.toContain("Private");
      expect(sent("mac_action")).toHaveLength(1);
    });

    test("finds its control and its evidence again after other elements moved up", async () => {
      const { id } = await observe();
      insert(1, element(1, "image", "Spinner", { parent_index: 0, ...box(92, 150, 9, 6) }));
      service.newest = "someone-else";
      const args = { observation: id, element: 7, operation: "activate" };
      expect(
        await invoke("desktop_element", { ...args, expect: { element: 8, value: "1" } }),
      ).toMatchObject({ effect: "verified" });
      expect(sent("mac_action").at(-1)).toMatchObject({
        operation: { element_index: 8 },
        effect: { element_index: 9 },
      });
    });

    test("is refused once, with the reason, when its control cannot show the result", async () => {
      service.act = () => ({
        type: "error",
        code: "SnapshotStale",
        message: "macOS effect evidence unavailable; observe again",
      });
      const pressing = { element: 10, operation: "activate" };
      const first = await observe();
      service.requests.length = 0;
      expect(
        await invoke("desktop_element", {
          ...pressing,
          observation: first.id,
          expect: { element: 10, selected: true },
        }),
      ).toMatchObject({ kind: "refused", reason: expect.stringContaining("without expect") });
      expect(sent("mac_action")).toHaveLength(1);

      service.act = react;
      const { id } = await observe();
      expect(await invoke("desktop_element", { observation: id, ...pressing })).toMatchObject({
        completed: true,
      });
    });

    test("is not sent when its evidence changed first", async () => {
      const { id } = await observe();
      service.elements[8]!.value = "4";
      service.newest = "someone-else";
      const args = { observation: id, element: 7, operation: "activate" };
      expect(
        await invoke("desktop_element", { ...args, expect: { element: 8, value: "1" } }),
      ).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      expect(sent("mac_action")).toHaveLength(1);
    });

    test.each([
      { title: "North", element: 8 },
      { element: 8 },
      { element: 8, value: "1", selected: true },
      { value: "1" },
      { selected: true },
      { title: "North", why: "x" },
    ])("an unclear expectation is refused: %j", async (unclear) => {
      const { id } = await observe();
      for (const [name, args] of [
        ["desktop_element", { ...north, expect: unclear }],
        ["desktop_press_plan", { steps: [turn(3, "North"), { element: 4, expect: unclear }] }],
      ] as const)
        expect(await invoke(name, { observation: id, ...args })).toMatchObject({
          code: "InvalidArguments",
        });
    });
  });

  describe("a plan", () => {
    const tour = [turn(3, "North"), turn(4, "South"), turn(5, "East")];

    test("presses every step once and returns only the final state", async () => {
      const steps = [
        ...tour.slice(0, 1),
        { element: 7, expect: { element: 8, value: "1" } },
        { element: 7, expect: { element: 8, value: "2" } },
        { element: 10, expect: { element: 10, selected: true } },
      ];
      const snapshots = new Set<string>();
      service.act = (action) => {
        snapshots.add(service.newest);
        react(action);
      };
      const result = expectAction(await plan(steps));
      expect(result).toMatchObject({
        action: "desktop_press_plan",
        completed: true,
        effect: "verified",
        plan: { verified: [1, 2, 3, 4] },
        observation: { window: { title: "North" }, canPlan: true },
      });
      expect(result.plan).toEqual({ verified: [1, 2, 3, 4] });
      expect(service.actions().map(({ element_index }) => element_index)).toEqual([3, 7, 7, 10]);
      expect(sent("mac_action").every(({ effect }) => effect)).toBe(true);
      // One look between presses and one at the end. Each press had its own snapshot.
      expect(snapshots.size).toBe(4);
      expect(sent("mac_appshot")).toHaveLength(4);
      expect(sent("list_windows")).toHaveLength(1);
      expect(desktop.isLatest(result.observation!.id)).toBe(true);
      expect(readdirSync(copies)).toEqual([]);
    });

    test.each(["wrong", "lost"])("stops at a second step with a %s answer", async (kind) => {
      service.act = (action) => {
        if (service.actions().length === 1) return void react(action);
        return kind === "lost"
          ? "hang_up"
          : { type: "error", code: "SKY_CUA_ACTION_OUTCOME_UNKNOWN", message: "Private" };
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({
        completed: false,
        effect: "unknown",
        note: expect.stringContaining("Do not repeat it"),
        observation: { window: { title: "North" } },
      });
      expect(result.proof).toBeUndefined();
      expect(result.plan).toEqual({ verified: [1], uncertain: [2], notPressed: [3] });
      expect(service.actions()).toHaveLength(2);
      // The same press stays withheld, alone or in another plan.
      const again = [turn(4, "South"), turn(5, "East")];
      expect(await plan(again)).toMatchObject({ code: "ButtonDeliveryUncertain" });
      expect(service.actions()).toHaveLength(0);
    });

    test.each<[string, () => void]>([
      ["moved", () => void (named("South").bounds.x += 1)],
      ["renamed", () => void (named("South").name = "Delete")],
      ["disabled", () => void (named("South").state_flags = ["ax"])],
      ["gone", () => void (named("South").role = "image")],
      ["behind a dialog", () => insert(12, element(12, "dialog", "Sure?"))],
      ["behind a menu", () => insert(12, element(12, "menu", "Edit"))],
      [
        "covered",
        () => insert(12, element(12, "image", "Veil", { parent_index: 0, ...box(0, 0, 200, 99) })),
      ],
      ["in a window with an unexpected title", () => titled("Elsewhere")],
      [
        "one of two alike",
        () =>
          insert(12, element(12, "button", "South", { parent_index: 0, ...box(90, 150, 40, 9) })),
      ],
    ])("holds back a step whose control is %s", async (_, change) => {
      service.act = (action) => {
        react(action);
        change();
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({ completed: true, effect: "changed" });
      expect(result.plan).toEqual({
        verified: [1],
        stopped: { step: 2, code: "SnapshotStale", reason: expect.any(String) },
        notPressed: [2, 3],
      });
      expect(desktop.isLatest(result.observation!.id)).toBe(true);
      expect(service.actions()).toHaveLength(1);
    });

    test("a stale snapshot is looked at again and the step sent once", async () => {
      let accepted = 0;
      service.act = (action) => {
        if (accepted === 1 && service.actions().length === 2) return stale;
        accepted++;
        react(action);
      };
      expect(await plan(tour)).toMatchObject({ effect: "verified", plan: { verified: [1, 2, 3] } });
      expect(accepted).toBe(3);
      expect(service.actions()).toHaveLength(4);
    });

    test("a step the service refuses is reported as not pressed", async () => {
      service.act = (action) => {
        if (service.actions().length === 2)
          return { type: "error", code: "ActionUnsupportedForEnvironment", message: "Private" };
        react(action);
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({
        completed: true,
        effect: "changed",
        plan: { verified: [1], stopped: { step: 2, code: "ActionUnsupportedForEnvironment" } },
        observation: { window: { title: "North" } },
      });
      expect(JSON.stringify(result)).not.toContain("Private");
    });

    test.each(["resume", "changed", "stop"])(
      "speech after a press holds the next (%s)",
      async (choice) => {
        const held = Promise.withResolvers<void>();
        const heard = Promise.withResolvers<boolean>();
        let holding = false;
        let epoch = 0;
        service.act = (action) => {
          react(action);
          if (service.actions().length === 1) holding = true;
        };
        const pending = plan(tour, {
          ready: async () => {
            if (!holding) return true;
            held.resolve();
            return heard.promise;
          },
          dispatchable: () => !holding,
          speechEpoch: () => epoch,
        });
        await held.promise;
        expect(service.actions()).toHaveLength(1);
        if (choice === "changed") named("South").name = "Delete";
        holding = false;
        epoch++;
        heard.resolve(choice !== "stop");
        const result = await pending;
        if (choice === "stop") expect(result).toEqual({ kind: "cancelled", dispatched: true });
        if (choice === "resume") expect(result).toMatchObject({ plan: { verified: [1, 2, 3] } });
        if (choice === "changed")
          expect(result).toMatchObject({ plan: { verified: [1], stopped: { step: 2 } } });
        expect(service.actions()).toHaveLength(choice === "resume" ? 3 : 1);
      },
    );

    test("a look that fails before a later press still reports the verified ones", async () => {
      service.act = (action) => {
        if (service.actions().length === 2) {
          service.capture = () => ({
            type: "error",
            code: "PermissionRequired",
            message: "Private",
          });
          return stale;
        }
        react(action);
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({ completed: true, effect: "unknown" });
      expect(result.plan).toMatchObject({
        verified: [1],
        stopped: { step: 2, code: "PermissionRequired" },
        notPressed: [2, 3],
      });
      expect(JSON.stringify(result)).not.toContain("Private");
    });

    test("a lost grant stops it before the next press", async () => {
      let granted = true;
      service.act = (action) => {
        react(action);
        granted = false;
      };
      const { id } = await observe();
      expect(
        await invoke(
          "desktop_press_plan",
          { observation: id, steps: tour },
          undefined,
          () => granted,
        ),
      ).toEqual({ kind: "cancelled", dispatched: true });
      expect(service.actions()).toHaveLength(1);
    });

    test.each<[string, () => void, object[]?]>([
      ["an older service", () => void (service.capabilities = checks.slice(0, 3))],
      ["a window behind another", () => void (service.windows[0]!.focused = false)],
      ["an open dialog", () => insert(12, element(12, "dialog", "Sure?"))],
      ["a result that already holds", () => titled("North")],
      ["an unknown element", () => {}, [turn(3, "North"), turn(99, "South")]],
      [
        "unknown evidence",
        () => {},
        [turn(3, "North"), { element: 7, expect: { element: 99, value: "1" } }],
      ],
      ["a disabled control", () => void (named("South").state_flags = ["ax"])],
      ["a control out of view", () => void named("South").state_flags.push("offscreen")],
      ["a control without a press", () => void (named("South").semantic_actions = [])],
      ["a link", () => void (named("South").role = "link")],
      [
        "a checkbox that should become selected",
        () => void (named("South").role = "checkbox"),
        [tour[0]!, { element: 4, expect: { element: 4, selected: true } }],
      ],
      ["no label", () => void (named("South").name = "ax_role=AXButton")],
      ...[
        "Send",
        "Submit…",
        "Delete all",
        "Removing",
        "Buy now",
        "Place order",
        "Approve",
        "OK",
        "Save",
        "Close",
        "Sign in",
      ].map((name): [string, () => void] => [name, () => void (named("South").name = name)]),
      [
        "an identifier that deletes",
        () => void (named("South").description = "ax_role=AXButton identifier=deleteRowButton"),
      ],
    ])("is refused whole with %s", async (_, change, steps = tour) => {
      change();
      const { id, canPlan } = await observe({ app: "Notes" });
      service.requests.length = 0;
      const result = await invoke("desktop_press_plan", { observation: id, steps });
      expect(result).toMatchObject({ kind: "refused", code: "PlanNotAllowed" });
      expect(service.requests).toHaveLength(0);
      // The observation is not spent, so a single step can follow at once.
      expect(desktop.isLatest(id)).toBe(true);
      if (service.capabilities !== checks) expect(canPlan).toBeUndefined();
    });

    test("takes two to four steps", async () => {
      for (const count of [0, 1, 5])
        expect(await plan(Array.from({ length: count }, () => tour[0]!))).toMatchObject({
          code: "InvalidArguments",
        });
    });
  });

  describe("a sequence", () => {
    const tour = [turn(3, "North"), turn(6, "West"), turn(4, "South"), turn(5, "East")];
    beforeEach(() => {
      service.capabilities = [...checks, "mac.sequence.v1"];
      // An editor anywhere in the window rules a sequence out.
      service.elements = panel().slice(0, 7);
      service.sequence = ({ steps }) => {
        press(steps);
        return receipt("complete", 4);
      };
    });

    test("runs the whole plan in one request", async () => {
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({
        completed: true,
        effect: "verified",
        plan: { verified: [1, 2, 3, 4] },
        observation: { window: { title: "East" } },
      });
      expect(service.actions()).toHaveLength(0);
      expect(sent("mac_appshot")).toHaveLength(1);
      const [request, another] = sent("mac_sequence");
      expect(another).toBeUndefined();
      // The shape of the service's own fixture, mac-sequence-v1.json.
      expect(request).toEqual({
        type: "mac_sequence",
        context: expect.objectContaining({ session_id: expect.any(String) }),
        plan: {
          window: { pid: 42, window_id: "7" },
          snapshot_id: expect.any(String),
          deadline_unix_ms: expect.any(Number),
          background_only: false,
          reversible_presses: ["North", "West", "South", "East"],
          steps: [
            { id: 1, element_index: 3, effect: { kind: "window_title", expected: "North" } },
            { id: 2, element_index: 6, effect: { kind: "window_title", expected: "West" } },
            { id: 3, element_index: 4, effect: { kind: "window_title", expected: "South" } },
            { id: 4, element_index: 5, effect: { kind: "window_title", expected: "East" } },
          ],
        },
      });
      const left = request!.plan.deadline_unix_ms - Date.now();
      expect(left).toBeLessThanOrEqual(5_000);
    });

    test("an uncertain press ends it, and that press stays withheld", async () => {
      service.sequence = ({ steps }) => {
        press(steps.slice(0, 1));
        return receipt("unknown", 1, true);
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(result.plan).toEqual({ verified: [1], uncertain: [2], notPressed: [3, 4] });
      expect(service.actions()).toHaveLength(0);
      const { id } = await observe();
      expect(
        await invoke("desktop_element", { observation: id, element: 6, operation: "activate" }),
      ).toMatchObject({ code: "ButtonDeliveryUncertain" });
    });

    test.each<[string, Answer]>([
      ["a lost reply", "hang_up"],
      ["another answer", { type: "health" }],
      ["an error after dispatch", { type: "error", code: "Internal", message: "Private" }],
      ["steps in two places", { ...receipt("refused", 1), skipped: [1, 2, 3, 4] }],
      ["steps in no place", { ...receipt("refused", 1), skipped: [3, 4] }],
      ["complete without every step", { ...receipt("complete", 3) }],
      ["evidence without a write", { ...receipt("complete", 0), verified: [{ id: 1 }] }],
      ["unknown without a step", receipt("unknown", 2)],
    ])("leaves every step uncertain after %s", async (_, reply) => {
      service.sequence = () => reply;
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(result.plan).toEqual({ verified: [], uncertain: [1, 2, 3, 4] });
      expect(service.actions()).toHaveLength(0);
      expect(sent("mac_sequence")).toHaveLength(1);
    });

    test.each<[string, number, Answer]>([
      ["refused at once", 0, receipt("refused", 0)],
      ["refused half-way", 2, receipt("refused", 2)],
      ["out of time half-way", 1, receipt("deadline", 1)],
      ["turned away", 0, { type: "error", code: "DesktopBusy", message: "Private" }],
    ])("goes on with checked presses when %s", async (_, done, reply) => {
      service.sequence = ({ steps }) => {
        press(steps.slice(0, done));
        return reply;
      };
      const result = expectAction(await plan(tour));
      expect(result).toMatchObject({ effect: "verified", plan: { verified: [1, 2, 3, 4] } });
      expect(service.actions().map(({ element_index }) => element_index)).toEqual(
        [3, 6, 4, 5].slice(done),
      );
      expect(sent("mac_sequence")).toHaveLength(1);
    });

    test("a window that changed before any press is judged as strictly as ever", async () => {
      service.sequence = () => {
        named("South").state_flags.push("selected");
        return receipt("refused", 0);
      };
      expect(await plan(tour)).toMatchObject({ kind: "refused", code: "SnapshotStale" });
      expect(service.actions()).toHaveLength(0);
    });

    test.each([true, false])(
      "speech stops it before its next press (resumed %p)",
      async (resumed) => {
        const heard = Promise.withResolvers<boolean>();
        const held = Promise.withResolvers<void>();
        let holding = false;
        let epoch = 0;
        service.sequence = async ({ steps }, left) => {
          press(steps.slice(0, 1));
          holding = true;
          await left;
          return receipt("cancelled", 1);
        };
        const pending = plan(tour, {
          ready: async () => {
            if (!holding) return true;
            held.resolve();
            return heard.promise;
          },
          dispatchable: () => !holding,
          speechEpoch: () => epoch,
        });
        await held.promise;
        expect(service.actions()).toHaveLength(0);
        holding = false;
        epoch++;
        heard.resolve(resumed);
        const result = await pending;
        if (resumed) expect(result).toMatchObject({ plan: { verified: [1, 2, 3, 4] } });
        else expect(result).toEqual({ kind: "cancelled", dispatched: true });
        expect(service.actions()).toHaveLength(resumed ? 3 : 0);
      },
    );

    test("Stop closes it at once", async () => {
      const stop = new AbortController();
      const closed = Promise.withResolvers<void>();
      service.sequence = async (_, left) => {
        stop.abort();
        await left;
        closed.resolve();
        return "hang_up";
      };
      const { id } = await observe();
      expect(
        await invoke("desktop_press_plan", { observation: id, steps: tour }, stop.signal),
      ).toEqual({ kind: "cancelled", dispatched: true });
      await closed.promise;
      expect(service.actions()).toHaveLength(0);
    });

    test.each<[string, () => void, object[]?]>([
      ["a service without it", () => void (service.capabilities = checks)],
      ["an editor in the window", () => void service.elements.push(panel()[11]!)],
      ["a web page", () => void (service.elements[2]!.role = "document")],
      ["an incomplete tree", () => void (service.complete = false)],
      [
        "a step that expects something else",
        () => service.elements.push(...panel().slice(7, 9)),
        [turn(3, "North"), { element: 7, expect: { element: 8, value: "1" } }],
      ],
      ["a control that is no button", () => void (named("North").role = "checkbox")],
    ])("is not used for %s", async (_, change, steps = tour) => {
      change();
      service.elements.forEach((item, index) => (item.element_index = index));
      expect(await plan(steps)).toMatchObject({
        effect: "verified",
        plan: { verified: steps.map((__, index) => index + 1) },
      });
      expect(sent("mac_sequence")).toHaveLength(0);
      expect(service.actions()).toHaveLength(steps.length);
    });
  });
});

describe("uncertain outcomes and cancellation", () => {
  test.each(["hang_up", "SKY_CUA_ACTION_OUTCOME_UNKNOWN", "AccessibilityUnavailable"])(
    "%s after dispatch is unknown and never repeated",
    async (failure) => {
      service.act = () =>
        failure === "hang_up" ? "hang_up" : { type: "error", code: failure, message: "Private" };
      const { id } = await observe();
      const result = expectAction(await invoke("desktop_click", { observation: id, x: 1, y: 1 }));
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(result.observation).toBeDefined();
      expect(service.actions()).toHaveLength(1);
    },
  );

  test.each([true, false])(
    "the final native write check is dated independently from starting a tool (allowed %p)",
    async (allowed) => {
      const { id } = await observe();
      const checks: boolean[] = [];
      await desktop.invoke(
        "desktop_press_key",
        { observation: id, key: "return" },
        {
          signal: new AbortController().signal,
          isCurrent: () => true,
          input: {
            ready: async () => true,
            speechEpoch: () => 0,
            dispatchable: () => allowed,
            onInputCheck(ok) {
              checks.push(ok);
            },
          },
        },
      );
      expect(checks).toEqual([allowed]);
      expect(service.actions()).toHaveLength(allowed ? 1 : 0);
    },
  );

  test.each(["resume", "stop", "changed", "failed refresh"])(
    "speech pauses a multi-stroke input at the next stroke (%s)",
    async (choice) => {
      const { id } = await observe();
      const paused = Promise.withResolvers<void>();
      const heard = Promise.withResolvers<boolean>();
      let holding = false;
      const abort = new AbortController();
      service.act = () => {
        if (service.actions().length === 1) holding = true;
      };
      const pending = desktop.invoke(
        "desktop_draw",
        { observation: id, points: [1, 2, 3, 4].map((x) => ({ x, y: x })) },
        {
          signal: abort.signal,
          isCurrent: () => true,
          input: {
            ready: async () => {
              if (!holding) return true;
              paused.resolve();
              return heard.promise;
            },
            dispatchable: () => !holding,
            speechEpoch: () => (service.actions().length > 0 ? 1 : 0),
          },
        },
      );
      try {
        expect(
          await Promise.race([paused.promise.then(() => "held"), pending.then(() => "ended")]),
        ).toBe("held");
        expect(service.actions()).toHaveLength(1);
        if (choice === "stop") abort.abort();
        holding = false;
        if (choice === "changed") service.elements[0]!.name = "Delete";
        if (choice === "failed refresh")
          service.capture = () => ({
            type: "error",
            code: "PermissionRequired",
            message: "private",
          });
        heard.resolve(choice !== "stop");
        expect(await pending).toMatchObject(
          choice === "stop"
            ? { kind: "cancelled", dispatched: true }
            : choice !== "resume"
              ? { kind: "action", completed: false, effect: "unknown" }
              : { kind: "action", completed: true },
        );
        expect(service.actions()).toHaveLength(choice === "resume" ? 3 : 1);
      } finally {
        abort.abort();
        heard.resolve(false);
      }
    },
  );

  test("a partial sequence is not completed", async () => {
    let strokes = 0;
    service.act = () => (++strokes === 2 ? stale : undefined);
    const { id } = await observe();
    const points = [1, 2, 3, 4].map((x) => ({ x, y: x }));
    expect(await invoke("desktop_draw", { observation: id, points })).toMatchObject({
      kind: "action",
      completed: false,
      effect: "unknown",
    });
    expect(strokes).toBe(2);
  });

  test("a lost grant at dispatch sends nothing", async () => {
    const { id } = await observe();
    const listed = service.requests.length;
    // Current when the call starts, withdrawn as the request would be written.
    let asked = 0;
    const result = await invoke(
      "desktop_click",
      { observation: id, x: 1, y: 1 },
      undefined,
      () => ++asked === 1,
    );
    expect(result).toEqual({ kind: "cancelled", dispatched: false });
    expect(asked).toBeGreaterThan(1);
    expect(service.requests).toHaveLength(listed);
    expect(await invoke("desktop_click", { observation: id, x: 1, y: 1 })).toMatchObject({
      code: "StaleObservation",
    });
  });

  test.each(["abort", "dispose"])("%s during input closes the native request", async (how) => {
    const stop = new AbortController();
    const withdrawn = Promise.withResolvers<void>();
    service.act = async (_, peer) => {
      peer.once("close", () => withdrawn.resolve());
      if (how === "abort") stop.abort();
      else desktop.dispose();
      await withdrawn.promise;
      return "hang_up";
    };
    const { id } = await observe();
    const captures = service.requests.filter(({ type }) => type === "mac_appshot").length;
    const points = [1, 2, 3].map((x) => ({ x, y: x }));
    expect(await invoke("desktop_draw", { observation: id, points }, stop.signal)).toEqual({
      kind: "cancelled",
      dispatched: true,
    });
    await withdrawn.promise;
    expect(service.actions()).toHaveLength(1);
    expect(service.requests.filter(({ type }) => type === "mac_appshot")).toHaveLength(captures);
    if (how === "dispose")
      expect(await invoke("desktop_list_windows", {})).toEqual({
        kind: "cancelled",
        dispatched: false,
      });
  });

  test("aborting an Accessibility operation returns at once and reports it as dispatched", async () => {
    const stop = new AbortController();
    const release = Promise.withResolvers<void>();
    service.act = async () => {
      stop.abort();
      await release.promise;
      return undefined;
    };
    const { id } = await observe();
    const args = { observation: id, element: 0, operation: "activate" };
    expect(await invoke("desktop_element", args, stop.signal)).toEqual({
      kind: "cancelled",
      dispatched: true,
    });
    release.resolve();
  });

  test("a copy published after an aborted observation is removed and never current", async () => {
    const stop = new AbortController();
    const release = Promise.withResolvers<void>();
    service.capture = async () => {
      stop.abort();
      await release.promise;
      return undefined;
    };
    expect(await invoke("desktop_observe", {}, stop.signal)).toEqual({
      kind: "cancelled",
      dispatched: false,
    });
    release.resolve();
    await until(() => service.newest !== "" && readdirSync(copies).length === 0);
    service.capture = () => undefined;
    expect((await observe()).id).toEndWith("-1");
  });

  test("waits before it looks, and stops waiting once the owner speaks or calls it off", async () => {
    const whole = await timed(() => invoke("desktop_observe", { wait_seconds: 1 }));
    expect(whole.kind).toBe("observation");
    expect(whole.ms).toBeGreaterThanOrEqual(990);

    let epoch = 0;
    const input = { ready: async () => true, dispatchable: () => true, speechEpoch: () => epoch };
    const spoken = timed(() =>
      desktop.invoke("desktop_observe", { wait_seconds: 30 }, { isCurrent: () => true, input }),
    );
    await Bun.sleep(300);
    epoch = 1;
    expect((await spoken).kind).toBe("observation");
    expect((await spoken).ms).toBeGreaterThanOrEqual(290);
    expect((await spoken).ms).toBeLessThan(2_000);

    let dispatchable = true;
    const started = timed(() =>
      desktop.invoke(
        "desktop_observe",
        { wait_seconds: 30 },
        { isCurrent: () => true, input: { ...input, dispatchable: () => dispatchable } },
      ),
    );
    await Bun.sleep(20);
    dispatchable = false;
    expect((await started).kind).toBe("observation");
    expect((await started).ms).toBeLessThan(2_000);

    const stop = new AbortController();
    const called = timed(() => invoke("desktop_observe", { wait_seconds: 30 }, stop.signal));
    await Bun.sleep(20);
    stop.abort();
    expect((await called).kind).toBe("cancelled");
    expect((await called).ms).toBeLessThan(2_000);
    expect(await invoke("desktop_observe", { wait_seconds: 31 })).toMatchObject({
      code: "InvalidArguments",
    });
  });

  test("a refused capture keeps the code and drops the message", async () => {
    service.capture = () => ({
      type: "error",
      code: "PermissionRequired",
      message: "Private title",
    });
    const result = await invoke("desktop_observe", {});
    expect(result).toMatchObject({ kind: "refused", code: "PermissionRequired" });
    expect(JSON.stringify(result)).not.toContain("Private");
  });
});

describe("app control", () => {
  test("activation is verified by the window list and leaves no copy", async () => {
    const result = expectAction(await invoke("desktop_activate_window", { pid: 43, window_id: 8 }));
    expect(result).toMatchObject({
      effect: "verified",
      proof: { kind: "window_focused", observed: "Canvas" },
      observation: { window: { window_id: 8 } },
    });
    expect(readdirSync(copies)).toEqual([]);
    expect(await invoke("desktop_activate_window", { pid: 42, window_id: 8 })).toMatchObject({
      code: "WindowNotFound",
    });
  });

  test("launches by bundle ID and observes the app's window", async () => {
    service.act = () => {
      service.windows.unshift({
        window_id: "20",
        pid: 50,
        app_id: "com.example.Clock",
        wm_class: "Clock",
        title: "World",
        focused: false,
        hidden: false,
      });
      return { type: "launch_application", pid: 50, diagnostics: [] };
    };
    expect(await invoke("desktop_launch_app", { bundle_id: "com.example.Clock" })).toMatchObject({
      effect: "verified",
      proof: { kind: "app_window" },
      observation: { window: { pid: 50 } },
    });
    service.act = () => ({ type: "error", code: "MacosAppLaunchDisabled", message: "Private" });
    expect(await invoke("desktop_launch_app", { bundle_id: "com.example.Clock" })).toMatchObject({
      kind: "refused",
      code: "MacosAppLaunchDisabled",
    });
    expect(await invoke("desktop_launch_app", { bundle_id: "/bin/ls" })).toMatchObject({
      code: "InvalidArguments",
    });
  });
});

describe("installation", () => {
  test("parallel discovery shares a cold start and keeps each caller's own cancellation", async () => {
    let waking = 0;
    const gate = Promise.withResolvers<void>();
    const socketPath = join(root, "parallel.sock");
    const cold = skyDesktop(
      skyNative(socketPath, async () => {
        waking++;
        await gate.promise;
        if (waking !== 1) throw new Error("duplicate service start");
        service.stop();
        service = await startService(socketPath);
      }),
    );
    const cancel = new AbortController();
    const steps = [cancel.signal, undefined, undefined].map((signal) =>
      cold.invoke("desktop_list_windows", {}, { isCurrent: () => true, signal }),
    );
    await Bun.sleep(20);
    cancel.abort();
    gate.resolve();
    expect((await Promise.all(steps)).map((result) => result.kind)).toEqual([
      "cancelled",
      "windows",
      "windows",
    ]);
    expect(waking).toBe(1);
    cold.dispose();
  });

  test("is absent without the client, and starts an idle service through it once", async () => {
    expect(createSkyDesktop({ HOME: root })).toBeUndefined();
    let woken = 0;
    const socketPath = join(root, "later.sock");
    const idle = skyDesktop(
      skyNative(socketPath, async () => {
        woken++;
        service.stop();
        service = await startService(socketPath);
      }),
    );
    const listed = await idle.invoke("desktop_list_windows", {}, { isCurrent: () => true });
    expect(listed.kind).toBe("windows");
    expect(woken).toBe(1);
    expect(existsSync(socketPath)).toBe(true);
    idle.dispose();
  });
});

const place = (window: Json, index: number, x: number) =>
  Object.assign(window, {
    bounds: { x, y: 20, width: 200, height: 100, space: "desktop_logical" },
    display: { index },
  });

const neighbors = async (pid: unknown, window_id: number) => {
  const result = await invoke("desktop_observe", { pid, window_id });
  if (result.kind !== "observation") throw new Error(result.kind);
  return [result.inFront, result.behind].map((part) => part?.map((window) => window.window_id));
};

describe("a look at the whole display", () => {
  test("shows every window, front to back, and where it is in the picture", async () => {
    const [notes, paint] = service.windows;
    place(notes!, 1, 500);
    place(paint!, 0, 40);
    const result = await invoke("desktop_look", {});
    if (result.kind !== "screen") throw new Error(result.kind);
    // Without a choice, it is the display that the front window is on.
    expect(result.screen).toMatchObject({
      display: 1,
      width: 200,
      height: 100,
      displays: [
        { index: 0, primary: true },
        { index: 1, name: "Side", primary: false },
      ],
      windows: [
        { app: "Notes", title: "Draft", display: 1, box: [50, 10, 100, 50] },
        { app: "Paint", title: "Canvas", display: 0 },
      ],
    });
    expect(result.screen.windows[0]!.covered_by).toEqual([]);
    expect(result.screen.windows[1]!.box).toBeUndefined();
    expect((await new Bun.Image(result.screen.png).metadata()).format).toBe("png");
    expect(readdirSync(displays)).toEqual([]);

    const other = await invoke("desktop_look", { display: 0 });
    expect(other).toMatchObject({
      screen: { display: 0, windows: [{ app: "Notes" }, { app: "Paint", box: [20, 10, 100, 50] }] },
    });
    expect(await invoke("desktop_look", { display: 4 })).toMatchObject({
      kind: "refused",
      code: "DisplayNotFound",
    });
  });

  test("says which windows are in front of another one", async () => {
    const [notes, paint] = service.windows;
    place(notes!, 0, 0);
    place(paint!, 0, 150);
    service.windows.push(
      place({ ...paint, window_id: "9" }, 0, 250),
      place({ ...notes, window_id: "10", hidden: true }, 1, 400),
    );
    const result = await invoke("desktop_look", { display: 0 });
    if (result.kind !== "screen") throw new Error(result.kind);
    expect(result.screen.windows.map((window) => window.covered_by)).toEqual([
      [],
      [7],
      [8],
      undefined,
    ]);
  });

  test("tells what is in front of an observed window and behind it, nearest first", async () => {
    const [notes, paint] = service.windows;
    place(notes!, 0, 0);
    place(paint!, 0, 150);
    service.windows.push(
      place({ ...notes, window_id: "9" }, 0, 100),
      place({ ...notes, window_id: "10", hidden: true }, 0, 100),
      place({ ...notes, window_id: "11" }, 0, 900),
      place({ ...notes, window_id: "12" }, 0, 160),
    );
    expect(await neighbors(notes!.pid, 9)).toEqual([[8, 7], [12]]);
    expect(await neighbors(notes!.pid, 11)).toEqual([[], []]);
  });

  test("passes over this app's own window to choose the display", async () => {
    const [own, paint] = service.windows;
    place(own!, 0, 0).app_id = "com.heliasar.overseer";
    place(paint!, 1, 500);
    expect(await invoke("desktop_look", {})).toMatchObject({ screen: { display: 1 } });
  });

  test("retires the observation before it, and leaves the one after it usable", async () => {
    const before = await observe();
    await invoke("desktop_look", {});
    expect(desktop.isLatest(before.id)).toBe(false);
    expect(await click(before.id)).toMatchObject({ code: "StaleObservation" });
    const [, after] = await Promise.all([invoke("desktop_look", {}), observe()]);
    expect(desktop.isLatest(after.id)).toBe(true);
    expect(await click(after.id)).toMatchObject({ kind: "action", completed: true });
  });

  test("takes the picture with the service's own pointer on it, and leaves no copy", async () => {
    service.pointer = true;
    expect(await invoke("desktop_look", {})).toMatchObject({ kind: "screen" });
    expect(readdirSync(displays)).toEqual([]);
  });

  test("makes a picture smaller if it is too large to send, and the boxes with it", async () => {
    const [width, height] = [2200, 1400];
    const noise = Buffer.alloc(54 + width * height * 4);
    noise.write("BM");
    noise.writeUInt32LE(noise.length, 2);
    noise.writeUInt32LE(54, 10);
    noise.writeUInt32LE(40, 14);
    noise.writeInt32LE(width, 18);
    noise.writeInt32LE(height, 22);
    noise.writeUInt16LE(1, 26);
    noise.writeUInt16LE(32, 28);
    for (let at = 54; at < noise.length; at += 65_536)
      crypto.getRandomValues(noise.subarray(at, Math.min(at + 65_536, noise.length)));
    service.screen = Buffer.from(await new Bun.Image(noise).webp({ quality: 90 }).bytes());
    service.size = { width, height };
    place(service.windows[0]!, 0, 0);

    const result = await invoke("desktop_look", {});
    if (result.kind !== "screen") throw new Error(JSON.stringify(result));
    const { png, width: smaller, height: lower, windows } = result.screen;
    expect(png.byteLength).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(smaller).toBeLessThan(width);
    expect(await new Bun.Image(png).metadata()).toMatchObject({ width: smaller, height: lower });
    // Half as wide as the display.
    expect(Math.abs(windows[0]!.box![2] - smaller / 2)).toBeLessThanOrEqual(1);
  });

  test("removes a picture that arrives after the caller has gone", async () => {
    const gate = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    service.beforeDisplay = () => {
      asked.resolve();
      return gate.promise;
    };
    const stop = new AbortController();
    const result = invoke("desktop_look", {}, stop.signal);
    await asked.promise;
    stop.abort();
    expect(await result).toEqual({ kind: "cancelled", dispatched: false });
    gate.resolve();
    await until(() => service.newest !== "" && readdirSync(displays).length === 0);
  });

  test("never reads a file outside the service's own folder", async () => {
    displays = root;
    expect(await invoke("desktop_look", {})).toMatchObject({ code: "ServiceUnavailable" });
    expect(readdirSync(root).some((name) => name.endsWith(".webp"))).toBe(true);
  });
});

describe("multi-window observation, terminal tail truncation, and browser address bar", () => {
  test("observing window B does not invalidate window A's observation for inspect or unchanged actions", async () => {
    const [notes, paint] = service.windows;
    const [obsA, obsB] = await Promise.all([
      observe({ pid: notes!.pid, window_id: Number(notes!.window_id) }),
      observe({ pid: paint!.pid, window_id: Number(paint!.window_id) }),
    ]);
    expect(desktop.isLatest(obsA.id)).toBe(true);
    expect(desktop.isLatest(obsB.id)).toBe(true);

    // Inspecting elements of window A still works after window B was observed.
    expect(await inspect({ observation: obsA.id })).toMatchObject({
      kind: "elements",
      observationId: obsA.id,
    });

    // Acting on window A seamlessly re-captures A if unchanged instead of StaleObservation.
    const acted = await invoke("desktop_type_text", { observation: obsA.id, text: "yt-dlp" });
    expect(acted).toMatchObject({ kind: "action", completed: true });
    expect(desktop.isLatest(obsA.id)).toBe(false);
    expect(desktop.isLatest(obsB.id)).toBe(false);

    // If window A changed after window B was observed, acting on A returns SnapshotStale + fresh observation.
    const [obsA2] = await Promise.all([
      observe({ pid: notes!.pid, window_id: Number(notes!.window_id) }),
      observe({ pid: paint!.pid, window_id: Number(paint!.window_id) }),
    ]);
    service.elements[0]!.name = "Changed";
    const changed = await invoke("desktop_type_text", { observation: obsA2.id, text: "yt-dlp" });
    expect(changed).toMatchObject({ kind: "refused", code: "SnapshotStale" });
    if (changed.kind !== "refused") throw new Error(changed.kind);
    expect(changed.observation?.elements[0]?.label).toBe("Changed");
  });

  test("one terminal download leaves its completion and prompt visible beyond 4096 characters", async () => {
    Object.assign(service.windows[0]!, { app_id: "com.apple.Terminal", wm_class: "Terminal" });
    const history = "old listing\n".repeat(500);
    const command = "fetch-fixture";
    const prompt = "fixture-219 ➜ ";
    const tail = "[download] 100% fixture.txt\n" + prompt;
    const artifact = join(root, "fixture.txt");
    const terminal = (output: string) => {
      const content = [...output].slice(-4096).join("");
      return element(1, "text", "Terminal", {
        parent_index: 0,
        ...flags("focused", "readonly"),
        value: content,
        text: { content, truncated: true, character_count: output.length },
      });
    };
    const before = history + prompt + command;
    service.elements = [element(0, "window", "zsh"), terminal(before)];
    let starts = 0;
    service.act = ({ kind, key }) => {
      if (kind !== "press_key" || key !== "Return") return;
      starts++;
      writeFileSync(artifact, "fixture payload");
      service.elements[1] = terminal(before + "\n" + tail);
    };

    const { id } = await observe();
    const result = expectAction(
      await invoke("desktop_press_key", { observation: id, key: "Return" }),
    );
    const observation = result.observation!;
    const pane = observation.elements.find((el) => el.label === "Terminal")!;
    expect(pane.value).toStartWith("…");
    expect(pane.value).toEndWith(tail);
    expect(observation.note).toContain("Longer labels and values are cut");
    const page = await inspect({ observation: observation.id, find: "100%" });
    expect(page.elements[0]?.value).toBe((before + "\n" + tail).slice(-4096));
    expect(page.next).toBeUndefined();
    expect(starts).toBe(1);
    expect(await Bun.file(artifact).text()).toBe("fixture payload");
    expect(pane.truncated).toBe(true);
    expect(page.elements[0]?.truncated).toBe(true);
    expect(observation.note).not.toContain("gives the rest");
  });

  test("a short visible terminal excerpt stays truncated on the last inspect page", async () => {
    const content = "✓ complete\nfixture-219 ➜ ";
    service.elements = [
      element(0, "text", "Terminal", {
        ...flags("focused", "readonly"),
        value: content,
        text: { content, truncated: true, character_count: 6000 },
      }),
    ];
    const { id, elements, note } = await observe();
    const page = await inspect({ observation: id });
    expect(page.elements[0]).toMatchObject({ value: content, truncated: true });
    expect(page.elements[0]?.partial).toBeUndefined();
    expect(page.remaining).toBe(0);
    expect(page.next).toBeUndefined();
    expect(elements[0]).toMatchObject({ value: content, truncated: true });
    expect(note).toContain("truncated");
    expect(note).not.toContain("desktop_inspect_elements");
  });

  test("a brief terminal element keeps the prompt without splitting a surrogate pair", async () => {
    Object.assign(service.windows[0]!, { app_id: "com.superlogical.rex", wm_class: "Rex" });
    const content = "earlier😀" + "x".repeat(797) + "% ";
    service.elements = [
      element(0, "text", "Session", {
        ...flags("focused", "readonly"),
        semantic_actions: ["focus", "click"],
        text: { content, truncated: true },
      }),
      ...Array.from({ length: 600 }, (_, i) => tinyCell(i + 1)),
    ];
    const { elements } = await observe();
    expect(textSize(elements)).toBeLessThanOrEqual(16_000);
    expect(elements[0]).toMatchObject({
      brief: true,
      value: "…" + content.slice(-799),
      truncated: true,
    });
  });

  test("non-terminal multi-line readonly text keeps head truncation and 200-char bound, while iTerm2 uses tail truncation", async () => {
    service.windows[0] = {
      ...service.windows[0],
      app_id: "com.apple.mail",
      wm_class: "Mail",
      title: "Inbox",
    };
    const body = `Opening line of email\n${"m".repeat(500)}\nClosing signature`;
    service.elements = [
      element(0, "window", "Inbox"),
      element(1, "text", "Message Body", {
        parent_index: 0,
        state_flags: ["ax", "enabled", "readonly"],
        value: body,
      }),
    ];
    const mailObs = await observe();
    const message = mailObs.elements.find((el) => el.label === "Message Body")!;
    expect(message.truncated).toBeUndefined();
    expect(message.value).toStartWith("Opening line of email");
    expect(message.value).toEndWith("…");
    expect(message.value!.length).toBeLessThanOrEqual(201);

    service.windows[0] = {
      ...service.windows[0],
      app_id: "com.googlecode.iterm2",
      wm_class: "iTerm2",
      title: "zsh",
    };
    const scrollback = `${"o".repeat(900)}\n~/Downloads % `;
    service.elements = [
      element(0, "window", "zsh"),
      element(1, "text_area", "Session", {
        parent_index: 0,
        state_flags: ["ax", "enabled", "focused"],
        value: scrollback,
      }),
    ];
    const itermObs = await observe({ app: "iTerm2" });
    const pane = itermObs.elements.find((el) => el.label === "Session")!;
    expect(pane.value).toStartWith("…");
    expect(pane.value).toEndWith("~/Downloads % ");

    editor().text = { content: scrollback.replace("\n", " "), truncated: true };
    const line = await observe({ app: "iTerm2" });
    expect(byId(line.elements, 1)?.value).toEndWith("~/Downloads % ");
  });

  test("dense browser observation preserves the address bar URL even when elements are brief", async () => {
    service.windows[0] = {
      ...service.windows[0],
      app_id: "com.brave.Browser.nightly",
      wm_class: "Brave Browser Nightly",
      title: "YouTube - Brave",
    };
    service.elements = [
      element(0, "window", "YouTube - Brave"),
      element(1, "tool_bar", "ax_role=AXToolbar", { parent_index: 0 }),
      element(2, "text", "Address and search bar", {
        parent_index: 1,
        value: "youtube.com/watch?v=8wvDmeVVdVY",
        semantic_actions: ["click", "focus", "activate", "set_value"],
      }),
      element(3, "document", "YouTube", { parent_index: 0 }),
      element(4, "text", "Address", {
        parent_index: 3,
        value: "123 Page Street",
        semantic_actions: ["click", "set_value"],
      }),
      ...Array.from({ length: 400 }, (_, i) =>
        entry(i + 5, { parent_index: 3, name: `Video item ${i} ${"a".repeat(30)}` }),
      ),
    ];
    const observation = await observe();
    const addr = observation.elements.find((el) => el.id === 2)!;
    expect(addr).toBeDefined();
    expect(addr.label).toBe("Address and search bar");
    expect(addr.value).toBe("youtube.com/watch?v=8wvDmeVVdVY");
    // In-page Address field inside document must not be promoted with its value in brief mode.
    const pageField = observation.elements.find((el) => el.id === 4);
    if (pageField?.brief) expect(pageField.value).toBeUndefined();
  });
});
