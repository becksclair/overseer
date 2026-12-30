import { expect, test } from "bun:test";
import { DisplayImages, losslessWebp } from "./display-images.ts";
import { loadSharp } from "./image-fit.ts";
import { png } from "./png-fixture.ts";

test("display never waits for a conversion, including on failure or a concurrent read", async () => {
  const started = Promise.withResolvers<Blob>();
  let conversions = 0;
  const images = new DisplayImages(() => {
    conversions++;
    return started.promise;
  });
  const prepare = () => images.prepare("picture", 100, () => png(1, 1));
  const pending = prepare();
  expect(images.get("picture")).toBeUndefined();
  expect(prepare()).toBe(pending);
  started.resolve(new Blob(["copy"]));
  await pending;
  expect(await images.get("picture")?.text()).toBe("copy");
  await prepare();
  expect(conversions).toBe(1);

  const missing = new DisplayImages(async () => {
    throw new Error("Cannot encode");
  });
  await missing.prepare("missing", 1, () => png(1, 1));
  expect(missing.get("missing")).toBeUndefined();
  expect(missing.prepare("missing", 1, () => png(1, 1))).toBeUndefined();
});

test("copies age out and can be rebuilt", async () => {
  const images = new DisplayImages(async () => new Blob(["copy"]));
  const prepare = (id: string) => images.prepare(id, 12, () => new Uint8Array(12));
  for (let n = 0; n <= 128; n++) await prepare(String(n));
  expect(images.get("0")).toBeUndefined();
  expect(images.get("128")).toBeDefined();
  await prepare("0");
  expect(images.get("0")).toBeDefined();
});

test("keep original animation, orientation, colour and high bit depth", async () => {
  const input = png(256, 256);
  for (const name of ["acTL", "eXIf", "iCCP", "gAMA"]) {
    const header = Buffer.alloc(12);
    header.write(name, 4);
    expect(
      await losslessWebp(Buffer.concat([input.subarray(0, 33), header, input.subarray(33)])),
    ).toBeUndefined();
  }
  input[24] = 16;
  expect(await losslessWebp(input)).toBeUndefined();
});

const sharp = loadSharp();
test.skipIf(!sharp)(
  "the two benchmark PNGs save over a third with every RGBA byte preserved",
  async () => {
    let total = 0;
    let original = 0;
    for (const name of ["mac", "orb"]) {
      const source = await Bun.file(
        new URL(`../../../assets/branding/overseer-${name}-icon.png`, import.meta.url),
      ).bytes();
      const copy = await losslessWebp(source);
      expect(copy?.type).toBe("image/webp");
      const pixels = (input: Uint8Array) => sharp!(input).ensureAlpha().raw().toBuffer();
      expect((await pixels(source)).equals(await pixels(await copy!.bytes()))).toBeTrue();
      total += copy!.size;
      original += source.length;
    }
    expect(total).toBeLessThan((original * 2) / 3);
  },
);
