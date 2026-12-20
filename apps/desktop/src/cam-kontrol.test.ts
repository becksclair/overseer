import { test, expect } from "bun:test";
import { readFrameResponse, sharedCamera } from "./cam-kontrol.ts";
import { MAX_CAMERA_JPEG_BYTES, cameraFrameHeaders, parseCameraFrame } from "./camera-frame.ts";

const frame = {
  ok: true,
  session: "test",
  seq: 1,
  move_id: 2,
  jpeg: "/9j/",
  age_ms: 45,
  moving: false,
};

test("a move cannot reuse an old frame or follow a replaced session", async () => {
  const calls: (string | undefined)[] = [];
  const views = [
    frame,
    frame,
    { ok: false, error: "frame unavailable" },
    { ok: false, error: "busy" },
    { ...frame, moving: true, seq: 2 },
    { ...frame, seq: 3, move_id: 3 },
    { ...frame, seq: 4, session: "new" },
  ];
  const next = sharedCamera(async (session) => {
    calls.push(session);
    return views.shift();
  });
  expect(await next()).toEqual({ jpeg: new Uint8Array([255, 216, 255]), moveId: 2 });
  expect(await next()).toBe("skip");
  expect(await next()).toBe("skip");
  expect(await next()).toBe("skip");
  expect(await next()).toBe("skip");
  expect(await next()).toMatchObject({ moveId: 3 });
  expect(await next()).toBe("ended");
  expect(calls).toEqual([undefined, "test", "test", "test", "test", "test", "test"]);
});
test("stale, revoked and invalid captures end the feed", async () => {
  for (const bad of [
    { age_ms: 751 },
    { ok: false },
    { seq: -1 },
    { seq: 0 },
    { jpeg: "" },
    { moving: undefined },
  ]) {
    expect(await sharedCamera(async () => ({ ...frame, ...bad }))()).toBe("ended");
  }
});
test("only validated movement IDs cross the daemon boundary", () => {
  const identity = {
    cameraId: "6f1d3c2e-0f35-4a55-9a43-0f2f1f3b1a10",
    clientId: "client",
    connectionEpoch: 1,
  };
  for (const moveId of [0, 4, -1, "5"]) {
    const parsed = parseCameraFrame({
      ...identity,
      moveId,
      width: 1,
      height: 1,
      lumaWidth: 1,
      lumaHeight: 1,
      luma: new Uint8Array(1),
      jpeg: new Uint8Array([255, 216, 255]),
      atMs: 10,
    });
    if (!parsed.ok) throw Error(parsed.reason);
    expect(cameraFrameHeaders(identity, parsed.frame)["X-Camera-Move"]).toBe(
      typeof moveId === "number" && moveId >= 0 ? String(moveId) : undefined,
    );
  }
});

test("the socket accepts a split base64 response up to the decoded JPEG limit", async () => {
  for (const size of [MAX_CAMERA_JPEG_BYTES - 1, MAX_CAMERA_JPEG_BYTES]) {
    const bytes = Buffer.alloc(size);
    bytes.set([255, 216, 255]);
    const line = JSON.stringify({ ...frame, jpeg: bytes.toString("base64") });
    async function* chunks() {
      yield line.slice(0, 900000);
      yield line.slice(900000);
      yield "\n";
    }
    const result = await sharedCamera(() => readFrameResponse(chunks()))();
    expect(typeof result === "string" ? result : result.jpeg.length).toBe(
      size < MAX_CAMERA_JPEG_BYTES ? size : "ended",
    );
  }
});

test("an oversized unterminated response stops the socket reader", async () => {
  const oversized = "x".repeat(2 * MAX_CAMERA_JPEG_BYTES);
  async function* chunks() {
    yield oversized;
    throw Error("Read past the limit");
  }
  await expect(readFrameResponse(chunks())).rejects.toThrow("Oversized camera response");
});
