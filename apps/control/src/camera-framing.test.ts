import { expect, test } from "bun:test";
import { PhotoFramingNotes } from "./camera-framing.ts";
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

function setup(answer: () => "cued" | "noted" | false = () => "cued") {
  const told: { text: string; mayCue: boolean }[] = [];
  let now = 0;
  const notes = new PhotoFramingNotes({
    note: (_, text, mayCue) => {
      told.push({ text, mayCue });
      const said = answer();
      return said === "cued" && !mayCue ? "noted" : said;
    },
    locale: () => "es-ES",
    now: () => now,
  });
  const report = (measured: PhotoFraming, after = 0) => {
    now += after;
    notes.report("call", seen(measured));
    return told.at(-1)?.mayCue;
  };
  return { notes, told, report };
}

test("a camera without a photo to come tells nothing", () => {
  const { notes, told, report } = setup();
  report(cut);
  notes.expect("call", "photo")();
  report(cut);
  expect(told).toEqual([]);
});

test("a request that another one replaced does not end the directions", () => {
  const { notes, told, report } = setup();
  const first = notes.expect("call", "first");
  const second = notes.expect("call", "second");
  first();
  report(cut);
  expect(told).toHaveLength(1);
  second();
  report(whole, 60_000);
  expect(told).toHaveLength(1);
});

test("what the numbers mean is said once, when it really got there", () => {
  let arrives = false;
  const { notes, told, report } = setup(() => arrives && "cued");
  notes.expect("call", "photo");
  report(whole);
  arrives = true;
  report(whole);
  report(cut);
  const explains = told.map(({ text }) => text.includes("leanDegrees (inclinación)"));
  expect(explains).toEqual([true, true, false]);
});

test("the same picture is not told again", () => {
  const { notes, told, report } = setup();
  notes.expect("call", "photo");
  report(whole);
  report(whole, 4_000);
  report(whole, 4_000);
  expect(told).toHaveLength(1);
  report({ ...whole, leanDegrees: 1 }, 4_000);
  expect(told).toHaveLength(2);
});

test("she gets the floor for news, and for the same only while somebody is cut off", () => {
  const { notes, told, report } = setup();
  notes.expect("call", "photo");
  expect(report(cut)).toBe(true);
  expect(report(whole, 1_000)).toBe(false);
  expect(report(whole, 3_000)).toBe(true);
  // They stand still, more or less.
  const almost = { ...whole, faces: [{ x: 0.42, y: 0.4, faceHeight: 0.21 }], leanDegrees: 1 };
  expect(report(almost, 60_000)).toBe(false);
  expect(report(cut, 4_000)).toBe(true);
  report(cut, 5_000);
  expect(told.at(-1)!.mayCue).toBe(true);
  const before = told.length;
  report(cut, 4_999);
  expect(told).toHaveLength(before);
  report(cut, 1);
  expect(told).toHaveLength(before + 1);
});

test("a cue that found no pause is given again", () => {
  let said: "cued" | "noted" = "noted";
  const { notes, told, report } = setup(() => said);
  notes.expect("call", "photo");
  expect(report(whole)).toBe(true);
  expect(report(whole, 700)).toBe(true);
  said = "cued";
  expect(report(whole, 700)).toBe(true);
  expect(told).toHaveLength(3);
  report(whole, 60_000);
  expect(told).toHaveLength(3);
});

test("a picture that comes late ends only its own request", () => {
  const { notes, told, report } = setup();
  const taken = (upload: string) =>
    notes.report("call", { type: "camera.taken", measured: { upload, shots: 5 } });
  notes.expect("call", "first");
  notes.expect("call", "another");
  taken("first");
  // She hears of it, and the floor is for how they stand now.
  expect(told.at(-1)!.mayCue).toBe(false);
  expect(report(cut)).toBe(true);
  taken("another");
  expect(told.at(-1)!.mayCue).toBe(true);
  report(whole, 60_000);
  expect(told).toHaveLength(3);
});
