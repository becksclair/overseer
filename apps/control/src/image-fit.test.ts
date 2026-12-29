import { textPdf } from "./pdf-fixture.ts";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  DEFAULT_IMAGE_FIT_MAX_DIMENSION,
  fitImage,
  fitPicture,
  resolveSharpModulePath,
} from "./image-fit.ts";
import { png } from "./png-fixture.ts";
import { fitImageAttachments } from "./runtime.ts";

const sharpModulePath = resolveSharpModulePath();

type SharpTestFn = (
  input: unknown,
  options?: { raw?: { width: number; height: number; channels: 3 | 4 } },
) => {
  png(opts?: { compressionLevel?: number }): SharpChain;
  jpeg(opts?: { quality?: number }): SharpChain;
  webp(opts?: { quality?: number }): SharpChain;
  metadata(): Promise<{
    width?: number;
    height?: number;
    orientation?: number;
    hasAlpha?: boolean;
  }>;
};

type SharpChain = {
  withMetadata(opts: { orientation?: number }): SharpChain;
  toBuffer(): Promise<Buffer>;
};

function loadTestSharp(): SharpTestFn | undefined {
  if (!sharpModulePath) return undefined;
  const req = createRequire(join(sharpModulePath, "package.json"));
  return req(sharpModulePath) as SharpTestFn;
}

const sharp = loadTestSharp();

/** Generate a deterministic high-entropy RGB/RGBA image so PNG/JPEG sizes reflect real pixel complexity. */
function noisyRawBuffer(width: number, height: number, channels: 3 | 4): Uint8Array {
  const buf = new Uint8Array(width * height * channels);
  let seed = 0x12345678;
  for (let i = 0; i < buf.length; i += channels) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    buf[i] = seed & 0xff;
    buf[i + 1] = (seed >>> 8) & 0xff;
    buf[i + 2] = (seed >>> 16) & 0xff;
    if (channels === 4) {
      buf[i + 3] = (i & 15) === 0 ? 128 : 255;
    }
  }
  return buf;
}

describe("image-fit", () => {
  test("passes through unsupported MIME types untouched", async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const result = await fitImage({
      bytes: svg,
      mimeType: "image/svg+xml",
      purpose: "attachment",
    });

    expect(result.skippedReason).toBe("unsupported_mime");
    expect(result.resized).toBe(false);
    expect(result.oriented).toBe(false);
    expect(result.bytes).toBe(svg);
    expect(result.originalBytes).toBe(svg.byteLength);
    expect(result.fittedBytes).toBe(svg.byteLength);
  });

  test("gracefully passes through when sharpModulePath is missing", async () => {
    const fakePng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const result = await fitImage({
      bytes: fakePng,
      mimeType: "image/png",
      purpose: "attachment",
      sharpModulePath: "/nonexistent/sky-cua/lib/node_modules/sharp",
    });

    expect(result.skippedReason).toBe("sharp_unavailable");
    expect(result.resized).toBe(false);
    expect(result.oriented).toBe(false);
    expect(result.bytes).toBe(fakePng);
    expect(result.fittedBytes).toBe(fakePng.byteLength);
  });

  test.skipIf(!sharp)(
    "resizes an oversized 4000x3000 image to <= 1568px with significant byte savings",
    async () => {
      const raw = noisyRawBuffer(4000, 3000, 3);
      const source = await sharp!(raw, { raw: { width: 4000, height: 3000, channels: 3 } })
        .jpeg({ quality: 92 })
        .toBuffer();

      const inputBytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
      const result = await fitImage({
        bytes: inputBytes,
        mimeType: "image/jpeg",
        purpose: "attachment",
      });

      expect(result.skippedReason).toBeUndefined();
      expect(result.resized).toBe(true);
      expect(result.oriented).toBe(false);
      expect(result.originalWidth).toBe(4000);
      expect(result.originalHeight).toBe(3000);
      expect(result.width).toBe(DEFAULT_IMAGE_FIT_MAX_DIMENSION);
      expect(result.height).toBe(1176);
      expect(result.width!).toBeLessThanOrEqual(DEFAULT_IMAGE_FIT_MAX_DIMENSION);
      expect(result.height!).toBeLessThanOrEqual(DEFAULT_IMAGE_FIT_MAX_DIMENSION);
      expect(result.fittedBytes).toBeLessThan(result.originalBytes * 0.5);
      expect(result.mimeType).toBe("image/jpeg");

      const outMeta = await sharp!(result.bytes).metadata();
      expect(outMeta.width).toBe(1568);
      expect(outMeta.height).toBe(1176);
    },
  );

  test.skipIf(!sharp)("auto-orients an EXIF-rotated image (orientation=6)", async () => {
    const rotated = await sharp!({
      create: {
        width: 320,
        height: 180,
        channels: 3,
        background: { r: 40, g: 120, b: 220 },
      },
    })
      .jpeg({ quality: 90 })
      .withMetadata({ orientation: 6 })
      .toBuffer();

    const preMeta = await sharp!(rotated).metadata();
    expect(preMeta.orientation).toBe(6);
    expect(preMeta.width).toBe(320);
    expect(preMeta.height).toBe(180);

    const result = await fitImage({
      bytes: new Uint8Array(rotated.buffer, rotated.byteOffset, rotated.byteLength),
      mimeType: "image/jpeg",
      purpose: "mcp_image",
    });

    expect(result.oriented).toBe(true);
    expect(result.resized).toBe(false);
    expect(result.originalWidth).toBe(320);
    expect(result.originalHeight).toBe(180);
    expect(result.width).toBe(180);
    expect(result.height).toBe(320);
    expect(result.skippedReason).toBeUndefined();

    const postMeta = await sharp!(result.bytes).metadata();
    expect(postMeta.width).toBe(180);
    expect(postMeta.height).toBe(320);
    expect(postMeta.orientation === undefined || postMeta.orientation === 1).toBe(true);
  });

  test.skipIf(!sharp)("passes small in-bounds images through untouched", async () => {
    const smallPng = await sharp!({
      create: {
        width: 240,
        height: 160,
        channels: 4,
        background: { r: 10, g: 20, b: 30, alpha: 0.75 },
      },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();

    const inputBytes = new Uint8Array(smallPng.buffer, smallPng.byteOffset, smallPng.byteLength);
    const result = await fitImage({
      bytes: inputBytes,
      mimeType: "image/png",
      purpose: "attachment",
    });

    expect(result.skippedReason).toBe("already_within_limits");
    expect(result.resized).toBe(false);
    expect(result.oriented).toBe(false);
    expect(result.width).toBe(240);
    expect(result.height).toBe(160);
    expect(result.bytes).toBe(inputBytes);
    expect(result.fittedBytes).toBe(inputBytes.byteLength);
  });

  test.skipIf(!sharp)(
    "HARD INVARIANT: strictly bypasses 4000x3000 desktop_cua screenshots byte-identically",
    async () => {
      const largePng = await sharp!({
        create: {
          width: 4000,
          height: 3000,
          channels: 4,
          background: { r: 24, g: 28, b: 36, alpha: 1 },
        },
      })
        .png({ compressionLevel: 1 })
        .toBuffer();

      const inputBytes = new Uint8Array(largePng.buffer, largePng.byteOffset, largePng.byteLength);
      const copyBefore = inputBytes.slice();

      const result = await fitImage({
        bytes: inputBytes,
        mimeType: "image/png",
        purpose: "desktop_cua",
        maxDimension: 512,
        maxBytes: 1_024,
      });

      expect(result.skippedReason).toBe("desktop_cua_exact_pixels");
      expect(result.resized).toBe(false);
      expect(result.oriented).toBe(false);
      expect(result.bytes).toBe(inputBytes);
      expect(Buffer.compare(result.bytes, copyBefore)).toBe(0);
      expect(result.originalBytes).toBe(inputBytes.byteLength);
      expect(result.fittedBytes).toBe(inputBytes.byteLength);
    },
  );

  test.skipIf(!sharp)("preserves alpha PNG when resizing transparent images", async () => {
    const bigAlphaPng = await sharp!({
      create: {
        width: 2400,
        height: 1200,
        channels: 4,
        background: { r: 200, g: 50, b: 80, alpha: 0.5 },
      },
    })
      .png({ compressionLevel: 1 })
      .toBuffer();

    const result = await fitImage({
      bytes: new Uint8Array(bigAlphaPng.buffer, bigAlphaPng.byteOffset, bigAlphaPng.byteLength),
      mimeType: "image/png",
      purpose: "mcp_image",
    });

    expect(result.resized).toBe(true);
    expect(result.mimeType).toBe("image/png");
    expect(result.width).toBe(1568);
    expect(result.height).toBe(784);
    const meta = await sharp!(result.bytes).metadata();
    expect(meta.hasAlpha).toBe(true);
  });

  test.skipIf(!sharp)(
    "re-encodes non-alpha PNG exceeding maxBytes to JPEG and lowers quality when needed",
    async () => {
      const raw = noisyRawBuffer(900, 600, 3);
      const heavyPng = await sharp!(raw, { raw: { width: 900, height: 600, channels: 3 } })
        .png({ compressionLevel: 1 })
        .toBuffer();

      const inputBytes = new Uint8Array(heavyPng.buffer, heavyPng.byteOffset, heavyPng.byteLength);
      expect(inputBytes.byteLength).toBeGreaterThan(200_000);

      const result = await fitImage({
        bytes: inputBytes,
        mimeType: "image/png",
        purpose: "attachment",
        maxBytes: 150_000,
      });

      expect(result.mimeType).toBe("image/jpeg");
      expect(result.resized).toBe(false);
      expect(result.oriented).toBe(false);
      expect(result.fittedBytes).toBeLessThan(inputBytes.byteLength);
    },
  );

  test.skipIf(!sharp)(
    "fitImageAttachments keeps EXIF orientation and recomputes sha256/sizeBytes even when resized is false",
    async () => {
      const exifRotatedJpeg = await sharp!({
        create: { width: 400, height: 200, channels: 3, background: { r: 20, g: 120, b: 220 } },
      })
        .jpeg({ quality: 90 })
        .withMetadata({ orientation: 6 })
        .toBuffer();

      const originalSha = createHash("sha256").update(exifRotatedJpeg).digest("hex");
      const [fitted] = await fitImageAttachments([
        {
          filename: "portrait.jpg",
          mime: "image/jpeg",
          dataBase64: exifRotatedJpeg.toString("base64"),
          sha256: originalSha,
          sizeBytes: exifRotatedJpeg.byteLength,
        },
      ]);

      expect(fitted).toBeDefined();
      const outBuf = Buffer.from(fitted!.dataBase64, "base64");
      const meta = await sharp!(outBuf).metadata();
      expect(meta.width).toBe(200);
      expect(meta.height).toBe(400);
      expect(fitted!.sizeBytes).toBe(outBuf.byteLength);
      expect(fitted!.sha256).toBe(createHash("sha256").update(outBuf).digest("hex"));
      expect(fitted!.sha256).not.toBe(originalSha);
    },
  );
});

const preparePdf = (text: string) => {
  const data = Buffer.from(textPdf(text));
  return fitImageAttachments(
    [
      {
        filename: "menu.pdf",
        mime: "application/pdf",
        sizeBytes: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
        dataBase64: data.toString("base64"),
      },
    ],
    true,
  );
};

test.skipIf(process.platform !== "darwin" && !Bun.which("/usr/bin/pdftotext"))(
  "Brain extracts PDF text locally and refuses an empty PDF",
  async () => {
    const [file] = await preparePdf("Bravas 8.50 EUR");
    expect(file?.mime).toBe("text/plain");
    const bytes = Buffer.from(file!.dataBase64, "base64");
    expect(bytes.toString()).toContain("Bravas 8.50 EUR");
    expect(file?.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    await expect(preparePdf("")).rejects.toThrow("No readable PDF text");
  },
);

test("a picture for a model is made to fit where sharp is not installed too", async () => {
  const picture = await fitPicture(png(3136, 1000), "image/png", "/nonexistent/sharp");
  expect(picture).toMatchObject({
    width: DEFAULT_IMAGE_FIT_MAX_DIMENSION,
    height: 500,
    original: { width: 3136, height: 1000 },
  });
  const { width, height } = await new Bun.Image(picture!.bytes).metadata();
  expect([width, height]).toEqual([DEFAULT_IMAGE_FIT_MAX_DIMENSION, 500]);
  const broken = png(64, 64).subarray(0, 100);
  expect(fitPicture(broken, "image/png", "/nonexistent/sharp")).rejects.toThrow();
});

test("an animated picture is refused without sharp too, not shown as a still one", async () => {
  const still = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  expect(await fitPicture(still, "image/gif", "/nonexistent/sharp")).toMatchObject({ width: 1 });

  // The same picture again, before the byte that ends the file.
  const animated = Buffer.concat([still.subarray(0, -1), still.subarray(19)]);
  expect(fitPicture(animated, "image/gif", "/nonexistent/sharp")).rejects.toThrow("animated");
});
