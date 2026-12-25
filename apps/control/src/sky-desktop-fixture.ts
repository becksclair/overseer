/**
 * The sky-cua service as the desktop driver sees it, over synthetic windows, and the driver on it.
 * Shared by the `sky-desktop*.test.ts` files, which are split so that they can run side by side.
 */

import { afterEach, beforeEach } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { skyCuaCopySteps, type SkyCuaCopySteps } from "./sky-cua-client.ts";
import { type SkyNative, skyNative } from "./sky-desktop-native.ts";
import {
  skyDesktop,
  type SkyDesktop,
  type SkyDesktopElement,
  type SkyDesktopResult,
} from "./sky-desktop.ts";

export const pixel = new Bun.Image(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
);
/** Two distinct synthetic screens of one size. */
export const screens = [
  Buffer.from(await pixel.resize(200, 100).webp({ quality: 80 }).bytes()),
  Buffer.from(await pixel.resize(200, 100).webp({ quality: 10 }).bytes()),
] as const;

export type Json = Record<string, any>;
export type Answer = Json | "hang_up" | undefined;
export type Action = { kind: string; [key: string]: any };

export const stale = {
  type: "error",
  code: "SnapshotStale",
  message: "obtain a current macOS AppShot for this session and exact window",
};
export const completed = {
  success: true,
  message: "Private message",
  code: "Completed",
  diagnostics: [],
};

export const element = (index: number, role: string, name: string, extra: Json = {}) => ({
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
export const verifiedReceipt = (revision: number) => ({
  outcome: "verified",
  possible_write: true,
  revision,
  reads: 1,
  fallback_reads: 0,
});

export let root: string;
export let copies: string;
export let displays: string;
export let service: Awaited<ReturnType<typeof startService>>;
/** The one text field in the default window. */
export const editor = () => service.elements[1]!;
/** What the service would read back for this range. */
export const selectRange = (offset: number, length: number) =>
  Object.assign(editor().text, {
    caret_offset: offset + length,
    selections: length ? [{ start_offset: offset, end_offset: offset + length }] : [],
  });
export let desktop: SkyDesktop;
let previousTmpdir: string | undefined;

/** Starts a synthetic service and a driver on it around every test of the calling file. */
export function useSkyDesktop() {
  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "overseer-sky-desktop-")));
    previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = root;
    copies = join(root, `sky-cua-uid-${process.geteuid?.()}`, "appshots");
    mkdirSync(copies, { recursive: true, mode: 0o700 });
    displays = join(copies, "../captures");
    mkdirSync(displays, { mode: 0o700 });
    service = await startService(join(root, "service.sock"));
    desktop = driver(nativeDriver());
  });

  afterEach(() => {
    desktop.dispose();
    service.stop();
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    rmSync(root, { recursive: true, force: true });
  });
}

/** PNGs of the synthetic screens, which are the same few pictures in every test. */
const pictures = new Map<string, ReturnType<SkyCuaCopySteps["toPng"]>>();
/**
 * `sky-cua-client.test.ts` covers the real cleanup process and picture conversion. Here a cleanup
 * starts no process, and each distinct picture is converted once.
 */
const copySteps: SkyCuaCopySteps = {
  startCleanup: async () => ({ dismiss() {}, handOver() {} }),
  async toPng(encoded, expected, tooLarge) {
    const digest = createHash("sha256").update(encoded).digest("hex");
    const key = JSON.stringify([digest, expected.mime_type, expected.dimensions, tooLarge]);
    let picture = pictures.get(key);
    if (!picture) pictures.set(key, (picture = skyCuaCopySteps.toPng(encoded, expected, tooLarge)));
    const { png, ...size } = await picture;
    // The driver wipes the pixels it is given.
    return { ...size, png: Buffer.from(png) };
  },
};

export const nativeDriver = (
  socketPath = service.socketPath,
  wake: Parameters<typeof skyNative>[1] = async () => undefined,
) => skyNative(socketPath, wake, copySteps);
/** The driver without its pause before a second look: the synthetic windows draw at once. */
export const driver = (native: SkyNative) => skyDesktop(native, { settleAgainMs: 0 });

export function replaceDesktop(next: SkyDesktop) {
  desktop = next;
}
/** Makes the service put its display pictures somewhere else. */
export function publishDisplaysIn(folder: string) {
  displays = folder;
}
export async function restartService(socketPath: string) {
  service.stop();
  service = await startService(socketPath);
}

/** The parts of the sky-cua service that the driver relies on, over synthetic windows. */
export async function startService(socketPath: string) {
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
    /** The menu bar as the service lists it. Commands are pressed by their position. */
    menus: {
      menu_id: "menu-1",
      focused: true,
      complete: true,
      commands: [] as Json[],
    },
    menu: (_request: Json): Answer => undefined,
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
      case "mac_menu":
        if (request.snapshot_id !== fake.newest) return stale;
        return (
          fake.menu(request) ?? {
            type: "mac_menu",
            session_id: request.context.session_id,
            turn_id: request.context.turn_id,
            snapshot_id: request.snapshot_id,
            menu: fake.menus,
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

export const invoke = (name: string, args: object, signal?: AbortSignal, isCurrent = () => true) =>
  desktop.invoke(name, args, { ...(signal && { signal }), isCurrent });

export async function timed(work: () => Promise<SkyDesktopResult>) {
  const from = performance.now();
  const { kind } = await work();
  return { kind, ms: performance.now() - from };
}

export async function observe(args: object = {}) {
  const result = await invoke("desktop_observe", args);
  if (result.kind !== "observation") throw new Error(JSON.stringify(result));
  return result.observation;
}

export function expectAction(result: SkyDesktopResult) {
  if (result.kind !== "action") throw new Error(JSON.stringify(result));
  return result;
}

export const box = (y: number, x = 10, width = 100, height = 10) => ({
  bounds: { x, y, width, height, space: "stream_pixels" },
});

/** Two unlabelled rows whose neighbours look alike. */
export const twinRows = (first: number, y: number) => [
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

export const boxAt = (x: number, y: number, width: number, height: number) => ({
  bounds: { x, y, width, height, space: "stream_pixels" },
});

export const offscreen = { bounds: { x: 0, y: 500, width: 9, height: 9, space: "stream_pixels" } };

export const entry = (index: number, extra: Json = {}) =>
  element(index, "list_item", `Entry ${index} ${"x".repeat(24)}`, {
    semantic_actions: ["focus", "activate", "select"],
    bounds: { x: 1, y: index % 90, width: 90, height: 9, space: "stream_pixels" },
    ...extra,
  });
export const byId = (elements: SkyDesktopElement[], id: number) =>
  elements.find((item) => item.id === id);
export const flags = (...states: string[]) => ({ state_flags: ["ax", "enabled", ...states] });
export const textSize = (elements: object[]) => JSON.stringify(elements).length;
export const tinyCell = (index: number) => element(index, "cell", "a", { bounds: null });

export async function attempt(name: string, args: object) {
  const { id } = await observe();
  return expectAction(await invoke(name, { observation: id, ...args }));
}

/** Also collects what the host alone is told about a refusal. */
export const withCause = async (name: string, args: object, signal?: AbortSignal) => {
  const causes: string[] = [];
  const result = await desktop.invoke(name, args, {
    ...(signal && { signal }),
    isCurrent: () => true,
    onCause: (cause) => void causes.push(cause),
  });
  return { causes, result };
};

export const click = (observation: string) => invoke("desktop_click", { observation, x: 1, y: 1 });

export async function inspect(args: object, input?: Parameters<SkyDesktop["invoke"]>[2]["input"]) {
  const result = await desktop.invoke("desktop_inspect_elements", args, {
    isCurrent: () => true,
    input,
  });
  if (result.kind !== "elements") throw new Error(JSON.stringify(result));
  return result;
}

/** Follows the cursors to the end, as a model would. */
export async function inspectAll(observation: string, find?: string) {
  const pages = [await inspect({ observation, find })];
  for (let { next } = pages[0]!; next; { next } = pages.at(-1)!) {
    pages.push(await inspect({ observation, cursor: next }));
    if (pages.length > 500) throw new Error("The pages never end");
  }
  return pages;
}

export const manyWindows = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    window_id: String(100 + i),
    pid: 43,
    app_id: "com.example.Paint",
    wm_class: "Paint",
    title: `Canvas ${i}`,
    focused: false,
    hidden: false,
  }));

export async function until(condition: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out");
}

export const owner = {
  sessionId: "session",
  connectionEpoch: 1,
  ownerId: "owner",
  threadGeneration: 1,
  contextEpoch: 1,
};

export const webp = Buffer.from(await pixel.resize(2, 2).webp().bytes());
