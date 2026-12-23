import { expect, test } from "bun:test";
import { createHeadPlace } from "./head-place.ts";

const at = (x: number, size = 0.3) => ({
  xMin: x - size / 3,
  xMax: x + size / 3,
  yMin: 0.5 - size / 2,
  yMax: 0.5 + size / 2,
});
const found = (x: number, size = 0.3, sideOn = false) => ({ faceBox: at(x, size), sideOn });
/** A face in the middle, this far down. */
const up = (y: number, size = 0.24) => ({
  ...at(0.5, size),
  yMin: y - size / 2,
  yMax: y + size / 2,
});
const middle = (box: { xMin: number; xMax: number } | null) => (box!.xMin + box!.xMax) / 2;
const height = (box: { yMin: number; yMax: number } | null) => box!.yMax - box!.yMin;

test("a hand that pulls the head along does not move the mark off a visible face", () => {
  const place = createHeadPlace(at(0.5), 0);
  for (let i = 1; i < 20; i++) {
    const { box, around } = place.see(at(0.5 - (i % 5) * 0.03, 0.4), [found(0.5)], i * 33);
    expect(middle(box)).toBeCloseTo(0.5);
    expect(height(box)).toBeCloseTo(0.3);
    expect(around).toEqual(box!);
  }
});

test("a covered face stays where it was, also when the head was off, and comes back in place", () => {
  const place = createHeadPlace(at(0.5), 0);
  place.see(at(0.42, 0.4), [found(0.5)], 33);
  let { box, around } = place.see(at(0.42, 0.4), [], 66);
  expect(middle(box)).toBeCloseTo(0.5);
  expect(height(box)).toBeCloseTo(0.3);
  for (let i = 3; i < 9; i++) ({ box } = place.see(at(0.36, 0.42), [], i * 33));
  ({ box, around } = place.see(at(0.36, 0.42), [found(0.5)], 300));
  expect(around).toEqual(box!);
  for (let i = 0; i < 40; i++) ({ box } = place.see(at(0.5), [found(0.5)], 333 + i * 33));
  expect(middle(box)).toBeCloseTo(0.5);
});

test("an arm in front of the face does not move or resize the mark", () => {
  const place = createHeadPlace(at(0.5), 0);
  for (let i = 1; i < 10; i++) place.see(at(0.5), [found(0.5)], i * 33);
  for (let i = 10; i < 70; i++) {
    const { box } = place.see(at(0.5 + 0.05 * Math.sin(i / 4), i % 2 ? 0.2 : 0.36), [], i * 33);
    expect(middle(box)).toBeCloseTo(0.5);
    expect(height(box)).toBeCloseTo(0.3);
  }
});

test("a head that nobody can find has no place, but an arm that hid all of it changes nothing", () => {
  const place = createHeadPlace(at(0.3), 0);
  for (let i = 1; i < 12; i++) place.see(at(0.3), [found(0.3)], i * 33);
  for (let i = 12; i < 20; i++) expect(place.see(null, [], i * 33).box).toBeNull();
  const { box, covered } = place.see(at(0.33, 0.4), [], 660);
  expect(covered).toBeTrue();
  expect(middle(box)).toBeCloseTo(0.3);
  expect(height(box)).toBeCloseTo(0.3);
});

test("half a face, while the arm arrives, does not make the mark smaller", () => {
  const place = createHeadPlace(at(0.5), 0);
  for (let i = 1; i < 10; i++) place.see(at(0.5), [found(0.5)], i * 33);
  const sizes = [0.26, 0.24, 0.21].map((size, i) =>
    height(place.see(at(0.5), [found(0.5, size)], 330 + i * 33).box),
  );
  expect(Math.min(...sizes)).toBeGreaterThan(0.26);
  let box = null;
  for (let i = 13; i < 30; i++) ({ box } = place.see(at(0.5, 0.2), [], i * 33));
  expect(height(box)).toBeCloseTo(0.3);
});

test("a face pulled aside by the arriving arm does not move the mark along", () => {
  const place = createHeadPlace(at(0.5), 0);
  for (let i = 1; i < 12; i++) place.see(at(0.5), [found(0.5)], i * 33);
  for (const [i, x] of [0.51, 0.53, 0.55].entries()) place.see(at(x), [found(x)], 396 + i * 33);
  let box = null;
  for (let i = 15; i < 40; i++) ({ box } = place.see(at(0.58), [], i * 33));
  expect(middle(box)).toBeCloseTo(0.5);
});

test("does not take a chest for the head once the head has left the picture", () => {
  const place = createHeadPlace(at(0.2), 0);
  for (let i = 1; i < 12; i++) place.see(at(0.2 + i * 0.02), [found(0.2 + i * 0.02)], i * 33);
  expect(place.see(at(0.44, 0.5), [], 396).box).toBeNull();
  expect(place.see(null, [], 429).box).toBeNull();
  expect(place.see(at(0.75), [], 462).box).toBeNull();
  expect(place.see(at(0.45), [], 495).box).not.toBeNull();
  expect(place.see(at(0.75), [found(0.46)], 528).box).not.toBeNull();
});

test("someone who shot up out of the picture only comes back with a face, not as their chest", () => {
  const seen = [0.77, 0.77, 0.77, 0.77, 0.69, 0.59, 0.44, 0.27, 0.12];
  const place = createHeadPlace(up(0.77), 0);
  seen.forEach((y, i) => place.see(up(y), [{ faceBox: up(y), sideOn: false }], 33 * (i + 1)));
  // The follower loses the head, then finds the neck where the head went out, and goes down with it.
  const chest = [null, null, 0.15, 0.15, 0.15, 0.2, 0.25, 0.3, 0.3, 0.3];
  chest.forEach((y, i) => {
    const { box } = place.see(y === null ? null : up(y), [], 33 * (seen.length + 1 + i));
    expect(box).toBeNull();
  });
  const back = { faceBox: up(0.2), sideOn: false };
  expect(place.see(up(0.2), [back], 700).box).not.toBeNull();
});

test("a chest does not come back either for someone who sat still until just before", () => {
  for (const every of [33, 67]) {
    const place = createHeadPlace(up(0.5), 0);
    let ms = 0;
    const see = (y: number | null, face = false) =>
      place.see(
        y === null ? null : up(y),
        face ? [{ faceBox: up(y!), sideOn: false }] : [],
        (ms += every),
      );
    for (let i = 0; i < 12; i++) see(0.5, true);
    for (const y of [0.48, 0.42, 0.29, 0.16]) see(y, true);
    see(null);
    for (let i = 0; i < 6; i++) expect(see(0.34).box).toBeNull();
    expect(see(0.34, true).box).not.toBeNull();
  }
});

test("someone who goes up fast and stops at the edge keeps the mark while the head is followed", () => {
  const place = createHeadPlace(up(0.75), 0);
  const seen = [0.75, 0.75, 0.75, 0.75, 0.68, 0.46, 0.21];
  seen.forEach((y, i) => place.see(up(y), [{ faceBox: up(y), sideOn: false }], 67 * (i + 1)));
  for (let i = 8; i < 40; i++) expect(place.see(up(0.15), [], 67 * i).box).not.toBeNull();
});

test("someone who left at the bottom is found again wherever their face comes back", () => {
  const place = createHeadPlace(up(0.55), 0);
  let i = 0;
  const see = (y: number | null, faces: number[] = []) =>
    place.see(
      y === null ? null : up(y),
      faces.map((face) => ({ faceBox: up(face), sideOn: false })),
      67 * ++i,
    );
  for (const y of [0.55, 0.55, 0.6, 0.7, 0.88]) see(y, [y]);
  for (let n = 0; n < 4; n++) expect(see(null).box).toBeNull();
  // Two faces say nothing about who came back.
  expect(see(0.9, [0.2, 0.5]).box).toBeNull();
  const back = see(0.9, [0.45]).box!;
  expect((back.yMin + back.yMax) / 2).toBeCloseTo(0.45);
});

test("someone who slowly drifts halfway out of the picture comes back without a face", () => {
  const place = createHeadPlace(up(0.1), 0);
  for (let i = 1; i < 25; i++) place.see(up(0.1 - i * 0.005), [], i * 33);
  expect(place.see(null, [], 25 * 33).box).toBeNull();
  expect(place.see(up(-0.02), [], 26 * 33).box).not.toBeNull();
});

test("an arm that hides someone who sits at the edge does not make them leave", () => {
  const place = createHeadPlace(up(0.1), 0);
  const see = (y: number | null, i: number, face = false) =>
    place.see(y === null ? null : up(y), face ? [{ faceBox: up(y!), sideOn: false }] : [], i * 33);
  for (let i = 1; i < 12; i++) see(0.1, i, true);
  // The arriving arm pulls at the last faces.
  see(0.08, 12, true);
  see(0.05, 13, true);
  for (let i = 14; i < 20; i++) see(null, i);
  const { box, covered } = see(0.1, 20);
  expect(box).not.toBeNull();
  expect(covered).toBeTrue();
});

test("someone who drifts slowly and is out of sight for a second comes back without a face", () => {
  const place = createHeadPlace(at(0.6), 0);
  for (let i = 1; i < 12; i++) place.see(at(0.6 + i * 0.01), [found(0.6 + i * 0.01)], i * 33);
  for (let i = 12; i < 72; i++) expect(place.see(null, [], i * 33).box).toBeNull();
  expect(place.see(at(0.72), [], 72 * 33).box).not.toBeNull();
});

test("keeps the head of someone whose face the edge of the picture cut off first", () => {
  const place = createHeadPlace(at(0.5), 0);
  for (let i = 1; i < 12; i++) place.see(at(0.5), [found(0.5)], i * 33);
  for (const [i, size] of [0.26, 0.21, 0.17, 0.14].entries())
    place.see(at(0.5, size), [found(0.5, size)], 396 + i * 33);
  for (let i = 16; i < 30; i++) expect(place.see(at(0.5, 0.33), [], i * 33).box).not.toBeNull();
});

test("goes along when a covered head leaves, was on the move, or is only turned away", () => {
  const still = () => {
    const place = createHeadPlace(at(0.3), 0);
    for (let i = 1; i < 10; i++) place.see(at(0.3), [found(0.3)], i * 33);
    return place;
  };
  let place = still();
  let box = null;
  for (let i = 1; i < 60; i++) ({ box } = place.see(at(0.3 + i * 0.01), [], 300 + i * 33));
  expect(middle(box)).toBeWithin(0.86, 0.9);

  place = createHeadPlace(at(0.3), 0);
  for (let i = 1; i < 10; i++) place.see(at(0.3 + i * 0.01), [found(0.3 + i * 0.01)], i * 33);
  expect(middle(place.see(at(0.4), [], 330).box)).toBeCloseTo(0.4);

  place = still();
  for (let i = 1; i < 60; i++)
    ({ box } = place.see(at(0.36), [found(0.36, 0.3, true)], 300 + i * 33));
  expect(middle(box)).toBeCloseTo(0.36, 1);
});

test("the change from one source to the other never jumps", () => {
  const place = createHeadPlace(at(0.3), 0);
  let last = 0.3;
  for (let i = 1; i < 90; i++) {
    const x = 0.3 + i * 0.004;
    const faces = i % 30 < 15 ? [found(x)] : [];
    const { box } = place.see(at(x + 0.05), faces, i * 33);
    expect(Math.abs(middle(box) - last)).toBeLessThan(0.015);
    last = middle(box);
  }
});

test("without a face it goes with the head, and tells when that is out of sight", () => {
  const place = createHeadPlace(at(0.3), 0);
  let box = null;
  for (let i = 1; i < 120; i++) ({ box } = place.see(at(0.3 + i * 0.004), [], i * 33));
  expect(middle(box)).toBeCloseTo(0.3 + 119 * 0.004, 2);
  expect(place.see(null, [], 4000)).toEqual({ box: null, covered: false });
  expect(middle(place.see(null, [found(0.78)], 4033).box)).toBeCloseTo(0.78);
});

test("only steers by a face of this head that is not turned away", () => {
  for (const faces of [[found(0.5, 0.3, true)], [found(0.9)], [found(0.5, 0.12)]]) {
    const place = createHeadPlace(at(0.5), 0);
    expect(place.see(at(0.5), faces, 33).around).toBeUndefined();
  }
});
