import { expect, test } from "bun:test";
import { createFaceMarks } from "./face-marks.ts";

const face = (x: number, size = 0.1) => ({
  xMin: x - size / 2,
  xMax: x + size / 2,
  yMin: 0.4,
  yMax: 0.4 + 1.8 * size,
});
const PICTURE_MS = 67;

/** Each picture has its faces, and where the owner is marked in it. */
function play(pictures: { faces: number[]; faint?: [number, number][]; owner?: number }[]) {
  const marks = createFaceMarks();
  return pictures.map(({ faces, faint = [], owner }, i) => {
    const capturedAtMs = i * PICTURE_MS;
    marks.look(
      capturedAtMs,
      faces.map((x) => face(x)),
      faint.map(([x, size]) => face(x, size)),
    );
    marks.own({ capturedAtMs, ...(owner === undefined ? {} : { box: face(owner) }) });
    return marks.marks().map(({ id, box }) => ({ id, x: (box.xMin + box.xMax) / 2 }));
  });
}
const places = (shown: { x: number }[][]) =>
  shown.map((marks) => marks.map(({ x }) => Number(x.toFixed(2))));

test("marks a face from the second picture on, so a single mistake is not marked", () => {
  expect(places(play([{ faces: [0.3] }, { faces: [0.31] }]))).toEqual([[], [0.31]]);
  expect(places(play([{ faces: [0.3] }, { faces: [0.8] }, { faces: [] }]))).toEqual([[], [], []]);
});

test("keeps one mark on a face that the camera turns past or that is missed for a moment", () => {
  const shown = play([
    { faces: [0.2, 0.7] },
    { faces: [0.8, 0.3] },
    { faces: [] },
    { faces: [0.35, 0.85] },
  ]);
  expect(places(shown)).toEqual([[], [0.8, 0.3], [0.8, 0.3], [0.35, 0.85]]);
  expect(new Set(shown.flat().map(({ id }) => id)).size).toBe(2);
});

test("a face that is somewhere else after a fast turn leaves no mark behind", () => {
  const shown = play([{ faces: [0.3] }, { faces: [0.3] }, { faces: [0.7] }, { faces: [0.7] }]);
  expect(places(shown)).toEqual([[], [0.3], [], [0.7]]);
});

test("a face that is gone loses its mark after a moment", () => {
  const gone = play([
    { faces: [0.3] },
    { faces: [0.3] },
    ...Array.from({ length: 4 }, () => ({ faces: [] })),
  ]);
  expect(places(gone).slice(-2)).toEqual([[0.3], []]);
});

test("the owner has only the owner's mark, and a neutral one before and after it", () => {
  const shown = play([
    { faces: [0.3, 0.7] },
    { faces: [0.3, 0.7] },
    { faces: [0.3, 0.7], owner: 0.3 },
    { faces: [0.4, 0.7], owner: 0.4 },
    { faces: [0.4, 0.7] },
  ]);
  expect(places(shown).slice(1)).toEqual([[0.3, 0.7], [0.7], [0.7], [0.4, 0.7]]);
});

test("a comparison that ends late does not put a second mark on the moving owner", () => {
  const marks = createFaceMarks();
  for (const [i, x] of [0.3, 0.36, 0.42].entries()) marks.look(i * PICTURE_MS, [face(x)], []);
  marks.own({ capturedAtMs: PICTURE_MS, box: face(0.36) });
  expect(marks.marks()).toEqual([]);
});

test("nothing stays behind the owner who turns away while they move", () => {
  const shown = play([
    { faces: [0.3], owner: 0.3 },
    { faces: [0.34], owner: 0.34 },
    { faces: [], owner: 0.4 },
    { faces: [], owner: 0.46 },
    { faces: [] },
  ]);
  expect(places(shown)).toEqual([[], [], [], [], []]);
});

test("a faint face has a mark, unless it is in line with somebody", () => {
  const alone = { faces: [], faint: [[0.3, 0.1]] as [number, number][] };
  expect(places(play([alone, alone]))).toEqual([[], [0.3]]);
  const guest: [number, number][] = [
    [0.32, 0.3],
    [0.8, 0.1],
  ];
  const beside = { faces: [0.3], faint: guest };
  expect(places(play([beside, beside]))).toEqual([[], [0.3, 0.8]]);
  const turned = { faces: [], faint: guest, owner: 0.3 };
  expect(places(play([turned, turned, turned])).at(-1)).toEqual([0.8]);
});
