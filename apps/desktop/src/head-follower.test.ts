import { expect, test } from "bun:test";
import {
  faceOn,
  headAround,
  headWith,
  LOOKS_SIZE,
  looksInput,
  readHead,
  searchAround,
  SEARCH_SIZE,
  searchInput,
} from "./head-follower.ts";

const width = 640;
const height = 360;
const head = { x: 270, y: 130, width: 100, height: 100 };

/** Black, with one gray square of ten pixels around this point. */
function picture(x: number, y: number) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let row = y - 5; row < y + 5; row++)
    rgba.fill(200, (row * width + x - 5) * 4, (row * width + x + 5) * 4);
  return { rgba, width, height };
}

/** Where the bright square is in a cut, from 0 to 1. */
function brightest(input: Float32Array, size: number) {
  let [x, y, total] = [0, 0, 0];
  for (let i = 0; i < size * size; i++)
    if (input[i]! > 0) {
      x += (i % size) + 0.5;
      y += Math.floor(i / size) + 0.5;
      total++;
    }
  return [x / total / size, y / total / size] as const;
}

test("cuts squares around the head, also past the edge of the picture", () => {
  const [x, y] = brightest(looksInput(picture(370, 180), head), LOOKS_SIZE);
  expect(x).toBeCloseTo(0.75, 1);
  expect(y).toBeCloseTo(0.5, 1);

  const corner = searchInput(picture(10, 10), { x: -50, y: -50, width: 100, height: 100 });
  const [farX, farY] = brightest(corner, SEARCH_SIZE);
  expect(farX).toBeCloseTo(0.525, 2);
  expect(farY).toBeCloseTo(0.525, 2);
});

/** Answers of the model with these scores, and a head of a quarter by half the searched square. */
const maps = (cells: Record<number, number>) => {
  const [sure, sizes, offsets] = [256, 512, 512].map((n) => new Float32Array(n));
  for (const [cell, score] of Object.entries(cells)) sure![Number(cell)] = score;
  sizes!.fill(0.25, 0, 256).fill(0.5, 256);
  offsets!.fill(0.5);
  return { output1: { data: sure! }, output2: { data: sizes! }, output3: { data: offsets! } };
};

test("reads the best place in picture coordinates and prefers the near one", () => {
  const near = 8 * 16 + 9;
  const found = readHead(maps({ [near]: 0.8, 0: 0.9 }), head);
  expect(found.score).toBeWithin(0.7, 0.8);
  expect(found.head.width).toBeCloseTo(100);
  expect(found.head.height).toBeCloseTo(200);
  // Middle of cell 9, 8 of 16 in a square of 400 around 320, 180.
  expect(found.head.x + 50).toBeCloseTo(120 + 9.5 * 25);
  expect(found.head.y + 100).toBeCloseTo(-20 + 8.5 * 25);
  expect(() => readHead({}, head)).toThrow();
});

test("a face gives a head around it, and a head gives the place of its face", () => {
  const around = headAround({ xMin: 0.4, xMax: 0.5, yMin: 0.3, yMax: 0.5 }, { ...picture(9, 9) });
  expect(around.width).toBeCloseTo(108);
  expect(around.x + 54).toBeCloseTo(288);
  expect(around.y).toBeLessThan(0.3 * height);

  const face = faceOn(head, { width, height });
  expect((face.xMin + face.xMax) / 2).toBeCloseTo(0.5);
  expect(face.yMin * height).toBeGreaterThan(head.y);
  expect(face.yMax * height).toBeLessThan(head.y + head.height);
  const back = headWith(face, { width, height });
  for (const key of ["x", "y", "width", "height"] as const)
    expect(back[key]).toBeCloseTo(head[key]);
});

test("the search drifts after a small move and goes along with a real one", () => {
  const small = searchAround(head, { ...head, x: head.x + 2 });
  expect(small.x - head.x).toBeWithin(0.1, 0.6);
  const far = { x: head.x + 60, y: head.y, width: 90, height: 110 };
  const moved = searchAround(head, far);
  for (const key of ["x", "y", "width", "height"] as const)
    expect(moved[key]).toBeCloseTo(far[key]);
});
