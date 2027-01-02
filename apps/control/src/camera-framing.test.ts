import { expect, test } from "bun:test";
import { SUPPORTED_VOICE_LOCALES, type VoiceLocale } from "@overseer/protocol";
import { inOwnTerms, PhotoFramingNotes } from "./camera-framing.ts";
import type { CameraReport, PhotoFraming } from "./photo-wire.ts";

const whole: PhotoFraming = {
  camera: "rear",
  zoom: 1,
  picture: "portrait",
  faces: [{ x: 0.4, y: 0.4, faceHeight: 0.2 }],
  leanDegrees: 0,
};
const cut: PhotoFraming = {
  ...whole,
  faces: [{ x: 0.95, y: 0.4, faceHeight: 0.2, cutOff: ["right"] }],
};
const seen = (measured: PhotoFraming): CameraReport => ({ type: "camera.framing", measured });

/** `hears` is whether notes get through, `isPause` whether nobody is speaking. */
function setup(state = { hears: true, isPause: true }, locale: VoiceLocale = "es-ES") {
  const notes: string[] = [];
  const cues: string[] = [];
  let now = 0;
  const framing = new PhotoFramingNotes({
    note: (_, text) => state.hears && !!notes.push(text),
    cue: (_, text) => state.hears && state.isPause && !!cues.push(text),
    locale: () => locale,
    now: () => now,
  });
  /** Whether she got the floor on it. */
  const report = (measured: PhotoFraming, after = 0) => {
    now += after;
    const before = cues.length;
    framing.report("call", seen(measured));
    return cues.length > before;
  };
  return { framing, notes, cues, report };
}

test("a camera without a photo to come tells nothing", () => {
  const { framing, notes, cues, report } = setup();
  report(cut);
  framing.expect("call", "photo")();
  report(cut);
  expect([...notes, ...cues]).toEqual([]);
});

test("a request that another one replaced does not end the directions", () => {
  const { framing, notes, report } = setup();
  const first = framing.expect("call", "first");
  const second = framing.expect("call", "second");
  first();
  report(cut);
  expect(notes).toHaveLength(1);
  second();
  report(whole, 60_000);
  expect(notes).toHaveLength(1);
});

test("what the numbers mean is said once, when it really got there", () => {
  const state = { hears: false, isPause: true };
  const { framing, notes, cues, report } = setup(state);
  framing.expect("call", "photo");
  expect(report(whole)).toBe(false);
  state.hears = true;
  report(whole);
  report(cut);
  expect(notes.map((text) => text.includes("leanDegrees (inclinación)"))).toEqual([true, false]);
  expect(cues).toHaveLength(1);
});

test("the same picture is not told again", () => {
  const { framing, notes, report } = setup();
  framing.expect("call", "photo");
  report(whole);
  report(whole, 4_000);
  report(whole, 4_000);
  expect(notes).toHaveLength(1);
  report({ ...whole, leanDegrees: 1 }, 4_000);
  expect(notes).toHaveLength(2);
});

test("she gets the floor for news, and for the same only while somebody is cut off", () => {
  const { framing, report } = setup();
  framing.expect("call", "photo");
  expect(report(cut)).toBe(true);
  expect(report(whole, 1_000)).toBe(false);
  expect(report(whole, 3_000)).toBe(true);
  // They stand still, more or less.
  const almost = { ...whole, faces: [{ x: 0.42, y: 0.4, faceHeight: 0.21 }], leanDegrees: 1 };
  expect(report(almost, 60_000)).toBe(false);
  expect(report(cut, 4_000)).toBe(true);
  expect(report(cut, 9_999)).toBe(false);
  expect(report(cut, 1)).toBe(true);
});

test("her turn says what it is for and not the numbers, also when nobody has moved", () => {
  for (const locale of SUPPORTED_VOICE_LOCALES) {
    const { framing, notes, cues, report } = setup(undefined, locale);
    framing.expect("call", "photo");
    report(cut);
    report(cut, 10_000);
    report(whole, 10_000);
    expect(notes).toHaveLength(2);
    const [first, again, moved] = cues;
    expect(cues).toHaveLength(3);
    expect(cues.join()).not.toMatch(/[\d{]/u);
    // The second time she also knows that her first words moved nobody.
    expect(again!.endsWith(first!)).toBe(true);
    expect(again!.length).toBeGreaterThan(first!.length);
    expect(moved).toBe(first);
  }
});

test("a turn that found no pause is given once there is one, and is not told meanwhile", () => {
  const state = { hears: true, isPause: false };
  const { framing, notes, report } = setup(state);
  framing.expect("call", "photo");
  expect(report(whole)).toBe(false);
  expect(report(whole, 700)).toBe(false);
  state.isPause = true;
  expect(report(whole, 700)).toBe(true);
  expect(report(whole, 60_000)).toBe(false);
  expect(notes).toHaveLength(1);
});

test("a picture that comes late ends only its own request", () => {
  const { framing, notes, cues, report } = setup();
  const taken = (upload: string) =>
    framing.report("call", { type: "camera.taken", measured: { upload, shots: 5 } });
  framing.expect("call", "first");
  framing.expect("call", "another");
  taken("first");
  // She hears of it, and the floor is for how they stand now.
  expect([notes.length, cues.length]).toEqual([1, 0]);
  expect(report(cut)).toBe(true);
  taken("another");
  expect([notes.length, cues.length]).toEqual([2, 2]);
  report(whole, 60_000);
  expect([notes.length, cues.length]).toEqual([2, 2]);
});

const at = (x: number, cutOff?: ("left" | "right" | "top")[]) => ({
  x,
  y: 0.4,
  faceHeight: 0.2,
  ...(cutOff && { cutOff }),
});
const terms = (...faces: PhotoFraming["faces"]) =>
  inOwnTerms({ ...whole, faces }).faces.map(({ ownSide, wayIn }) => [ownSide, wayIn]);

test("sides are those of the person who looks at the camera", () => {
  expect(terms(at(0.04, ["left"]), at(0.7))).toEqual([
    ["right", "to their own left"],
    ["left", undefined],
  ]);
  expect(terms(at(0.96, ["right", "top"]), at(0.5), at(0.2))).toEqual([
    ["left", "to their own right"],
    ["between the others", undefined],
    ["right", undefined],
  ]);
  expect(terms(at(0.5, ["left", "right"]))).toEqual([[undefined, undefined]]);
  expect(terms()).toEqual([]);
});
