import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SkyCuaScenario } from "./sky-cua-client-fixture.ts";
import { captureSkyCuaWindow, SkyCuaCaptureError } from "./sky-cua-client.ts";

const target = { pid: 4242, windowId: 117, bundleId: "com.example.Fixture" };
const request = "observe-0b54f1d0-3c5e-4b0e-9a55-6f0c8b1f7a01";
const artifactId = `${request}-5f0e7c1a-8d4b-4e0f-8a3d-2b9c6d7e8f02`;
/** A 2×2 image in each format sky-cua can be configured to encode. */
const source = new Bun.Image(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
).resize(2, 2);
const webp = await source.webp().toBase64();
const jpeg = await source.jpeg().toBase64();
const png = await source.png().toBase64();

let root: string;
let clientPath: string;
let appshots: string;
let artifact: string;
let previousTmpdir: string | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "overseer-sky-cua-")));
  previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = root;
  appshots = join(root, `sky-cua-uid-${process.geteuid?.()}`, "appshots");
  artifact = join(appshots, `${artifactId}.webp`);
  clientPath = join(root, "sky-cua-client");
  // The installed client is a shell launcher that execs its platform binary.
  const fixture = join(import.meta.dir, "sky-cua-client-fixture.ts");
  writeFileSync(clientPath, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' '${root}' "$@"\n`);
  chmodSync(clientPath, 0o700);
});

afterEach(() => {
  if (previousTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmpdir;
  rmSync(root, { recursive: true, force: true });
});

/** The grouped `observe` envelope sky-cua-client returns for a macOS window (schema 2025-06-18). */
function observation() {
  return {
    content: [
      { type: "text", text: "observe/desktop. Desktop AppShot for window 117, title=Private" },
      { type: "image", data: webp, mimeType: "image/webp" },
    ],
    structuredContent: {
      tool: "observe",
      branch: "desktop",
      result: {
        appshot_id: request,
        trigger: "observe",
        captured_at: "2026-12-15T00:00:00Z",
        consistency: "partial",
        surface: "desktop",
        app_id: target.bundleId,
        window_id: String(target.windowId),
        title: "Private",
        bounds: { x: 0, y: 0, width: 2, height: 2, space: "desktop_logical" },
        semantic_projection: {
          elements: [],
          focused_app: {
            app_id: target.bundleId,
            name: "Fixture",
            pid: target.pid,
            window_handle: String(target.windowId),
          },
          accessibility: "available",
        },
        image: {
          content_id: artifactId,
          mime_type: "image/webp",
          filename: `${artifactId}.webp`,
          size_bytes: Buffer.from(webp, "base64").length,
          sha256: "00".repeat(32),
          source: "host_private_artifact",
          persistence: "temporary",
        },
        action_snapshot: { snapshot_id: "5f0e7c1a-8d4b-4e0f-8a3d-2b9c6d7e8f03" },
        capture_scope: "window",
        capture_backend: "screen_capture_kit",
      },
    },
    isError: false,
  };
}
type Observation = ReturnType<typeof observation>;

function arrange(scenario: SkyCuaScenario = {}) {
  writeFileSync(
    join(root, "scenario.json"),
    JSON.stringify({
      result: observation(),
      artifact: { path: artifact, data: webp },
      ...scenario,
    } satisfies SkyCuaScenario),
  );
}

function recorded() {
  return readFileSync(join(root, "record.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const capture = (signal = new AbortController().signal) =>
  captureSkyCuaWindow(clientPath, target, signal);

/** The one failure callers see, whatever sky-cua said. */
async function expectFailure(result: Promise<unknown>) {
  const error = await result.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(SkyCuaCaptureError);
  expect((error as Error).message).toBe("The window capture did not complete.");
  expect((error as Error).cause).toBeUndefined();
}

async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 500 && !condition(); attempt++) await Bun.sleep(10);
  expect(condition()).toBe(true);
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("returns the exact window as PNG and leaves no copy or client behind", async () => {
  process.env.OVERSEER_FIXTURE_TOKEN = "synthetic";
  arrange();
  try {
    const bytes = await capture();

    expect(await new Bun.Image(bytes).metadata()).toEqual({ width: 2, height: 2, format: "png" });
  } finally {
    delete process.env.OVERSEER_FIXTURE_TOKEN;
  }
  expect(readdirSync(appshots)).toEqual([]);

  const [launch, ...messages] = recorded();
  expect(launch).toMatchObject({ args: ["mcp"], cwd: "/" });
  expect(launch?.env).toMatchObject({ TMPDIR: root, SKY_CUA_MODEL_SUPPORTS_IMAGES: "true" });
  expect(launch?.env).not.toHaveProperty("OVERSEER_FIXTURE_TOKEN");
  expect(messages.map(({ method }) => method)).toEqual([
    "initialize",
    "notifications/initialized",
    "tools/call",
  ]);
  expect(messages[2]?.params).toEqual({
    name: "observe",
    arguments: {
      surface: "desktop",
      window_id: "117",
      pid: 4242,
      app_id: "com.example.Fixture",
      element_limit: 0,
    },
  });
  await until(() => !alive(Number(launch?.pid)));
});

test("accepts a service configured for JPEG", async () => {
  const result = observation();
  result.content[1] = { type: "image", data: jpeg, mimeType: "image/jpeg" };
  result.structuredContent.result.image.filename = `${artifactId}.jpg`;
  artifact = join(appshots, `${artifactId}.jpg`);
  arrange({ result, artifact: { path: artifact, data: jpeg } });

  expect((await new Bun.Image(await capture()).metadata()).format).toBe("png");
  expect(existsSync(artifact)).toBe(false);
});

const mismatches: [string, (result: Observation) => void][] = [
  ["another window", ({ structuredContent: s }) => (s.result.window_id = "118")],
  ["another app", ({ structuredContent: s }) => (s.result.app_id = "com.example.Other")],
  [
    "another process",
    ({ structuredContent: s }) => (s.result.semantic_projection.focused_app.pid = 4243),
  ],
  [
    "another window handle",
    ({ structuredContent: s }) => (s.result.semantic_projection.focused_app.window_handle = "118"),
  ],
  ["a display capture", ({ structuredContent: s }) => (s.result.capture_scope = "primary_display")],
  ["another backend", ({ structuredContent: s }) => (s.result.capture_backend = "x11")],
  ["no image", ({ content }) => content.pop()],
  ["two images", ({ content }) => content.push(content[1]!)],
  ["an undeclared format", ({ content }) => (content[1]!.data = png)],
  ["bytes that are not an image", ({ content }) => (content[1]!.data = "AAAA")],
];
test.each(mismatches)("refuses %s and still removes the copy", async (_name, change) => {
  const result = observation();
  change(result);
  arrange({ result });

  await expectFailure(capture());
  expect(existsSync(artifact)).toBe(false);
});

test("hides what a sky-cua error said", async () => {
  arrange({
    artifact: undefined,
    result: {
      content: [{ type: "text", text: "no window matched /Users/private/secret" }],
      structuredContent: {
        tool: "observe",
        branch: "desktop",
        result: { code: "InvalidRequest", message: "/Users/private/secret" },
      },
      isError: true,
    },
  });

  await expectFailure(capture());
});

test.each(["malformed", "oversized", "exit"] as const)("fails on %s output", async (raw) => {
  arrange({ artifact: undefined, raw });

  // Malformed lines are skipped, so only the caller's deadline ends that wait.
  await expectFailure(capture(AbortSignal.timeout(raw === "malformed" ? 1_000 : 10_000)));
  if (raw === "malformed") process.kill(Number(recorded()[0]?.pid));
});

test("never deletes outside the observation's own file", async () => {
  const outside = join(root, "outside.webp");
  for (const filename of [
    "../outside.webp",
    outside,
    "shot-of-another-agent.webp",
    `${artifactId}.webp/../../../outside.webp`,
  ]) {
    const result = observation();
    result.structuredContent.result.image.filename = filename;
    writeFileSync(outside, "keep");
    arrange({ result });

    await expectFailure(capture());
    expect(readFileSync(outside, "utf8")).toBe("keep");
    expect(existsSync(artifact)).toBe(true);
  }
});

test("refuses a copy reached through a symlinked folder", async () => {
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  mkdirSync(join(appshots, ".."));
  symlinkSync(elsewhere, appshots);
  arrange();

  await expectFailure(capture());
  expect(readdirSync(elsewhere)).toEqual([`${artifactId}.webp`]);
});

test("fails when the copy cannot be found to remove", async () => {
  arrange({ artifact: undefined });
  await expectFailure(capture());
});

test("an abort returns at once and the copy is still removed", async () => {
  arrange({ delayMs: 500 });
  const controller = new AbortController();
  const result = capture(controller.signal);
  await until(
    () => existsSync(join(root, "record.jsonl")) && recorded().at(-1)?.method === "tools/call",
  );

  controller.abort();
  await expectFailure(result);
  expect(existsSync(artifact)).toBe(false);

  const pid = Number(recorded()[0]?.pid);
  expect(alive(pid)).toBe(true);
  await until(() => !alive(pid));
  expect(readdirSync(appshots)).toEqual([]);
});

test("an abort before the request stops the client without observing", async () => {
  arrange({ silentInitialize: true });
  const controller = new AbortController();
  const result = capture(controller.signal);
  await until(
    () => existsSync(join(root, "record.jsonl")) && recorded().at(-1)?.method === "initialize",
  );

  controller.abort();
  await expectFailure(result);
  await until(() => !alive(Number(recorded()[0]?.pid)));
  expect(recorded().map(({ method }) => method)).not.toContain("tools/call");
});

test("starts nothing for an aborted call or an inexact target", async () => {
  arrange();
  const { signal } = new AbortController();

  await expectFailure(capture(AbortSignal.abort()));
  await expectFailure(captureSkyCuaWindow("sky-cua-client", target, signal));
  for (const inexact of [{ pid: 0 }, { windowId: 0 }, { windowId: 1.5 }, { bundleId: "" }])
    await expectFailure(captureSkyCuaWindow(clientPath, { ...target, ...inexact }, signal));
  expect(existsSync(join(root, "record.jsonl"))).toBe(false);

  await expectFailure(captureSkyCuaWindow(join(root, "missing"), target, signal));
});
