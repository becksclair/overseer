import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExtractedFrameLoader, loadExtractedTimeline } from "./extract-features.ts";

function record(atMs: number, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    atMs,
    visual: {
      atMs,
      ownerGate: { status: "disabled", faceCount: 0 },
      facePresent: false,
      confidence: 0,
    },
    acoustic: {
      atMs,
      speechActive: false,
      pauseDurationMs: atMs,
      rms: 0,
      pitchFlatness: 0,
      sniffleSobScore: 0,
    },
    ...overrides,
  });
}

test("loads a valid extracted timeline", () => {
  const folder = mkdtempSync(join(tmpdir(), "affect-features-"));
  try {
    const path = join(folder, "seq.jsonl");
    writeFileSync(path, `${record(0)}\n${record(67)}\n`);
    const entries = loadExtractedTimeline(path);
    expect(entries).toHaveLength(2);
    expect(entries[1]!.atMs).toBe(67);
    expect(entries[1]!.visual.facePresent).toBe(false);
    expect(entries[1]!.acoustic.pauseDurationMs).toBe(67);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("rejects malformed, out-of-order and mismatched extracted records", () => {
  const folder = mkdtempSync(join(tmpdir(), "affect-features-"));
  try {
    const badJson = join(folder, "bad.jsonl");
    writeFileSync(badJson, "{not json}\n");
    expect(() => loadExtractedTimeline(badJson)).toThrow("invalid JSON");

    const outOfOrder = join(folder, "order.jsonl");
    writeFileSync(outOfOrder, `${record(100)}\n${record(50)}\n`);
    expect(() => loadExtractedTimeline(outOfOrder)).toThrow("earlier than previous tick");

    const unknownBlendshape = join(folder, "blend.jsonl");
    writeFileSync(
      unknownBlendshape,
      `${JSON.stringify({
        atMs: 0,
        visual: {
          atMs: 0,
          ownerGate: { status: "disabled", faceCount: 1 },
          facePresent: true,
          confidence: 0.9,
          blendshapes: { notARKit: 0.5 },
        },
        acoustic: {
          atMs: 0,
          speechActive: false,
          pauseDurationMs: 0,
          rms: 0,
          pitchFlatness: 0,
          sniffleSobScore: 0,
        },
      })}\n`,
    );
    expect(() => loadExtractedTimeline(unknownBlendshape)).toThrow("unknown blendshape");

    const mismatch = join(folder, "mismatch.jsonl");
    writeFileSync(
      mismatch,
      `${JSON.stringify({
        atMs: 100,
        visual: {
          atMs: 101,
          ownerGate: { status: "disabled", faceCount: 0 },
          facePresent: false,
          confidence: 0,
        },
        acoustic: {
          atMs: 100,
          speechActive: false,
          pauseDurationMs: 0,
          rms: 0,
          pitchFlatness: 0,
          sniffleSobScore: 0,
        },
      })}\n`,
    );
    expect(() => loadExtractedTimeline(mismatch)).toThrow("does not match");
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("extracted frame loader returns the newest frame at or before the requested time", () => {
  const folder = mkdtempSync(join(tmpdir(), "affect-frames-"));
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "frame-000000.jpg"), new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    writeFileSync(join(folder, "frame-000500.jpg"), new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    writeFileSync(
      join(folder, "index.json"),
      JSON.stringify({
        version: 1,
        frames: [
          { atMs: 0, file: "frame-000000.jpg", width: 640, height: 360 },
          { atMs: 500, file: "frame-000500.jpg", width: 640, height: 360 },
        ],
      }),
    );
    const load = createExtractedFrameLoader(folder);
    expect(load(0)).toMatchObject({ id: "frame-0", atMs: 0, width: 640, height: 360 });
    expect(load(499)).toMatchObject({ id: "frame-0" });
    expect(load(900)).toMatchObject({ id: "frame-500" });
    expect(load(-1)).toBeUndefined();
  } finally {
    rmSync(folder, { recursive: true });
  }
});
