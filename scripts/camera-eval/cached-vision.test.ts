import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  VisionClient,
  VisionReply,
  VisionRequest,
} from "../../packages/camera-vision/src/index.ts";
import { withCache } from "./cached-vision.ts";

function makeRequest(overrides: Partial<VisionRequest> = {}): VisionRequest {
  return {
    purpose: "examine",
    instructions: "trusted instructions",
    context: "secret-context-xyz",
    maxOutputTokens: 100,
    frames: [
      {
        id: "f-000000",
        atMs: 0,
        mime: "image/jpeg",
        bytes: new Uint8Array([0xff, 0xd8, 1, 2, 3]),
        width: 2,
        height: 2,
      },
    ],
    ...overrides,
  };
}

const OK_REPLY: VisionReply = {
  ok: true,
  text: "A pan on the stove",
  model: "model-a",
  latencyMs: 321,
  firstTextMs: 123,
  usage: {
    inputTokens: 100,
    cachedInputTokens: 20,
    outputTokens: 10,
    costUsd: 0.25,
  },
};

function withTempFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "camera-cache-"));
  return run(folder).finally(() => rmSync(folder, { recursive: true, force: true }));
}

test("cache stores only the reply and returns measured latency and usage on a hit", async () => {
  await withTempFolder(async (folder) => {
    let calls = 0;
    const base: VisionClient = {
      model: "model-a",
      async look() {
        calls += 1;
        return OK_REPLY;
      },
    };
    const cached = withCache(base, folder, "settings-a");

    const first = await cached.look(makeRequest());
    const second = await cached.look(makeRequest());

    expect(first).toEqual(OK_REPLY);
    expect(second).toEqual(OK_REPLY);
    expect(calls).toBe(1);
    expect(cached.misses).toBe(1);
    expect(cached.hits).toBe(1);

    const files = readdirSync(folder);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{64}\.json$/u);
    const stored = JSON.parse(readFileSync(join(folder, files[0]!), "utf8")) as object;
    expect(Object.keys(stored).toSorted()).toEqual(
      ["firstTextMs", "latencyMs", "model", "text", "usage"].toSorted(),
    );
    const raw = readFileSync(join(folder, files[0]!), "utf8");
    expect(raw).not.toContain("secret-context-xyz");
    expect(raw).not.toContain("trusted instructions");
    expect(raw).not.toContain("base64");

    const otherSettings = withCache(base, folder, "settings-b");
    await otherSettings.look(makeRequest());
    expect(calls).toBe(2);
    expect(otherSettings.misses).toBe(1);
    expect(otherSettings.hits).toBe(0);
  });
});

test("identical concurrent requests share one call", async () => {
  await withTempFolder(async (folder) => {
    let calls = 0;
    let release!: (reply: VisionReply) => void;
    const base: VisionClient = {
      model: "model-a",
      look() {
        calls += 1;
        return new Promise<VisionReply>((resolve) => {
          release = resolve;
        });
      },
    };
    const cached = withCache(base, folder, "settings-a");
    const first = cached.look(makeRequest());
    const second = cached.look(makeRequest());
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toBe(1);
    expect(cached.misses).toBe(1);
    release(OK_REPLY);
    const [replyA, replyB] = await Promise.all([first, second]);
    expect(replyA).toEqual(OK_REPLY);
    expect(replyB).toEqual(OK_REPLY);
    expect(cached.misses).toBe(1);
    expect(cached.hits).toBe(0);
  });
});

test("an aborted caller receives aborted without breaking another caller sharing the call", async () => {
  await withTempFolder(async (folder) => {
    let calls = 0;
    let release!: (reply: VisionReply) => void;
    let receivedSignal: AbortSignal | undefined;
    const base: VisionClient = {
      model: "model-a",
      look(request) {
        calls += 1;
        receivedSignal = request.signal;
        return new Promise<VisionReply>((resolve) => {
          release = resolve;
        });
      },
    };
    const cached = withCache(base, folder, "settings-a");
    const controller = new AbortController();
    const aborted = cached.look(makeRequest({ signal: controller.signal }));
    const healthy = cached.look(makeRequest());
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);

    controller.abort();
    const abortedReply = await aborted;
    expect(abortedReply).toMatchObject({ ok: false, reason: "aborted", latencyMs: 0 });
    expect(receivedSignal?.aborted).toBe(false);

    release(OK_REPLY);
    expect(await healthy).toEqual(OK_REPLY);
    expect(calls).toBe(1);
    expect(cached.hits).toBe(0);
    expect(cached.misses).toBe(1);
  });
});

test("failures are never cached", async () => {
  await withTempFolder(async (folder) => {
    let calls = 0;
    const failure: VisionReply = {
      ok: false,
      reason: "network",
      message: "Offline",
      model: "model-a",
      latencyMs: 5,
    };
    const base: VisionClient = {
      model: "model-a",
      async look() {
        calls += 1;
        return calls === 1 ? failure : OK_REPLY;
      },
    };
    const cached = withCache(base, folder, "settings-a");

    expect(await cached.look(makeRequest())).toEqual(failure);
    expect(readdirSync(folder)).toHaveLength(0);
    expect(await cached.look(makeRequest())).toEqual(OK_REPLY);
    expect(await cached.look(makeRequest())).toEqual(OK_REPLY);
    expect(calls).toBe(2);
    expect(cached.misses).toBe(2);
    expect(cached.hits).toBe(1);
  });
});
