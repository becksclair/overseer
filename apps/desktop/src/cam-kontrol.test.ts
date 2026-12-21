import { test, expect } from "bun:test";
import { activeShare, readFrameResponse } from "./cam-kontrol.ts";
import { MAX_CAMERA_JPEG_BYTES, cameraFrameHeaders, parseCameraFrame } from "./camera-frame.ts";

test("Auto requests only status and returns the session to pin", async () => {
  const calls: unknown[] = [];
  const session = await activeShare(async (request) => {
    calls.push(request);
    return { ok: true, sharing: true, session: "previous" };
  });
  expect(calls).toEqual([{ op: "status" }]);
  expect(session).toBe("previous");
});

test("only absent or explicitly disabled sharing permits device fallback", async () => {
  expect(await activeShare(async () => ({ ok: true, sharing: false }))).toBeUndefined();
  for (const code of ["ENOENT", "ECONNREFUSED"]) {
    expect(
      await activeShare(async () => {
        throw Object.assign(Error(), { code });
      }),
    ).toBeUndefined();
  }
  for (const response of [
    null,
    { ok: true, sharing: true },
    { ok: false, error: "busy" },
    { ok: true, sharing: "false" },
  ]) {
    await expect(activeShare(async () => response)).rejects.toThrow();
  }
  await expect(
    activeShare(async () => {
      throw Error("timeout");
    }),
  ).rejects.toThrow();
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

test("an oversized unterminated response stops the socket reader", async () => {
  const oversized = "x".repeat(2 * MAX_CAMERA_JPEG_BYTES);
  async function* chunks() {
    yield oversized;
    throw Error("Read past the limit");
  }
  await expect(readFrameResponse(chunks())).rejects.toThrow("Oversized camera response");
});
