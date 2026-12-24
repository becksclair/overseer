import { expect, test } from "bun:test";
import type { OwnerTrackObservation } from "@overseer/camera-vision";
import { createSightings } from "./owner-sighting.ts";

const box = { xMin: 0.4, xMax: 0.6, yMin: 0.3, yMax: 0.6 };
const at = (state: OwnerTrackObservation["state"], capturedAtMs: number) => ({
  state,
  capturedAtMs,
  box,
  generation: 1,
  sequence: capturedAtMs,
  atMs: capturedAtMs,
  trackId: 1,
});

test("a tilted face that fails its comparisons steers for a moment longer", () => {
  const report = createSightings();
  expect(report(at("tracking", 0), true)).toEqual({ box, inSight: true });
  expect(report(at("unsure", 100), true).box).toEqual(box);
  expect(report(at("unsure", 1_590), true).box).toEqual(box);
  expect(report(at("unsure", 1_610), true)).toEqual({ inSight: true });
  // A match starts the time again.
  report({ ...at("verified", 1_700), verifiedAtMs: 1_700 }, true);
  expect(report({ ...at("unsure", 1_800), verifiedAtMs: 1_700 }, true).box).toEqual(box);
  expect(report({ ...at("unsure", 1_810), verifiedAtMs: 1_700 }, false)).toEqual({ inSight: true });
});

test("a short gap without a new match does not start that time again", () => {
  const report = createSightings();
  const unsure = (ms: number) => report({ ...at("unsure", ms), verifiedAtMs: 0 }, true);
  expect(unsure(100).box).toEqual(box);
  report({ ...at("missing", 1_400), verifiedAtMs: 0 }, true);
  report({ ...at("tracking", 1_470), verifiedAtMs: 0 }, true);
  expect(unsure(1_700)).toEqual({ inSight: true });
  expect(report({ ...at("unsure", 1_800), verifiedAtMs: 1_750 }, true).box).toEqual(box);
});

test("a covered face stays in sight and never steers, whatever the mark says", () => {
  const report = createSightings();
  for (const state of ["missing", "unsure", "tracking"] as const)
    expect(report({ ...at(state, 100), covered: true }, true)).toEqual({ inSight: true });
});

test("a covered face and a waiting mark never steer", () => {
  const report = createSightings();
  expect(report(at("covered", 0), true)).toEqual({ inSight: true });
  expect(report(at("missing", 100), true)).toEqual({ inSight: false });
  expect(report(at("lost", 200), true)).toEqual({ inSight: false });
});
