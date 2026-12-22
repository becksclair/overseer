import { expect, test } from "bun:test";
import { projectOwnerBox } from "./owner-overlay.ts";

test("the reticle follows centered cover cropping at every preview size", () => {
  for (const [w, h] of [
    [1280, 720],
    [720, 1280],
    [640, 480],
    [1080, 1080],
  ] as const) {
    for (const [vw, vh] of [
      [180, 101],
      [420, 236],
      [360, 640],
      [91, 91],
    ] as const) {
      const r = projectOwnerBox({ xMin: 0.3, yMin: 0.15, xMax: 0.7, yMax: 0.85 }, w, h, vw, vh);
      expect(r.left + r.width / 2).toBeCloseTo(vw / 2);
      expect(r.top + r.height / 2).toBeCloseTo(vh / 2);
      expect(r.width / r.height).toBeCloseTo((0.4 * w) / (0.7 * h));
      expect(Math.min(r.width / (0.4 * vw), r.height / (0.7 * vh))).toBeCloseTo(1);
    }
  }
});
