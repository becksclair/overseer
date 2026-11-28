import { describe, expect, test } from "bun:test";
import {
  buildVisionFixtures,
  percentile,
  renderSolidRectPng,
  scoreAnswer,
  verifyTempPngPurge,
} from "./desktop-vision-gate.ts";

describe("desktop-vision-gate helpers", () => {
  test("renders valid PNG fixtures with expected dimensions and bitmap text pixels", () => {
    const plain = renderSolidRectPng(
      64,
      32,
      [10, 20, 30],
      [{ x: 4, y: 4, w: 8, h: 8, rgb: [255, 0, 0] }],
    );
    const labeled = renderSolidRectPng(
      64,
      32,
      [10, 20, 30],
      [{ x: 4, y: 4, w: 8, h: 8, rgb: [255, 0, 0] }],
      [{ x: 16, y: 8, text: "503", rgb: [255, 255, 255], scale: 2 }],
    );
    expect(
      labeled.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe(true);
    expect(labeled.readUInt32BE(16)).toBe(64);
    expect(labeled.readUInt32BE(20)).toBe(32);
    expect(labeled.equals(plain)).toBe(false);
  });

  test("builds four representative benchmark fixtures", () => {
    const fixtures = buildVisionFixtures();
    expect(fixtures.map((f) => f.id)).toEqual([
      "ui-layout",
      "terminal-error",
      "code-diff",
      "dense-dashboard",
    ]);
    for (const fixture of fixtures) {
      expect(fixture.png.length).toBeGreaterThan(100);
      expect(fixture.expectedTokens.length).toBeGreaterThan(0);
    }
  });

  test("computes p50/p95 and token scores accurately", () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([1000, 2000, 3000, 4000], 50)).toBe(2000);
    expect(percentile([1000, 2000, 3000, 4000], 95)).toBe(4000);
    expect(
      scoreAnswer("Error TS2345 on Service.ts line 419.", ["ts2345", "service.ts", "419"]),
    ).toBe(3);
  });

  test("verifies ephemeral temp PNG purge leaves zero files on disk", async () => {
    const png = buildVisionFixtures()[0]!.png;
    const result = await verifyTempPngPurge(png);
    expect(result).toEqual({
      tempFileCreated: true,
      fileMode: 0o600,
      tempFileRemovedAfterRead: true,
      bytesRead: png.length,
    });
  });
});
