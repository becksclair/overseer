import { describe, expect, test } from "bun:test";
import type { CameraFrame, Observation } from "./contract.ts";
import { FrameBuffer } from "./frame-buffer.ts";

function makeFrame(id: string, atMs: number, size = 100, marker = 0xab): CameraFrame {
  return {
    id,
    atMs,
    mime: "image/jpeg",
    bytes: new Uint8Array(size).fill(marker),
    width: 4,
    height: 4,
  };
}

function makeObservation(
  id: string,
  options: { fromMs?: number; toMs?: number; availableAtMs?: number; frameIds?: string[] } = {},
): Observation {
  const fromMs = options.fromMs ?? 0;
  const toMs = options.toMs ?? fromMs + 100;
  return {
    id,
    fromMs,
    toMs,
    frameIds: options.frameIds ?? [],
    text: `saw ${id}`,
    requestedAtMs: fromMs,
    availableAtMs: options.availableAtMs ?? toMs,
    model: "test",
  };
}

describe("FrameBuffer", () => {
  test("expires dense frames at the exact boundary from the newest frame", () => {
    const buffer = new FrameBuffer({ denseMs: 1000, keyMs: 5000 });
    buffer.add(makeFrame("a", 0));
    buffer.add(makeFrame("b", 1000));
    expect(buffer.frame("a")).toBeDefined();
    buffer.add(makeFrame("c", 1001));
    expect(buffer.frame("a")).toBeUndefined();
    expect(buffer.frame("b")).toBeDefined();
    expect(buffer.latest()?.id).toBe("c");
  });

  test("key frames survive dense expiry until the key boundary", () => {
    const buffer = new FrameBuffer({ denseMs: 1000, keyMs: 5000 });
    buffer.add(makeFrame("k", 0));
    buffer.keep("k");
    buffer.add(makeFrame("later", 5000));
    expect(buffer.frame("k")).toBeDefined();
    expect(buffer.stats()).toMatchObject({ denseFrames: 1, keyFrames: 1 });
    buffer.add(makeFrame("gone", 5001));
    expect(buffer.frame("k")).toBeUndefined();
    expect(buffer.frame("later")).toBeDefined();
    buffer.add(makeFrame("next", 6001));
    expect(buffer.frame("later")).toBeUndefined();
    expect(buffer.frame("gone")).toBeDefined();
  });

  test("promotion is idempotent and rejects unknown or expired ids", () => {
    const buffer = new FrameBuffer({ denseMs: 100, keyMs: 1000 });
    buffer.add(makeFrame("a", 0));
    buffer.keep("a");
    buffer.keep("a");
    expect(buffer.stats().keyFrames).toBe(1);
    expect(() => buffer.keep("missing")).toThrow(/unknown or expired/u);

    buffer.add(makeFrame("b", 101));
    expect(buffer.frame("a")).toBeDefined();
    buffer.keep("b");
    buffer.add(makeFrame("c", 1200));
    expect(buffer.frame("b")).toBeUndefined();
    expect(() => buffer.keep("b")).toThrow(/unknown or expired/u);
  });

  test("between returns live frames oldest first without duplicates", () => {
    const buffer = new FrameBuffer({ denseMs: 10_000, keyMs: 600_000 });
    buffer.add(makeFrame("a", 0));
    buffer.add(makeFrame("b", 100));
    buffer.add(makeFrame("c", 200));
    buffer.keep("b");
    expect(buffer.between(0, 200).map((frame) => frame.id)).toEqual(["a", "b", "c"]);
    expect(buffer.between(50, 150).map((frame) => frame.id)).toEqual(["b"]);
    expect(buffer.between(300, 400)).toEqual([]);
  });

  test("observations stay after frames expire and respect knownAtMs", () => {
    const buffer = new FrameBuffer({ denseMs: 100, keyMs: 1000 });
    buffer.add(makeFrame("a", 0));
    const observation = makeObservation("o2", {
      fromMs: 0,
      toMs: 50,
      availableAtMs: 500,
      frameIds: ["a"],
    });
    buffer.note(observation);
    buffer.note(makeObservation("o1", { fromMs: 0, toMs: 40, availableAtMs: 400 }));

    expect(buffer.observations({ knownAtMs: 499 }).map((o) => o.id)).toEqual(["o1"]);
    expect(buffer.observations({ knownAtMs: 500 }).map((o) => o.id)).toEqual(["o1", "o2"]);
    expect(buffer.observations({ fromMs: 45, toMs: 60 }).map((o) => o.id)).toEqual(["o2"]);
    expect(buffer.observations({ fromMs: 60 })).toEqual([]);

    buffer.add(makeFrame("b", 101));
    expect(buffer.frame(observation.frameIds[0]!)).toBeUndefined();
    expect(buffer.observations().map((o) => o.id)).toEqual(["o1", "o2"]);

    buffer.clear();
    expect(buffer.observations()).toEqual([]);
    expect(buffer.stats()).toEqual({
      denseFrames: 0,
      keyFrames: 0,
      bytes: 0,
      observations: 0,
      thinned: 0,
    });
  });

  test("observations go when they are older than any frame kept, and the buffer says so", () => {
    const buffer = new FrameBuffer({ denseMs: 100, keyMs: 1_000 });
    buffer.add(makeFrame("a", 0));
    buffer.note(makeObservation("o1", { fromMs: 0, toMs: 40, availableAtMs: 50 }));
    buffer.add(makeFrame("b", 1_040));
    expect(buffer.observations()).toHaveLength(1);
    expect(buffer.forgot).toBe(false);
    buffer.add(makeFrame("c", 1_041));
    expect(buffer.observations()).toHaveLength(0);
    expect(buffer.forgot).toBe(true);
  });

  test("rejects backwards frames and oversized single frames", () => {
    const buffer = new FrameBuffer({ maxBytes: 100 });
    buffer.add(makeFrame("a", 10, 100));
    expect(() => buffer.add(makeFrame("b", 9, 10))).toThrow(/backwards/u);
    expect(() => buffer.add(makeFrame("c", 20, 101))).toThrow(/larger than maxBytes/u);
    expect(buffer.latest()?.id).toBe("a");
  });

  test("thins the key frame that leaves the smallest gap and reports it", () => {
    const buffer = new FrameBuffer({ maxBytes: 550 });
    const frames = [
      ["k0", 0],
      ["k1", 1000],
      ["k2", 2000],
      ["k3", 2100],
      ["k4", 5000],
      ["k5", 9000],
    ] as const;
    for (const [id, atMs] of frames) {
      buffer.add(makeFrame(id, atMs));
      buffer.keep(id);
    }
    const stats = buffer.stats();
    expect(stats.bytes).toBeLessThanOrEqual(550);
    expect(stats.thinned).toBe(1);
    expect(buffer.frame("k2")).toBeUndefined();
    expect(buffer.frame("k0")).toBeDefined();
    expect(buffer.frame("k1")).toBeDefined();
    expect(buffer.frame("k3")).toBeDefined();
    expect(buffer.frame("k5")).toBeDefined();
  });

  test("drops old non-key dense frames before thinning key frames", () => {
    const buffer = new FrameBuffer({ maxBytes: 350 });
    buffer.add(makeFrame("k0", 0));
    buffer.keep("k0");
    buffer.add(makeFrame("k1", 5000));
    buffer.keep("k1");
    buffer.add(makeFrame("dense", 6001));
    buffer.add(makeFrame("newest", 8002));

    expect(buffer.frame("dense")).toBeUndefined();
    expect(buffer.frame("k0")).toBeDefined();
    expect(buffer.frame("k1")).toBeDefined();
    expect(buffer.frame("newest")).toBeDefined();
    expect(buffer.stats().thinned).toBe(0);
  });

  test("toJSON exposes stats only and never frame bytes", () => {
    const buffer = new FrameBuffer();
    buffer.add(makeFrame("a", 0, 8, 0x7f), {
      sharpness: 420,
      visualSignature: new Uint8Array(64).fill(128),
      source: "camera",
    });
    buffer.note(makeObservation("o1", { frameIds: ["a"] }));
    const json = JSON.stringify(buffer);
    expect(json).toBe(JSON.stringify(buffer.stats()));
    expect(JSON.parse(json)).not.toHaveProperty("frame");
    expect(JSON.parse(json)).not.toHaveProperty("metadata");
  });

  test("stores optional lightweight metadata and tracks oldest(), all(), retentionMs(), and hasExpiredKeyWindow", () => {
    const buffer = new FrameBuffer({ denseMs: 500, keyMs: 2_000 });
    expect(buffer.oldest()).toBeUndefined();
    expect(buffer.all()).toEqual([]);
    expect(buffer.retentionMs()).toBe(2_000);
    expect(buffer.hasExpiredKeyWindow).toBe(false);

    const sig = new Uint8Array(64).fill(90);
    const cropRect = { x: 0, y: 0, width: 0.6, height: 0.6, label: "high-detail" };
    buffer.add(makeFrame("k1", 100), {
      sharpness: 880,
      visualSignature: sig,
      highDetailCropRect: cropRect,
      source: "camera",
    });
    buffer.keep("k1");
    buffer.add(makeFrame("f2", 400), { sharpness: 120, source: "camera" });

    expect(buffer.oldest()?.id).toBe("k1");
    expect(buffer.all().map((f) => f.id)).toEqual(["k1", "f2"]);
    expect(buffer.metadata("k1")).toEqual({
      sharpness: 880,
      visualSignature: sig,
      highDetailCropRect: cropRect,
      source: "camera",
    });
    expect(buffer.metadata("missing")).toBeUndefined();

    // Advance past keyMs retention -> k1 expires and hasExpiredKeyWindow flips to true
    buffer.add(makeFrame("f3", 2_200));
    expect(buffer.frame("k1")).toBeUndefined();
    expect(buffer.hasExpiredKeyWindow).toBe(true);
    expect(buffer.oldest()?.id).toBe("f3");

    buffer.clear();
    expect(buffer.hasExpiredKeyWindow).toBe(false);
    expect(buffer.oldest()).toBeUndefined();
  });
});
