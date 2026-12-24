import { expect, test } from "bun:test";
import { brighten, finderInput, readFaces } from "./face-finder.ts";

const COLUMNS = { 8: 80, 16: 40, 32: 20 } as const;
type Step = keyof typeof COLUMNS;

/** The model's answer for faces with a middle, a size and five points in its 640 pixel square. */
function answer(faces: { x: number; y: number; size: number; score: number; nose?: number }[]) {
  const outputs: Record<string, { data: Float32Array }> = {};
  for (const step of [8, 16, 32] as Step[])
    for (const [name, size] of [
      ["cls", 1],
      ["obj", 1],
      ["bbox", 4],
      ["kps", 10],
    ] as const)
      outputs[`${name}_${step}`] = { data: new Float32Array(COLUMNS[step] ** 2 * size) };
  for (const { x, y, size, score, nose = 0 } of faces) {
    const step = size < 40 ? 8 : 16;
    const [column, row] = [Math.floor(x / step), Math.floor(y / step)];
    const i = row * COLUMNS[step] + column;
    outputs[`cls_${step}`]!.data[i] = score;
    outputs[`obj_${step}`]!.data[i] = score;
    outputs[`bbox_${step}`]!.data.set(
      [x / step - column, y / step - row, Math.log(size / step), Math.log(size / step)],
      4 * i,
    );
    const points = [
      [-0.2, -0.1],
      [0.2, -0.1],
      [nose, 0.05],
      [-0.15, 0.2],
      [0.15, 0.2],
    ];
    outputs[`kps_${step}`]!.data.set(
      points.flatMap(([dx, dy]) => [
        (x + dx! * size) / step - column,
        (y + dy! * size) / step - row,
      ]),
      10 * i,
    );
  }
  return outputs;
}

test("finds small and large faces, largest first, in parts of the picture", () => {
  const { faces, faint } = readFaces(
    answer([
      { x: 100, y: 90, size: 24, score: 0.9 },
      { x: 400, y: 180, size: 120, score: 0.9 },
      { x: 500, y: 300, size: 80, score: 0.6 },
    ]),
    640,
    360,
    33,
  );
  expect(faces).toHaveLength(2);
  expect(faces[0]!.faceBox.xMin).toBeCloseTo(340 / 640, 4);
  expect(faces[0]!.faceBox.yMax).toBeCloseTo(240 / 360, 4);
  expect(faces[1]!.faceBox.xMin).toBeCloseTo(88 / 640, 4);
  // Too faint to compare, and only reported as a place to look at.
  expect(faint).toHaveLength(1);
  expect(faint[0]!.xMin).toBeCloseTo(460 / 640, 4);
});

test("reports one face once and stops at the limit", () => {
  const twice = answer([
    { x: 200, y: 200, size: 100, score: 0.95 },
    { x: 216, y: 200, size: 100, score: 0.8 },
  ]);
  expect(readFaces(twice, 640, 640, 33).faces).toHaveLength(1);
  const many = answer([100, 300, 500].map((x) => ({ x, y: 100, size: 30, score: 0.9 })));
  expect(readFaces(many, 640, 640, 2).faces).toHaveLength(2);
});

const side = (nose: number) =>
  readFaces(answer([{ x: 200, y: 200, size: 100, score: 0.9, nose }]), 640, 640, 33).faces[0]!
    .sideOn;

test("knows a face that is turned away from the camera", () => {
  expect([side(0), side(0.1), side(-0.3), side(0.5)]).toEqual([false, false, true, true]);
});

test("gives the model blue, green and red planes in its square", () => {
  const input = finderInput(new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 255]), 2, 1);
  const plane = 640 * 640;
  expect([input[0], input[plane], input[2 * plane]]).toEqual([3, 2, 1]);
  expect([input[1], input[plane + 1], input[2 * plane + 1], input[2]]).toEqual([6, 5, 4, 0]);
});

/** What an even picture of this brightness becomes. */
function lift(value: number) {
  const rgba = new Uint8ClampedArray(64 * 64 * 4).fill(value);
  const dark = brighten(rgba);
  return { dark, red: rgba[0]!, alpha: rgba[3]! };
}

test("brightens a dark picture, the darkest most, and leaves others alone", () => {
  expect(lift(60)).toEqual({ dark: false, red: 60, alpha: 60 });
  expect(lift(100)).toEqual({ dark: false, red: 100, alpha: 100 });
  expect(lift(20)).toEqual({ dark: true, red: 55, alpha: 20 });
  // Just below the limit it changes little, so a picture does not jump there.
  expect(lift(59).red).toBeLessThan(62);
});
