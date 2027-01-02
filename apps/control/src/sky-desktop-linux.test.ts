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
import { stoppedClock } from "@overseer/test-support/clock";
import { arrival } from "@overseer/test-support";
import { stableDesktopWindowId } from "@overseer/protocol";
import { overseerLedgerPath } from "./project-directory.ts";
import { captureSkyCuaWindow } from "./sky-cua-client.ts";
import { skyNative, type MacOperation, type SkyEffect } from "./sky-desktop-native.ts";
import { skyDesktop } from "./sky-desktop.ts";
import { webp } from "./sky-desktop-fixture.ts";
import type { SavedLogin } from "./saved-logins.ts";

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

/** For Linux only: the desktop service of a Mac is a different one. */
const it = test.skipIf(process.platform !== "linux");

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
      capabilities: [...linuxCapabilities],
      desktop_env: { XDG_RUNTIME_DIR: runtimeDir },
      browser_env: {
        SKY_CUA_CODEX_BROWSER_SOCKET_PATH: join(runtimeDir, "sky-cua/codex-browser.sock"),
      },
    },
    elements: [
      {
        element_index: 0,
        role: "button",
        name: "Send",
        state_flags: ["enabled"],
        semantic_actions: ["click"],
      },
    ] as Json[],
    address: undefined as string | undefined,
    /** What an input changes, before it is answered. */
    onAction: (_request: Json) => {},
    onLinuxAction: undefined as ((request: Json) => Json) | undefined,
    onLinuxSequence: undefined as ((request: Json) => Json) | undefined,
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
                elements: fake.elements,
                accessibility: "available",
              },
              action_snapshot: { snapshot_id: "snap-1" },
              coverage: { semantics_complete: true },
              image: { ...image, filename, sha256: webpSha },
            },
          },
        };
      }
      case "get_app_state_for_window":
        return {
          type: request.type,
          snapshot: {
            focused_app: { window_handle: request.target.window_id },
            browser_url: fake.address ?? null,
          },
        };
      case "execute_action":
        fake.onAction(request.request);
      // falls through
      case "activate_window":
        return {
          type: request.type,
          outcome: { success: true, code: "Completed", message: "Private", diagnostics: [] },
        };
      case "linux_action":
        if (fake.onLinuxAction) return fake.onLinuxAction(request);
        return {
          type: "linux_action",
          snapshot_id: request.snapshot_id,
          effect: {
            outcome: "verified",
            possible_write: true,
            revision: 1,
            reads: 1,
            fallback_reads: 0,
          },
          outcome: { success: true, code: "Completed", diagnostics: [] },
        };
      case "linux_sequence":
        if (fake.onLinuxSequence) return fake.onLinuxSequence(request);
        return {
          type: "linux_sequence",
          snapshot_id: request.plan.snapshot_id,
          receipt: {
            stop: "complete",
            verified: request.plan.steps.map((step: Json, index: number) => ({
              id: step.id,
              elapsed_us: 15_000,
              effect: {
                outcome: "verified",
                possible_write: true,
                revision: index + 1,
                reads: 1,
                fallback_reads: 0,
              },
            })),
            last_possible_write: request.plan.steps.length,
            skipped: [],
            revision: request.plan.steps.length,
          },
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

it("linux listWindows maps kwin ids deterministically and strips .desktop app ids", async () => {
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

it("linux capture sends appshot_capture with the native id and removes the private copy", async () => {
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

it("linux input translates actions to execute_action and refuses select_text", async () => {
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

it("linux input destroys socket immediately on abort and removes reported rejection copies", async () => {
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
    await arrival(closed.promise, "the socket to close on abort");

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
      await arrival(axClosed.promise, "the socket to close on abort");
    } finally {
      axServer.close();
    }
  } finally {
    abortServer.close();
  }
});

it("linux activate sends activate_window with the native id and pid", async () => {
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

it("captureSkyCuaWindow accepts wm_class-only Linux windows with null or empty app_id and rejects foreign app_id", async () => {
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

it("linux verified input sends linux_action for window_title, value, and selected effects and skips settle sleep", async () => {
  service.health.capabilities = [...linuxCapabilities, "linux.effect.v1"];
  const [window, wmOnlyWindow] = await native.listWindows(live);
  const shot = await native.capture(window!, live);
  service.requests.length = 0;

  const cases: [MacOperation, SkyEffect, string, Record<string, unknown>, number][] = [
    [
      { kind: "press", element_index: 0 },
      { kind: "window_title", expected: "Next Title" },
      "activate_element",
      {},
      0,
    ],
    [
      { kind: "perform_action", element_index: 2, action: "pick" },
      { kind: "selected", element_index: 2, expected: true },
      "perform_action",
      { action: "pick" },
      2,
    ],
    [
      { kind: "set_value", element_index: 3, value: "42" },
      { kind: "value", element_index: 3, expected: "42" },
      "set_value",
      { value: "42" },
      3,
    ],
  ];

  using _ = stoppedClock();
  for (const [operation, effect, expectedAction, expectedArgs, elementIndex] of cases) {
    // Verified linux_action must skip the unverified SETTLE_MS sleep, which would never end here.
    const outcome = await arrival(
      native.input(window!, shot, operation, live, effect),
      "the verified input",
    );
    expect(outcome).toEqual({ kind: "confirmed", codes: [], verified: true });

    const sent = service.requests.at(-1)!;
    expect(sent).toEqual({
      type: "linux_action",
      context: {
        session_id: expect.any(String),
        turn_id: expect.any(String),
        appshot_id: shot.appshotId,
        deadline_ms: 30_000,
      },
      window: {
        window_id: nativeId,
        pid: window!.pid,
        app_id: "org.kde.konsole.desktop",
      },
      snapshot_id: shot.snapshotId,
      request: {
        appshot_id: shot.appshotId,
        snapshot_id: shot.snapshotId,
        action: expectedAction,
        element_index: elementIndex,
        arguments: expectedArgs,
      },
      effect,
      post_action_sleep_ms: 0,
    });
  }

  // A wm_class-only window omits app_id in linux_action.window.
  const wmShot = await native.capture(wmOnlyWindow!, live);
  service.requests.length = 0;
  expect(
    await native.input(wmOnlyWindow!, wmShot, { kind: "press", element_index: 0 }, live, {
      kind: "window_title",
      expected: "Updated",
    }),
  ).toEqual({ kind: "confirmed", codes: [], verified: true });
  expect(service.requests[0]!.window).toEqual({
    window_id: "0x2a00007",
    pid: wmOnlyWindow!.pid,
  });
});

it("linux verified input fails closed on unverified or malformed receipts", async () => {
  service.health.capabilities = [...linuxCapabilities, "linux.effect.v1"];
  const [window] = await native.listWindows(live);
  const shot = await native.capture(window!, live);
  const effect: SkyEffect = { kind: "window_title", expected: "Next" };

  const badResponses: [string, (req: Json) => Json][] = [
    [
      "unknown receipt outcome",
      (req) => ({
        type: "linux_action",
        snapshot_id: req.snapshot_id,
        effect: {
          outcome: "unknown",
          possible_write: true,
          revision: 1,
          reads: 2,
          fallback_reads: 0,
        },
        outcome: { success: true, code: "Completed", diagnostics: [] },
      }),
    ],
    [
      "pending receipt outcome",
      (req) => ({
        type: "linux_action",
        snapshot_id: req.snapshot_id,
        effect: {
          outcome: "pending",
          possible_write: true,
          revision: 1,
          reads: 1,
          fallback_reads: 0,
        },
        outcome: { success: true, code: "Completed", diagnostics: [] },
      }),
    ],
    [
      "verified without possible_write",
      (req) => ({
        type: "linux_action",
        snapshot_id: req.snapshot_id,
        effect: {
          outcome: "verified",
          possible_write: false,
          revision: 1,
          reads: 1,
          fallback_reads: 0,
        },
        outcome: { success: true, code: "Completed", diagnostics: [] },
      }),
    ],
    [
      "verified without reads",
      (req) => ({
        type: "linux_action",
        snapshot_id: req.snapshot_id,
        effect: {
          outcome: "verified",
          possible_write: true,
          revision: 1,
          reads: 0,
          fallback_reads: 0,
        },
        outcome: { success: true, code: "Completed", diagnostics: [] },
      }),
    ],
    [
      "missing effect receipt",
      (req) => ({
        type: "linux_action",
        snapshot_id: req.snapshot_id,
        outcome: { success: true, code: "Completed", diagnostics: [] },
      }),
    ],
    [
      "fallback_reads exceeding reads",
      (req) => ({
        type: "linux_action",
        snapshot_id: req.snapshot_id,
        effect: {
          outcome: "verified",
          possible_write: true,
          revision: 1,
          reads: 1,
          fallback_reads: 2,
        },
        outcome: { success: true, code: "Completed", diagnostics: [] },
      }),
    ],
    [
      "possible_write true with pre-input failure code",
      (req) => ({
        type: "linux_action",
        snapshot_id: req.snapshot_id,
        effect: {
          outcome: "unknown",
          possible_write: true,
          revision: 1,
          reads: 1,
          fallback_reads: 0,
        },
        outcome: { success: false, code: "InvalidRequest", diagnostics: [] },
      }),
    ],
    [
      "mismatched snapshot_id",
      () => ({
        type: "linux_action",
        snapshot_id: "snap-wrong",
        effect: {
          outcome: "verified",
          possible_write: true,
          revision: 1,
          reads: 1,
          fallback_reads: 0,
        },
        outcome: { success: true, code: "Completed", diagnostics: [] },
      }),
    ],
  ];

  for (const [_label, build] of badResponses) {
    service.onLinuxAction = build;
    expect(
      await native.input(window!, shot, { kind: "press", element_index: 0 }, live, effect),
    ).toEqual({ kind: "unknown", code: "InvalidAnswer" });
  }

  // possible_write: true with an unknown failure code preserves the unknown code instead of refusing.
  service.onLinuxAction = (req) => ({
    type: "linux_action",
    snapshot_id: req.snapshot_id,
    effect: {
      outcome: "unknown",
      possible_write: true,
      revision: 1,
      reads: 1,
      fallback_reads: 0,
    },
    outcome: { success: false, code: "SKY_CUA_ACTION_OUTCOME_UNKNOWN", diagnostics: [] },
  });
  expect(
    await native.input(window!, shot, { kind: "press", element_index: 0 }, live, effect),
  ).toEqual({ kind: "unknown", code: "SKY_CUA_ACTION_OUTCOME_UNKNOWN" });
});

it("linux verified input refuses without downgrading when linux.effect.v1 is absent or action is unindexed", async () => {
  const [window] = await native.listWindows(live);
  // Default capabilities lack linux.effect.v1.
  const legacyShot = await native.capture(window!, live);
  service.requests.length = 0;

  expect(
    await native.input(window!, legacyShot, { kind: "press", element_index: 0 }, live, {
      kind: "window_title",
      expected: "Next",
    }),
  ).toEqual({ kind: "refused", code: "ActionUnsupportedForEnvironment" });
  expect(service.requests).toHaveLength(0);

  // Even with linux.effect.v1, disallowed / unindexed operations must refuse without sending.
  service.health.capabilities = [...linuxCapabilities, "linux.effect.v1"];
  const effectShot = await native.capture(window!, live);
  service.requests.length = 0;

  const disallowedOps: MacOperation[] = [
    { kind: "click", x: 10, y: 10, mouse_button: "left", click_count: 1 },
    { kind: "drag", from_x: 1, from_y: 1, to_x: 5, to_y: 5 },
    { kind: "move", x: 10, y: 10 },
    { kind: "press_key", key: "Enter" },
    { kind: "scroll", x: 10, y: 10, direction: "down" },
    { kind: "type_text", text: "abc" },
    { kind: "perform_action", element_index: 0, action: "show_menu" },
  ];
  for (const op of disallowedOps) {
    expect(
      await native.input(window!, effectShot, op, live, {
        kind: "window_title",
        expected: "Next",
      }),
    ).toEqual({ kind: "refused", code: "ActionUnsupportedForEnvironment" });
  }
  expect(service.requests).toHaveLength(0);
});

it("linux sequence sends linux_sequence, validates complete/partial/refused receipts, and refuses when unsupported", async () => {
  const [window] = await native.listWindows(live);
  const steps = [
    { element: 0, name: "North", title: "North" },
    { element: 1, name: "South", title: "South" },
    { element: 2, name: "East", title: "East" },
  ];

  // Without linux.sequence.v1 -> refuses without sending.
  const legacyShot = await native.capture(window!, live);
  service.requests.length = 0;
  expect(await native.sequence(window!, legacyShot, steps, live)).toEqual({
    verified: 0,
    uncertain: [],
    code: "ActionUnsupportedForEnvironment",
  });
  expect(service.requests).toHaveLength(0);

  // With linux.sequence.v1 -> sends linux_sequence and validates complete receipt.
  service.health.capabilities = [...linuxCapabilities, "linux.effect.v1", "linux.sequence.v1"];
  const seqShot = await native.capture(window!, live);
  service.requests.length = 0;

  expect(await native.sequence(window!, seqShot, steps, live)).toEqual({
    verified: 3,
    uncertain: [],
  });
  expect(service.requests).toHaveLength(1);
  expect(service.requests[0]).toEqual({
    type: "linux_sequence",
    context: {
      session_id: expect.any(String),
      turn_id: expect.any(String),
      appshot_id: seqShot.appshotId,
      deadline_ms: 30_000,
    },
    plan: {
      window: {
        window_id: nativeId,
        pid: window!.pid,
        app_id: "org.kde.konsole.desktop",
      },
      snapshot_id: seqShot.snapshotId,
      deadline_unix_ms: expect.any(Number),
      background_only: false,
      reversible_presses: ["North", "South", "East"],
      steps: [
        { id: 1, element_index: 0, effect: { kind: "window_title", expected: "North" } },
        { id: 2, element_index: 1, effect: { kind: "window_title", expected: "South" } },
        { id: 3, element_index: 2, effect: { kind: "window_title", expected: "East" } },
      ],
    },
  });

  // Partial unknown receipt marks only the uncertain step.
  service.onLinuxSequence = (req) => ({
    type: "linux_sequence",
    snapshot_id: req.plan.snapshot_id,
    receipt: {
      stop: "unknown",
      verified: [
        {
          id: 1,
          elapsed_us: 12_000,
          effect: {
            outcome: "verified",
            possible_write: true,
            revision: 1,
            reads: 1,
            fallback_reads: 0,
          },
        },
      ],
      last_possible_write: 2,
      skipped: [3],
      revision: 1,
    },
  });
  expect(await native.sequence(window!, seqShot, steps, live)).toEqual({
    verified: 1,
    uncertain: [1],
  });

  // Refused receipt leaves nothing uncertain.
  service.onLinuxSequence = (req) => ({
    type: "linux_sequence",
    snapshot_id: req.plan.snapshot_id,
    receipt: {
      stop: "refused",
      verified: [],
      last_possible_write: null,
      skipped: [1, 2, 3],
      revision: null,
    },
  });
  expect(await native.sequence(window!, seqShot, steps, live)).toEqual({
    verified: 0,
    uncertain: [],
  });

  // Malformed receipt fails closed leaving all steps uncertain.
  service.onLinuxSequence = (req) => ({
    type: "linux_sequence",
    snapshot_id: req.plan.snapshot_id,
    receipt: {
      stop: "complete",
      verified: [],
      last_possible_write: null,
      skipped: [1, 2, 3],
      revision: 0,
    },
  });
  expect(await native.sequence(window!, seqShot, steps, live)).toEqual({
    verified: 0,
    uncertain: [0, 1, 2],
    code: "InvalidAnswer",
  });

  // Verified sequence step with fallback_reads > reads fails closed leaving all steps uncertain.
  service.onLinuxSequence = (req) => ({
    type: "linux_sequence",
    snapshot_id: req.plan.snapshot_id,
    receipt: {
      stop: "complete",
      verified: req.plan.steps.map((step: Json, index: number) => ({
        id: step.id,
        elapsed_us: 10_000,
        effect: {
          outcome: "verified",
          possible_write: true,
          revision: index + 1,
          reads: 1,
          fallback_reads: index === 0 ? 2 : 0,
        },
      })),
      last_possible_write: req.plan.steps.length,
      skipped: [],
      revision: req.plan.steps.length,
    },
  });
  expect(await native.sequence(window!, seqShot, steps, live)).toEqual({
    verified: 0,
    uncertain: [0, 1, 2],
    code: "InvalidAnswer",
  });
});

it("skyDesktop negotiates linux.effect.v1 and linux.sequence.v1 end-to-end with real Linux AT-SPI shapes", async () => {
  service.health.capabilities = [...linuxCapabilities, "linux.effect.v1", "linux.sequence.v1"];
  service.elements = [
    {
      element_index: 0,
      role: "push button",
      name: "North",
      state_flags: ["enabled", "showing"],
      semantic_actions: ["activate"],
      bounds: { x: 100, y: 80, width: 90, height: 32, space: "desktop_logical" },
    },
    {
      element_index: 1,
      role: "push button",
      name: "South",
      state_flags: ["enabled", "showing"],
      semantic_actions: ["Press"],
      bounds: { x: 200, y: 80, width: 90, height: 32, space: "desktop_logical" },
    },
  ];
  service.onLinuxAction = (req) => {
    service.windows[0]!.title = req.effect.expected;
    return {
      type: "linux_action",
      snapshot_id: req.snapshot_id,
      effect: {
        outcome: "verified",
        possible_write: true,
        revision: 1,
        reads: 1,
        fallback_reads: 0,
      },
      outcome: { success: true, code: "Completed", diagnostics: [] },
    };
  };
  service.onLinuxSequence = (req) => {
    const lastStep = req.plan.steps.at(-1);
    service.windows[0]!.title = lastStep.effect.expected;
    return {
      type: "linux_sequence",
      snapshot_id: req.plan.snapshot_id,
      receipt: {
        stop: "complete",
        verified: req.plan.steps.map((step: Json, index: number) => ({
          id: step.id,
          elapsed_us: 10_000,
          effect: {
            outcome: "verified",
            possible_write: true,
            revision: index + 1,
            reads: 1,
            fallback_reads: 0,
          },
        })),
        last_possible_write: req.plan.steps.length,
        skipped: [],
        revision: req.plan.steps.length,
      },
    };
  };

  const desktop = skyDesktop(native);
  try {
    const call = { isCurrent: () => true };
    const obs = await desktop.invoke("desktop_observe", { app: "Konsole" }, call);
    expect(obs.kind).toBe("observation");
    if (obs.kind !== "observation") return;
    expect(obs.observation.canPlan).toBe(true);

    // Checked press routes through linux_action with a single readback capture.
    service.requests.length = 0;
    const pressed = await desktop.invoke(
      "desktop_element",
      {
        observation: obs.observation.id,
        element: 0,
        operation: "activate",
        expect: { title: "North" },
      },
      call,
    );
    expect(pressed).toMatchObject({
      kind: "action",
      completed: true,
      effect: "verified",
      proof: { kind: "state", observed: "window title" },
      observation: { window: { title: "North" } },
    });
    expect(service.requests.filter((req) => req.type === "linux_action")).toHaveLength(1);
    expect(service.requests.filter((req) => req.type === "execute_action")).toHaveLength(0);
    expect(service.requests.filter((req) => req.type === "appshot_capture")).toHaveLength(1);

    if (pressed.kind !== "action" || !pressed.observation) return;

    // Multi-step press plan routes through linux_sequence in one request.
    service.requests.length = 0;
    const planned = await desktop.invoke(
      "desktop_press_plan",
      {
        observation: pressed.observation.id,
        steps: [
          { element: 1, expect: { title: "South" } },
          { element: 0, expect: { title: "North" } },
        ],
      },
      call,
    );
    expect(planned).toMatchObject({
      kind: "action",
      completed: true,
      effect: "verified",
      plan: { verified: [1, 2] },
      observation: { window: { title: "North" } },
    });
    expect(service.requests.filter((req) => req.type === "linux_sequence")).toHaveLength(1);
    expect(service.requests.filter((req) => req.type === "linux_action")).toHaveLength(0);
  } finally {
    desktop.dispose();
  }
});

it("skyDesktop runs step-by-step Linux press plans with desktop_logical bounds and rejects zero-sized bounds", async () => {
  service.health.capabilities = [...linuxCapabilities, "linux.effect.v1"];
  service.elements = [
    {
      element_index: 0,
      role: "push button",
      name: "North",
      state_flags: ["enabled", "showing"],
      semantic_actions: ["activate"],
      bounds: { x: 100, y: 80, width: 90, height: 32, space: "desktop_logical" },
    },
    {
      element_index: 1,
      role: "push button",
      name: "South",
      state_flags: ["enabled", "showing"],
      semantic_actions: ["activate"],
      bounds: { x: 200, y: 80, width: 90, height: 32, space: "desktop_logical" },
    },
    {
      element_index: 2,
      role: "push button",
      name: "Collapsed",
      state_flags: ["enabled", "showing"],
      semantic_actions: ["activate"],
      bounds: { x: 300, y: 80, width: 0, height: 32, space: "desktop_logical" },
    },
  ];
  service.onLinuxAction = (req) => {
    service.windows[0]!.title = req.effect.expected;
    return {
      type: "linux_action",
      snapshot_id: req.snapshot_id,
      effect: {
        outcome: "verified",
        possible_write: true,
        revision: 1,
        reads: 1,
        fallback_reads: 0,
      },
      outcome: { success: true, code: "Completed", diagnostics: [] },
    };
  };

  const desktop = skyDesktop(native);
  try {
    const call = { isCurrent: () => true };
    const obs = await desktop.invoke("desktop_observe", { app: "Konsole" }, call);
    expect(obs.kind).toBe("observation");
    if (obs.kind !== "observation") return;

    // Zero-sized desktop_logical bounds are denied before sending anything.
    service.requests.length = 0;
    const denied = await desktop.invoke(
      "desktop_press_plan",
      {
        observation: obs.observation.id,
        steps: [
          { element: 2, expect: { title: "Collapsed" } },
          { element: 0, expect: { title: "North" } },
        ],
      },
      call,
    );
    expect(denied).toMatchObject({ kind: "refused", code: "PlanNotAllowed" });
    expect(service.requests).toHaveLength(0);

    // Without linux.sequence.v1, multi-step plan runs step-by-step via linux_action + sameControl.
    const planned = await desktop.invoke(
      "desktop_press_plan",
      {
        observation: obs.observation.id,
        steps: [
          { element: 0, expect: { title: "North" } },
          { element: 1, expect: { title: "South" } },
        ],
      },
      call,
    );
    expect(planned).toMatchObject({
      kind: "action",
      completed: true,
      effect: "verified",
      plan: { verified: [1, 2] },
      observation: { window: { title: "South" } },
    });
    expect(service.requests.filter((req) => req.type === "linux_action")).toHaveLength(2);
    expect(service.requests.filter((req) => req.type === "linux_sequence")).toHaveLength(0);
  } finally {
    desktop.dispose();
  }
});

it("skyDesktop denies Linux plans targeting unsafe AT-SPI states or suppressed content", async () => {
  service.health.capabilities = [
    "appshot_capture.v1",
    "linux.activate_window",
    "linux.click",
    "linux.effect.v1",
    "linux.sequence.v1",
  ];
  service.elements = [
    {
      element_index: 0,
      role: "push button",
      name: "Offscreen",
      state_flags: ["enabled", "showing", "offscreen"],
      semantic_actions: ["activate"],
      bounds: { x: 10, y: 10, width: 80, height: 30, space: "desktop_logical" },
    },
    {
      element_index: 1,
      role: "push button",
      name: "Protected",
      state_flags: ["enabled", "showing", "protected"],
      semantic_actions: ["activate"],
      bounds: { x: 100, y: 10, width: 80, height: 30, space: "desktop_logical" },
    },
    {
      element_index: 2,
      role: "push button",
      name: "UnknownProtection",
      state_flags: ["enabled", "showing", "protection_unknown"],
      semantic_actions: ["activate"],
      bounds: { x: 190, y: 10, width: 80, height: 30, space: "desktop_logical" },
    },
    {
      element_index: 3,
      role: "push button",
      name: "Password",
      state_flags: ["enabled", "showing", "password"],
      semantic_actions: ["activate"],
      bounds: { x: 280, y: 10, width: 80, height: 30, space: "desktop_logical" },
    },
    {
      element_index: 4,
      role: "push button",
      name: "Suppressed",
      state_flags: ["enabled", "showing"],
      semantic_actions: ["activate"],
      bounds: { x: 370, y: 10, width: 80, height: 30, space: "desktop_logical" },
      text: { content_suppressed: true },
    },
    {
      element_index: 5,
      role: "push button",
      name: "Safe",
      state_flags: ["enabled", "showing"],
      semantic_actions: ["activate"],
      bounds: { x: 460, y: 10, width: 80, height: 30, space: "desktop_logical" },
    },
  ];

  const desktop = skyDesktop(native);
  try {
    const call = { isCurrent: () => true };
    const obs = await desktop.invoke("desktop_observe", { app: "Konsole" }, call);
    expect(obs.kind).toBe("observation");
    if (obs.kind !== "observation") return;
    service.requests.length = 0;

    for (const unsafeIdx of [0, 1, 2, 3, 4]) {
      const denied = await desktop.invoke(
        "desktop_press_plan",
        {
          observation: obs.observation.id,
          steps: [
            { element: unsafeIdx, expect: { title: "North" } },
            { element: 5, expect: { title: "South" } },
          ],
        },
        call,
      );
      expect(denied).toMatchObject({ kind: "refused", code: "PlanNotAllowed" });
    }
    expect(service.requests).toHaveLength(0);
  } finally {
    desktop.dispose();
  }
});

it.each(["popup menu", "alert", "file chooser"] as const)(
  "skyDesktop blocks Linux plans when AT-SPI %s overlay is open",
  async (overlayRole) => {
    service.health.capabilities = [
      "appshot_capture.v1",
      "linux.activate_window",
      "linux.click",
      "linux.effect.v1",
      "linux.sequence.v1",
    ];
    service.elements = [
      {
        element_index: 0,
        role: "push button",
        name: "North",
        state_flags: ["enabled", "showing"],
        semantic_actions: ["activate"],
        bounds: { x: 10, y: 10, width: 80, height: 30, space: "desktop_logical" },
      },
      {
        element_index: 1,
        role: "push button",
        name: "South",
        state_flags: ["enabled", "showing"],
        semantic_actions: ["activate"],
        bounds: { x: 100, y: 10, width: 80, height: 30, space: "desktop_logical" },
      },
      {
        element_index: 2,
        role: overlayRole,
        name: "Overlay",
        state_flags: ["enabled", "showing"],
        semantic_actions: [],
        bounds: { x: 20, y: 20, width: 200, height: 120, space: "desktop_logical" },
      },
    ];

    const desktop = skyDesktop(native);
    try {
      const call = { isCurrent: () => true };
      const obs = await desktop.invoke("desktop_observe", { app: "Konsole" }, call);
      expect(obs.kind).toBe("observation");
      if (obs.kind !== "observation") return;
      service.requests.length = 0;

      const denied = await desktop.invoke(
        "desktop_press_plan",
        {
          observation: obs.observation.id,
          steps: [
            { element: 0, expect: { title: "North" } },
            { element: 1, expect: { title: "South" } },
          ],
        },
        call,
      );
      expect(denied).toMatchObject({ kind: "refused", code: "PlanNotAllowed" });
      expect(service.requests).toHaveLength(0);
    } finally {
      desktop.dispose();
    }
  },
);

const loginField = (index: number, role: string, name: string) => ({
  element_index: index,
  role,
  name,
  state_flags: ["enabled", "showing"],
  semantic_actions: ["focus"],
  bounds: { x: 10, y: 10 + index * 40, width: 200, height: 30, space: "desktop_logical" },
});

/** A login page in the browser, and what the service did to it. */
async function onLoginPage(saved: SavedLogin[], values: Record<string, string>) {
  service.address = "https://library.example.com/login";
  service.elements = [
    loginField(0, "entry", "Card number"),
    loginField(1, "password text", "PIN"),
    loginField(2, "entry", "Code"),
  ];
  const fields: Record<number, string> = {};
  let focus = -1;
  service.onAction = ({ action, element_index, arguments: args }) => {
    if (action === "focus_element") focus = element_index;
    if (action === "type_text") fields[focus] = args.text;
    for (const element of service.elements)
      element.state_flags = [
        "enabled",
        "showing",
        ...(element.element_index === focus ? ["focused"] : []),
      ];
  };
  const reads: string[] = [];
  const desktop = skyDesktop(native, {
    settleAgainMs: 0,
    menus: false,
    logins: {
      list: async () => saved,
      async read({ id }, field) {
        reads.push(`${id} ${field}`);
        return values[field];
      },
    },
  });
  const call = { isCurrent: () => true };
  const look = async () => {
    const seen = await desktop.invoke("desktop_observe", { app: "brave-browser" }, call);
    if (seen.kind !== "observation") throw new Error(JSON.stringify(seen));
    return seen.observation.id;
  };
  const fill = (observation: string, element: number, field: string, login?: string) =>
    desktop.invoke("desktop_fill_login", { observation, element, field, login }, call);
  return { desktop, fields, reads, look, fill };
}
const library: SavedLogin = {
  id: "library-item",
  title: "Library",
  vault: "Home",
  websites: [{ url: "https://library.example.com" }],
};
const secrets = { username: "reader-7", password: "Invented-Pin-7731", one_time_code: "481516" };

it("logs in with the saved name, password and code, and shows no password", async () => {
  const { desktop, fields, look, fill } = await onLoginPage([library], secrets);
  try {
    let observation = await look();
    const results: unknown[] = [];
    for (const [element, field] of ["username", "password", "one_time_code"].entries()) {
      const result = await fill(observation, element, field);
      expect(result).toMatchObject({
        kind: "action",
        completed: true,
        login: { id: "library-item", title: "Library", vault: "Home" },
      });
      results.push(result);
      if (result.kind === "action") observation = result.observation!.id;
    }
    expect(fields).toEqual({ 0: "reader-7", 1: "Invented-Pin-7731", 2: "481516" });
    expect(JSON.stringify(results)).not.toContain(secrets.password);
    expect(JSON.stringify(results)).not.toContain(secrets.one_time_code);
    // Each text goes to its own field, over whatever was in there.
    const sent = service.requests.flatMap(({ request }) =>
      request ? [[request.action, request.element_index, request.arguments.key]] : [],
    );
    expect(sent.slice(3, 6)).toEqual([
      ["focus_element", 1, undefined],
      ["press_key", 1, "Ctrl+A"],
      ["type_text", 1, undefined],
    ]);
  } finally {
    desktop.dispose();
  }
});

it("reads and sends nothing for a page that the login does not belong to", async () => {
  const { desktop, fields, reads, look, fill } = await onLoginPage([library], secrets);
  try {
    const observation = await look();
    for (const address of ["https://library-example.test/login", undefined]) {
      service.address = address;
      const result = await fill(observation, 1, "password");
      expect(result).toMatchObject({
        kind: "refused",
        code: address ? "NoSavedLogin" : "PageAddressUnknown",
      });
    }
    expect(reads).toEqual([]);
    expect(fields).toEqual({});
    // The page she looked at is still good for the next step.
    service.address = "https://library.example.com/login";
    expect(await fill(observation, 1, "password")).toMatchObject({ completed: true });
  } finally {
    desktop.dispose();
  }
});

it("sends no password once the page or the field is another one", async () => {
  const { desktop, fields, look, fill } = await onLoginPage([library], secrets);
  try {
    const change = service.onAction;
    service.onAction = (request) => {
      change(request);
      service.address = "https://elsewhere.test/login";
    };
    expect(await fill(await look(), 1, "password")).toMatchObject({ code: "SnapshotStale" });

    service.address = "https://library.example.com/login";
    service.onAction = (request) => change({ ...request, element_index: 2 });
    expect(await fill(await look(), 1, "password")).toMatchObject({ code: "SnapshotStale" });
    expect(await fill(await look(), 0, "password")).toMatchObject({ code: "NotAPasswordField" });
    expect(fields).toEqual({});
  } finally {
    desktop.dispose();
  }
});

it("offers saved logins only where there are any", () => {
  const logins = { list: async () => [], read: async () => undefined };
  for (const options of [{}, { logins }]) {
    const desktop = skyDesktop(native, options);
    desktop.dispose();
    expect(desktop.tools.some(({ name }) => name === "desktop_fill_login")).toBe(
      "logins" in options,
    );
  }
});
