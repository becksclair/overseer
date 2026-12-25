import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { createOwnerTracker } from "@overseer/camera-vision";
import { createHeadPlace } from "./head-place.ts";

ownClock();

const at = (x: number, size = 0.3) => ({
  xMin: x - size / 3,
  xMax: x + size / 3,
  yMin: 0.5 - size / 2,
  yMax: 0.5 + size / 2,
});
const found = (x: number, size = 0.3, sideOn = false) => ({ faceBox: at(x, size), sideOn });
const up = (y: number) => ({ xMin: 0.42, xMax: 0.58, yMin: y - 0.11, yMax: y + 0.11 });
const closer = (x: number, y: number, size: number) => ({
  xMin: x - size / 3,
  xMax: x + size / 3,
  yMin: y - size / 2,
  yMax: y + size / 2,
});
const middle = (box: { xMin: number; xMax: number } | null) => (box!.xMin + box!.xMax) / 2;
const level = (box: { yMin: number; yMax: number } | undefined) => (box!.yMin + box!.yMax) / 2;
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

test("a follower that takes a chest for the head after it left the picture gets no place", () => {
  const place = createHeadPlace(up(0.75), 0);
  let i = 0;
  // Stands up fast. The follower stays with the head until its middle is outside the picture.
  for (const y of [0.72, 0.58, 0.41, 0.25, 0.11])
    place.see(up(y), [{ faceBox: up(y), sideOn: false }], ++i * 33);
  expect(place.see(up(0.05), [], ++i * 33).box).not.toBeNull();
  for (let step = 0; step < 74; step++)
    expect(
      place.see(up(step ? 0.17 + Math.min(0.26, step * 0.02) : -0.03), [], ++i * 33).box,
    ).toBeNull();

  const back = { xMin: 0.2, xMax: 0.36, yMin: 0.6, yMax: 0.82 };
  const seen = place.see(up(0.43), [{ faceBox: back, sideOn: false }], ++i * 33);
  expect(middle(seen.box)).toBeCloseTo(0.28);
  expect(seen.around).toEqual(seen.box!);
});

test("a head that sat still near the edge and then left gets no place on a chest either", () => {
  for (const speed of [0.02, 0.04, 0.08]) {
    const place = createHeadPlace(up(0.14), 0);
    let i = 0;
    while (i < 12) place.see(up(0.14), [{ faceBox: up(0.14), sideOn: false }], ++i * 33);
    let covered = false;
    // The face goes first, so this looks like a hand in front of it, until the head is gone.
    for (let y = 0.14 - speed; y > -0.06; y -= speed)
      covered = place.see(up(y), [], ++i * 33).covered || covered;
    expect(covered).toBeTrue();
    for (let step = 0; step < 60; step++)
      expect(place.see(up(0.12 + step * 0.005), [], ++i * 33).box, `${speed}`).toBeNull();
  }
});

test("a hand that pulls the follower out at the side does not take the mark off a covered face", () => {
  const place = createHeadPlace(at(0.12), 0);
  let i = 0;
  while (i < 12) place.see(at(0.12), [found(0.12)], ++i * 33);
  for (let x = 0.12; x > -0.05; x -= 0.03)
    expect(place.see(at(x), [], ++i * 33).box).not.toBeNull();
  for (let step = 0; step < 30; step++)
    expect(place.see(at(0.06), [], ++i * 33).box).not.toBeNull();
});

test("someone who comes back closer and turns away is not judged by the size of that chest", () => {
  const place = createHeadPlace(up(0.75), 0);
  let i = 0;
  for (const y of [0.72, 0.58, 0.41, 0.25, 0.11])
    place.see(up(y), [{ faceBox: up(y), sideOn: false }], ++i * 33);
  for (const y of [0.05, -0.03, 0.2, 0.25]) place.see(up(y), [], ++i * 33);
  // Back in the picture, closer and walking. The follower only knows that a picture later.
  for (const x of [0.3, 0.33]) {
    const face = closer(x, 0.45, 0.33);
    place.see(x === 0.3 ? up(0.25) : face, [{ faceBox: face, sideOn: false }], ++i * 33);
  }
  for (let step = 1; step < 20; step++) {
    const seen = place.see(closer(0.33 + step * 0.02, 0.45, 0.33), [], ++i * 33);
    expect(seen.box).not.toBeNull();
    expect(height(seen.box)).toBeCloseTo(0.33, 1);
  }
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

test("a face that is turned away brings a mark on the neck back up, without a jump", () => {
  const place = createHeadPlace(up(0.38), 0);
  const plain = createHeadPlace(up(0.38), 0);
  // Sits down and looks aside. The follower goes on down to the neck and stays there.
  let i = 0;
  for (const y of [0.38, 0.4, 0.43, 0.46, 0.48, 0.48])
    for (const each of [place, plain]) each.see(up(y), [], (i += 1) * 16);
  let last = level(place.see(up(0.48), [], ++i * 16).mark);
  plain.see(up(0.48), [], i * 16);
  expect(last).toBeGreaterThan(0.46);
  for (let step = 0; step < 60; step++) {
    const { mark, ...seen } = place.see(up(0.48), [{ faceBox: up(0.38), sideOn: true }], ++i * 16);
    const { mark: _, ...without } = plain.see(up(0.48), [], i * 16);
    expect(seen).toEqual(without);
    expect(Math.abs(level(mark) - last)).toBeLessThan(0.02);
    last = level(mark);
  }
  expect(last).toBeCloseTo(0.38, 2);
});

test("the mark does not go past the face when the followed head gets there by itself", () => {
  const place = createHeadPlace(up(0.38), 0);
  const turned = [{ faceBox: up(0.38), sideOn: true }];
  let i = 0;
  for (const y of [0.4, 0.43, 0.46, 0.48]) place.see(up(y), turned, ++i * 33);
  while (i < 40) place.see(up(0.48), turned, ++i * 33);
  while (i < 60) expect(level(place.see(up(0.38), turned, ++i * 33).mark)).toBeGreaterThan(0.37);
});

test("a turned face that just turns up, or one of two, does not move the mark", () => {
  const above = { faceBox: { ...at(0.5), yMin: 0.21, yMax: 0.51 }, sideOn: true };
  for (const faces of [[above], [found(0.5, 0.3, true), above], [found(0.8, 0.3, true)]]) {
    const place = createHeadPlace(at(0.5), 0);
    let i = 0;
    while (i < 12) place.see(at(0.5), [found(0.5)], ++i * 33);
    while (i < 24) place.see(at(0.5), [], ++i * 33);
    while (i < 54) {
      const { mark } = place.see(at(0.5), faces, ++i * 33);
      expect(middle(mark!)).toBeCloseTo(0.5);
      expect(level(mark)).toBeCloseTo(0.5);
    }
  }
});

test("a turned face that looks whole in one picture does not move the mark, one that stays whole does", () => {
  for (const whole of [1, 12]) {
    const place = createHeadPlace(at(0.5), 0);
    const guest = (sideOn: boolean) => [
      { faceBox: { ...at(0.5), yMin: 0.29, yMax: 0.59 }, sideOn },
    ];
    let i = 0;
    while (i < 24) place.see(at(0.5), i < 12 ? [found(0.5)] : [], ++i * 33);
    while (i < 40) place.see(at(0.5), guest(true), ++i * 33);
    for (const end = i + whole; i < end;) place.see(at(0.5), guest(false), ++i * 33);
    let far = 0;
    for (const end = i + 40; i < end;) {
      const { box, mark } = place.see(at(0.5), guest(true), ++i * 33);
      far = level(mark) - level(box!);
    }
    if (whole === 1) expect(far).toBeCloseTo(0);
    else expect(far).toBeLessThan(-0.04);
  }
});

test("a guest with a turned face cannot walk off with the mark of a turned back", () => {
  let ms = 0;
  const width = 0.2;
  const shown: { x: number; steers: boolean }[] = [];
  const tracker = createOwnerTracker({
    now: () => ms,
    send: async () => true,
    show: ({ state, box }) =>
      shown.push({ x: box ? middle(box) : NaN, steers: state === "tracking" }),
  });
  let place: ReturnType<typeof createHeadPlace> | undefined;
  const see = (sequence: number, faces: ReturnType<typeof found>[]) => {
    ms = sequence * 66;
    const seen = place?.see(at(0.5), faces, ms);
    const frame = {
      generation: 1,
      sequence,
      capturedAtMs: ms,
      atMs: ms,
      boxes: faces.map(({ faceBox }) => faceBox),
      ...(seen ? { head: seen.box, covered: seen.covered, mark: seen.mark } : {}),
    };
    const located = tracker.locate(frame);
    if (sequence === 1) tracker.verified(frame, 0);
    const next = tracker.headToFollow(frame);
    if (next !== undefined) place = next ? createHeadPlace(next, ms) : undefined;
    if (located) tracker.track(frame);
  };
  let sequence = 0;
  while (sequence < 15) see(++sequence, [found(0.5)]);
  while (sequence < 18) see(++sequence, [found(0.5, 0.3, true)]);
  expect(shown.at(-1)).toEqual({ x: expect.closeTo(0.5), steers: true });

  shown.length = 0;
  let away = 0.4;
  for (let step = 0; step < 150; step++) {
    see(++sequence, [found(0.5 + width * away, 0.3, true)]);
    if (away > 0.6) expect(shown.at(-1)?.steers).toBe(false);
    away = Math.min(1.2, away + 0.08);
  }
  expect(shown[0]?.steers).toBe(true);
  for (const { x, steers } of shown)
    if (steers) expect(Math.abs(x - 0.5)).toBeLessThanOrEqual(0.25 * width);
  tracker.stop();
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
