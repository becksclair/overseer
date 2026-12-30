import { describe, expect, test } from "bun:test";
import { heicToJpeg, isHeic } from "./heic.ts";
import { photoCopy } from "./image-fit.ts";
import { handedFilesRule, withPhotoCopies } from "./worker-files.ts";
import { decodesHeic, HEIC_PHOTO, lookOf, phonePhoto, sharp } from "./photo-fixture.ts";

const start = (brand: string) => Buffer.from(`\0\0\0\x20ftyp${brand}`, "latin1");

const solid = (width: number, height: number, alpha = 1) =>
  sharp!({ create: { width, height, channels: 4, background: { r: 224, g: 0, b: 0, alpha } } });

describe.skipIf(!sharp)("a copy to send as a photo", () => {
  test("of an ordinary phone photo is upright, fits and hides nothing", async () => {
    const photo = await phonePhoto(3000, 4000);
    expect(await lookOf(photo)).toMatchObject({ width: 4000, orientation: 6, redOnTop: false });
    const copy = (await photoCopy(photo))!;
    expect(copy).toMatchObject({ mime: "image/jpeg", original: { width: 3000, height: 4000 } });
    expect(copy.width * copy.height).toBeLessThanOrEqual(8_000_000);
    expect(copy.width * copy.height).toBeGreaterThan(7_900_000);
    expect(copy.width / copy.height).toBeCloseTo(3 / 4, 2);
    expect(await lookOf(copy.bytes)).toEqual({
      format: "jpeg",
      width: copy.width,
      height: copy.height,
      orientation: undefined,
      exif: undefined,
      redOnTop: true,
    });
  });

  test("keeps the size of a photo that fits, and still leaves out where it was taken", async () => {
    const copy = (await photoCopy(await phonePhoto(300, 400)))!;
    expect(copy).toMatchObject({ width: 300, height: 400, original: { width: 300, height: 400 } });
    expect(await lookOf(copy.bytes)).toMatchObject({ exif: undefined, redOnTop: true });
  });

  test("respects the longest side, and keeps transparent parts", async () => {
    const long = (await photoCopy(await solid(8000, 100).jpeg().toBuffer()))!;
    expect(long).toMatchObject({ width: 4096, mime: "image/jpeg" });
    expect(await photoCopy(await solid(5000, 100, 0.5).png().toBuffer())).toMatchObject({
      mime: "image/png",
    });
    // A phone's screenshots have a transparency channel that nothing uses.
    expect(await photoCopy(await solid(5000, 100).png().toBuffer())).toMatchObject({
      mime: "image/jpeg",
    });
  });

  test("is made smaller until it fits", async () => {
    const photo = await phonePhoto(600, 800);
    const copy = (await photoCopy(photo, { maxBytes: 3000 }))!;
    expect(copy.bytes.byteLength).toBeLessThanOrEqual(3000);
    expect(copy.width).toBeLessThan(600);
    await expect(photoCopy(photo, { maxBytes: 100 })).rejects.toThrow("too large");
  });

  test("leaves out what a file carries beside its picture", async () => {
    const plain = await solid(300, 400).jpeg().toBuffer();
    const comment = Buffer.from("\xff\xfe\0\x06home", "latin1");
    const noted = Buffer.concat([plain.subarray(0, 2), comment, plain.subarray(2)]);
    // Like a motion photo, which has its video after the picture.
    const motion = Buffer.concat([plain, Buffer.from("video of the same moment")]);
    // A marker may have padding before it.
    const padded = Buffer.concat([noted.subarray(0, 2), Buffer.from([0xff]), noted.subarray(2)]);
    const photo = await phonePhoto(300, 400);
    const located = Buffer.concat([photo.subarray(0, 2), Buffer.from([0xff]), photo.subarray(2)]);
    expect(await lookOf((await photoCopy(located))!.bytes)).toMatchObject({ redOnTop: true });
    // Like a cropped screenshot that still holds the rest.
    const cropped = Buffer.concat([await solid(300, 400).png().toBuffer(), Buffer.from("home")]);
    for (const picture of [noted, motion, padded, cropped]) {
      const copy = (await photoCopy(picture))!;
      expect(Buffer.from(copy.bytes).toString("latin1")).not.toMatch(/home|video/);
    }
  });

  test("is not made where the original will do, or where there is no still picture", async () => {
    expect(await photoCopy(await solid(300, 400).jpeg().toBuffer())).toBeUndefined();
    expect(await photoCopy(await solid(300, 400).png().toBuffer())).toBeUndefined();
    expect(await photoCopy(await solid(5000, 100).gif().toBuffer())).toBeUndefined();
    const drawing = '<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="9"/>';
    expect(await photoCopy(Buffer.from(drawing))).toBeUndefined();
  });

  test.skipIf(!decodesHeic)("can be made of HEIC", async () => {
    const copy = (await photoCopy(HEIC_PHOTO))!;
    expect(copy).toMatchObject({ mime: "image/jpeg", width: 64, height: 96 });
    expect(await lookOf(copy.bytes)).toMatchObject({ exif: undefined, redOnTop: true });
  });
});

test("tells HEIC from what shares its container", () => {
  expect(["heic", "heix", "mif1"].map(start).every(isHeic)).toBe(true);
  expect(["avif", "isom", "qt  ", "M4A "].map(start).some(isHeic)).toBe(false);
  expect(isHeic(new Uint8Array(2))).toBe(false);
});

test("a HEIC file that cannot be read is an error, not a missing copy", async () => {
  const broken = Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1", "latin1");
  await expect(heicToJpeg(broken)).rejects.toThrow();
  await expect(photoCopy(broken)).rejects.toThrow();
});

test("says when a picture could not be made ready, to the worker and to her", async () => {
  await expect(photoCopy(HEIC_PHOTO, { sharpModulePath: "/nowhere" })).rejects.toThrow(
    "unavailable",
  );
  const file = {
    ref: "overseer-file:1",
    from: "/a.heic",
    name: "a.heic",
    location: "a.heic",
    mime: "image/heic",
    bytes: 3,
    base64: "AAAA",
  };
  const [handed, ...more] = await withPhotoCopies([file]);
  expect(more).toEqual([]);
  expect(handed?.noPhoto).toContain("hold where it was taken");
  expect(handedFilesRule([handed!])).toContain("Do not send it as a photo unless");
});
