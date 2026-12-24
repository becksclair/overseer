import { expect, test } from "bun:test";
import {
  createSteadyBox,
  placeLabel,
  projectOwnerBox,
  reticlePath,
  reticleSquare,
} from "./owner-overlay.ts";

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

test("the square has the whole head in it, with the hair and the chin", () => {
  const face = { left: 70, top: 30, width: 30, height: 40 };
  const square = reticleSquare(face, 184, 103.5);
  expect(square.side).toBeCloseTo(56);
  expect(square.left + square.side / 2).toBeCloseTo(85);
  expect(square.top).toBeLessThan(face.top - 0.28 * face.height);
  expect(square.top + square.side).toBeGreaterThan(face.top + 1.09 * face.height);
  expect(reticleSquare({ ...face, left: -20, top: -10 }, 184, 103.5)).toMatchObject({
    left: -33,
    top: -22,
  });
  expect(reticleSquare({ left: 80, top: 40, width: 4, height: 6 }, 184, 103.5).side).toBe(20);
});

test("the square of a face that fills the preview keeps the chin in it", () => {
  for (const height of [80, 95, 103]) {
    const { top, side } = reticleSquare({ left: 50, top: 0, width: 70, height }, 184, 103.5);
    expect(side).toBe(103.5);
    expect(top + side).toBeGreaterThanOrEqual(height);
  }
});

const at = (x: number, size = 0.3) => ({
  xMin: x - size / 3,
  xMax: x + size / 3,
  yMin: 0.5 - size / 2,
  yMax: 0.5 + size / 2,
});
const middle = ({ xMin, xMax }: { xMin: number; xMax: number }) => (xMin + xMax) / 2;

const spread = (values: number[]) => Math.max(...values) - Math.min(...values);

test("the mark of a still face hardly trembles", () => {
  const steady = createSteadyBox();
  const shown = Array.from({ length: 60 }, (_, i) =>
    steady(at(0.5 + (i % 2 ? 0.002 : -0.002), i % 3 ? 0.3 : 0.32), i * 67),
  ).slice(30);
  expect(spread(shown.map(middle))).toBeLessThan(0.0016);
  expect(spread(shown.map(({ yMin, yMax }) => yMax - yMin))).toBeLessThan(0.006);
});

test("the mark of a moving face stays on it and grows with it", () => {
  const steady = createSteadyBox();
  for (let i = 0; i < 30; i++) {
    const face = at(0.1 + i * 0.027, 0.2 + i * 0.01);
    const shown = steady(face, i * 67);
    expect(Math.abs(middle(shown) - middle(face))).toBeLessThan(0.1 * (face.xMax - face.xMin));
    expect((shown.yMax - shown.yMin) / (face.yMax - face.yMin)).toBeGreaterThan(0.9);
  }
});

test("the same picture shown again does not move or resize the mark", () => {
  const steady = createSteadyBox();
  for (let i = 0; i < 20; i++) {
    const first = steady(at(0.3 + i * 0.01, 0.3 + (i % 2) * 0.03), i * 67);
    expect(steady(at(0.3 + i * 0.01, 0.3 + (i % 2) * 0.03), i * 67)).toEqual(first);
  }
});

type Face = ReturnType<typeof projectOwnerBox>;

test("the square of a mostly cropped face stays off the face next to it", () => {
  const [owner, other] = [
    { xMin: 0.4, yMin: 0.21, xMax: 0.6, yMax: 0.35 },
    { xMin: 0.42, yMin: 0.36, xMax: 0.58, yMax: 0.49 },
  ].map((box) => projectOwnerBox(box, 720, 1280, 180, 101)) as [Face, Face];
  const square = reticleSquare(owner, 180, 101);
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
