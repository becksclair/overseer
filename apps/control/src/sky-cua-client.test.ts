import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import {
  captureSkyCuaWindow,
  skyCuaClient,
  SkyCuaCaptureError,
  sweepSkyCuaObservations,
} from "./sky-cua-client.ts";
import { pixel, webp } from "./sky-desktop-fixture.ts";
import { until } from "@overseer/test-support";

const target = { pid: 4242, windowId: 117, bundleId: "com.example.Fixture" };
const jpeg = Buffer.from(await pixel.resize(2, 2).jpeg().bytes());
const png = Buffer.from(await pixel.resize(2, 2).png().bytes());

type Request = { type: string; request_id: string };
type Service = Awaited<ReturnType<typeof startService>>;

let root: string;
let folder: string;
let service: Service;
let previousTmpdir: string | undefined;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "overseer-sky-cua-")));
  previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = root;
  folder = join(root, `sky-cua-uid-${process.geteuid?.()}`, "appshots");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  service = await startService(join(root, "service.sock"));
});

afterEach(() => {
  service.stop();
  if (previousTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmpdir;
  rmSync(root, { recursive: true, force: true });
});

function health(socketPath: string) {
  return {
    type: "health",
    ok: true,
    service_socket: socketPath,
    protocol_version: 1,
    service_version: "0.1.0",
    capabilities: ["action.post_action_sleep_ms", "appshot_capture.v1", "transport.ndjson"],
    desktop_env: { PATH: "/usr/bin:/bin" } as Record<string, string>,
    browser_env: {
      SKY_CUA_CODEX_BROWSER_SOCKET_PATH: join(root, "sky-cua/codex-browser.sock"),
    } as Record<string, string>,
  };
}

/** A sky-cua service on a synthetic socket: one NDJSON answer per request line. */
async function startService(socketPath: string) {
  const fake = {
    socketPath,
    requests: [] as Request[],
    health: health(socketPath),
    /** Returns the raw answer line, or undefined to hang up. */
    answer: (request: Request): string | undefined | Promise<string | undefined> =>
      line(publish(request.request_id)),
    stop: () => void server.close(),
  };
  const server = createServer((socket) => {
    // Callers that gave up have already gone when a late answer is written.
    socket.on("error", () => undefined);
    createInterface({ input: socket }).on("line", async (received) => {
      const request = JSON.parse(received) as Request;
      fake.requests.push(request);
      const answer = request.type === "health" ? line(fake.health) : await fake.answer(request);
      if (answer === undefined) socket.end();
      else socket.write(answer);
    });
  });
  await once(server.listen(socketPath), "listening");
  chmodSync(socketPath, 0o600);
  return fake;
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

/** Writes the private copy and returns the pixel-only answer a macOS service gives for it. */
function publish(requestId: string, bytes: Buffer = webp, extension = "webp") {
  const filename = `${requestId}-${randomUUID()}.${extension}`;
  const path = join(folder, filename);
  writeFileSync(path, bytes, { mode: 0o600 });
  const mimeType = `image/${extension === "jpg" ? "jpeg" : extension}`;
  const windowId = String(target.windowId);
  return {
    type: "appshot_capture",
    result: {
      request_id: requestId,
      application: {
        name: "Fixture",
        app_id: target.bundleId,
        pid: target.pid,
        window_id: windowId,
        window_title: "Private title",
      },
      image: {
        path,
        mime_type: mimeType,
        size_bytes: bytes.length,
        dimensions: { width: 2, height: 2 },
      },
      ax_status: "unavailable",
      ax_text: undefined as string | undefined,
      capture_scope: "window",
      capture_backend: "screen_capture_kit",
      image_backend: "screen_capture_kit",
      diagnostics: [],
      appshot: {
        appshot_id: requestId,
        trigger: "observe",
        captured_at: "2026-12-15T00:00:00Z",
        consistency: "partial",
        surface: "desktop",
        app_id: target.bundleId,
        window_id: windowId,
        title: "Private title",
        bounds: { x: 0, y: 0, width: 2, height: 2, space: "desktop_logical" },
        semantic_projection: {
          elements: [] as unknown[],
          focused_app: {
            app_id: target.bundleId,
            name: "Fixture",
            pid: target.pid,
            window_handle: windowId,
          },
          accessibility: "unavailable",
        },
        image: {
          content_id: filename.slice(0, filename.lastIndexOf(".")),
          mime_type: mimeType,
          filename,
          size_bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          source: "host_private_artifact",
          expires_at_ms: 1_797_000_000_000,
          persistence: "temporary",
        },
        action_snapshot: { snapshot_id: "5f0e7c1a-8d4b-4e0f-8a3d-2b9c6d7e8f03" },
        coverage: {
          pixels_complete: true,
          semantics_complete: false,
          secure_regions_redacted: false,
          projection_truncated: false,
          total_semantic_nodes: 0,
          projected_semantic_nodes: 0,
        },
        capability_profile_id: "desktop:MacosAccessibility:ScreenCaptureKit",
      },
    },
  };
}
type Answer = ReturnType<typeof publish>;

/** A copy of an earlier request, last written `ageMs` ago. */
function leftBehind(name: string, ageMs: number) {
  const path = join(folder, name);
  writeFileSync(path, webp, { mode: 0o600 });
  const written = new Date(Date.now() - ageMs);
  utimesSync(path, written, written);
  return path;
}

const capture = (signal = new AbortController().signal, isCurrent?: () => boolean) =>
  captureSkyCuaWindow(service.socketPath, target, signal, isCurrent);

const captureRequest = () => service.requests.find(({ type }) => type === "appshot_capture");

/** The process IDs of the cleanup children for one request, or of every one this process started. */
const cleanups = (requestId?: string) =>
  Bun.spawnSync([
    "pgrep",
    ...(requestId ? [] : ["-P", String(process.pid)]),
    "-f",
    `sky-cua-cleanup ${requestId ?? "overseer-"}`,
  ])
    .stdout.toString()
    .split("\n")
    .filter(Boolean);

/** The one failure callers see, whatever the service said. */
async function expectFailure(result: Promise<unknown>) {
  const error = await result.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(SkyCuaCaptureError);
  expect((error as Error).message).toBe("The window capture did not complete.");
  expect((error as Error).cause).toBeUndefined();
}

test("returns the exact window as PNG and removes the service's copy", async () => {
  const bytes = await capture();

  expect(await new Bun.Image(bytes).metadata()).toEqual({ width: 2, height: 2, format: "png" });
  expect(readdirSync(folder)).toEqual([]);
  expect(service.requests).toEqual([
    { type: "health" },
    {
      type: "appshot_capture",
      request_id: expect.stringMatching(/^overseer-[0-9a-f-]{36}$/),
      target: { pid: 4242, window_id: "117" },
      flags: { include_ax_text: false },
    },
  ] as never);
});

test("accepts a service configured for JPEG", async () => {
  service.answer = ({ request_id }) => line(publish(request_id, jpeg, "jpg"));

  expect((await new Bun.Image(await capture()).metadata()).format).toBe("png");
  expect(readdirSync(folder)).toEqual([]);
});

test("keeps concurrent captures apart", async () => {
  const large = Buffer.from(await pixel.resize(3, 3).webp().bytes());
  let first = true;
  service.answer = ({ request_id }) => {
    const answer = first ? publish(request_id) : publish(request_id, large);
    if (!first) answer.result.image.dimensions = { width: 3, height: 3 };
    first = false;
    return line(answer);
  };

  const widths = await Promise.all(
    [capture(), capture()].map(async (bytes) => {
      const { width } = await new Bun.Image(await bytes).metadata();
      return width;
    }),
  );

  expect(widths.toSorted()).toEqual([2, 3]);
  expect(readdirSync(folder)).toEqual([]);
});

const mismatches: [string, (answer: Answer["result"]) => unknown][] = [
  ["another request", (r) => (r.request_id = `overseer-${randomUUID()}`)],
  ["another AppShot", (r) => (r.appshot.appshot_id = `overseer-${randomUUID()}`)],
  ["another app", (r) => (r.application.app_id = "com.example.Other")],
  ["another process", (r) => (r.application.pid = 4243)],
  ["another window", (r) => (r.application.window_id = "118")],
  ["another envelope app", (r) => (r.appshot.app_id = "com.example.Other")],
  ["another envelope window", (r) => (r.appshot.window_id = "118")],
  ["another captured process", (r) => (r.appshot.semantic_projection.focused_app.pid = 4243)],
  ["a display capture", (r) => (r.capture_scope = "primary_display")],
  ["another backend", (r) => (r.capture_backend = "x11")],
  ["a window that changed", (r) => (r.appshot.consistency = "changed_during_capture")],
  ["accessibility text", (r) => (r.ax_text = "Private")],
  ["accessibility elements", (r) => r.appshot.semantic_projection.elements.push({})],
  ["another provenance", (r) => (r.appshot.image.source = "shared_path")],
  ["disagreeing sizes", (r) => (r.image.size_bytes += 1)],
  ["disagreeing formats", (r) => (r.image.mime_type = "image/jpeg")],
  ["other dimensions", (r) => (r.image.dimensions.width = 3)],
  ["a path outside the folder", (r) => (r.image.path = join(root, "outside.webp"))],
  [
    "different bytes",
    (r) => writeFileSync(r.image.path, Buffer.alloc(r.image.size_bytes, 1), { mode: 0o600 }),
  ],
  ["a longer file", (r) => writeFileSync(r.image.path, "more", { flag: "a" })],
  ["a readable file", (r) => chmodSync(r.image.path, 0o644)],
];
test.each(mismatches)("refuses %s and removes the copy", async (_name, change) => {
  writeFileSync(join(root, "outside.webp"), "keep");
  service.answer = ({ request_id }) => {
    const answer = publish(request_id);
    change(answer.result);
    return line(answer);
  };

  await expectFailure(capture());
  expect(readdirSync(folder)).toEqual([]);
  expect(readFileSync(join(root, "outside.webp"), "utf8")).toBe("keep");
});

test("refuses bytes in an undeclared format", async () => {
  service.answer = ({ request_id }) => line(publish(request_id, png, "webp"));
  await expectFailure(capture());
  expect(readdirSync(folder)).toEqual([]);
});

test("never reads through a link and removes only the link", async () => {
  const outside = join(root, "outside.webp");
  for (const link of [symlinkSync, linkSync]) {
    writeFileSync(outside, webp, { mode: 0o600 });
    service.answer = ({ request_id }) => {
      const answer = publish(request_id);
      rmSync(answer.result.image.path);
      link(outside, answer.result.image.path);
      return line(answer);
    };

    await expectFailure(capture());
    expect(readdirSync(folder)).toEqual([]);
    expect(readFileSync(outside)).toEqual(webp);
  }
});

test("never touches a copy that belongs to another request", async () => {
  const other = `overseer-${randomUUID()}-${randomUUID()}.webp`;
  const others = [other, `observe-${randomUUID()}-${randomUUID()}.webp`];
  for (const name of others) leftBehind(name, 0);
  service.answer = ({ request_id }) => {
    const answer = publish(request_id);
    answer.result.appshot.image.filename = other;
    answer.result.image.path = join(folder, other);
    return line(answer);
  };

  await expectFailure(capture());
  expect(readdirSync(folder).toSorted()).toEqual(others.toSorted());
});

test("asks for no pixels while the folder is a link or open to others", async () => {
  chmodSync(folder, 0o755);
  await expectFailure(capture());

  const elsewhere = join(root, "elsewhere");
  renameSync(folder, elsewhere);
  chmodSync(elsewhere, 0o700);
  symlinkSync(elsewhere, folder);
  await expectFailure(capture());
  expect(captureRequest()).toBeUndefined();
});

test("reads nothing from a folder that became a link", async () => {
  const elsewhere = join(root, "elsewhere");
  service.answer = ({ request_id }) => {
    const answer = line(publish(request_id));
    renameSync(folder, elsewhere);
    symlinkSync(elsewhere, folder);
    return answer;
  };
  await expectFailure(capture());
  expect(readdirSync(elsewhere)).toHaveLength(1);
});

test("captures before the service has created its folder", async () => {
  rmSync(join(folder, ".."), { recursive: true });
  service.answer = ({ request_id }) => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return line(publish(request_id));
  };
  expect((await capture()).byteLength).toBeGreaterThan(0);
});

const unsuitable: [string, () => unknown][] = [
  ["without the capability", () => (service.health.capabilities = ["transport.ndjson"])],
  ["of another protocol version", () => (service.health.protocol_version = 2)],
  ["answering for another socket", () => (service.health.service_socket = "/tmp/other.sock")],
  [
    "with another temporary folder",
    () =>
      (service.health.browser_env.SKY_CUA_CODEX_BROWSER_SOCKET_PATH =
        "/private/elsewhere/sky-cua/codex-browser.sock"),
  ],
  [
    "with a browser socket that hides its temporary folder",
    () =>
      (service.health.browser_env.SKY_CUA_CODEX_BROWSER_SOCKET_PATH = join(root, "browser.sock")),
  ],
  ["that names no browser socket", () => (service.health.browser_env = {})],
  ["with a runtime folder", () => (service.health.desktop_env.XDG_RUNTIME_DIR = "/run/user/501")],
  ["on a socket open to others", () => chmodSync(service.socketPath, 0o666)],
];
test.each(unsuitable)("asks for no pixels from a service %s", async (_name, change) => {
  change();
  await expectFailure(capture());
  expect(captureRequest()).toBeUndefined();
});

test("hides what a service error said", async () => {
  service.answer = () =>
    line({ type: "error", ok: false, code: "InvalidRequest", message: "/Users/private/secret" });
  await expectFailure(capture());
});

const broken: [string, string | undefined][] = [
  ["a hangup", undefined],
  ["malformed JSON", "{/Users/private\n"],
  ["a second line", "{}\n{}\n"],
  ["an oversized line", "x".repeat(1024 * 1024 + 1)],
];
test.each(broken)("removes the copy published after %s", async (_name, answer) => {
  let requestId = "";
  service.answer = (request) => {
    requestId = request.request_id;
    return answer;
  };

  await expectFailure(capture());
  expect(service.requests).toHaveLength(2);
  publish(requestId);
  await until(() => readdirSync(folder).length === 0);
});

test("an abort returns at once and the late copy is still removed", async () => {
  const released = Promise.withResolvers<void>();
  service.answer = async ({ request_id }) => {
    await released.promise;
    return line(publish(request_id));
  };
  const controller = new AbortController();
  const result = capture(controller.signal);
  await until(() => service.requests.length === 2);

  controller.abort();
  await expectFailure(result);
  const other = leftBehind(`overseer-${randomUUID()}-${randomUUID()}.webp`, 0);
  released.resolve();
  await Bun.sleep(0);
  await until(() => readdirSync(folder).length === 1);
  expect(existsSync(other)).toBe(true);
});

test("asks for no pixels once the caller's request is no longer current", async () => {
  const seen: string[][] = [];
  const stale = () => {
    seen.push(service.requests.map(({ type }) => type));
    return false;
  };
  await expectFailure(capture(undefined, stale));
  // Asked once, after everything that could take time.
  expect(seen).toEqual([["health"]]);

  const controller = new AbortController();
  const abort = () => {
    controller.abort();
    return false;
  };
  await expectFailure(capture(controller.signal, abort));
  await expectFailure(
    capture(undefined, () => {
      throw new Error("Private detail");
    }),
  );
  expect(captureRequest()).toBeUndefined();
});

test("contacts nothing for an aborted call or an inexact target", async () => {
  const { signal } = new AbortController();
  await expectFailure(capture(AbortSignal.abort()));
  await expectFailure(captureSkyCuaWindow("service.sock", target, signal));
  for (const inexact of [{ pid: 0 }, { windowId: 0 }, { windowId: 1.5 }, { bundleId: "" }])
    await expectFailure(captureSkyCuaWindow(service.socketPath, { ...target, ...inexact }, signal));
  expect(service.requests).toEqual([]);

  await expectFailure(captureSkyCuaWindow(join(root, "missing.sock"), target, signal));
});

test("a sweep removes only old Overseer copies without an owner", async () => {
  const name = `overseer-${randomUUID()}-${randomUUID()}`;
  const old = 121_000;
  leftBehind(`${name}.webp`, old);
  leftBehind(`${name}.jpg`, old);
  leftBehind(`.${name}.tmp`, old);
  const kept = [
    `overseer-${randomUUID()}-${randomUUID()}.webp`,
    `observe-${randomUUID()}-${randomUUID()}.webp`,
    `overseer-notes-${randomUUID()}.webp`,
    `${name}.webp.txt`,
  ];
  leftBehind(kept[0]!, 60_000);
  for (const other of kept.slice(1)) leftBehind(other, old);

  await sweepSkyCuaObservations();
  expect(readdirSync(folder).toSorted()).toEqual(kept.toSorted());
});

test("a sweep leaves a capture in progress alone", async () => {
  service.answer = async ({ request_id }) => {
    const answer = publish(request_id);
    utimesSync(answer.result.image.path, new Date(0), new Date(0));
    await sweepSkyCuaObservations();
    return line(answer);
  };

  expect((await capture()).byteLength).toBeGreaterThan(0);
  expect(readdirSync(folder)).toEqual([]);
});

test("a sweep looks again for copies that were too recent", async () => {
  const recent = leftBehind(`overseer-${randomUUID()}-${randomUUID()}.webp`, 210_000);
  jest.useFakeTimers();
  try {
    jest.setSystemTime(Date.now() - 210_000);
    await sweepSkyCuaObservations();
    expect(existsSync(recent)).toBe(true);
    jest.advanceTimersByTime(210_000);
  } finally {
    jest.useRealTimers();
  }
  await until(() => !existsSync(recent));
});

test("a sweep accepts a missing folder and refuses an unsafe one", async () => {
  chmodSync(folder, 0o755);
  const error = await sweepSkyCuaObservations().catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(SkyCuaCaptureError);
  expect((error as Error).message).toBe("Earlier window captures could not be removed.");

  rmSync(folder, { recursive: true });
  await sweepSkyCuaObservations();
});

describe("the cleanup child", () => {
  const entry = join(import.meta.dir, "sky-cua-client-process.ts");
  const work = mkdtempSync(join(tmpdir(), "overseer-sky-cua-compiled-"));
  const binary = join(work, "overseerd");
  beforeAll(() => {
    // The flags scripts/build-mac-app.ts compiles overseerd with.
    const compiled = Bun.spawnSync([
      process.execPath,
      "--no-env-file",
      "build",
      "--compile",
      "--env=disable",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--outfile",
      binary,
      entry,
    ]);
    expect(compiled.stderr.toString()).not.toContain("error:");
    expect(compiled.exitCode).toBe(0);
  });
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  const daemons: [string, string[]][] = [
    ["from source", [process.execPath, "--no-env-file", entry]],
    ["compiled", [binary]],
  ];
  test.each(daemons)(
    "removes the copy published after its daemon %s was killed",
    async (_name, command) => {
      const held = Promise.withResolvers<undefined>();
      service.answer = () => held.promise;
      const daemon = Bun.spawn(
        [...command, "capture", service.socketPath, JSON.stringify(target)],
        {
          env: { TMPDIR: root, HOME: root, OPENAI_API_KEY: "synthetic-secret" },
          stdout: "ignore",
          stderr: "ignore",
          detached: true,
        },
      );
      try {
        await until(() => captureRequest() !== undefined);
        const requestId = captureRequest()!.request_id;
        const children = cleanups(requestId);
        expect(children).toHaveLength(1);
        const shown = Bun.spawnSync(["ps", "eww", "-o", "command=", "-p", children[0]!]);
        expect(shown.stdout.toString()).toContain(`TMPDIR=${root}`);
        expect(shown.stdout.toString()).not.toContain("synthetic-secret");

        // The whole process group, as a terminal or a service manager would stop it.
        process.kill(-daemon.pid, "SIGKILL");
        await daemon.exited;
        expect(daemon.signalCode).toBe("SIGKILL");
        const other = leftBehind(`overseer-${randomUUID()}-${randomUUID()}.webp`, 0);
        await Bun.sleep(600);
        expect(cleanups(requestId)).toEqual(children);

        publish(requestId);
        expect(readdirSync(folder)).toHaveLength(2);
        await until(() => cleanups(requestId).length === 0);
        expect(readdirSync(folder)).toEqual([basename(other)]);
      } finally {
        daemon.kill("SIGKILL");
        held.resolve(undefined);
      }
    },
  );

  test("ends with a capture that needs no cleanup", async () => {
    let during: string[] = [];
    service.answer = ({ request_id }) => {
      during = cleanups(request_id);
      return line(publish(request_id));
    };
    await capture();
    expect(during).toHaveLength(1);
    await until(() => cleanups(captureRequest()!.request_id).length === 0);

    service.requests.length = 0;
    during = [];
    // Children of earlier tests may still be watching for their own late copies.
    const earlier = new Set(cleanups());
    const started = () => cleanups().filter((pid) => !earlier.has(pid));
    await expectFailure(
      capture(undefined, () => {
        during = started();
        return false;
      }),
    );
    expect(during).toHaveLength(1);
    expect(captureRequest()).toBeUndefined();
    await until(() => started().length === 0);
  });

  test("accepts nothing but one Overseer request ID", () => {
    const main = join(import.meta.dir, "main.ts");
    const requestId = `overseer-${randomUUID()}`;
    for (const args of [[], ["observe-1"], [`${requestId}/..`], [requestId, "more"]]) {
      const result = Bun.spawnSync([process.execPath, main, "sky-cua-cleanup", ...args], {
        cwd: root,
        env: { TMPDIR: root },
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe("");
    }
  });
});

test("a service with a home of its own works with the desktop of the account", () => {
  const install = join(root, "sky-cua");
  const env = { HOME: join(root, "service-home"), SKY_CUA_ROOT: install };
  expect(skyCuaClient(env)).toMatchObject({ isInstalled: false, home: env.HOME });
  mkdirSync(join(install, "bin"), { recursive: true });
  writeFileSync(join(install, "bin", "sky-cua-client"), "");
  expect(skyCuaClient(env)).toEqual({
    path: join(install, "bin", "sky-cua-client"),
    home: userInfo().homedir,
    isInstalled: true,
  });
});
