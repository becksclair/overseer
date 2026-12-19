import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { stableDesktopWindowId } from "@overseer/protocol";
import {
  captureDesktopRegionSnapshot,
  captureDesktopWindowSnapshot,
  listEligibleDesktopWindows,
  readDesktopSelectedText,
} from "./desktop-snapshot.ts";
import {
  captureLinuxRegionSnapshot,
  captureLinuxWindowSnapshot,
  defaultCropPng,
  evaluateLinuxBrowserUrl,
  isPrimarySelectionGpuTerminal,
  LINUX_BROWSER_URL_CAPABILITY,
  LINUX_WINDOW_STATE_CAPABILITY,
  listEligibleLinuxWindows,
  mapLogicalRectToPhysicalCrop,
  parseLinuxDeniedDomains,
  parsePngDimensions,
  readLinuxSelectedText,
  type LinuxDisplayLayout,
} from "./linux-snapshot.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGkAAAAASUVORK5CYII=",
  "base64",
);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])), 0);
  return Buffer.concat([header, data, crcBuf]);
}

function createTestPng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  const idat = deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

type ExecOptions = { timeoutMs: number; maxBuffer?: number };
type ExecCall = { command: string; args: string[]; options: ExecOptions };
type StubRequest = Record<string, unknown>;

interface SkyCuaStub {
  socketPath: string;
  requests: StubRequest[];
  close(): Promise<void>;
}

const tempDirs: string[] = [];
const stubs: SkyCuaStub[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  await chmod(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

async function startSkyCuaStub(
  dir: string,
  handler: (request: StubRequest) => unknown,
): Promise<SkyCuaStub> {
  const socketPath = path.join(dir, "service.sock");
  const requests: StubRequest[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      let request: StubRequest;
      try {
        request = JSON.parse(buffer.slice(0, newline)) as StubRequest;
      } catch {
        socket.destroy();
        return;
      }
      requests.push(request);
      Promise.resolve()
        .then(() => handler(request))
        .then((response) => {
          if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
        })
        .catch(() => socket.destroy());
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  await chmod(socketPath, 0o600);

  const stub: SkyCuaStub = {
    socketPath,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
  stubs.push(stub);
  return stub;
}

afterEach(async () => {
  while (stubs.length) await stubs.pop()!.close();
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

function linuxWindow(overrides: {
  window_id: string;
  pid: number;
  app_id: string;
  wm_class?: string;
  title?: string;
  focused?: boolean;
  hidden?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}) {
  return {
    wm_class: "",
    title: "Window",
    focused: false,
    hidden: false,
    bounds: { x: 0, y: 0, width: 500, height: 400 },
    ...overrides,
  };
}

function focusedResponse(window: Record<string, unknown>) {
  return { type: "focused_window", window };
}

describe("listEligibleLinuxWindows", () => {
  test("lists eligible windows from sky-cua socket with Wayland IDs, normalized app IDs, and policy filtering", async () => {
    const dir = await makeTempDir("overseer-sky-list-");
    const nativeId = "kwin:{11111111-2222-3333-4444-555555555555}";
    const waylandId = stableDesktopWindowId(nativeId);
    expect(waylandId).toBeDefined();
    const stub = await startSkyCuaStub(dir, () => ({
      type: "list_windows",
      windows: [
        linuxWindow({
          window_id: nativeId,
          pid: 200,
          app_id: "org.kde.konsole.desktop",
          wm_class: "konsole",
          title: "Terminal",
        }),
        linuxWindow({
          window_id: "0x100",
          pid: 201,
          app_id: "com.heliasar.overseer",
          wm_class: "overseer",
          title: "Overseer",
        }),
        linuxWindow({
          window_id: "0x101",
          pid: 999,
          app_id: "dev.zed.Zed",
          wm_class: "Zed",
          title: "Own PID",
        }),
        linuxWindow({
          window_id: "0x102",
          pid: 202,
          app_id: "org.keepassxc.keepassxc.desktop",
          wm_class: "keepassxc",
          title: "Vault",
        }),
        linuxWindow({
          window_id: "0x103",
          pid: 203,
          app_id: "signal-desktop.desktop",
          wm_class: "Signal",
          title: "Chat",
        }),
        linuxWindow({
          window_id: "0x104",
          pid: 204,
          app_id: "org.kde.plasmashell",
          wm_class: "plasmashell",
          title: "Desktop",
        }),
        linuxWindow({
          window_id: "0x105",
          pid: 205,
          app_id: "org.kde.kate.desktop",
          wm_class: "kate",
          title: "Payroll 2026",
        }),
        linuxWindow({
          window_id: "0x106",
          pid: 206,
          app_id: "org.kde.kate.desktop",
          wm_class: "kate",
          title: "",
        }),
        linuxWindow({
          window_id: "0x107",
          pid: 207,
          app_id: "brave-browser",
          wm_class: "Brave-browser",
          title: "Docs",
        }),
        linuxWindow({
          window_id: "0x108",
          pid: 208,
          app_id: "org.kde.gwenview.desktop",
          wm_class: "gwenview",
          title: "Image",
        }),
      ],
    }));

    const result = await listEligibleLinuxWindows({
      excludePid: 999,
      policy: { deniedTitles: ["payroll"], deniedDomains: ["bank.example.com"] },
      runtime: { resolveSocket: () => stub.socketPath },
    });

    expect(stub.requests).toEqual([{ type: "list_windows" }, { type: "health" }]);
    expect(result).toEqual({
      status: "ok",
      windows: [
        {
          pid: 200,
          id: waylandId!,
          bundleId: "org.kde.konsole",
          ownerName: "konsole",
          title: "Terminal",
        },
        {
          pid: 208,
          id: 0x108,
          bundleId: "org.kde.gwenview",
          ownerName: "gwenview",
          title: "Image",
        },
      ],
    });
    const resultWindows = result.status === "ok" ? result.windows : [];
    expect(resultWindows[0]?.id).toBeGreaterThanOrEqual(1);
    expect(resultWindows[0]?.id).toBeLessThanOrEqual(0xffffffff);
  });

  test("returns unavailable when sky-cua socket is missing", async () => {
    const result = await listEligibleLinuxWindows({
      runtime: { resolveSocket: () => undefined },
    });
    expect(result).toMatchObject({ status: "unavailable", reason: "sky_cua_unavailable" });
  });
});

describe("captureLinuxWindowSnapshot", () => {
  test("captures via sky-cua appshot_capture using a private copy artifact and real WebP", async () => {
    expect(parsePngDimensions(TINY_PNG)).toEqual({ width: 1, height: 1 });
    const tinyWebp = Buffer.from(await new Bun.Image(TINY_PNG).webp().bytes());
    const sockDir = await makeTempDir("overseer-sky-cap-");
    const copyDir = path.join(sockDir, "appshots");
    await mkdir(copyDir, { mode: 0o700 });
    await chmod(copyDir, 0o700);
    const nativeId = "kwin:{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}";
    const sha = createHash("sha256").update(tinyWebp).digest("hex");
    let copyPath = "";

    const stub = await startSkyCuaStub(sockDir, async (request) => {
      if (request.type === "list_windows") {
        return {
          type: "list_windows",
          windows: [
            linuxWindow({
              window_id: nativeId,
              pid: 300,
              app_id: "org.kde.kate.desktop",
              wm_class: "kate",
              title: "notes.txt",
              focused: true,
              bounds: { x: 10, y: 20, width: 800, height: 600 },
            }),
          ],
        };
      }
      if (request.type === "appshot_capture") {
        copyPath = path.join(copyDir, `${String(request.request_id)}-copy.webp`);
        await writeFile(copyPath, tinyWebp, { mode: 0o600 });
        await chmod(copyPath, 0o600);
        return {
          type: "appshot_capture",
          result: {
            request_id: request.request_id,
            application: { pid: 300, window_id: nativeId, app_id: "org.kde.kate.desktop" },
            image: {
              path: copyPath,
              mime_type: "image/webp",
              dimensions: { width: 1, height: 1 },
            },
            appshot: { image: { sha256: sha } },
            ax_text: "Hello AX",
          },
        };
      }
      return { type: "unexpected" };
    });

    const result = await captureLinuxWindowSnapshot({
      excludePid: 999,
      allowMessaging: true,
      runtime: {
        resolveSocket: () => stub.socketPath,
        now: () => "2026-12-19T00:00:00.000Z",
      },
    });

    expect(stub.requests.map((request) => request.type)).toEqual([
      "list_windows",
      "appshot_capture",
      "list_windows",
    ]);
    expect(String(stub.requests[1]?.request_id)).toMatch(
      /^overseer-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
    );
    expect(stub.requests[1]).toMatchObject({
      type: "appshot_capture",
      target: { window_id: nativeId, pid: 300 },
      flags: { include_ax_text: true },
    });
    expect(result).toMatchObject({
      status: "captured",
      imageWidth: 1,
      imageHeight: 1,
      axText: "Hello AX",
      axTruncated: false,
      capturedAt: "2026-12-19T00:00:00.000Z",
      window: {
        id: stableDesktopWindowId(nativeId),
        title: "notes.txt",
        bundleId: "org.kde.kate",
        ownerName: "kate",
        pid: 300,
        bounds: { x: 10, y: 20, width: 800, height: 600 },
      },
    });
    if (result.status === "captured") {
      expect(parsePngDimensions(result.png)).toEqual({ width: 1, height: 1 });
      expect(result.png.subarray(0, 8).equals(TINY_PNG.subarray(0, 8))).toBe(true);
    }
    expect(copyPath).not.toBe("");
    expect(existsSync(copyPath)).toBe(false);
  });

  test("preserves captured PNG bytes without zeroing when appshot_capture returns PNG", async () => {
    const sockDir = await makeTempDir("overseer-sky-cap-png-");
    const copyDir = path.join(sockDir, "appshots");
    await mkdir(copyDir, { mode: 0o700 });
    await chmod(copyDir, 0o700);
    const nativeId = "kwin:{bbbbbbbb-cccc-dddd-eeee-ffffffffffff}";
    const sha = createHash("sha256").update(TINY_PNG).digest("hex");

    const stub = await startSkyCuaStub(sockDir, async (request) => {
      if (request.type === "list_windows") {
        return {
          type: "list_windows",
          windows: [
            linuxWindow({
              window_id: nativeId,
              pid: 301,
              app_id: "org.kde.kate.desktop",
              wm_class: "kate",
              title: "png.txt",
              focused: true,
            }),
          ],
        };
      }
      const copyPath = path.join(copyDir, `${String(request.request_id)}-copy.png`);
      await writeFile(copyPath, TINY_PNG, { mode: 0o600 });
      await chmod(copyPath, 0o600);
      return {
        type: "appshot_capture",
        result: {
          request_id: request.request_id,
          application: { pid: 301, window_id: nativeId, app_id: "org.kde.kate.desktop" },
          image: { path: copyPath, mime_type: "image/png", dimensions: { width: 1, height: 1 } },
          appshot: { image: { sha256: sha } },
        },
      };
    });

    const result = await captureLinuxWindowSnapshot({
      excludePid: 999,
      allowMessaging: false,
      runtime: { resolveSocket: () => stub.socketPath },
    });

    expect(result.status).toBe("captured");
    if (result.status === "captured") {
      expect(result.png.equals(TINY_PNG)).toBe(true);
    }
  });

  test("rejects mismatched response identity, outside-folder paths, and post-capture title changes", async () => {
    const sockDir = await makeTempDir("overseer-sky-cap-toctou-");
    const copyDir = path.join(sockDir, "appshots");
    await mkdir(copyDir, { mode: 0o700 });
    await chmod(copyDir, 0o700);
    const outsideDir = await makeTempDir("overseer-sky-outside-");
    const nativeId = "kwin:{cccccccc-dddd-eeee-ffff-111111111111}";
    const sha = createHash("sha256").update(TINY_PNG).digest("hex");

    // 1. Mismatched application pid
    let mode: "wrong-pid" | "outside-path" | "title-changed" = "wrong-pid";
    let listCalls = 0;
    const stub = await startSkyCuaStub(sockDir, async (request) => {
      if (request.type === "list_windows") {
        listCalls += 1;
        return {
          type: "list_windows",
          windows: [
            linuxWindow({
              window_id: nativeId,
              pid: 302,
              app_id: "org.kde.kate.desktop",
              wm_class: "kate",
              title: mode === "title-changed" && listCalls > 1 ? "Secret Vault" : "notes.txt",
              focused: true,
            }),
          ],
        };
      }
      const targetDir = mode === "outside-path" ? outsideDir : copyDir;
      const copyPath = path.join(targetDir, `${String(request.request_id)}-copy.png`);
      await writeFile(copyPath, TINY_PNG, { mode: 0o600 });
      await chmod(copyPath, 0o600);
      return {
        type: "appshot_capture",
        result: {
          request_id: request.request_id,
          application: {
            pid: mode === "wrong-pid" ? 9999 : 302,
            window_id: nativeId,
            app_id: "org.kde.kate.desktop",
          },
          image: { path: copyPath, mime_type: "image/png", dimensions: { width: 1, height: 1 } },
          appshot: { image: { sha256: sha } },
        },
      };
    });

    for (const [nextMode, expectedReason] of [
      ["wrong-pid", "capture_failed"],
      ["outside-path", "capture_failed"],
      ["title-changed", "window_changed"],
    ] as const) {
      mode = nextMode;
      listCalls = 0;
      const result = await captureLinuxWindowSnapshot({
        excludePid: 999,
        allowMessaging: true,
        runtime: { resolveSocket: () => stub.socketPath },
      });
      expect(result).toMatchObject({ status: "unavailable", reason: expectedReason });
    }
  });

  test("fails closed with window_unverified whenever sky-cua is unavailable", async () => {
    let execCalls = 0;
    const result = await captureLinuxWindowSnapshot({
      excludePid: 999,
      allowMessaging: true,
      runtime: {
        resolveSocket: () => "/tmp/overseer-test-sky-cua.sock",
        exchange: async () => {
          throw new Error("sky-cua unavailable");
        },
        execCommand: async () => {
          execCalls += 1;
          return { stdout: "", stderr: "" };
        },
      },
    });

    expect(result).toMatchObject({ status: "unavailable", reason: "window_unverified" });
    expect(execCalls).toBe(0);
  });

  test("refuses fail-closed when a strict denylist is active and sky-cua is unavailable", async () => {
    for (const policy of [
      { deniedBundles: ["com.acme.Vault"] },
      { deniedTitles: ["secret"] },
      { deniedDomains: ["bank.example.com"] },
    ]) {
      let execCalls = 0;
      const result = await captureLinuxWindowSnapshot({
        excludePid: 999,
        allowMessaging: true,
        policy,
        runtime: {
          resolveSocket: () => undefined,
          execCommand: async () => {
            execCalls += 1;
            return { stdout: "", stderr: "" };
          },
        },
      });
      expect(result).toMatchObject({ status: "unavailable", reason: "window_unverified" });
      expect(execCalls).toBe(0);
    }
  });
});

describe("captureLinuxRegionSnapshot", () => {
  test("captures a programmatic rect when all overlapping windows are eligible", async () => {
    const dir = await makeTempDir("overseer-sky-region-");
    const stub = await startSkyCuaStub(dir, () => ({
      type: "list_windows",
      windows: [
        linuxWindow({
          window_id: "0x200",
          pid: 100,
          app_id: "org.keepassxc.keepassxc.desktop",
          wm_class: "keepassxc",
          title: "Vault",
          bounds: { x: 1000, y: 1000, width: 200, height: 200 },
        }),
        linuxWindow({
          window_id: "0x201",
          pid: 200,
          app_id: "org.kde.kate.desktop",
          wm_class: "kate",
          title: "notes.txt",
          bounds: { x: 0, y: 0, width: 800, height: 600 },
        }),
      ],
    }));
    const execCalls: ExecCall[] = [];
    const rect = { x: 10, y: 20, width: 100, height: 80 };

    const result = await captureLinuxRegionSnapshot({
      excludePid: 999,
      rect,
      allowMessaging: false,
      runtime: {
        resolveSocket: () => stub.socketPath,
        execCommand: async (command, args, options) => {
          execCalls.push({ command, args, options });
          if (command !== "grim") throw new Error(`unexpected command ${command}`);
          const outputPath = args[2];
          if (!outputPath) throw new Error("missing output path");
          await writeFile(outputPath, TINY_PNG, { mode: 0o600 });
          return { stdout: "", stderr: "" };
        },
        now: () => "2026-12-19T02:00:00.000Z",
      },
    });

    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]?.command).toBe("grim");
    expect(execCalls[0]?.args[0]).toBe("-g");
    expect(execCalls[0]?.args[1]).toBe("10,20 100x80");
    expect(execCalls[0]?.args[2]).toContain("region.png");
    expect(result).toMatchObject({
      status: "captured",
      imageWidth: 1,
      imageHeight: 1,
      capturedAt: "2026-12-19T02:00:00.000Z",
      window: {
        id: 1,
        title: "Selected region",
        ownerName: "Screen Region",
        pid: 0,
        bounds: rect,
      },
    });
  });

  test("refuses a programmatic rect overlapping a denied window", async () => {
    const dir = await makeTempDir("overseer-sky-region-deny-");
    const stub = await startSkyCuaStub(dir, () => ({
      type: "list_windows",
      windows: [
        linuxWindow({
          window_id: "0x202",
          pid: 100,
          app_id: "org.keepassxc.keepassxc.desktop",
          wm_class: "keepassxc",
          title: "Vault",
          bounds: { x: 50, y: 50, width: 200, height: 200 },
        }),
      ],
    }));
    let execCalls = 0;

    const result = await captureLinuxRegionSnapshot({
      excludePid: 999,
      rect: { x: 10, y: 20, width: 100, height: 80 },
      allowMessaging: true,
      runtime: {
        resolveSocket: () => stub.socketPath,
        execCommand: async () => {
          execCalls += 1;
          return { stdout: "", stderr: "" };
        },
      },
    });

    expect(result).toMatchObject({ status: "unavailable", reason: "denied_app" });
    expect(execCalls).toBe(0);
  });

  test("reports interactive selection cancellation", async () => {
    const execCalls: ExecCall[] = [];
    const result = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: true,
      runtime: {
        env: { XDG_CURRENT_DESKTOP: "sway" },
        execCommand: async (command, args, options) => {
          execCalls.push({ command, args, options });
          if (command === "slurp") return { stdout: "\n", stderr: "" };
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      },
    });

    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]?.command).toBe("slurp");
    expect(execCalls[0]?.args).toEqual([]);
    expect(result).toMatchObject({
      status: "unavailable",
      reason: "cancelled",
      message: "Region capture was cancelled.",
    });
  });

  test("fails closed on KDE interactive region capture when denied window is open or sky-cua is unavailable", async () => {
    let execCalls = 0;
    const noSkyCua = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: true,
      runtime: {
        env: { XDG_CURRENT_DESKTOP: "KDE" },
        resolveSocket: () => undefined,
        execCommand: async () => {
          execCalls += 1;
          return { stdout: "", stderr: "" };
        },
      },
    });
    expect(noSkyCua).toMatchObject({ status: "unavailable", reason: "window_unverified" });
    expect(execCalls).toBe(0);

    const dir = await makeTempDir("overseer-sky-kde-region-");
    let phase: "pre-denied" | "post-denied" = "pre-denied";
    let listCalls = 0;
    const stub = await startSkyCuaStub(dir, () => {
      listCalls += 1;
      const showVault = phase === "pre-denied" || listCalls > 1;
      return {
        type: "list_windows",
        windows: [
          linuxWindow({
            window_id: "0x210",
            pid: 210,
            app_id: "org.kde.kate.desktop",
            wm_class: "kate",
            title: "notes.txt",
          }),
          ...(showVault
            ? [
                linuxWindow({
                  window_id: "0x211",
                  pid: 211,
                  app_id: "1password",
                  wm_class: "1Password",
                  title: "Vault",
                }),
              ]
            : []),
        ],
      };
    });

    const preDenied = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: true,
      runtime: {
        env: { XDG_CURRENT_DESKTOP: "KDE" },
        resolveSocket: () => stub.socketPath,
        execCommand: async () => {
          execCalls += 1;
          return { stdout: "", stderr: "" };
        },
      },
    });
    expect(preDenied).toMatchObject({ status: "unavailable", reason: "denied_app" });
    expect(execCalls).toBe(0);

    phase = "post-denied";
    listCalls = 0;
    const postDenied = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: true,
      runtime: {
        env: { XDG_CURRENT_DESKTOP: "KDE" },
        resolveSocket: () => stub.socketPath,
        execCommand: async (_cmd, args) => {
          execCalls += 1;
          await writeFile(args[args.length - 1]!, TINY_PNG, { mode: 0o600 });
          return { stdout: "", stderr: "" };
        },
      },
    });
    expect(postDenied).toMatchObject({ status: "unavailable", reason: "denied_app" });
    expect(execCalls).toBe(1);
  });

  test("fails closed on programmatic region capture for missing sky-cua, unverified windows, and empty titles under deniedTitles", async () => {
    const noSky = await captureLinuxRegionSnapshot({
      excludePid: 999,
      rect: { x: 0, y: 0, width: 100, height: 100 },
      allowMessaging: false,
      runtime: { resolveSocket: () => undefined },
    });
    expect(noSky).toMatchObject({ status: "unavailable", reason: "window_unverified" });

    const dir = await makeTempDir("overseer-sky-region-strict-");
    let windows: unknown[] = [];
    const stub = await startSkyCuaStub(dir, () => ({ type: "list_windows", windows }));

    windows = [
      {
        window_id: "0x220",
        pid: null,
        app_id: null,
        wm_class: null,
        hidden: false,
        bounds: { x: 0, y: 0, width: 200, height: 200 },
      },
    ];
    const unverified = await captureLinuxRegionSnapshot({
      excludePid: 999,
      rect: { x: 10, y: 10, width: 50, height: 50 },
      allowMessaging: true,
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(unverified).toMatchObject({ status: "unavailable", reason: "window_unverified" });

    windows = [
      linuxWindow({
        window_id: "0x221",
        pid: 221,
        app_id: "org.kde.kate.desktop",
        wm_class: "kate",
        title: "",
        bounds: { x: 0, y: 0, width: 200, height: 200 },
      }),
    ];
    const untitled = await captureLinuxRegionSnapshot({
      excludePid: 999,
      rect: { x: 10, y: 10, width: 50, height: 50 },
      allowMessaging: true,
      policy: { deniedTitles: ["payroll"] },
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(untitled).toMatchObject({ status: "unavailable", reason: "unverified_window_title" });

    // Boundless or zero-size denied windows must still fail closed on region capture.
    for (const badBounds of [undefined, { x: 0, y: 0, width: 0, height: 0 }]) {
      windows = [
        {
          window_id: "0x222",
          pid: 222,
          app_id: "com.bitwarden.desktop",
          wm_class: "Bitwarden",
          title: "Bitwarden",
          focused: false,
          hidden: false,
          ...(badBounds ? { bounds: badBounds } : {}),
        },
      ];
      const boundlessDenied = await captureLinuxRegionSnapshot({
        excludePid: 999,
        rect: { x: 10, y: 10, width: 50, height: 50 },
        allowMessaging: true,
        runtime: { resolveSocket: () => stub.socketPath },
      });
      expect(boundlessDenied).toMatchObject({ status: "unavailable", reason: "denied_app" });
    }
  });

  test("overlay region capture succeeds when 1Password is open on another monitor outside the selected rect", async () => {
    const dir = await makeTempDir("overseer-sky-overlay-ok-");
    const stub = await startSkyCuaStub(dir, () => ({
      type: "list_windows",
      windows: [
        linuxWindow({
          window_id: "0x700",
          pid: 700,
          app_id: "org.kde.kate.desktop",
          wm_class: "kate",
          title: "notes.txt",
          bounds: { x: 0, y: 0, width: 1200, height: 800 },
        }),
        linuxWindow({
          window_id: "0x701",
          pid: 701,
          app_id: "1password",
          wm_class: "1Password",
          title: "Vault",
          bounds: { x: 1920, y: 0, width: 900, height: 700 },
        }),
      ],
    }));

    const selectedRect = { x: 50, y: 60, width: 400, height: 300 };
    const displays: LinuxDisplayLayout = [
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
      { bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
    ];
    const fullDesktopPng = createTestPng(3840, 1080);
    const execCalls: ExecCall[] = [];
    const croppedPng = Buffer.from(TINY_PNG);
    let fullBufferSeen: Buffer | undefined;

    const result = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: false,
      runtime: {
        env: { XDG_CURRENT_DESKTOP: "KDE" },
        resolveSocket: () => stub.socketPath,
        selectRegionRect: async () => selectedRect,
        getDisplayLayout: async () => displays,
        execCommand: async (command, args, options) => {
          execCalls.push({ command, args, options });
          if (command === "grim") {
            throw Object.assign(new Error("grim unsupported on KDE"), { code: "ENOENT" });
          }
          if (command === "spectacle") {
            const outputPath = args[args.length - 1]!;
            await writeFile(outputPath, fullDesktopPng, { mode: 0o600 });
            return { stdout: "", stderr: "" };
          }
          throw new Error(`unexpected command ${command}`);
        },
        cropPng: async (full, rect) => {
          expect(rect).toEqual(selectedRect);
          fullBufferSeen = full;
          return croppedPng;
        },
        now: () => "2026-12-19T03:00:00.000Z",
      },
    });

    expect(execCalls.map((c) => c.command)).toEqual(["grim", "spectacle"]);
    expect(execCalls[1]?.args.slice(0, 4)).toEqual(["-b", "-n", "-f", "-o"]);
    expect(fullBufferSeen?.every((byte) => byte === 0)).toBe(true);
    expect(result).toMatchObject({
      status: "captured",
      imageWidth: 1,
      imageHeight: 1,
      capturedAt: "2026-12-19T03:00:00.000Z",
      window: {
        id: 1,
        title: "Selected region",
        ownerName: "Screen Region",
        pid: 0,
        bounds: selectedRect,
      },
    });
  });

  test("overlay region capture fails closed when 1Password intersects rect pre-capture or moves in post-capture (TOCTOU)", async () => {
    const dir = await makeTempDir("overseer-sky-overlay-deny-");
    let listCalls = 0;
    let mode: "pre-overlap" | "post-overlap" = "pre-overlap";

    const stub = await startSkyCuaStub(dir, () => {
      listCalls += 1;
      const vaultOverlaps = mode === "pre-overlap" || listCalls > 1;
      return {
        type: "list_windows",
        windows: [
          linuxWindow({
            window_id: "0x710",
            pid: 710,
            app_id: "org.kde.kate.desktop",
            wm_class: "kate",
            title: "notes.txt",
            bounds: { x: 0, y: 0, width: 1200, height: 800 },
          }),
          linuxWindow({
            window_id: "0x711",
            pid: 711,
            app_id: "1password",
            wm_class: "1Password",
            title: "Vault",
            bounds: vaultOverlaps
              ? { x: 100, y: 100, width: 600, height: 500 }
              : { x: 2000, y: 0, width: 600, height: 500 },
          }),
        ],
      };
    });

    const selectedRect = { x: 50, y: 50, width: 300, height: 200 };
    let execCalls = 0;

    const preResult = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: true,
      runtime: {
        resolveSocket: () => stub.socketPath,
        selectRegionRect: async () => selectedRect,
        execCommand: async () => {
          execCalls += 1;
          return { stdout: "", stderr: "" };
        },
      },
    });
    expect(preResult).toMatchObject({ status: "unavailable", reason: "denied_app" });
    expect(execCalls).toBe(0);

    mode = "post-overlap";
    listCalls = 0;
    const croppedPng = Buffer.from(TINY_PNG);
    const fullDesktopPng = createTestPng(1920, 1080);
    const postResult = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: true,
      runtime: {
        resolveSocket: () => stub.socketPath,
        selectRegionRect: async () => selectedRect,
        getDisplayLayout: async () => [
          { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
        ],
        execCommand: async (command, args) => {
          execCalls += 1;
          if (command === "grim") {
            throw Object.assign(new Error("no grim"), { code: "ENOENT" });
          }
          await writeFile(args[args.length - 1]!, fullDesktopPng, { mode: 0o600 });
          return { stdout: "", stderr: "" };
        },
        cropPng: async () => croppedPng,
      },
    });
    expect(postResult).toMatchObject({ status: "unavailable", reason: "denied_app" });
    expect(execCalls).toBe(2);
    // TOCTOU denial must zero the captured PNG buffer in memory.
    expect(croppedPng.every((byte) => byte === 0)).toBe(true);
  });

  test("overlay region capture handles cancel (null) immediately and falls back only on unavailable (undefined)", async () => {
    const execCalls: ExecCall[] = [];
    const cancelled = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: true,
      runtime: {
        selectRegionRect: async () => null,
        execCommand: async (command, args, options) => {
          execCalls.push({ command, args, options });
          return { stdout: "", stderr: "" };
        },
      },
    });
    expect(cancelled).toMatchObject({ status: "unavailable", reason: "cancelled" });
    expect(execCalls).toHaveLength(0);

    // When overlay returns undefined and all external tools are missing (ENOENT), report helper_missing.
    const dir = await makeTempDir("overseer-sky-overlay-fallback-");
    const stub = await startSkyCuaStub(dir, () => ({
      type: "list_windows",
      windows: [
        linuxWindow({
          window_id: "0x720",
          pid: 720,
          app_id: "org.kde.kate.desktop",
          wm_class: "kate",
          title: "notes.txt",
        }),
      ],
    }));
    const missingTools = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: true,
      runtime: {
        env: { XDG_CURRENT_DESKTOP: "GNOME" },
        resolveSocket: () => stub.socketPath,
        selectRegionRect: async () => undefined,
        execCommand: async (command, args, options) => {
          execCalls.push({ command, args, options });
          throw Object.assign(new Error(`${command} ENOENT`), { code: "ENOENT" });
        },
      },
    });
    expect(execCalls.map((c) => c.command)).toEqual(["slurp", "spectacle", "gnome-screenshot"]);
    expect(missingTools).toMatchObject({ status: "unavailable", reason: "helper_missing" });
  });

  test("falls back safely when selectRegionRect throws", async () => {
    const dir = await makeTempDir("overseer-sky-overlay-throw-");
    const stub = await startSkyCuaStub(dir, () => ({
      type: "list_windows",
      windows: [
        linuxWindow({
          window_id: "0x725",
          pid: 725,
          app_id: "org.kde.kate.desktop",
          wm_class: "kate",
          title: "notes.txt",
        }),
      ],
    }));
    const execCalls: ExecCall[] = [];
    const result = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: true,
      runtime: {
        env: { XDG_CURRENT_DESKTOP: "sway" },
        resolveSocket: () => stub.socketPath,
        selectRegionRect: async () => {
          throw new Error("overlay crashed");
        },
        execCommand: async (command, args, options) => {
          execCalls.push({ command, args, options });
          if (command === "slurp") return { stdout: "10,20 100x80\n", stderr: "" };
          if (command === "grim") {
            await writeFile(args[2]!, TINY_PNG, { mode: 0o600 });
            return { stdout: "", stderr: "" };
          }
          throw Object.assign(new Error(`${command} ENOENT`), { code: "ENOENT" });
        },
      },
    });
    expect(execCalls.map((c) => c.command)).toEqual(["slurp", "grim"]);
    expect(result).toMatchObject({
      status: "captured",
      window: { bounds: { x: 10, y: 20, width: 100, height: 80 } },
    });
  });

  test("supports GNOME explicit-rect capture via gnome-screenshot -f, cleans partial files between tools, and reports helper_missing when all explicit tools are absent", async () => {
    const dir = await makeTempDir("overseer-sky-gnome-explicit-");
    const stub = await startSkyCuaStub(dir, () => ({
      type: "list_windows",
      windows: [
        linuxWindow({
          window_id: "0x730",
          pid: 730,
          app_id: "org.kde.kate.desktop",
          wm_class: "kate",
          title: "notes.txt",
          bounds: { x: -200, y: 0, width: 400, height: 200 },
        }),
      ],
    }));

    const displays: LinuxDisplayLayout = [
      { bounds: { x: -200, y: 0, width: 200, height: 100 }, scaleFactor: 2 },
      { bounds: { x: 0, y: 0, width: 200, height: 100 }, scaleFactor: 2 },
    ];
    const fullDesktopPng = createTestPng(800, 200);
    const rect = { x: -180, y: 10, width: 50, height: 40 };

    const execCalls: ExecCall[] = [];
    let partialSeenBySpectacle = true;
    let partialSeenByGnome = true;

    const gnomeRes = await captureLinuxRegionSnapshot({
      excludePid: 999,
      rect,
      allowMessaging: true,
      runtime: {
        env: { XDG_CURRENT_DESKTOP: "GNOME" },
        resolveSocket: () => stub.socketPath,
        getDisplayLayout: async () => displays,
        execCommand: async (command, args, options) => {
          execCalls.push({ command, args, options });
          const outPath = args[args.length - 1]!;
          if (command === "grim") {
            // Simulate grim writing a partial file before failing on non-wlroots compositor.
            await writeFile(outPath, Buffer.from("partial-grim"), { mode: 0o600 });
            throw new Error("compositor doesn't support wlr-screencopy");
          }
          if (command === "spectacle") {
            partialSeenBySpectacle = existsSync(outPath);
            // Simulate spectacle failing after leaving a partial file too.
            await writeFile(outPath, Buffer.from("partial-spectacle"), { mode: 0o600 });
            throw Object.assign(new Error("spectacle ENOENT"), { code: "ENOENT" });
          }
          if (command === "gnome-screenshot") {
            partialSeenByGnome = existsSync(outPath);
            await writeFile(outPath, fullDesktopPng, { mode: 0o600 });
            return { stdout: "", stderr: "" };
          }
          throw new Error(`unexpected command ${command}`);
        },
      },
    });

    expect(execCalls.map((c) => c.command)).toEqual(["grim", "spectacle", "gnome-screenshot"]);
    expect(execCalls[2]?.args[0]).toBe("-f");
    expect(partialSeenBySpectacle).toBe(false);
    expect(partialSeenByGnome).toBe(false);
    expect(gnomeRes).toMatchObject({
      status: "captured",
      imageWidth: 100,
      imageHeight: 80,
      window: { bounds: rect },
    });

    // When grim, spectacle, and gnome-screenshot all return ENOENT, return helper_missing cleanly.
    const missingCalls: string[] = [];
    const missingRes = await captureLinuxRegionSnapshot({
      excludePid: 999,
      rect,
      allowMessaging: true,
      runtime: {
        resolveSocket: () => stub.socketPath,
        execCommand: async (command) => {
          missingCalls.push(command);
          throw Object.assign(new Error(`${command} ENOENT`), { code: "ENOENT" });
        },
      },
    });
    expect(missingCalls).toEqual(["grim", "spectacle", "gnome-screenshot"]);
    expect(missingRes).toMatchObject({ status: "unavailable", reason: "helper_missing" });
  });

  test("fails closed and zeroes full-desktop buffer when display layout is unavailable, mixed-DPI, or dimension-mismatched", async () => {
    const dir = await makeTempDir("overseer-sky-crop-fail-");
    const stub = await startSkyCuaStub(dir, () => ({
      type: "list_windows",
      windows: [
        linuxWindow({
          window_id: "0x740",
          pid: 740,
          app_id: "org.kde.kate.desktop",
          wm_class: "kate",
          title: "notes.txt",
          bounds: { x: 0, y: 0, width: 1000, height: 800 },
        }),
      ],
    }));

    const fullPng = createTestPng(400, 300);
    const rect = { x: 10, y: 10, width: 50, height: 40 };

    const failureLayouts: Array<LinuxDisplayLayout | undefined> = [
      undefined,
      [],
      // Mixed DPI
      [
        { bounds: { x: 0, y: 0, width: 200, height: 300 }, scaleFactor: 1 },
        { bounds: { x: 200, y: 0, width: 100, height: 150 }, scaleFactor: 2 },
      ],
      // Dimension mismatch (expected 800x600 at 2x, actual 400x300)
      [{ bounds: { x: 0, y: 0, width: 400, height: 300 }, scaleFactor: 2 }],
    ];

    for (const layout of failureLayouts) {
      let cropCalls = 0;
      const res = await captureLinuxRegionSnapshot({
        excludePid: 999,
        rect,
        allowMessaging: true,
        runtime: {
          resolveSocket: () => stub.socketPath,
          getDisplayLayout: async () => layout,
          execCommand: async (command, args) => {
            if (command === "grim") {
              throw Object.assign(new Error("no grim"), { code: "ENOENT" });
            }
            if (command === "spectacle") {
              await writeFile(args[args.length - 1]!, fullPng, { mode: 0o600 });
              return { stdout: "", stderr: "" };
            }
            throw new Error(`should not fall through to ${command} after crop refusal`);
          },
          cropPng: async () => {
            cropCalls += 1;
            return TINY_PNG;
          },
        },
      });
      expect(res).toMatchObject({ status: "unavailable", reason: "capture_failed" });
      expect(cropCalls).toBe(0);
    }
  });
});

describe("mapLogicalRectToPhysicalCrop and defaultCropPng", () => {
  test("maps HiDPI (2x and 1.5x) and negative multi-monitor offsets accurately", () => {
    // 2x HiDPI single display
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: 100, y: 50, width: 400, height: 300 },
        imageSize: { width: 3840, height: 2160 },
        displays: [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }],
      }),
    ).toEqual({ x: 200, y: 100, width: 800, height: 600 });

    // 1.5x fractional scaling with <= 2px rounding tolerance (1707 * 1.5 = 2560.5 -> 2561 vs 2560),
    // including a valid logical selection reaching the exact right/bottom display edge.
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: 100, y: 60, width: 200, height: 120 },
        imageSize: { width: 2560, height: 1440 },
        displays: [{ bounds: { x: 0, y: 0, width: 1707, height: 960 }, scaleFactor: 1.5 }],
      }),
    ).toEqual({ x: 150, y: 90, width: 300, height: 180 });
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: 1, y: 1, width: 1706, height: 959 },
        imageSize: { width: 2560, height: 1440 },
        displays: [{ bounds: { x: 0, y: 0, width: 1707, height: 960 }, scaleFactor: 1.5 }],
      }),
    ).toEqual({ x: 2, y: 2, width: 2558, height: 1438 });

    // Negative multi-monitor offset at 2x DPI (left monitor x=-1920, primary x=0)
    const dual2x: LinuxDisplayLayout = [
      { bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 },
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 },
    ];
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: -1820, y: 100, width: 200, height: 150 },
        imageSize: { width: 7680, height: 2160 },
        displays: dual2x,
      }),
    ).toEqual({ x: 200, y: 200, width: 400, height: 300 });
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: 100, y: 100, width: 200, height: 150 },
        imageSize: { width: 7680, height: 2160 },
        displays: dual2x,
      }),
    ).toEqual({ x: 4040, y: 200, width: 400, height: 300 });
  });

  test("refuses mixed-DPI, dimension-mismatch, missing displays, and out-of-bounds rects fail-closed", () => {
    // Mixed DPI
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: 10, y: 10, width: 100, height: 100 },
        imageSize: { width: 5760, height: 2160 },
        displays: [
          { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
          { bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 },
        ],
      }),
    ).toBeNull();

    // Dimension mismatch (e.g. single-output capture on dual-monitor desktop or diff > 2px)
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: 10, y: 10, width: 100, height: 100 },
        imageSize: { width: 1920, height: 1080 },
        displays: [
          { bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
          { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
        ],
      }),
    ).toBeNull();
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: 10, y: 10, width: 100, height: 100 },
        imageSize: { width: 1923, height: 1080 },
        displays: [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
      }),
    ).toBeNull();

    // Out-of-bounds rects must be rejected (never silently clamped to 0)
    const single1x: LinuxDisplayLayout = [
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
    ];
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: -10, y: 10, width: 100, height: 100 },
        imageSize: { width: 1920, height: 1080 },
        displays: single1x,
      }),
    ).toBeNull();
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: 1850, y: 10, width: 100, height: 100 },
        imageSize: { width: 1920, height: 1080 },
        displays: single1x,
      }),
    ).toBeNull();
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: 10, y: 1000, width: 100, height: 100 },
        imageSize: { width: 1920, height: 1080 },
        displays: single1x,
      }),
    ).toBeNull();

    // Empty or invalid displays
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: 10, y: 10, width: 100, height: 100 },
        imageSize: { width: 1920, height: 1080 },
        displays: [],
      }),
    ).toBeNull();
    expect(
      mapLogicalRectToPhysicalCrop({
        rect: { x: 10, y: 10, width: 100, height: 100 },
        imageSize: { width: 1920, height: 1080 },
        displays: [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 0 }],
      }),
    ).toBeNull();
  });

  test("defaultCropPng crops real PNGs with HiDPI (2x, 1.5x) and negative offsets and rejects invalid mappings", async () => {
    // 2x HiDPI crop
    const png2x = createTestPng(400, 300);
    const cropped2x = await defaultCropPng(png2x, { x: 20, y: 10, width: 50, height: 40 }, [
      { bounds: { x: 0, y: 0, width: 200, height: 150 }, scaleFactor: 2 },
    ]);
    expect(parsePngDimensions(cropped2x)).toEqual({ width: 100, height: 80 });

    // 1.5x HiDPI crop
    const png15x = createTestPng(300, 150);
    const cropped15x = await defaultCropPng(png15x, { x: 10, y: 20, width: 40, height: 30 }, [
      { bounds: { x: 0, y: 0, width: 200, height: 100 }, scaleFactor: 1.5 },
    ]);
    expect(parsePngDimensions(cropped15x)).toEqual({ width: 60, height: 45 });

    // Negative offset multi-monitor crop at 2x
    const pngDualNeg = createTestPng(800, 200);
    const croppedNeg = await defaultCropPng(pngDualNeg, { x: -180, y: 10, width: 50, height: 40 }, [
      { bounds: { x: -200, y: 0, width: 200, height: 100 }, scaleFactor: 2 },
      { bounds: { x: 0, y: 0, width: 200, height: 100 }, scaleFactor: 2 },
    ]);
    expect(parsePngDimensions(croppedNeg)).toEqual({ width: 100, height: 80 });

    // Missing display layout -> fail closed
    await expect(
      defaultCropPng(png2x, { x: 10, y: 10, width: 50, height: 40 }, undefined),
    ).rejects.toThrow();
    // Mixed DPI -> fail closed
    await expect(
      defaultCropPng(pngDualNeg, { x: 10, y: 10, width: 50, height: 40 }, [
        { bounds: { x: 0, y: 0, width: 200, height: 100 }, scaleFactor: 1 },
        { bounds: { x: 200, y: 0, width: 200, height: 100 }, scaleFactor: 2 },
      ]),
    ).rejects.toThrow();
    // Out-of-bounds -> fail closed
    await expect(
      defaultCropPng(png2x, { x: -10, y: 10, width: 50, height: 40 }, [
        { bounds: { x: 0, y: 0, width: 200, height: 150 }, scaleFactor: 2 },
      ]),
    ).rejects.toThrow();
  });
});

describe("readLinuxSelectedText", () => {
  test("fails closed when sky-cua cannot verify the focused window before reading", async () => {
    let execCalls = 0;
    const result = await readLinuxSelectedText({
      excludePid: 999,
      runtime: {
        resolveSocket: () => undefined,
        execCommand: async () => {
          execCalls += 1;
          return { stdout: "secret", stderr: "" };
        },
      },
    });
    expect(result).toMatchObject({ status: "unavailable", reason: "window_unverified" });
    expect(execCalls).toBe(0);
  });

  test("rejects password managers, messaging apps, and denied apps/titles without running clipboard tools", async () => {
    const dir = await makeTempDir("overseer-sky-read-reject-");
    let focused: ReturnType<typeof linuxWindow> = linuxWindow({
      window_id: "0x300",
      pid: 400,
      app_id: "org.kde.kate.desktop",
      wm_class: "kate",
      title: "notes.txt",
      focused: true,
    });
    const stub = await startSkyCuaStub(dir, (request) =>
      request.type === "focused_window" ? focusedResponse(focused) : { type: "unexpected" },
    );

    const cases: Array<{
      window: ReturnType<typeof linuxWindow>;
      policy?: { deniedBundles?: string[]; deniedTitles?: string[] };
      reason: string;
    }> = [
      {
        window: linuxWindow({
          window_id: "0x301",
          pid: 401,
          app_id: "org.keepassxc.keepassxc.desktop",
          wm_class: "keepassxc",
          title: "Vault",
          focused: true,
        }),
        reason: "denied_app",
      },
      {
        window: linuxWindow({
          window_id: "0x301b",
          pid: 4011,
          app_id: "com.bitwarden.desktop",
          wm_class: "Bitwarden",
          title: "Bitwarden",
          focused: true,
        }),
        reason: "denied_app",
      },
      {
        window: linuxWindow({
          window_id: "0x302",
          pid: 402,
          app_id: "signal-desktop.desktop",
          wm_class: "Signal",
          title: "Chat",
          focused: true,
        }),
        reason: "denied_messaging",
      },
      {
        window: linuxWindow({
          window_id: "0x303",
          pid: 403,
          app_id: "com.acme.vault",
          wm_class: "vault",
          title: "Safe",
          focused: true,
        }),
        policy: { deniedBundles: ["com.acme.vault"] },
        reason: "denied_app",
      },
      {
        window: linuxWindow({
          window_id: "0x304",
          pid: 404,
          app_id: "org.kde.kate.desktop",
          wm_class: "kate",
          title: "Payroll 2026",
          focused: true,
        }),
        policy: { deniedTitles: ["payroll"] },
        reason: "denied_title",
      },
      {
        window: linuxWindow({
          window_id: "0x305",
          pid: 405,
          app_id: "org.kde.kate.desktop",
          wm_class: "kate",
          title: "",
          focused: true,
        }),
        policy: { deniedTitles: ["payroll"] },
        reason: "unverified_window_title",
      },
    ];

    for (const entry of cases) {
      focused = entry.window;
      let execCalls = 0;
      const result = await readLinuxSelectedText({
        excludePid: 999,
        policy: entry.policy,
        runtime: {
          resolveSocket: () => stub.socketPath,
          env: { WAYLAND_DISPLAY: "wayland-0" },
          execCommand: async () => {
            execCalls += 1;
            return { stdout: "highlighted", stderr: "" };
          },
        },
      });
      expect(result).toMatchObject({ status: "unavailable", reason: entry.reason });
      expect(execCalls).toBe(0);
    }
  });

  test("discards selection when focus changes mid-read or get_app_state belongs to another window", async () => {
    const dir = await makeTempDir("overseer-sky-read-toctou-");
    const original = linuxWindow({
      window_id: "0x310",
      pid: 410,
      app_id: "org.kde.kate.desktop",
      wm_class: "kate",
      title: "notes.txt",
      focused: true,
    });
    let nextFocused: Array<Record<string, unknown>> = [];
    let appStateReply: Record<string, unknown> = {
      type: "get_app_state",
      snapshot: {
        focused_app: {
          pid: 410,
          app_id: "org.kde.kate.desktop",
          name: "kate",
          window_handle: "0x310",
        },
        elements: [
          {
            role: "text",
            state_flags: ["focused"],
            text: {
              content: "private selection",
              content_suppressed: false,
              selections: [{ start_offset: 0, end_offset: 17 }],
            },
          },
        ],
      },
    };
    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "focused_window") {
        return nextFocused.shift() ?? { type: "focused_window" };
      }
      if (request.type === "get_app_state") return appStateReply;
      return { type: "unexpected" };
    });

    for (const second of [
      focusedResponse({
        ...original,
        window_id: "0x311",
        pid: 411,
        title: "other.txt",
      }),
      focusedResponse({
        ...original,
        title: "other.txt",
      }),
      { type: "focused_window" },
    ]) {
      nextFocused = [focusedResponse(original), second];
      const result = await readLinuxSelectedText({
        excludePid: 999,
        runtime: { resolveSocket: () => stub.socketPath },
      });
      expect(result).toMatchObject({
        status: "unavailable",
        reason: "window_changed_during_capture",
      });
    }

    // Mismatched or missing window_handle / window_title inside get_app_state must fail closed.
    for (const badFocusedApp of [
      { pid: 9999, app_id: "1password", name: "1Password", window_handle: "0x999" },
      { pid: 410, app_id: "org.kde.kate.desktop", name: "kate" },
      { pid: 410, app_id: "org.kde.kate.desktop", name: "kate", window_handle: null },
      {
        pid: 410,
        app_id: "org.kde.kate.desktop",
        name: "kate",
        window_handle: "0x310",
        window_title: "secrets.txt",
      },
    ]) {
      nextFocused = [focusedResponse(original), focusedResponse(original)];
      appStateReply = {
        type: "get_app_state",
        snapshot: {
          focused_app: badFocusedApp,
          elements: [
            {
              role: "text",
              state_flags: ["focused"],
              text: {
                content: "secret",
                content_suppressed: false,
                selections: [{ start_offset: 0, end_offset: 6 }],
              },
            },
          ],
        },
      };
      const mismatched = await readLinuxSelectedText({
        excludePid: 999,
        runtime: { resolveSocket: () => stub.socketPath },
      });
      expect(mismatched).toMatchObject({
        status: "unavailable",
        reason: "window_changed_during_capture",
      });
    }
  });

  test("reads window-bound AT-SPI selection via sky-cua without touching the clipboard and refuses protected fields", async () => {
    const dir = await makeTempDir("overseer-sky-read-ok-");
    const window = linuxWindow({
      window_id: "kwin:{11111111-2222-3333-4444-555555555555}",
      pid: 420,
      app_id: "org.kde.kate.desktop",
      wm_class: "kate",
      title: "notes.txt",
      focused: true,
    });
    let elements: unknown[] = [
      {
        role: "text",
        state_flags: ["focused"],
        text: {
          content: "prefix café highlighted text suffix",
          content_suppressed: false,
          selections: [{ start_offset: 7, end_offset: 28 }],
        },
      },
    ];
    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "focused_window") return focusedResponse(window);
      if (request.type === "get_app_state") {
        return {
          type: "get_app_state",
          snapshot: {
            focused_app: {
              pid: 420,
              app_id: "org.kde.kate.desktop",
              name: "kate",
              window_handle: window.window_id,
            },
            elements,
          },
        };
      }
      return { type: "unexpected" };
    });
    let execCalls = 0;

    const result = await readLinuxSelectedText({
      excludePid: 999,
      runtime: {
        resolveSocket: () => stub.socketPath,
        execCommand: async () => {
          execCalls += 1;
          return { stdout: "stale clipboard from password manager", stderr: "" };
        },
      },
    });

    expect(stub.requests).toEqual([
      { type: "focused_window" },
      { type: "health" },
      { type: "get_app_state", capture_screen: "never" },
      { type: "focused_window" },
    ]);
    expect(execCalls).toBe(0);
    expect(result).toEqual({
      status: "selected_text",
      text: "café highlighted text",
      appName: "kate",
      windowTitle: "notes.txt",
    });

    // Protected/suppressed text field must refuse fail-closed.
    elements = [
      {
        role: "password_text",
        state_flags: ["focused"],
        text: {
          content: null,
          content_suppressed: true,
          selections: [{ start_offset: 0, end_offset: 8 }],
        },
      },
    ];
    const protectedRes = await readLinuxSelectedText({
      excludePid: 999,
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(protectedRes).toMatchObject({ status: "unavailable", reason: "protected_field" });

    // A focused `role: "text"` element flagged `password` in `state_flags` must also refuse fail-closed
    // even when `text.content` is present and `content_suppressed` is false.
    elements = [
      {
        role: "text",
        state_flags: ["focused", "password"],
        text: {
          content: "super-secret-passphrase",
          content_suppressed: false,
          selections: [{ start_offset: 0, end_offset: 23 }],
        },
      },
    ];
    const flaggedPasswordRes = await readLinuxSelectedText({
      excludePid: 999,
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(flaggedPasswordRes).toMatchObject({ status: "unavailable", reason: "protected_field" });

    // Selection on an unfocused element (e.g. another window of the same process) must be ignored.
    elements = [
      {
        role: "text",
        state_flags: ["enabled", "visible"],
        text: {
          content: "sibling window secret",
          content_suppressed: false,
          selections: [{ start_offset: 0, end_offset: 21 }],
        },
      },
    ];
    const unfocusedRes = await readLinuxSelectedText({
      excludePid: 999,
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(unfocusedRes).toMatchObject({ status: "unavailable", reason: "no_selection" });
  });

  test("blocks Chromium, Firefox Developer Edition, and Zen Browser fail-closed when deniedDomains is set", async () => {
    for (const browserId of ["org.chromium.chromium", "firefox-developer-edition", "zen-browser"]) {
      const dir = await makeTempDir("overseer-sky-browser-deny-");
      const stub = await startSkyCuaStub(dir, () => ({
        type: "list_windows",
        windows: [
          linuxWindow({
            window_id: "0x501",
            pid: 501,
            app_id: `${browserId}.desktop`,
            wm_class: browserId,
            title: "Docs",
            focused: true,
          }),
        ],
      }));

      const policy = { deniedDomains: ["bank.example"] };
      const listed = await listEligibleLinuxWindows({
        excludePid: 999,
        policy,
        runtime: { resolveSocket: () => stub.socketPath },
      });
      expect(listed).toEqual({ status: "ok", windows: [] });

      const captured = await captureLinuxWindowSnapshot({
        excludePid: 999,
        allowMessaging: true,
        policy,
        runtime: { resolveSocket: () => stub.socketPath },
      });
      expect(captured).toMatchObject({
        status: "unavailable",
        reason: "unverified_browser_origin",
      });
    }
  });

  test("blocks password managers even when compositor app_id is generic electron or a wrapper", async () => {
    for (const [appId, wmClass] of [
      ["electron", "Bitwarden"],
      ["electron35", "1Password"],
      ["com.custom.wrapper", "Bitwarden"],
    ] as const) {
      const dir = await makeTempDir("overseer-sky-electron-secret-");
      const row = linuxWindow({
        window_id: "0x601",
        pid: 601,
        app_id: appId,
        wm_class: wmClass,
        title: "Vault",
        focused: true,
        bounds: { x: 0, y: 0, width: 600, height: 500 },
      });
      const stub = await startSkyCuaStub(dir, (request) => {
        if (request.type === "focused_window") {
          return { type: "focused_window", window: row };
        }
        return { type: "list_windows", windows: [row] };
      });
      const runtime = { resolveSocket: () => stub.socketPath };

      await expect(listEligibleLinuxWindows({ excludePid: 999, runtime })).resolves.toEqual({
        status: "ok",
        windows: [],
      });
      await expect(
        captureLinuxWindowSnapshot({ excludePid: 999, allowMessaging: true, runtime }),
      ).resolves.toMatchObject({ status: "unavailable", reason: "denied_app" });
      await expect(
        captureLinuxRegionSnapshot({
          excludePid: 999,
          rect: { x: 10, y: 10, width: 100, height: 100 },
          allowMessaging: true,
          runtime,
        }),
      ).resolves.toMatchObject({ status: "unavailable", reason: "denied_app" });
      await expect(readLinuxSelectedText({ excludePid: 999, runtime })).resolves.toMatchObject({
        status: "unavailable",
        reason: "denied_app",
      });
    }
  });

  test("prefix-matches sub-bundle denied and messaging identities consistently across listing, capture, region, and selection", async () => {
    for (const [appId, wmClass, policy, allowMessaging, expectedReason] of [
      ["com.onepassword.OnePassword", "com.onepassword.OnePassword", undefined, true, "denied_app"],
      ["1password_1password", "1password_1password", undefined, true, "denied_app"],
      ["snap.1password.1password", "snap.1password.1password", undefined, true, "denied_app"],
      ["snap.bitwarden.bitwarden", "snap.bitwarden.bitwarden", undefined, true, "denied_app"],
      ["appimagekit_Bitwarden", "appimagekit_Bitwarden", undefined, true, "denied_app"],
      ["org.kde.kwalletmanager5", "kwalletmanager5", undefined, true, "denied_app"],
      ["kwalletd5", "kwalletd5", undefined, true, "denied_app"],
      [
        "polkit-kde-authentication-agent-1",
        "polkit-kde-authentication-agent-1",
        undefined,
        true,
        "denied_app",
      ],
      ["gcr-prompter", "gcr-prompter", undefined, true, "denied_app"],
      ["pinentry-qt5", "pinentry-qt5", undefined, true, "denied_app"],
      ["org.gnupg.pinentry-qt", "org.gnupg.pinentry-qt", undefined, true, "denied_app"],
      ["org.gnupg.pinentry-qt5", "org.gnupg.pinentry-qt5", undefined, true, "denied_app"],
      ["com.bitwarden.Bitwarden", "Bitwarden", undefined, true, "denied_app"],
      ["com.1password.1password.helper", "1PasswordHelper", undefined, true, "denied_app"],
      [
        "com.example.vault.sub",
        "VaultSub",
        { deniedBundles: ["com.example.vault"] },
        true,
        "denied_app",
      ],
      ["org.signal.Signal.beta", "SignalBeta", undefined, false, "denied_messaging"],
      [
        "firefox_firefox",
        "firefox_firefox",
        { deniedDomains: ["bank.example"] },
        true,
        "unverified_browser_origin",
      ],
      [
        "snap.firefox.firefox",
        "snap.firefox.firefox",
        { deniedDomains: ["bank.example"] },
        true,
        "unverified_browser_origin",
      ],
      [
        "google-chrome-stable",
        "google-chrome-stable",
        { deniedDomains: ["bank.example"] },
        true,
        "unverified_browser_origin",
      ],
      [
        "microsoft-edge-stable",
        "microsoft-edge-stable",
        { deniedDomains: ["bank.example"] },
        true,
        "unverified_browser_origin",
      ],
      [
        "chromium_chromium",
        "chromium_chromium",
        { deniedDomains: ["bank.example"] },
        true,
        "unverified_browser_origin",
      ],
      [
        "brave_brave",
        "brave_brave",
        { deniedDomains: ["bank.example"] },
        true,
        "unverified_browser_origin",
      ],
    ] as const) {
      const dir = await makeTempDir("overseer-sky-prefix-deny-");
      const row = linuxWindow({
        window_id: "0x602",
        pid: 602,
        app_id: appId,
        wm_class: wmClass,
        title: "Window",
        focused: true,
        bounds: { x: 0, y: 0, width: 600, height: 500 },
      });
      const stub = await startSkyCuaStub(dir, (request) => {
        if (request.type === "focused_window") return { type: "focused_window", window: row };
        return { type: "list_windows", windows: [row] };
      });
      const runtime = { resolveSocket: () => stub.socketPath };

      await expect(listEligibleLinuxWindows({ excludePid: 999, policy, runtime })).resolves.toEqual(
        { status: "ok", windows: [] },
      );
      await expect(
        captureLinuxWindowSnapshot({
          excludePid: 999,
          allowMessaging,
          policy,
          runtime,
        }),
      ).resolves.toMatchObject({ status: "unavailable", reason: expectedReason });
      await expect(
        captureLinuxRegionSnapshot({
          excludePid: 999,
          rect: { x: 10, y: 10, width: 100, height: 100 },
          allowMessaging,
          policy,
          runtime,
        }),
      ).resolves.toMatchObject({ status: "unavailable", reason: expectedReason });
      await expect(
        readLinuxSelectedText({ excludePid: 999, policy, runtime }),
      ).resolves.toMatchObject({ status: "unavailable", reason: expectedReason });
    }

    // GNOME Shell Wayland ID (`org.gnome.Shell`) is denied fail-closed across listing, capture, region, and selection.
    const gnomeDir = await makeTempDir("overseer-sky-gnome-shell-");
    const gnomeRow = linuxWindow({
      window_id: "0x603",
      pid: 603,
      app_id: "org.gnome.Shell",
      wm_class: "org.gnome.Shell",
      title: "Authentication Required",
      focused: true,
      bounds: { x: 0, y: 0, width: 500, height: 300 },
    });
    const gnomeStub = await startSkyCuaStub(gnomeDir, (request) =>
      request.type === "focused_window"
        ? { type: "focused_window", window: gnomeRow }
        : { type: "list_windows", windows: [gnomeRow] },
    );
    const gnomeRuntime = { resolveSocket: () => gnomeStub.socketPath };
    await expect(
      listEligibleLinuxWindows({ excludePid: 999, runtime: gnomeRuntime }),
    ).resolves.toEqual({ status: "ok", windows: [] });
    await expect(
      captureLinuxWindowSnapshot({ excludePid: 999, allowMessaging: true, runtime: gnomeRuntime }),
    ).resolves.toMatchObject({ status: "unavailable", reason: "denied_app" });
    await expect(
      captureLinuxRegionSnapshot({
        excludePid: 999,
        rect: { x: 10, y: 10, width: 100, height: 100 },
        allowMessaging: true,
        runtime: gnomeRuntime,
      }),
    ).resolves.toMatchObject({ status: "unavailable", reason: "denied_app" });
    await expect(
      readLinuxSelectedText({ excludePid: 999, runtime: gnomeRuntime }),
    ).resolves.toMatchObject({ status: "unavailable", reason: "denied_app" });
  });

  test("keeps primary-selection fallback OFF by default for GPU terminals like Kitty", async () => {
    const dir = await makeTempDir("overseer-sky-primary-off-");
    const kitty = linuxWindow({
      window_id: "kwin:{kitty-default-off}",
      pid: 800,
      app_id: "kitty.desktop",
      wm_class: "kitty",
      title: "bex@host: ~",
      focused: true,
    });
    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "focused_window") return focusedResponse(kitty);
      if (request.type === "get_app_state") {
        return {
          type: "get_app_state",
          snapshot: {
            focused_app: {
              pid: 800,
              app_id: "kitty.desktop",
              name: "kitty",
              window_handle: kitty.window_id,
            },
            elements: [],
          },
        };
      }
      return { type: "unexpected" };
    });

    let primaryReads = 0;
    const result = await readLinuxSelectedText({
      excludePid: 999,
      runtime: {
        env: { WAYLAND_DISPLAY: "wayland-0" },
        resolveSocket: () => stub.socketPath,
        readPrimarySelection: async () => {
          primaryReads += 1;
          return "should not be read by default";
        },
      },
    });

    expect(result).toMatchObject({ status: "unavailable", reason: "no_selection" });
    expect(primaryReads).toBe(0);
  });

  test("reads primary selection for opted-in GPU terminals when AT-SPI is empty and focus stays stable", async () => {
    for (const [appId, wmClass, viaEnv] of [
      ["kitty.desktop", "kitty", false],
      ["Alacritty", "Alacritty", false],
      ["com.mitchellh.ghostty.desktop", "ghostty", true],
      ["org.wezfurlong.wezterm.desktop", "org.wezfurlong.wezterm", false],
      ["codeberg.dnkl.foot.desktop", "foot", false],
      ["rio", "rio", false],
    ] as const) {
      const dir = await makeTempDir("overseer-sky-primary-gpu-");
      const termWin = linuxWindow({
        window_id: `kwin:{term-${wmClass}}`,
        pid: 810,
        app_id: appId,
        wm_class: wmClass,
        title: "shell",
        focused: true,
      });
      const stub = await startSkyCuaStub(dir, (request) => {
        if (request.type === "focused_window") return focusedResponse(termWin);
        if (request.type === "get_app_state") {
          return {
            type: "get_app_state",
            snapshot: {
              focused_app: {
                pid: 810,
                app_id: appId,
                name: wmClass,
                window_handle: termWin.window_id,
              },
              elements: [],
            },
          };
        }
        return { type: "unexpected" };
      });

      const result = await readLinuxSelectedText({
        excludePid: 999,
        ...(viaEnv ? {} : { allowPrimarySelectionFallback: true }),
        runtime: {
          env: viaEnv
            ? { WAYLAND_DISPLAY: "wayland-0", OVERSEER_LINUX_PRIMARY_SELECTION_FALLBACK: "1" }
            : { WAYLAND_DISPLAY: "wayland-0" },
          resolveSocket: () => stub.socketPath,
          readPrimarySelection: async () => "  git status\r\n\u0000bun test  ",
        },
      });

      expect(result).toEqual({
        status: "selected_text",
        text: "git status\nbun test",
        appName: wmClass,
        windowTitle: "shell",
      });
    }
  });

  test("default primary-selection reader picks wl-paste on Wayland and xclip on X11 with bounded limits", async () => {
    const dir = await makeTempDir("overseer-sky-primary-cmd-");
    const kitty = linuxWindow({
      window_id: "kwin:{kitty-cmd}",
      pid: 815,
      app_id: "kitty",
      wm_class: "kitty",
      title: "logs",
      focused: true,
    });
    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "focused_window") return focusedResponse(kitty);
      if (request.type === "get_app_state") {
        return {
          type: "get_app_state",
          snapshot: {
            focused_app: {
              pid: 815,
              app_id: "kitty",
              name: "kitty",
              window_handle: kitty.window_id,
            },
            elements: [],
          },
        };
      }
      return { type: "unexpected" };
    });

    const waylandCalls: ExecCall[] = [];
    const waylandRes = await readLinuxSelectedText({
      excludePid: 999,
      allowPrimarySelectionFallback: true,
      runtime: {
        env: { WAYLAND_DISPLAY: "wayland-0" },
        resolveSocket: () => stub.socketPath,
        execCommand: async (command, args, options) => {
          waylandCalls.push({ command, args, options });
          return { stdout: "a".repeat(9_000), stderr: "" };
        },
      },
    });
    expect(waylandCalls).toEqual([
      {
        command: "wl-paste",
        args: ["--primary", "--no-newline", "--type", "text"],
        options: { timeoutMs: 1_500, maxBuffer: 64 * 1024 },
      },
    ]);
    expect(waylandRes.status).toBe("selected_text");
    if (waylandRes.status === "selected_text") {
      expect(waylandRes.text.length).toBe(8_000);
    }

    const x11Calls: ExecCall[] = [];
    const x11Res = await readLinuxSelectedText({
      excludePid: 999,
      allowPrimarySelectionFallback: true,
      runtime: {
        env: { DISPLAY: ":0" },
        resolveSocket: () => stub.socketPath,
        execCommand: async (command, args, options) => {
          x11Calls.push({ command, args, options });
          return { stdout: "x11 terminal selection", stderr: "" };
        },
      },
    });
    expect(x11Calls).toEqual([
      {
        command: "xclip",
        args: ["-o", "-selection", "primary", "-t", "UTF8_STRING"],
        options: { timeoutMs: 1_500, maxBuffer: 64 * 1024 },
      },
    ]);
    expect(x11Res).toEqual({
      status: "selected_text",
      text: "x11 terminal selection",
      appName: "kitty",
      windowTitle: "logs",
    });
  });

  test("normalizes .desktop suffixes in isPrimarySelectionGpuTerminal, enforces exact env==='1', respects explicit false override, and handles wl-paste/xclip errors safely", async () => {
    expect(isPrimarySelectionGpuTerminal({ bundleId: "kitty.desktop" })).toBe(true);
    expect(isPrimarySelectionGpuTerminal({ bundleId: "KITTY.DESKTOP" })).toBe(true);
    expect(isPrimarySelectionGpuTerminal({ bundleId: "com.mitchellh.ghostty.desktop" })).toBe(true);
    expect(isPrimarySelectionGpuTerminal({ bundleId: "org.wezfurlong.wezterm.desktop" })).toBe(
      true,
    );
    expect(isPrimarySelectionGpuTerminal({ bundleId: "codeberg.dnkl.foot.desktop" })).toBe(true);
    expect(isPrimarySelectionGpuTerminal({ bundleId: "google-chrome.desktop" })).toBe(false);
    expect(isPrimarySelectionGpuTerminal({ bundleId: "org.kde.kate.desktop" })).toBe(false);
    expect(isPrimarySelectionGpuTerminal({ bundleId: "" })).toBe(false);

    const dir = await makeTempDir("overseer-sky-primary-edge-");
    const kitty = linuxWindow({
      window_id: "kwin:{kitty-edge}",
      pid: 816,
      app_id: "kitty.desktop",
      wm_class: "kitty",
      title: "shell",
      focused: true,
    });
    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "focused_window") return focusedResponse(kitty);
      if (request.type === "get_app_state") {
        return {
          type: "get_app_state",
          snapshot: {
            focused_app: {
              pid: 816,
              app_id: "kitty.desktop",
              name: "kitty",
              window_handle: kitty.window_id,
            },
            elements: [],
          },
        };
      }
      return { type: "unexpected" };
    });

    // Non-"1" truthy env values ("true", "yes") must NOT enable primary-selection fallback.
    for (const envVal of ["true", "yes", "TRUE", "on"]) {
      let primaryReads = 0;
      const res = await readLinuxSelectedText({
        excludePid: 999,
        runtime: {
          env: { WAYLAND_DISPLAY: "wayland-0", OVERSEER_LINUX_PRIMARY_SELECTION_FALLBACK: envVal },
          resolveSocket: () => stub.socketPath,
          readPrimarySelection: async () => {
            primaryReads += 1;
            return "should not be read";
          },
        },
      });
      expect(res).toMatchObject({ status: "unavailable", reason: "no_selection" });
      expect(primaryReads).toBe(0);
    }

    // Explicit allowPrimarySelectionFallback: false overrides OVERSEER_LINUX_PRIMARY_SELECTION_FALLBACK="1".
    let overrideReads = 0;
    const overrideRes = await readLinuxSelectedText({
      excludePid: 999,
      allowPrimarySelectionFallback: false,
      runtime: {
        env: { WAYLAND_DISPLAY: "wayland-0", OVERSEER_LINUX_PRIMARY_SELECTION_FALLBACK: "1" },
        resolveSocket: () => stub.socketPath,
        readPrimarySelection: async () => {
          overrideReads += 1;
          return "should not be read";
        },
      },
    });
    expect(overrideRes).toMatchObject({ status: "unavailable", reason: "no_selection" });
    expect(overrideReads).toBe(0);

    // Non-zero exit and maxBuffer overflow from wl-paste / xclip return clean no_selection.
    for (const [env, err] of [
      [
        { WAYLAND_DISPLAY: "wayland-0" },
        Object.assign(new Error("wl-paste exited 1: Nothing is copied"), { code: 1 }),
      ],
      [
        { WAYLAND_DISPLAY: "wayland-0" },
        Object.assign(new Error("stdout maxBuffer length exceeded"), {
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        }),
      ],
      [{ DISPLAY: ":0" }, Object.assign(new Error("xclip exited 1"), { code: 1 })],
      [
        { DISPLAY: ":0" },
        Object.assign(new Error("stdout maxBuffer length exceeded"), {
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        }),
      ],
    ] as const) {
      const errRes = await readLinuxSelectedText({
        excludePid: 999,
        allowPrimarySelectionFallback: true,
        runtime: {
          env,
          resolveSocket: () => stub.socketPath,
          execCommand: async () => {
            throw err;
          },
        },
      });
      expect(errRes).toMatchObject({ status: "unavailable", reason: "no_selection" });
    }
  });

  test("refuses primary-selection fallback for browsers, password managers, non-terminal apps, protected AT-SPI fields, and focus/title changes", async () => {
    const dir = await makeTempDir("overseer-sky-primary-refuse-");
    let currentFocused = linuxWindow({
      window_id: "0x820",
      pid: 820,
      app_id: "google-chrome",
      wm_class: "Google-chrome",
      title: "Docs",
      focused: true,
    });
    let nextFocused: Array<Record<string, unknown>> = [];
    let elements: unknown[] = [];

    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "focused_window") {
        return nextFocused.length ? nextFocused.shift()! : focusedResponse(currentFocused);
      }
      if (request.type === "get_app_state") {
        return {
          type: "get_app_state",
          snapshot: {
            focused_app: {
              pid: currentFocused.pid,
              app_id: currentFocused.app_id,
              name: currentFocused.wm_class,
              window_handle: currentFocused.window_id,
            },
            elements,
          },
        };
      }
      return { type: "unexpected" };
    });

    // 1. Non-terminal apps (Chrome, Kate, 1Password) must NEVER read primary selection even when opted in.
    for (const [appId, wmClass, expectedReason] of [
      ["google-chrome", "Google-chrome", "no_selection"],
      ["org.kde.kate.desktop", "kate", "no_selection"],
      ["1password", "1Password", "denied_app"],
    ] as const) {
      currentFocused = linuxWindow({
        window_id: `0x820-${wmClass}`,
        pid: 821,
        app_id: appId,
        wm_class: wmClass,
        title: "Window",
        focused: true,
      });
      nextFocused = [];
      elements = [];
      let primaryReads = 0;
      const res = await readLinuxSelectedText({
        excludePid: 999,
        allowPrimarySelectionFallback: true,
        runtime: {
          resolveSocket: () => stub.socketPath,
          readPrimarySelection: async () => {
            primaryReads += 1;
            return "stale secret";
          },
        },
      });
      expect(res).toMatchObject({ status: "unavailable", reason: expectedReason });
      expect(primaryReads).toBe(0);
    }

    // 2. Protected/password AT-SPI field inside Kitty must fail closed without touching primary selection.
    const kitty = linuxWindow({
      window_id: "kwin:{kitty-protected}",
      pid: 825,
      app_id: "kitty",
      wm_class: "kitty",
      title: "sudo prompt",
      focused: true,
    });
    currentFocused = kitty;
    nextFocused = [];
    elements = [
      {
        role: "password_text",
        state_flags: ["focused"],
        text: { content: null, content_suppressed: true, selections: [] },
      },
    ];
    let primaryReads = 0;
    const protectedRes = await readLinuxSelectedText({
      excludePid: 999,
      allowPrimarySelectionFallback: true,
      runtime: {
        resolveSocket: () => stub.socketPath,
        readPrimarySelection: async () => {
          primaryReads += 1;
          return "password-from-primary";
        },
      },
    });
    expect(protectedRes).toMatchObject({ status: "unavailable", reason: "protected_field" });
    expect(primaryReads).toBe(0);

    // 3. Focus or title changing mid-read during primary selection must discard the text fail-closed.
    elements = [];
    for (const postWindow of [
      focusedResponse({ ...kitty, title: "ssh prod-secret" }),
      focusedResponse({
        ...kitty,
        window_id: "kwin:{1password}",
        pid: 9991,
        app_id: "1password",
        wm_class: "1Password",
        title: "Vault",
      }),
    ]) {
      nextFocused = [focusedResponse(kitty), postWindow];
      const toctouRes = await readLinuxSelectedText({
        excludePid: 999,
        allowPrimarySelectionFallback: true,
        runtime: {
          resolveSocket: () => stub.socketPath,
          readPrimarySelection: async () => "sensitive text",
        },
      });
      expect(toctouRes).toMatchObject({
        status: "unavailable",
        reason: "window_changed_during_capture",
      });
    }
  });

  test("uses get_app_state_for_window when linux.window_state.v1 is advertised and rejects mismatched window_handle/pid", async () => {
    const dir = await makeTempDir("overseer-sky-winstate-sel-");
    const win = linuxWindow({
      window_id: "kwin:{exact-window-selection}",
      pid: 430,
      app_id: "org.kde.kate.desktop",
      wm_class: "kate",
      title: "notes.txt",
      focused: true,
    });
    let focusedAppReply: Record<string, unknown> = {
      pid: 430,
      app_id: "org.kde.kate.desktop",
      name: "kate",
      window_handle: win.window_id,
    };
    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "health") {
        return {
          type: "health",
          ok: true,
          capabilities: [LINUX_WINDOW_STATE_CAPABILITY],
        };
      }
      if (request.type === "focused_window") return focusedResponse(win);
      if (request.type === "get_app_state_for_window") {
        return {
          type: "get_app_state_for_window",
          snapshot: {
            snapshot_id: "snap-1",
            focused_app: focusedAppReply,
            elements: [
              {
                role: "text",
                state_flags: ["focused"],
                text: {
                  content: "hello exact window world",
                  content_suppressed: false,
                  selections: [{ start_offset: 6, end_offset: 18 }],
                },
              },
            ],
          },
        };
      }
      return { type: "unexpected" };
    });

    const okResult = await readLinuxSelectedText({
      excludePid: 999,
      runtime: { resolveSocket: () => stub.socketPath },
    });

    expect(okResult).toEqual({
      status: "selected_text",
      text: "exact window",
      appName: "kate",
      windowTitle: "notes.txt",
    });
    expect(stub.requests).toEqual([
      { type: "focused_window" },
      { type: "health" },
      {
        type: "get_app_state_for_window",
        target: {
          window_id: win.window_id,
          pid: 430,
          app_id: "org.kde.kate.desktop",
        },
        capture_screen: "never",
      },
      { type: "focused_window" },
    ]);

    // Injected capabilities skip health probe and still use get_app_state_for_window.
    stub.requests.length = 0;
    const injectedOk = await readLinuxSelectedText({
      excludePid: 999,
      runtime: {
        resolveSocket: () => stub.socketPath,
        capabilities: [LINUX_WINDOW_STATE_CAPABILITY],
      },
    });
    expect(injectedOk).toEqual({
      status: "selected_text",
      text: "exact window",
      appName: "kate",
      windowTitle: "notes.txt",
    });
    expect(stub.requests.map((r) => r.type)).toEqual([
      "focused_window",
      "get_app_state_for_window",
      "focused_window",
    ]);

    // Mismatched window_handle or pid on get_app_state_for_window must fail closed without falling back to get_app_state.
    for (const badFocusedApp of [
      { pid: 430, window_handle: "kwin:{different-window}" },
      { pid: 9999, window_handle: win.window_id },
      { pid: 430 },
      { pid: 430, window_handle: win.window_id, window_title: "other.txt" },
    ]) {
      stub.requests.length = 0;
      focusedAppReply = badFocusedApp;
      const mismatched = await readLinuxSelectedText({
        excludePid: 999,
        runtime: { resolveSocket: () => stub.socketPath },
      });
      expect(mismatched).toMatchObject({
        status: "unavailable",
        reason: "window_changed_during_capture",
      });
      expect(stub.requests.some((r) => r.type === "get_app_state")).toBe(false);
    }
  });
});

describe("Linux browser URL policy (linux.browser_url.v1 + linux.window_state.v1)", () => {
  test("validates allowed, denied, IDN/punycode, IPv6, file:, internal, and malformed URLs and policies fail-closed", () => {
    const policy = parseLinuxDeniedDomains([
      "bank.example",
      "bücher.example",
      "::1",
      ".UPPER.Example.",
    ]);
    expect(policy.active).toBe(true);
    expect(policy.malformed).toBe(false);

    // Allowed URLs
    for (const url of [
      "https://docs.example.com",
      "https://docs.example.com/guide?tab=1",
      "  https://evilbank.example/safe  ",
      "file:///tmp/a.html",
      "file://localhost/tmp/a.html",
      "file://LOCALHOST/tmp/a.html",
      "about:blank",
      "chrome://settings",
      "edge://settings",
    ]) {
      expect(evaluateLinuxBrowserUrl(url, policy).status).toBe("allowed");
    }

    // Denied URLs (exact, subdomain, Unicode IDN <-> punycode, IPv6 variants, remote file:// on denied host)
    for (const url of [
      "https://bank.example/login",
      "HTTPS://BANK.EXAMPLE./login",
      "https://portal.bank.example/account",
      "https://bücher.example/order",
      "https://xn--bcher-kva.example/order",
      "https://sub.xn--bcher-kva.example/order",
      "http://[::1]:8080/admin",
      "https://[0:0:0:0:0:0:0:1]/admin",
      "https://upper.example/",
      "https://sub.upper.example/",
      "file://bank.example/share",
    ]) {
      expect(evaluateLinuxBrowserUrl(url, policy).status).toBe("denied");
    }

    // Reverse IDN direction (punycode in policy vs Unicode URL) and bracketed/expanded IPv6 in policy
    const punyAndIpv6 = parseLinuxDeniedDomains(["xn--bcher-kva.example", "[0:0:0:0:0:0:0:1]"]);
    expect(punyAndIpv6.malformed).toBe(false);
    expect(evaluateLinuxBrowserUrl("https://bücher.example/checkout", punyAndIpv6)).toEqual({
      status: "denied",
      host: "xn--bcher-kva.example",
    });
    expect(evaluateLinuxBrowserUrl("http://[::1]/local", punyAndIpv6)).toEqual({
      status: "denied",
      host: "[::1]",
    });

    const bracketedIpv6 = parseLinuxDeniedDomains(["[::1]"]);
    expect(bracketedIpv6.malformed).toBe(false);
    expect(evaluateLinuxBrowserUrl("https://[0:0:0:0:0:0:0:1]:443/", bracketedIpv6)).toEqual({
      status: "denied",
      host: "[::1]",
    });

    // Unverified fail-closed URLs (missing, non-string, control chars, whitespace, malformed, remote file:, unsafe schemes)
    for (const badUrl of [
      undefined,
      null,
      42,
      "",
      "   ",
      "https://docs.example.com/a b",
      "https://docs.example.com\n",
      "https://docs.example.com\u0000",
      "not-a-url",
      "file://fileserver.corp/share",
      "javascript:alert(1)",
      "data:text/html,<h1>hi</h1>",
      "blob:https://docs.example.com/123",
      "view-source:https://docs.example.com/",
      "ftp://docs.example.com/file",
    ]) {
      expect(evaluateLinuxBrowserUrl(badUrl, policy)).toEqual({ status: "unverified" });
    }

    // Any malformed entry in deniedDomains must fail closed on ALL browser URLs.
    for (const badRules of [
      ["bank.example", "not a valid domain"],
      ["bank.example", "http://bank.example/path"],
      ["bank.example", "bank.example/path"],
      ["bank.example", "*.bank.example"],
      ["bank.example", "..."],
      ["bank.example", "[::1"],
      ["bank.example", "bank..example"],
    ]) {
      const parsed = parseLinuxDeniedDomains(badRules);
      expect(parsed).toEqual({ active: true, malformed: true, domains: [] });
      expect(evaluateLinuxBrowserUrl("https://docs.example.com", parsed)).toEqual({
        status: "unverified",
      });
      expect(evaluateLinuxBrowserUrl("about:blank", parsed)).toEqual({ status: "unverified" });
    }
  });

  test("listEligibleLinuxWindows includes verified non-denied browsers and hides denied, unverified, and legacy-daemon browsers", async () => {
    const dir = await makeTempDir("overseer-sky-browser-list-");
    let capabilities: string[] = [LINUX_WINDOW_STATE_CAPABILITY, LINUX_BROWSER_URL_CAPABILITY];
    const urlByWindow: Record<string, { url?: unknown; handle?: string; pid?: number }> = {
      "0x901": { url: "https://docs.example.com/guide", handle: "0x901", pid: 901 },
      "0x902": { url: "file:///tmp/a.html", handle: "0x902", pid: 902 },
      "0x903": { url: "about:blank", handle: "0x903", pid: 903 },
      "0x904": { url: "chrome://settings", handle: "0x904", pid: 904 },
      "0x905": { url: "https://portal.bank.example/account", handle: "0x905", pid: 905 },
      "0x906": { url: "file://bank.example/share", handle: "0x906", pid: 906 },
      "0x907": { url: "data:text/html,hi", handle: "0x907", pid: 907 },
      "0x908": { url: undefined, handle: "0x908", pid: 908 },
      "0x909": { url: "https://docs.example.com", handle: "0x999-wrong", pid: 909 },
      "0x910": { url: "https://docs.example.com", handle: "0x910", pid: 9999 },
    };

    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "health") {
        return { type: "health", ok: true, capabilities };
      }
      if (request.type === "list_windows") {
        return {
          type: "list_windows",
          windows: [
            linuxWindow({
              window_id: "0x900",
              pid: 900,
              app_id: "org.kde.kate.desktop",
              wm_class: "kate",
              title: "notes.txt",
            }),
            ...Object.keys(urlByWindow).map((wid, idx) =>
              linuxWindow({
                window_id: wid,
                pid: 901 + idx,
                app_id: "brave-browser",
                wm_class: "Brave-browser",
                title: `Tab ${wid}`,
              }),
            ),
          ],
        };
      }
      if (request.type === "get_app_state_for_window") {
        const target = request.target as { window_id?: string };
        const entry = target.window_id ? urlByWindow[target.window_id] : undefined;
        return {
          type: "get_app_state_for_window",
          snapshot: {
            snapshot_id: `snap-${target.window_id}`,
            focused_app: {
              window_handle: entry?.handle,
              pid: entry?.pid,
            },
            ...(entry?.url !== undefined ? { browser_url: entry.url } : {}),
            elements: [],
          },
        };
      }
      return { type: "unexpected" };
    });

    const policy = { deniedDomains: ["bank.example"] };
    const verified = await listEligibleLinuxWindows({
      excludePid: 999,
      policy,
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(verified).toEqual({
      status: "ok",
      windows: [
        { pid: 900, id: 0x900, bundleId: "org.kde.kate", ownerName: "kate", title: "notes.txt" },
        {
          pid: 901,
          id: 0x901,
          bundleId: "brave-browser",
          ownerName: "Brave-browser",
          title: "Tab 0x901",
        },
        {
          pid: 902,
          id: 0x902,
          bundleId: "brave-browser",
          ownerName: "Brave-browser",
          title: "Tab 0x902",
        },
        {
          pid: 903,
          id: 0x903,
          bundleId: "brave-browser",
          ownerName: "Brave-browser",
          title: "Tab 0x903",
        },
        {
          pid: 904,
          id: 0x904,
          bundleId: "brave-browser",
          ownerName: "Brave-browser",
          title: "Tab 0x904",
        },
      ],
    });
    // Health must be probed at most once per listEligibleLinuxWindows call.
    expect(stub.requests.filter((r) => r.type === "health")).toHaveLength(1);

    // Malformed deniedDomains hides ALL browser windows while preserving non-browsers.
    const malformedRes = await listEligibleLinuxWindows({
      excludePid: 999,
      policy: { deniedDomains: ["bank.example", "bad host"] },
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(malformedRes).toEqual({
      status: "ok",
      windows: [
        { pid: 900, id: 0x900, bundleId: "org.kde.kate", ownerName: "kate", title: "notes.txt" },
      ],
    });

    // Legacy daemon missing either linux.browser_url.v1 or linux.window_state.v1 hides ALL browser windows.
    for (const partialCaps of [
      [],
      [LINUX_WINDOW_STATE_CAPABILITY],
      [LINUX_BROWSER_URL_CAPABILITY],
    ]) {
      capabilities = partialCaps;
      const legacyRes = await listEligibleLinuxWindows({
        excludePid: 999,
        policy,
        runtime: { resolveSocket: () => stub.socketPath },
      });
      expect(legacyRes).toEqual({
        status: "ok",
        windows: [
          { pid: 900, id: 0x900, bundleId: "org.kde.kate", ownerName: "kate", title: "notes.txt" },
        ],
      });
    }
  });

  test("captureLinuxWindowSnapshot enforces verified browser URLs pre-capture and zeroes PNG on post-capture TOCTOU navigation", async () => {
    const sockDir = await makeTempDir("overseer-sky-browser-cap-");
    const copyDir = path.join(sockDir, "appshots");
    await mkdir(copyDir, { mode: 0o700 });
    await chmod(copyDir, 0o700);
    const nativeId = "kwin:{browser-cap-1}";
    const sha = createHash("sha256").update(TINY_PNG).digest("hex");

    let capabilities: string[] = [LINUX_WINDOW_STATE_CAPABILITY, LINUX_BROWSER_URL_CAPABILITY];
    let stateQueue: Array<{
      browser_url?: unknown;
      window_handle?: string;
      pid?: number;
    }> = [];
    let appshotCalls = 0;

    const stub = await startSkyCuaStub(sockDir, async (request) => {
      if (request.type === "health") {
        return { type: "health", ok: true, capabilities };
      }
      if (request.type === "list_windows") {
        return {
          type: "list_windows",
          windows: [
            linuxWindow({
              window_id: nativeId,
              pid: 510,
              app_id: "brave-browser",
              wm_class: "Brave-browser",
              title: "Browser",
              focused: true,
            }),
          ],
        };
      }
      if (request.type === "get_app_state_for_window") {
        const next = stateQueue.shift() ?? {
          browser_url: "https://docs.example.com",
          window_handle: nativeId,
          pid: 510,
        };
        return {
          type: "get_app_state_for_window",
          snapshot: {
            snapshot_id: "snap-browser",
            focused_app: {
              window_handle: next.window_handle ?? nativeId,
              pid: next.pid ?? 510,
            },
            ...(next.browser_url !== undefined ? { browser_url: next.browser_url } : {}),
            elements: [],
          },
        };
      }
      if (request.type === "appshot_capture") {
        appshotCalls += 1;
        const copyPath = path.join(copyDir, `${String(request.request_id)}-copy.png`);
        await writeFile(copyPath, TINY_PNG, { mode: 0o600 });
        await chmod(copyPath, 0o600);
        return {
          type: "appshot_capture",
          result: {
            request_id: request.request_id,
            application: { pid: 510, window_id: nativeId, app_id: "brave-browser" },
            image: { path: copyPath, mime_type: "image/png", dimensions: { width: 1, height: 1 } },
            appshot: { image: { sha256: sha } },
          },
        };
      }
      return { type: "unexpected" };
    });

    const policy = { deniedDomains: ["bank.example", "bücher.example", "::1"] };

    // 1. Verified allowed browser URL captures cleanly (with post-capture URL re-verified).
    stateQueue = [
      { browser_url: "https://docs.example.com/start" },
      { browser_url: "https://docs.example.com/start" },
    ];
    const allowed = await captureLinuxWindowSnapshot({
      excludePid: 999,
      allowMessaging: true,
      policy,
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(allowed.status).toBe("captured");
    expect(appshotCalls).toBe(1);

    // 2. Pre-capture refusals (denied exact/subdomain/IDN/IPv6/remote-file, unverified schemes/missing/mismatch, malformed policy, legacy daemon) never call appshot_capture.
    appshotCalls = 0;
    for (const [entry, expectedReason] of [
      [{ browser_url: "https://bank.example/login" }, "denied_domain"],
      [{ browser_url: "https://portal.bank.example/pay" }, "denied_domain"],
      [{ browser_url: "https://xn--bcher-kva.example/item" }, "denied_domain"],
      [{ browser_url: "http://[0:0:0:0:0:0:0:1]:8080/" }, "denied_domain"],
      [{ browser_url: "file://bank.example/share" }, "denied_domain"],
      [{ browser_url: undefined }, "unverified_browser_origin"],
      [{ browser_url: "view-source:https://docs.example.com/" }, "unverified_browser_origin"],
      [{ browser_url: "blob:https://docs.example.com/123" }, "unverified_browser_origin"],
      [
        { browser_url: "https://docs.example.com", window_handle: "kwin:{other}" },
        "unverified_browser_origin",
      ],
      [{ browser_url: "https://docs.example.com", pid: 9999 }, "unverified_browser_origin"],
    ] as const) {
      stateQueue = [entry];
      const refused = await captureLinuxWindowSnapshot({
        excludePid: 999,
        allowMessaging: true,
        policy,
        runtime: { resolveSocket: () => stub.socketPath },
      });
      expect(refused).toMatchObject({ status: "unavailable", reason: expectedReason });
    }
    expect(appshotCalls).toBe(0);

    // Malformed deniedDomains fails closed before appshot_capture.
    const malformedCap = await captureLinuxWindowSnapshot({
      excludePid: 999,
      allowMessaging: true,
      policy: { deniedDomains: ["bank.example", "*.bad.example"] },
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(malformedCap).toMatchObject({
      status: "unavailable",
      reason: "unverified_browser_origin",
    });
    expect(appshotCalls).toBe(0);

    // Legacy daemon (missing linux.browser_url.v1) fails closed before appshot_capture.
    capabilities = [LINUX_WINDOW_STATE_CAPABILITY];
    const legacyCap = await captureLinuxWindowSnapshot({
      excludePid: 999,
      allowMessaging: true,
      policy,
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(legacyCap).toMatchObject({
      status: "unavailable",
      reason: "unverified_browser_origin",
    });
    expect(appshotCalls).toBe(0);

    // 3. Post-capture TOCTOU navigation to denied, unverified, mismatched, or different origin zeroes PNG buffer and refuses.
    capabilities = [LINUX_WINDOW_STATE_CAPABILITY, LINUX_BROWSER_URL_CAPABILITY];
    for (const [postState, expectedReason] of [
      [{ browser_url: "https://portal.bank.example/transfer" }, "denied_domain"],
      [{ browser_url: "data:text/html,secret" }, "unverified_browser_origin"],
      [{ browser_url: undefined }, "unverified_browser_origin"],
      [
        { browser_url: "https://docs.example.com", window_handle: "kwin:{swapped}" },
        "unverified_browser_origin",
      ],
      [{ browser_url: "https://other.example.com/page" }, "origin_changed_during_capture"],
    ] as const) {
      stateQueue = [{ browser_url: "https://docs.example.com/start" }, postState];
      const capturedPng = Buffer.from(TINY_PNG);
      const toctouRes = await captureLinuxWindowSnapshot({
        excludePid: 999,
        allowMessaging: true,
        policy,
        runtime: {
          resolveSocket: () => stub.socketPath,
          decodeToPng: async () => capturedPng,
        },
      });
      expect(toctouRes).toMatchObject({ status: "unavailable", reason: expectedReason });
      expect(capturedPng.every((byte) => byte === 0)).toBe(true);
    }
  });

  test("captureLinuxRegionSnapshot verifies overlapping and opaque-visible browsers pre- and post-capture and zeroes PNG on TOCTOU navigation", async () => {
    const dir = await makeTempDir("overseer-sky-browser-region-");
    let capabilities: string[] = [LINUX_WINDOW_STATE_CAPABILITY, LINUX_BROWSER_URL_CAPABILITY];
    let browserStates: Record<
      string,
      Array<{ browser_url?: unknown; window_handle?: string }>
    > = {};

    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "health") {
        return { type: "health", ok: true, capabilities };
      }
      if (request.type === "list_windows") {
        return {
          type: "list_windows",
          windows: [
            linuxWindow({
              window_id: "0x801",
              pid: 801,
              app_id: "brave-browser",
              wm_class: "Brave-browser",
              title: "Docs Browser",
              bounds: { x: 0, y: 0, width: 800, height: 600 },
            }),
            linuxWindow({
              window_id: "0x802",
              pid: 802,
              app_id: "firefox",
              wm_class: "firefox",
              title: "Offscreen Bank",
              bounds: { x: 2000, y: 0, width: 800, height: 600 },
            }),
          ],
        };
      }
      if (request.type === "get_app_state_for_window") {
        const target = request.target as { window_id: string; pid: number };
        const queue = browserStates[target.window_id];
        const next = queue?.shift() ?? { browser_url: "https://docs.example.com" };
        return {
          type: "get_app_state_for_window",
          snapshot: {
            snapshot_id: `snap-${target.window_id}`,
            focused_app: {
              window_handle: next.window_handle ?? target.window_id,
              pid: target.pid,
            },
            ...(next.browser_url !== undefined ? { browser_url: next.browser_url } : {}),
            elements: [],
          },
        };
      }
      return { type: "unexpected" };
    });

    const policy = { deniedDomains: ["bank.example"] };
    const rect = { x: 20, y: 20, width: 200, height: 150 };

    // 1. Overlapping browser on clean URL succeeds even though off-rect browser is on denied bank.example.
    browserStates = {
      "0x801": [
        { browser_url: "https://docs.example.com" },
        { browser_url: "https://docs.example.com" },
      ],
      "0x802": [{ browser_url: "https://bank.example" }],
    };
    const regionOk = await captureLinuxRegionSnapshot({
      excludePid: 999,
      rect,
      allowMessaging: true,
      policy,
      runtime: {
        resolveSocket: () => stub.socketPath,
        execCommand: async (command, args) => {
          if (command !== "grim") throw Object.assign(new Error("no"), { code: "ENOENT" });
          await writeFile(args[2]!, TINY_PNG, { mode: 0o600 });
          return { stdout: "", stderr: "" };
        },
      },
    });
    expect(regionOk.status).toBe("captured");

    // 2. Post-capture TOCTOU navigation on overlapping browser zeroes cropped PNG and refuses.
    for (const [postState, expectedReason] of [
      [{ browser_url: "https://portal.bank.example" }, "denied_domain"],
      [{ browser_url: "data:text/html,oops" }, "unverified_browser_origin"],
      [
        { browser_url: "https://docs.example.com", window_handle: "0x999" },
        "unverified_browser_origin",
      ],
    ] as const) {
      browserStates = {
        "0x801": [{ browser_url: "https://docs.example.com" }, postState],
      };
      const croppedPng = Buffer.from(TINY_PNG);
      const fullDesktopPng = createTestPng(1920, 1080);
      const toctouRegion = await captureLinuxRegionSnapshot({
        excludePid: 999,
        rect,
        allowMessaging: true,
        policy,
        runtime: {
          resolveSocket: () => stub.socketPath,
          getDisplayLayout: async () => [
            { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
          ],
          execCommand: async (command, args) => {
            if (command === "grim") throw Object.assign(new Error("no grim"), { code: "ENOENT" });
            await writeFile(args[args.length - 1]!, fullDesktopPng, { mode: 0o600 });
            return { stdout: "", stderr: "" };
          },
          cropPng: async () => croppedPng,
        },
      });
      expect(toctouRegion).toMatchObject({ status: "unavailable", reason: expectedReason });
      expect(croppedPng.every((byte) => byte === 0)).toBe(true);
    }

    // 3. Opaque KDE region selector (checkAllVisibleWindowsEligible) fails closed when off-rect browser is on bank.example,
    //    succeeds when all visible browsers are clean, and refuses on post-capture navigation.
    let execCalls = 0;
    browserStates = {
      "0x801": [{ browser_url: "https://docs.example.com" }],
      "0x802": [{ browser_url: "https://bank.example" }],
    };
    const kdePreDenied = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: true,
      policy,
      runtime: {
        env: { XDG_CURRENT_DESKTOP: "KDE" },
        resolveSocket: () => stub.socketPath,
        selectRegionRect: async () => undefined,
        execCommand: async () => {
          execCalls += 1;
          return { stdout: "", stderr: "" };
        },
      },
    });
    expect(kdePreDenied).toMatchObject({ status: "unavailable", reason: "denied_domain" });
    expect(execCalls).toBe(0);

    // Opaque KDE post-capture TOCTOU navigation to denied domain refuses.
    browserStates = {
      "0x801": [
        { browser_url: "https://docs.example.com" },
        { browser_url: "https://docs.example.com" },
      ],
      "0x802": [{ browser_url: "file:///tmp/notes.html" }, { browser_url: "https://bank.example" }],
    };
    const kdePostDenied = await captureLinuxRegionSnapshot({
      excludePid: 999,
      allowMessaging: true,
      policy,
      runtime: {
        env: { XDG_CURRENT_DESKTOP: "KDE" },
        resolveSocket: () => stub.socketPath,
        selectRegionRect: async () => undefined,
        execCommand: async (_cmd, args) => {
          execCalls += 1;
          await writeFile(args[args.length - 1]!, TINY_PNG, { mode: 0o600 });
          return { stdout: "", stderr: "" };
        },
      },
    });
    expect(kdePostDenied).toMatchObject({ status: "unavailable", reason: "denied_domain" });
    expect(execCalls).toBe(1);

    // Legacy daemon (missing linux.browser_url.v1) fails closed on overlapping browser.
    capabilities = [LINUX_WINDOW_STATE_CAPABILITY];
    const legacyRegion = await captureLinuxRegionSnapshot({
      excludePid: 999,
      rect,
      allowMessaging: true,
      policy,
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(legacyRegion).toMatchObject({
      status: "unavailable",
      reason: "unverified_browser_origin",
    });
  });

  test("readLinuxSelectedText verifies browser URL pre- and post-read under deniedDomains", async () => {
    const dir = await makeTempDir("overseer-sky-browser-sel-");
    const browserWin = linuxWindow({
      window_id: "kwin:{browser-sel}",
      pid: 620,
      app_id: "brave-browser",
      wm_class: "Brave-browser",
      title: "Docs",
      focused: true,
    });
    let urlQueue: Array<unknown> = [];
    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "health") {
        return {
          type: "health",
          ok: true,
          capabilities: [LINUX_WINDOW_STATE_CAPABILITY, LINUX_BROWSER_URL_CAPABILITY],
        };
      }
      if (request.type === "focused_window") return focusedResponse(browserWin);
      if (request.type === "get_app_state_for_window") {
        const nextUrl = urlQueue.shift();
        return {
          type: "get_app_state_for_window",
          snapshot: {
            snapshot_id: "snap-sel",
            focused_app: { window_handle: browserWin.window_id, pid: 620 },
            ...(nextUrl !== undefined ? { browser_url: nextUrl } : {}),
            elements: [
              {
                role: "text",
                state_flags: ["focused"],
                text: {
                  content: "selected docs snippet",
                  content_suppressed: false,
                  selections: [{ start_offset: 9, end_offset: 21 }],
                },
              },
            ],
          },
        };
      }
      return { type: "unexpected" };
    });

    const policy = { deniedDomains: ["bank.example"] };

    // Clean allowed URL succeeds.
    urlQueue = ["https://docs.example.com/a", "https://docs.example.com/a"];
    const ok = await readLinuxSelectedText({
      excludePid: 999,
      policy,
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(ok).toEqual({
      status: "selected_text",
      text: "docs snippet",
      appName: "Brave-browser",
      windowTitle: "Docs",
    });

    // Denied URL fails closed.
    urlQueue = ["https://portal.bank.example/account"];
    const denied = await readLinuxSelectedText({
      excludePid: 999,
      policy,
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(denied).toMatchObject({ status: "unavailable", reason: "denied_domain" });

    // Post-read TOCTOU navigation to denied domain discards selection fail-closed.
    urlQueue = ["https://docs.example.com/a", "https://bank.example/login"];
    const postDenied = await readLinuxSelectedText({
      excludePid: 999,
      policy,
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(postDenied).toMatchObject({ status: "unavailable", reason: "denied_domain" });
  });

  test("rejects malformed http/https hosts and empty/authority-less local/internal URLs fail-closed (S3)", () => {
    const policy = parseLinuxDeniedDomains(["bank.example"]);
    expect(policy.malformed).toBe(false);
    for (const badUrl of [
      "https://bank..example/",
      "https://allowed.example../",
      "https://bank.example!foo/",
      "https://foo!bar/",
      "https://-bank.example/",
      "chrome://",
      "edge://",
      "chrome:settings",
      "edge:settings",
      "about:",
      "about:reader?url=https://bank.example/login",
      "about:srcdoc",
      "about:neterror?u=https://bank.example/",
      "chrome://history",
      "chrome://settings?url=https://bank.example/",
      "file://",
      "file:relative/path",
      "file:////bank.example/share",
      "file:///\\bank.example\\share",
      "file://localhost//bank.example/share",
    ]) {
      expect(evaluateLinuxBrowserUrl(badUrl, policy)).toEqual({ status: "unverified" });
    }
    expect(parseLinuxDeniedDomains(["..bank.example.."]).malformed).toBe(true);
    expect(parseLinuxDeniedDomains(["bank%20.example"]).malformed).toBe(true);

    // IPv4-mapped and IPv4-compatible IPv6 addresses canonicalize to their embedded IPv4 address symmetrically (leaving ::1 untouched).
    const ipv4Policy = parseLinuxDeniedDomains(["127.0.0.1", "::ffff:192.168.0.1"]);
    expect(ipv4Policy.malformed).toBe(false);
    expect(evaluateLinuxBrowserUrl("http://[::ffff:127.0.0.1]/secret", ipv4Policy)).toEqual({
      status: "denied",
      host: "127.0.0.1",
    });
    expect(evaluateLinuxBrowserUrl("http://[::ffff:7f00:1]/secret", ipv4Policy)).toEqual({
      status: "denied",
      host: "127.0.0.1",
    });
    expect(evaluateLinuxBrowserUrl("http://[::127.0.0.1]/secret", ipv4Policy)).toEqual({
      status: "denied",
      host: "127.0.0.1",
    });
    expect(evaluateLinuxBrowserUrl("http://[0:0:0:0:0:0:7f00:1]/secret", ipv4Policy)).toEqual({
      status: "denied",
      host: "127.0.0.1",
    });
    expect(evaluateLinuxBrowserUrl("http://192.168.0.1/admin", ipv4Policy)).toEqual({
      status: "denied",
      host: "192.168.0.1",
    });
    expect(evaluateLinuxBrowserUrl("http://[::1]/local", ipv4Policy)).toEqual({
      status: "allowed",
      originKey: "http://[::1]",
    });
  });

  test("region capture rejects newly-overlapping browser mid-capture even when post-capture URL is allowed (S1)", async () => {
    const dir = await makeTempDir("overseer-region-new-browser-");
    let listCalls = 0;
    const browserOutside = linuxWindow({
      window_id: "kwin:{new-browser}",
      pid: 700,
      app_id: "brave-browser.desktop",
      wm_class: "Brave-browser",
      title: "Docs",
      bounds: { x: 1000, y: 1000, width: 400, height: 300 },
      focused: false,
    });
    const browserInside = {
      ...browserOutside,
      bounds: { x: 50, y: 50, width: 400, height: 300 },
    };
    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "health") {
        return {
          type: "health",
          ok: true,
          capabilities: [LINUX_WINDOW_STATE_CAPABILITY, LINUX_BROWSER_URL_CAPABILITY],
        };
      }
      if (request.type === "list_windows") {
        listCalls += 1;
        return {
          type: "list_windows",
          windows: [listCalls === 1 ? browserOutside : browserInside],
        };
      }
      if (request.type === "get_app_state_for_window") {
        return {
          type: "get_app_state_for_window",
          snapshot: {
            focused_app: {
              pid: 700,
              app_id: "brave-browser.desktop",
              window_handle: browserOutside.window_id,
              window_title: "Docs",
            },
            browser_url: "https://docs.example.com/",
          },
        };
      }
      return { type: "unexpected" };
    });

    const pngCopy = Buffer.from(TINY_PNG);
    const fullDesktopPng = createTestPng(1920, 1080);
    const result = await captureLinuxRegionSnapshot({
      excludePid: 999,
      rect: { x: 0, y: 0, width: 300, height: 300 },
      allowMessaging: true,
      policy: { deniedDomains: ["bank.example"] },
      runtime: {
        resolveSocket: () => stub.socketPath,
        getDisplayLayout: async () => [
          { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
        ],
        execCommand: async (command, args) => {
          if (command === "grim") throw Object.assign(new Error("missing"), { code: "ENOENT" });
          const outPath = args[args.length - 1]!;
          await writeFile(outPath, fullDesktopPng, { mode: 0o600 });
          return { stdout: "", stderr: "" };
        },
        cropPng: async () => pngCopy,
      },
    });

    expect(result).toMatchObject({
      status: "unavailable",
      reason: "origin_changed_during_capture",
    });
    expect(pngCopy.every((byte) => byte === 0)).toBe(true);
  });

  test("window capture fails closed and zeroes PNG if secondary browser marker drops mid-capture (S2)", async () => {
    const dir = await makeTempDir("overseer-browser-marker-drop-");
    const sockDir = path.join(dir, "sky-cua");
    const appshotDir = path.join(sockDir, "appshots");
    await mkdir(appshotDir, { recursive: true });
    await chmod(dir, 0o700);
    await chmod(sockDir, 0o700);
    await chmod(appshotDir, 0o700);
    const shotPath = path.join(appshotDir, "shot.png");
    await writeFile(shotPath, TINY_PNG, { mode: 0o600 });
    await chmod(shotPath, 0o600);
    const sha = createHash("sha256").update(TINY_PNG).digest("hex");

    let listCalls = 0;
    const beforeWin = linuxWindow({
      window_id: "kwin:{wrapper-browser}",
      pid: 710,
      app_id: "org.example.wrapper",
      wm_class: "google-chrome",
      title: "Docs",
      focused: true,
    });
    const afterWin = {
      ...beforeWin,
      wm_class: "wrapper",
    };
    const stub = await startSkyCuaStub(sockDir, (request) => {
      if (request.type === "health") {
        return {
          type: "health",
          ok: true,
          capabilities: [LINUX_WINDOW_STATE_CAPABILITY, LINUX_BROWSER_URL_CAPABILITY],
        };
      }
      if (request.type === "list_windows") {
        listCalls += 1;
        return { type: "list_windows", windows: [listCalls === 1 ? beforeWin : afterWin] };
      }
      if (request.type === "get_app_state_for_window") {
        return {
          type: "get_app_state_for_window",
          snapshot: {
            focused_app: {
              pid: 710,
              app_id: "org.example.wrapper",
              window_handle: beforeWin.window_id,
              window_title: "Docs",
            },
            browser_url: "https://docs.example.com/",
          },
        };
      }
      if (request.type === "appshot_capture") {
        return {
          type: "appshot_capture",
          result: {
            request_id: request.request_id,
            image: { path: shotPath, mime_type: "image/png", dimensions: { width: 1, height: 1 } },
            application: {
              pid: 710,
              window_id: beforeWin.window_id,
              app_id: "org.example.wrapper",
            },
            appshot: { image: { sha256: sha } },
          },
        };
      }
      return { type: "unexpected" };
    });

    const decodedPng = Buffer.from(TINY_PNG);
    const result = await captureLinuxWindowSnapshot({
      excludePid: 999,
      allowMessaging: true,
      policy: { deniedDomains: ["bank.example"] },
      runtime: {
        env: { XDG_RUNTIME_DIR: dir },
        resolveSocket: () => stub.socketPath,
        decodeToPng: async () => decodedPng,
      },
    });

    expect(result).toMatchObject({ status: "unavailable", reason: "window_changed" });
    expect(decodedPng.every((byte) => byte === 0)).toBe(true);
  });

  test("fails closed when health omits ok:true or focused_app.app_id is non-string (S4)", async () => {
    const dir = await makeTempDir("overseer-s4-hardening-");
    const win = linuxWindow({
      window_id: "kwin:{s4-browser}",
      pid: 720,
      app_id: "brave-browser.desktop",
      wm_class: "Brave-browser",
      title: "Docs",
      focused: true,
    });
    let healthOk: unknown = undefined;
    let appIdValue: unknown = "brave-browser.desktop";
    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "health") {
        return {
          type: "health",
          ...(healthOk !== undefined ? { ok: healthOk } : {}),
          capabilities: [LINUX_WINDOW_STATE_CAPABILITY, LINUX_BROWSER_URL_CAPABILITY],
        };
      }
      if (request.type === "list_windows") {
        return { type: "list_windows", windows: [win] };
      }
      if (request.type === "get_app_state_for_window") {
        return {
          type: "get_app_state_for_window",
          snapshot: {
            focused_app: {
              pid: 720,
              app_id: appIdValue,
              name: "Brave-browser",
              window_handle: win.window_id,
              window_title: "Docs",
            },
            browser_url: "https://docs.example.com/",
          },
        };
      }
      return { type: "unexpected" };
    });

    const missingOk = await listEligibleLinuxWindows({
      excludePid: 999,
      policy: { deniedDomains: ["bank.example"] },
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(missingOk).toEqual({ status: "ok", windows: [] });

    healthOk = true;
    appIdValue = 12345;
    const nonStringAppId = await listEligibleLinuxWindows({
      excludePid: 999,
      policy: { deniedDomains: ["bank.example"] },
      runtime: { resolveSocket: () => stub.socketPath },
    });
    expect(nonStringAppId).toEqual({ status: "ok", windows: [] });
  });

  test("region capture fails closed and zeroes PNG if overlapping browser drops secondary browser marker mid-capture (B1)", async () => {
    const dir = await makeTempDir("overseer-region-marker-drop-");
    let listCalls = 0;
    const beforeWin = linuxWindow({
      window_id: "kwin:{region-wrapper-browser}",
      pid: 730,
      app_id: "org.example.wrapper",
      wm_class: "google-chrome",
      title: "Docs",
      bounds: { x: 20, y: 20, width: 400, height: 300 },
      focused: false,
    });
    const afterWin = {
      ...beforeWin,
      wm_class: "wrapper",
    };
    const stub = await startSkyCuaStub(dir, (request) => {
      if (request.type === "health") {
        return {
          type: "health",
          ok: true,
          capabilities: [LINUX_WINDOW_STATE_CAPABILITY, LINUX_BROWSER_URL_CAPABILITY],
        };
      }
      if (request.type === "list_windows") {
        listCalls += 1;
        return { type: "list_windows", windows: [listCalls === 1 ? beforeWin : afterWin] };
      }
      if (request.type === "get_app_state_for_window") {
        return {
          type: "get_app_state_for_window",
          snapshot: {
            focused_app: {
              pid: 730,
              app_id: "org.example.wrapper",
              window_handle: beforeWin.window_id,
              window_title: "Docs",
            },
            browser_url: "https://docs.example.com/",
          },
        };
      }
      return { type: "unexpected" };
    });

    const pngCopy = Buffer.from(TINY_PNG);
    const fullDesktopPng = createTestPng(1920, 1080);
    const result = await captureLinuxRegionSnapshot({
      excludePid: 999,
      rect: { x: 0, y: 0, width: 300, height: 300 },
      allowMessaging: true,
      policy: { deniedDomains: ["bank.example"] },
      runtime: {
        resolveSocket: () => stub.socketPath,
        getDisplayLayout: async () => [
          { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
        ],
        execCommand: async (command, args) => {
          if (command === "grim") throw Object.assign(new Error("missing"), { code: "ENOENT" });
          const outPath = args[args.length - 1]!;
          await writeFile(outPath, fullDesktopPng, { mode: 0o600 });
          return { stdout: "", stderr: "" };
        },
        cropPng: async () => pngCopy,
      },
    });

    expect(result).toMatchObject({
      status: "unavailable",
      reason: "origin_changed_during_capture",
    });
    expect(pngCopy.every((byte) => byte === 0)).toBe(true);
  });

  test("region capture fails closed and zeroes PNG when a pre-verified browser moves out of rect or closes mid-capture", async () => {
    for (const mode of ["moved-away", "closed"] as const) {
      const dir = await makeTempDir(`overseer-region-departed-${mode}-`);
      let listCalls = 0;
      const beforeWin = linuxWindow({
        window_id: `kwin:{departed-${mode}}`,
        pid: 740,
        app_id: "brave-browser.desktop",
        wm_class: "Brave-browser",
        title: "Docs",
        bounds: { x: 20, y: 20, width: 400, height: 300 },
        focused: false,
      });
      const movedWin = {
        ...beforeWin,
        bounds: { x: 1200, y: 1200, width: 400, height: 300 },
      };
      const stub = await startSkyCuaStub(dir, (request) => {
        if (request.type === "health") {
          return {
            type: "health",
            ok: true,
            capabilities: [LINUX_WINDOW_STATE_CAPABILITY, LINUX_BROWSER_URL_CAPABILITY],
          };
        }
        if (request.type === "list_windows") {
          listCalls += 1;
          if (listCalls === 1) return { type: "list_windows", windows: [beforeWin] };
          return {
            type: "list_windows",
            windows: mode === "moved-away" ? [movedWin] : [],
          };
        }
        if (request.type === "get_app_state_for_window") {
          return {
            type: "get_app_state_for_window",
            snapshot: {
              focused_app: {
                pid: 740,
                app_id: "brave-browser.desktop",
                window_handle: beforeWin.window_id,
                window_title: "Docs",
              },
              browser_url: "https://docs.example.com/",
            },
          };
        }
        return { type: "unexpected" };
      });

      const pngCopy = Buffer.from(TINY_PNG);
      const fullDesktopPng = createTestPng(1920, 1080);
      const result = await captureLinuxRegionSnapshot({
        excludePid: 999,
        rect: { x: 0, y: 0, width: 300, height: 300 },
        allowMessaging: true,
        policy: { deniedDomains: ["bank.example"] },
        runtime: {
          resolveSocket: () => stub.socketPath,
          getDisplayLayout: async () => [
            { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
          ],
          execCommand: async (command, args) => {
            if (command === "grim") throw Object.assign(new Error("missing"), { code: "ENOENT" });
            const outPath = args[args.length - 1]!;
            await writeFile(outPath, fullDesktopPng, { mode: 0o600 });
            return { stdout: "", stderr: "" };
          },
          cropPng: async () => pngCopy,
        },
      });

      expect(result).toMatchObject({
        status: "unavailable",
        reason: "origin_changed_during_capture",
      });
      expect(pngCopy.every((byte) => byte === 0)).toBe(true);
    }
  });
});

describe("desktop-snapshot Linux dispatch", () => {
  test("exports dispatchers and routes Linux calls to the Linux snapshot implementation", async () => {
    expect(typeof listEligibleDesktopWindows).toBe("function");
    expect(typeof captureDesktopWindowSnapshot).toBe("function");
    expect(typeof captureDesktopRegionSnapshot).toBe("function");
    expect(typeof readDesktopSelectedText).toBe("function");

    const dir = await makeTempDir("overseer-desktop-dispatch-");
    const stub = await startSkyCuaStub(dir, () => ({
      type: "list_windows",
      windows: [
        linuxWindow({
          window_id: "0x400",
          pid: 500,
          app_id: "org.kde.kate.desktop",
          wm_class: "kate",
          title: "notes.txt",
          focused: true,
        }),
      ],
    }));
    const linuxRuntime = { resolveSocket: () => stub.socketPath };

    await expect(
      listEligibleDesktopWindows({
        bundleRoot: "/nonexistent",
        platform: "linux",
        excludePid: 999,
        linuxRuntime,
      }),
    ).resolves.toEqual({
      status: "ok",
      windows: [
        {
          pid: 500,
          id: 0x400,
          bundleId: "org.kde.kate",
          ownerName: "kate",
          title: "notes.txt",
        },
      ],
    });

    await expect(
      captureDesktopWindowSnapshot({
        bundleRoot: "/nonexistent",
        platform: "linux",
        excludePid: 999,
        allowMessaging: false,
        linuxRuntime: { resolveSocket: () => undefined },
      }),
    ).resolves.toMatchObject({ status: "unavailable", reason: "window_unverified" });

    await expect(
      captureDesktopRegionSnapshot({
        bundleRoot: "/nonexistent",
        platform: "linux",
        excludePid: 999,
        rect: { x: 0, y: 0, width: 4, height: 4 },
        allowMessaging: true,
        linuxRuntime,
      }),
    ).resolves.toMatchObject({ status: "unavailable", reason: "invalid_rect" });

    await expect(
      readDesktopSelectedText({
        bundleRoot: "/nonexistent",
        platform: "linux",
        excludePid: 999,
        linuxRuntime: { resolveSocket: () => undefined },
      }),
    ).resolves.toMatchObject({ status: "unavailable", reason: "window_unverified" });
  });
});
