import { expect, test } from "bun:test";
import { framingOf, photoScene } from "./photo-scene.ts";

/** Who is cut off once the owner has gone so far to their left. */
function cutOff(leftCm: number) {
  const scene = photoScene({ evidence: "", note: () => {} });
  expect(scene.framing().faces[0]!.cutOff).toEqual(["left"]);
  scene.move({ owner: { leftCm, closerCm: 0 }, friend: { leftCm: 0, closerCm: 0 } });
  return scene.framing().faces.map((face) => face.cutOff);
}
const at = (away: number) => framingOf([{ left: 0, away }]).faces[0]!;

test("only a step to their own left brings the one who is cut off into the picture", () => {
  expect(cutOff(25)).toEqual([undefined, undefined]);
  // Towards their right they are no longer seen at all.
  expect(cutOff(-25)).toEqual([undefined]);
});

test("whoever comes closer gets bigger, until the head leaves the picture", () => {
  expect(at(100).faceHeight).toBeGreaterThan(at(150).faceHeight);
  expect(at(100).cutOff).toBeUndefined();
  expect(at(50).cutOff).toContain("top");
});

test("from twice as far with twice the zoom a face is as big, and cut off when the zoom is too much", () => {
  const far = { left: 0, away: 200 };
  expect(framingOf([far], 2).faces).toEqual(framingOf([{ left: 0, away: 100 }]).faces);
  expect(framingOf([far], 4).faces[0]!.cutOff).toContain("top");
});
