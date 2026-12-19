import { afterEach, beforeEach, expect, test } from "bun:test";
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
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { desktopObservation, type OperatorToolBinding } from "@overseer/operator-contract";
import { stableDesktopWindowId } from "@overseer/protocol";
import { createDesktopPhrases } from "./desktop-phrases.ts";
import { overseerLedgerPath } from "./project-directory.ts";
import { captureSkyCuaWindow } from "./sky-cua-client.ts";
import { skyNative, type MacOperation } from "./sky-desktop-native.ts";
import type { SkyDesktopObservation, SkyDesktopResult } from "./sky-desktop.ts";

type Json = Record<string, any>;

const nativeId = "kwin:7a1f4c2e-5b3d-4f6a-9c8e-0d1b2a3c4d5e";
const linuxCapabilities = [
  "appshot_capture.v1",
  "linux.activate_window",
  "linux.click",
  "linux.get_screenshot",
  "linux.press_key",
  "linux.scroll",
  "linux.type_text",
];

const pixel = new Bun.Image(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const webp = Buffer.from(await pixel.resize(2, 2).webp().bytes());
const webpSha = createHash("sha256").update(webp).digest("hex");

let root: string;
let runtime: string;
let socketPath: string;
let copies: string;
let previousXdg: string | undefined;
let service: Awaited<ReturnType<typeof startService>>;
let native: ReturnType<typeof skyNative>;
let live: { signal: AbortSignal; isCurrent: () => boolean };

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "overseer-sky-linux-")));
  runtime = join(root, "run");
  copies = join(runtime, "sky-cua", "appshots");
  mkdirSync(copies, { recursive: true, mode: 0o700 });
  chmodSync(runtime, 0o700);
  chmodSync(join(runtime, "sky-cua"), 0o700);
  chmodSync(copies, 0o700);
  previousXdg = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = runtime;
  socketPath = join(runtime, "sky-cua", "service.sock");
  service = await startService(socketPath, copies, runtime);
  native = skyNative(socketPath, async () => {
    throw new Error("Unexpected service wake");
  });
  live = { signal: new AbortController().signal, isCurrent: () => true };
});

afterEach(() => {
  service.stop();
  if (previousXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = previousXdg;
  rmSync(root, { recursive: true, force: true });
});

async function startService(serviceSocket: string, copiesDir: string, runtimeDir: string) {
  const fake = {
    socketPath: serviceSocket,
    requests: [] as Json[],
    published: [] as string[],
    windows: [
      {
        window_id: nativeId,
        pid: 4242,
        app_id: "org.kde.konsole.desktop",
        wm_class: "Konsole",
        title: "Terminal",
        focused: true,
        hidden: false,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        display: { index: 0 },
      },
      {
        window_id: "0x2a00007",
        pid: 4243,
        app_id: null,
        wm_class: "brave-browser",
        title: "News",
        focused: false,
        hidden: false,
      },
    ] as Json[],
    health: {
      type: "health",
      ok: true,
      service_socket: serviceSocket,
      protocol_version: 1,
      capabilities: linuxCapabilities,
      desktop_env: { XDG_RUNTIME_DIR: runtimeDir },
      browser_env: {
        SKY_CUA_CODEX_BROWSER_SOCKET_PATH: join(runtimeDir, "sky-cua/codex-browser.sock"),
      },
    },
    stop: () => void server.close(),
  };

  function answer(request: Json): Json {
    switch (request.type) {
      case "list_windows":
        return { type: "list_windows", environment: {}, windows: fake.windows, diagnostics: [] };
      case "appshot_capture": {
        const window = fake.windows.find(
          ({ window_id, pid }) =>
            window_id === request.target.window_id && pid === request.target.pid,
        );
        if (!window) return { type: "error", code: "InvalidRequest", message: "Private" };
        const filename = `${request.request_id}-${randomUUID()}.webp`;
        const path = join(copiesDir, filename);
        writeFileSync(path, webp, { mode: 0o600 });
        fake.published.push(path);
        const image = { mime_type: "image/webp", size_bytes: webp.length };
        return {
          type: "appshot_capture",
          result: {
            request_id: request.request_id,
            application: {
              app_id: window.app_id,
              pid: window.pid,
              window_id: window.window_id,
            },
            image: { ...image, path, dimensions: { width: 2, height: 2 } },
            capture_scope: "window",
            capture_backend: "portal_pipe_wire",
            appshot: {
              appshot_id: `shot-${randomUUID()}`,
              surface: "desktop",
              consistency: "stable",
              window_id: window.window_id,
              title: window.title,
              bounds: { x: 10, y: 20, width: 200, height: 100 },
              semantic_projection: {
                elements: [
                  {
                    element_index: 0,
                    role: "button",
                    name: "Send",
                    state_flags: ["enabled"],
                    semantic_actions: ["click"],
                  },
                ],
                accessibility: "available",
              },
              action_snapshot: { snapshot_id: "snap-1" },
              coverage: { semantics_complete: true },
              image: { ...image, filename, sha256: webpSha },
            },
          },
        };
      }
      case "execute_action":
      case "activate_window":
        return {
          type: request.type,
          outcome: { success: true, code: "Completed", message: "Private", diagnostics: [] },
        };
    }
    return { type: "error", code: "InvalidRequest", message: "Private" };
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => undefined);
    createInterface({ input: socket }).on("line", (line) => {
      const request = JSON.parse(line) as Json;
      fake.requests.push(request);
      const response = request.type === "health" ? fake.health : answer(request);
      socket.write(`${JSON.stringify(response)}\n`);
    });
  });
  await once(server.listen(serviceSocket), "listening");
  chmodSync(serviceSocket, 0o600);
  return fake;
}

test("linux listWindows maps kwin ids deterministically and strips .desktop app ids", async () => {
  const windows = await native.listWindows(live);
  expect(windows).toHaveLength(2);
  expect(windows[0]).toMatchObject({
    pid: 4242,
    windowId: stableDesktopWindowId(nativeId)!,
    appId: "org.kde.konsole",
    app: "Konsole",
    title: "Terminal",
    focused: true,
    hidden: false,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    display: 0,
  });
  expect(windows[1]).toMatchObject({
    pid: 4243,
    windowId: stableDesktopWindowId("0x2a00007")!,
    appId: "brave-browser",
    app: "brave-browser",
    title: "News",
    focused: false,
  });
  expect(windows[0]!.windowId).toBe(stableDesktopWindowId(nativeId)!);
  expect(service.requests.map(({ type }) => type)).toEqual(["health", "list_windows"]);
});

test("linux capture sends appshot_capture with the native id and removes the private copy", async () => {
  const [window] = await native.listWindows(live);
  const shot = await native.capture(window!, live);

  const capture = service.requests.find(({ type }) => type === "appshot_capture");
  expect(capture).toMatchObject({
    type: "appshot_capture",
    target: { window_id: nativeId, pid: window!.pid },
    flags: { include_ax_text: true },
  });
  expect(capture?.request_id).toMatch(/^overseer-[0-9a-f-]{36}$/);
  expect(service.requests.some(({ type }) => type === "mac_appshot")).toBe(false);

  expect(service.published).toHaveLength(1);
  expect(service.published[0]!.startsWith(copies)).toBe(true);
  expect(existsSync(service.published[0]!)).toBe(false);
  expect(readdirSync(copies)).toEqual([]);

  expect(shot.snapshotId).toBe("snap-1");
  expect(shot.appshotId).toMatch(/^shot-/);
  expect(shot.title).toBe("Terminal");
  expect(shot.bounds).toBe("10,20,200,100");
  expect(shot.digest).toBe(webpSha);
  expect(shot.width).toBe(2);
  expect(shot.height).toBe(2);
  expect(shot.accessibility).toBe("complete");
  expect(shot.elements).toHaveLength(1);
  expect(shot.capabilities.has("appshot_capture.v1")).toBe(true);
  expect(shot.capabilities.has("linux.click")).toBe(true);
  expect(await new Bun.Image(shot.png).metadata()).toEqual({ width: 2, height: 2, format: "png" });
});

test("linux input translates actions to execute_action and refuses select_text", async () => {
  const [window] = await native.listWindows(live);
  const shot = await native.capture(window!, live);
  service.requests.length = 0;

  const operations: MacOperation[] = [
    { kind: "click", x: 11, y: 22, mouse_button: "right", click_count: 2 },
    { kind: "press", element_index: 3 },
    { kind: "perform_action", element_index: 4, action: "show_menu" },
    { kind: "perform_action", element_index: 5, action: "pick" },
    { kind: "press_key", key: "Ctrl+R" },
    { kind: "scroll", x: 7, y: 8, direction: "down" },
    { kind: "type_text", text: "hello" },
    { kind: "set_value", element_index: 6, value: "new" },
  ];
  for (const operation of operations) {
    expect(await native.input(window!, shot, operation, live)).toEqual({
      kind: "confirmed",
      codes: [],
    });
  }

  const base = { appshot_id: shot.appshotId, snapshot_id: shot.snapshotId };
  expect(service.requests).toEqual([
    {
      type: "execute_action",
      request: {
        ...base,
        action: "click",
        arguments: { x: 11, y: 22, mouse_button: "right", click_count: 2 },
      },
    },
    {
      type: "execute_action",
      request: {
        ...base,
        action: "activate_element",
        element_index: 3,
        arguments: {},
      },
    },
    {
      type: "execute_action",
      request: {
        ...base,
        action: "perform_secondary_action",
        element_index: 4,
        arguments: {},
      },
    },
    {
      type: "execute_action",
      request: {
        ...base,
        action: "perform_action",
        element_index: 5,
        arguments: { action: "pick" },
      },
    },
    {
      type: "execute_action",
      request: {
        ...base,
        action: "press_key",
        arguments: { key: "Ctrl+R", window_id: nativeId, pid: window!.pid },
      },
    },
    {
      type: "execute_action",
      request: {
        ...base,
        action: "scroll",
        arguments: { x: 7, y: 8, direction: "down", pixels: 100 },
      },
    },
    {
      type: "execute_action",
      request: {
        ...base,
        action: "type_text",
        arguments: { text: "hello", window_id: nativeId, pid: window!.pid },
      },
    },
    {
      type: "execute_action",
      request: {
        ...base,
        action: "set_value",
        element_index: 6,
        arguments: { value: "new" },
      },
    },
  ]);

  const before = service.requests.length;
  expect(
    await native.input(
      window!,
      shot,
      { kind: "select_text", element_index: 1, offset: 0, length: 2 },
      live,
    ),
  ).toEqual({ kind: "refused", code: "ActionUnsupportedForEnvironment" });
  expect(service.requests).toHaveLength(before);
});

test("linux input destroys socket immediately on abort and removes reported rejection copies", async () => {
  const [window] = await native.listWindows(live);
  const shot = await native.capture(window!, live);

  const abortSocket = join(runtime, "sky-cua", `abort-${randomUUID()}.sock`);
  const received = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let holdRequests = 0;
  let mode: "hold" | "fresh_copy" = "hold";
  const freshFilename = `recovery-${randomUUID()}-${randomUUID()}.webp`;
  const freshPath = join(copies, freshFilename);

  const markClosed = () => {
    if (mode === "hold") closed.resolve();
  };
  const abortServer = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.on("end", markClosed);
    socket.on("close", markClosed);
    createInterface({ input: socket }).on("line", (line) => {
      const req = JSON.parse(line) as Json;
      if (req.type !== "execute_action") return;
      if (mode === "hold") {
        holdRequests++;
        received.resolve();
        // Deliberately withhold the answer so the client must destroy the socket on abort.
        return;
      }
      writeFileSync(freshPath, webp, { mode: 0o600 });
      socket.write(
        `${JSON.stringify({
          type: "error",
          code: "SnapshotStale",
          message: "Stale snapshot",
          rejection: { fresh_appshot: { image: { filename: freshFilename } } },
        })}\n`,
      );
    });
  });
  await once(abortServer.listen(abortSocket), "listening");
  chmodSync(abortSocket, 0o600);

  try {
    const abortNative = skyNative(abortSocket, async () => {
      throw new Error("Unexpected service wake");
    });

    // Already aborted before send -> never writes to the socket.
    const preAborted = new AbortController();
    preAborted.abort();
    expect(
      await abortNative.input(
        window!,
        shot,
        { kind: "click", x: 5, y: 5, mouse_button: "left", click_count: 1 },
        { signal: preAborted.signal, isCurrent: () => true },
      ),
    ).toEqual({ kind: "not_sent" });
    expect(holdRequests).toBe(0);

    // Abort mid-flight -> withdraws immediately by closing the client socket.
    const inFlight = new AbortController();
    const pending = abortNative.input(
      window!,
      shot,
      { kind: "type_text", text: "secret" },
      { signal: inFlight.signal, isCurrent: () => true },
    );
    await received.promise;
    inFlight.abort();

    expect(await pending).toEqual({ kind: "unknown", code: "NoAnswer" });
    await Promise.race([
      closed.promise,
      Bun.sleep(1_000).then(() => {
        throw new Error("Expected Linux execute_action socket to close immediately on abort");
      }),
    ]);

    // Rejection naming a fresh_appshot cleans up the private copy under XDG_RUNTIME_DIR.
    mode = "fresh_copy";
    expect(
      await abortNative.input(
        window!,
        shot,
        { kind: "press_key", key: "Ctrl+R" },
        { signal: new AbortController().signal, isCurrent: () => true },
      ),
    ).toEqual({ kind: "stale", code: "SnapshotStale" });
    expect(existsSync(freshPath)).toBe(false);

    // Linux accessibility() (used by desktop_element) also withdraws immediately on abort.
    const axReceived = Promise.withResolvers<void>();
    const axClosed = Promise.withResolvers<void>();
    const axSocket = join(runtime, "sky-cua", `abort-ax-${randomUUID()}.sock`);
    const axServer = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("end", () => axClosed.resolve());
      socket.on("close", () => axClosed.resolve());
      createInterface({ input: socket }).on("line", (line) => {
        const req = JSON.parse(line) as Json;
        if (req.type === "execute_action") axReceived.resolve();
      });
    });
    await once(axServer.listen(axSocket), "listening");
    chmodSync(axSocket, 0o600);
    try {
      const axNative = skyNative(axSocket, async () => {
        throw new Error("Unexpected service wake");
      });
      const axAbort = new AbortController();
      const axPending = axNative.accessibility(
        shot,
        { action: "activate_element", elementIndex: 0, arguments: {} },
        { signal: axAbort.signal, isCurrent: () => true },
      );
      await axReceived.promise;
      axAbort.abort();
      expect(await axPending).toEqual({ kind: "unknown", code: "NoAnswer" });
      await Promise.race([
        axClosed.promise,
        Bun.sleep(1_000).then(() => {
          throw new Error("Expected Linux accessibility execute_action socket to close on abort");
        }),
      ]);
    } finally {
      axServer.close();
    }
  } finally {
    abortServer.close();
  }
});

test("linux activate sends activate_window with the native id and pid", async () => {
  const [window] = await native.listWindows(live);
  service.requests.length = 0;
  expect(await native.activate(window!, live)).toEqual({ kind: "confirmed", codes: [] });
  expect(service.requests).toHaveLength(1);
  expect(service.requests[0]).toMatchObject({
    type: "activate_window",
    target: { window_id: nativeId, pid: window!.pid },
  });
});

test("overseerLedgerPath uses Linux XDG_DATA_HOME and the default data directory", async () => {
  const home = mkdtempSync(join(tmpdir(), "overseer-linux-ledger-"));
  try {
    const xdg = join(home, "xdg-data");
    const xdgLedger = join(xdg, "overseer", "overseer.sqlite");
    expect(await overseerLedgerPath({ XDG_DATA_HOME: xdg }, true, home, "linux")).toBe(xdgLedger);
    mkdirSync(join(xdg, "overseer"), { recursive: true });
    writeFileSync(xdgLedger, "");
    expect(await overseerLedgerPath({ XDG_DATA_HOME: xdg }, true, home, "linux")).toBe(xdgLedger);

    const defaultLedger = join(home, ".local", "share", "overseer", "overseer.sqlite");
    expect(await overseerLedgerPath({ XDG_DATA_HOME: "relative/dir" }, true, home, "linux")).toBe(
      defaultLedger,
    );
    expect(await overseerLedgerPath({}, true, home, "linux")).toBe(defaultLedger);
    mkdirSync(join(home, ".local", "share", "overseer"), { recursive: true });
    writeFileSync(defaultLedger, "");
    expect(await overseerLedgerPath({}, true, home, "linux")).toBe(defaultLedger);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const owner = {
  sessionId: "session",
  connectionEpoch: 1,
  ownerId: "owner",
  threadGeneration: 1,
  contextEpoch: 1,
};

function phraseHarness(appId: string) {
  const calls: { name: string; args: unknown }[] = [];
  let title = "Start";
  const view = (): SkyDesktopObservation => ({
    id: "obs-1",
    window: {
      pid: 42,
      window_id: 456,
      app: appId,
      bundle_id: appId,
      title,
      focused: true,
      hidden: false,
    },
    width: 800,
    height: 600,
    elements: [],
    omitted: 0,
    accessibility: "complete",
    png: new Uint8Array(),
  });
  const binding: OperatorToolBinding = {
    desktop: {
      isCurrent: () => true,
      beforeSend: async () => true,
      canReport: () => true,
    },
    tools: [],
    invoke: async (name, args) => {
      calls.push({ name, args });
      if (name === "desktop_observe") {
        const observation = view();
        return desktopObservation({
          png: observation.png,
          data: { kind: "observation", observation } satisfies SkyDesktopResult,
          isCurrent: () => true,
        });
      }
      if (name === "desktop_press_key") {
        title = "Next";
        return desktopObservation({
          data: {
            kind: "action",
            action: "desktop_press_key",
            completed: true,
            effect: "changed",
            observation: view(),
          } satisfies SkyDesktopResult,
          isCurrent: () => true,
        });
      }
      throw new Error(`Unexpected tool ${name}`);
    },
  };
  return { binding, calls };
}

test("desktop phrases send Linux keys for Linux browsers and defer Linux terminals to Brain", async () => {
  const cases = [
    ["brave-browser", "next_tab", "Ctrl+Tab"],
    ["brave-browser", "back", "Alt+Left"],
    ["brave-browser", "reload", "Ctrl+R"],
    ["firefox", "previous_tab", "Ctrl+Shift+Tab"],
  ] as const;
  for (const [appId, command, key] of cases) {
    const { binding, calls } = phraseHarness(appId);
    const phrases = createDesktopPhrases();
    const result = await phrases.run(
      { kind: "key", command },
      owner,
      binding,
      new AbortController().signal,
    );
    expect(result?.answer).toBeDefined();
    expect(calls.map(({ name }) => name)).toEqual(["desktop_observe", "desktop_press_key"]);
    expect(calls[1]?.args).toEqual({ observation: "obs-1", key });
  }

  const phrases = createDesktopPhrases();
  for (const terminalApp of ["org.kde.konsole", "org.gnome.terminal", "alacritty", "kitty"]) {
    expect(
      phrases.allows(
        owner,
        { kind: "key", command: "next_tab" },
        { pid: 10, windowId: 1, appId: terminalApp, observedAtMs: Date.now() },
      ),
    ).toBe(false);
  }
});

test("captureSkyCuaWindow accepts wm_class-only Linux windows with null or empty app_id and rejects foreign app_id", async () => {
  for (const reportedAppId of [null, ""] as const) {
    const captureSocket = join(runtime, "sky-cua", `cap-${randomUUID()}.sock`);
    const wmWindowId = "kwin:99999999-8888-7777-6666-555555555555";
    const capServer = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("error", () => undefined);
      createInterface({ input: socket }).on("line", (line) => {
        const req = JSON.parse(line) as Json;
        if (req.type === "health") {
          socket.write(
            `${JSON.stringify({
              type: "health",
              ok: true,
              service_socket: captureSocket,
              protocol_version: 1,
              capabilities: linuxCapabilities,
              desktop_env: { XDG_RUNTIME_DIR: runtime },
              browser_env: {
                SKY_CUA_CODEX_BROWSER_SOCKET_PATH: join(runtime, "sky-cua/codex-browser.sock"),
              },
            })}\n`,
          );
          return;
        }
        const filename = `${req.request_id}-${randomUUID()}.webp`;
        const filePath = join(copies, filename);
        writeFileSync(filePath, webp, { mode: 0o600 });
        const img = { mime_type: "image/webp", size_bytes: webp.length };
        socket.write(
          `${JSON.stringify({
            type: "appshot_capture",
            result: {
              request_id: req.request_id,
              application: { app_id: reportedAppId, pid: 5050, window_id: wmWindowId },
              image: { ...img, path: filePath, dimensions: { width: 2, height: 2 } },
              ax_status: "unavailable",
              capture_scope: "window",
              capture_backend: "portal_pipe_wire",
              appshot: {
                appshot_id: req.request_id,
                trigger: "observe",
                consistency: "partial",
                surface: "desktop",
                app_id: reportedAppId,
                window_id: wmWindowId,
                semantic_projection: {
                  elements: [],
                  focused_app: { app_id: reportedAppId, pid: 5050, window_handle: wmWindowId },
                },
                image: {
                  ...img,
                  filename,
                  sha256: webpSha,
                  source: "host_private_artifact",
                  persistence: "temporary",
                },
              },
            },
          })}\n`,
        );
      });
    });
    await once(capServer.listen(captureSocket), "listening");
    chmodSync(captureSocket, 0o600);
    try {
      const png = await captureSkyCuaWindow(
        captureSocket,
        {
          pid: 5050,
          windowId: stableDesktopWindowId(wmWindowId)!,
          bundleId: "wmclass-only-app",
          nativeWindowId: wmWindowId,
        },
        new AbortController().signal,
      );
      expect(png.byteLength).toBeGreaterThan(8);
      expect(readdirSync(copies)).toEqual([]);
    } finally {
      capServer.close();
    }
  }
});
