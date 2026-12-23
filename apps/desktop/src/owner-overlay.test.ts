import { expect, test } from "bun:test";
import { placeLabel, projectOwnerBox, reticlePath, reticleSquare } from "./owner-overlay.ts";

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

test("the square surrounds the face, stays in the preview and ignores small changes in size", () => {
  const face = { left: 70, top: 30, width: 30, height: 40 };
  const square = reticleSquare(face, 184, 103.5);
  expect(square.side).toBeCloseTo(53.2);
  expect(square.left + square.side / 2).toBeCloseTo(85);
  expect(square.top + square.side / 2).toBeCloseTo(50);
  expect(reticleSquare({ ...face, height: 41 }, 184, 103.5, 53.2).side).toBe(53.2);
  expect(reticleSquare({ ...face, height: 46 }, 184, 103.5, 53.2).side).toBeCloseTo(61.18);
  expect(reticleSquare({ ...face, left: -20, top: -10 }, 184, 103.5)).toMatchObject({
    left: 0,
    top: 0,
  });
  expect(reticleSquare({ ...face, height: 103 }, 184, 103.5).side).toBe(103.5);
});

test("the label is beside the square and always inside the preview", () => {
  expect(placeLabel({ left: 20, top: 20, side: 50 }, 184, 103.5).x).toBeGreaterThan(50);
  expect(placeLabel({ left: 134, top: 20, side: 50 }, 184, 103.5).x).toBeLessThan(0);
  for (const [vw, vh] of [
    [184, 103.5],
    [99, 132],
    [640, 360],
  ] as const)
    for (let side = 16; side <= Math.min(vw, vh); side += 9)
      for (let left = 0; left <= vw - side; left += 7)
        for (let top = 0; top <= vh - side; top += 7) {
          const { x, y, scale } = placeLabel({ left, top, side }, vw, vh);
          expect(left + x).toBeGreaterThanOrEqual(-0.01);
          expect(top + y).toBeGreaterThanOrEqual(-0.01);
          expect(left + x + 102.5 * scale).toBeLessThanOrEqual(vw + 0.01);
          expect(top + y + 23 * scale).toBeLessThanOrEqual(vh + 0.01);
        }
});

test("the reticle fills exactly its square at every size", () => {
  for (const side of [20, 33, 45, 100, 500]) {
    const numbers = reticlePath(side)
      .replace(/h[^z]*z/g, "")
      .match(/-?\d+(\.\d+)?/g)!
      .map(Number);
    expect(Math.min(...numbers)).toBe(0);
    expect(Math.max(...numbers)).toBe(side);
  }
});
