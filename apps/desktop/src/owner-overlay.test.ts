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

test("the square surrounds the face, stays centered on it and ignores small changes in size", () => {
  const face = { left: 70, top: 30, width: 30, height: 40 };
  const square = reticleSquare(face, 184, 103.5);
  expect(square.side).toBeCloseTo(53.2);
  expect(square.left + square.side / 2).toBeCloseTo(85);
  expect(square.top + square.side / 2).toBeCloseTo(50);
  expect(reticleSquare({ ...face, height: 41 }, 184, 103.5, 53.2).side).toBe(53.2);
  expect(reticleSquare({ ...face, height: 46 }, 184, 103.5, 53.2).side).toBeCloseTo(61.18);
  expect(reticleSquare({ ...face, left: -20, top: -10 }, 184, 103.5)).toMatchObject({
    left: -31.6,
    top: -16.6,
  });
  expect(reticleSquare({ ...face, height: 103 }, 184, 103.5).side).toBe(103.5);
  expect(reticleSquare({ left: 80, top: 40, width: 4, height: 6 }, 184, 103.5)).toEqual({
    left: 72,
    top: 33,
    side: 20,
  });
});

type Face = ReturnType<typeof projectOwnerBox>;

test("the square of a mostly cropped face stays off the face next to it", () => {
  const [owner, other] = [
    { xMin: 0.4, yMin: 0.21, xMax: 0.6, yMax: 0.35 },
    { xMin: 0.42, yMin: 0.36, xMax: 0.58, yMax: 0.49 },
  ].map((box) => projectOwnerBox(box, 720, 1280, 180, 101)) as [Face, Face];
  const square = reticleSquare(owner, 180, 101);
  expect(square.top + square.side / 2).toBeCloseTo(owner.top + owner.height / 2);
  expect(square.top + square.side).toBeLessThan(other.top + other.height / 2);
});

const spotAt = (left: number, shown?: "left" | "right") =>
  placeLabel({ left, top: 20, side: 50 }, 184, 103.5, shown).spot;

test("a face at the limit does not flip the label back and forth", () => {
  const limit = 184 - 50 - 3 - (102.5 * 8) / 23;
  expect(spotAt(limit - 0.5)).toBe("right");
  expect(spotAt(limit + 0.5, "right")).toBe("left");
  expect(spotAt(limit - 0.5, "left")).toBe("left");
  expect(spotAt(limit - 7, "left")).toBe("right");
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
      for (let left = -side / 2; left <= vw - side / 2; left += 7)
        for (let top = -side / 2; top <= vh - side / 2; top += 7) {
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
