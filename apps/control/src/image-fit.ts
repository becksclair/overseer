import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { heicToJpeg, isHeic } from "./heic.ts";

export const DEFAULT_IMAGE_FIT_MAX_DIMENSION = 1568;
export const DEFAULT_IMAGE_FIT_MAX_BYTES = 1_500_000;
export const DEFAULT_IMAGE_FIT_QUALITY = 85;

export type ImageFitPurpose = "attachment" | "brain_attachment" | "mcp_image" | "desktop_cua";

export type ImageFitOptions = {
  bytes: Uint8Array;
  mimeType: string;
  purpose: ImageFitPurpose;
  maxDimension?: number;
  maxBytes?: number;
  quality?: number;
  sharpModulePath?: string;
};

export type ImageFitSkippedReason =
  | "desktop_cua_exact_pixels"
  | "sharp_unavailable"
  | "unsupported_mime"
  | "already_within_limits";

export type ImageFitResult = {
  bytes: Uint8Array;
  mimeType: string;
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  originalBytes: number;
  fittedBytes: number;
  resized: boolean;
  oriented: boolean;
  skippedReason?: ImageFitSkippedReason;
};

type SharpMetadata = {
  pages?: number;
  width?: number;
  height?: number;
  orientation?: number;
  hasAlpha?: boolean;
  format?: string;
  exif?: Buffer;
  xmp?: Buffer;
  iptc?: Buffer;
  comments?: unknown[];
};

type SharpOutputInfo = {
  width: number;
  height: number;
  size: number;
  format: string;
};

type SharpInstance = {
  metadata(): Promise<SharpMetadata>;
  stats(): Promise<{ isOpaque: boolean }>;
  rotate(): SharpInstance;
  resize(options: {
    width?: number;
    height?: number;
    fit?: "inside" | "cover" | "contain" | "fill" | "outside";
    withoutEnlargement?: boolean;
  }): SharpInstance;
  png(options?: { compressionLevel?: number; palette?: boolean; quality?: number }): SharpInstance;
  jpeg(options?: { quality?: number; mozjpeg?: boolean }): SharpInstance;
  webp(options?: {
    quality?: number;
    lossless?: boolean;
    exact?: boolean;
    effort?: number;
  }): SharpInstance;
  ensureAlpha(): SharpInstance;
  raw(): SharpInstance;
  toBuffer(): Promise<Buffer<ArrayBuffer>>;
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: SharpOutputInfo }>;
};

type SharpConstructor = (input: Uint8Array | Buffer | string) => SharpInstance;

const SUPPORTED_RASTER_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/avif",
  "image/tiff",
]);

const SWAPPED_ORIENTATIONS = new Set([5, 6, 7, 8]);

const sharpCache = new Map<string, SharpConstructor>();

function normalizeMimeType(mimeType: string): string {
  return mimeType.trim().toLowerCase().split(";")[0]?.trim() ?? "";
}

/**
 * Resolve the bundled `sharp` directory from an explicit override or sky-cua's install root.
 * When `overridePath` is provided, only that path is checked so callers and tests can isolate resolution.
 */
export function resolveSharpModulePath(overridePath?: string): string | undefined {
  if (overridePath !== undefined) {
    const trimmed = overridePath.trim();
    if (!trimmed) return undefined;
    return existsSync(join(trimmed, "package.json")) ? trimmed : undefined;
  }

  const candidates: string[] = [];
  const skyCuaRoot = process.env.SKY_CUA_ROOT?.trim();
  if (skyCuaRoot) {
    candidates.push(join(skyCuaRoot, "lib", "node_modules", "sharp"));
  }
  candidates.push(join(homedir(), ".local", "share", "sky-cua", "lib", "node_modules", "sharp"));

  for (const candidate of candidates) {
    if (existsSync(join(candidate, "package.json"))) {
      return candidate;
    }
  }
  return undefined;
}

export function loadSharp(overridePath?: string): SharpConstructor | undefined {
  const modulePath = resolveSharpModulePath(overridePath);
  if (!modulePath) return undefined;

  const cached = sharpCache.get(modulePath);
  if (cached) return cached;

  try {
    const require = createRequire(join(modulePath, "package.json"));
    const loaded: unknown = require(modulePath);
    const fn =
      typeof loaded === "function"
        ? (loaded as SharpConstructor)
        : loaded &&
            typeof loaded === "object" &&
            "default" in loaded &&
            typeof (loaded as { default?: unknown }).default === "function"
          ? (loaded as { default: SharpConstructor }).default
          : undefined;
    if (!fn) return undefined;
    sharpCache.set(modulePath, fn);
    return fn;
  } catch {
    return undefined;
  }
}

export async function encodeDisplayPng(png: Buffer) {
  const sharp = loadSharp();
  if (!sharp) return;
  const webp = await sharp(png).webp({ lossless: true, exact: true, effort: 3 }).toBuffer();
  if (webp.length >= png.length) return;
  // Some encoder versions silently discard RGB under fully transparent pixels.
  const pixels = (input: Buffer) =>
    sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const a = await pixels(png);
  const b = await pixels(webp);
  if (a.info.width !== b.info.width || a.info.height !== b.info.height || !a.data.equals(b.data))
    return;
  return webp;
}

function toUint8Array(buffer: Buffer): Uint8Array {
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function clampQuality(quality: number): number {
  return Math.max(20, Math.min(100, Math.round(quality)));
}

export function assertBrainPicture(fitted: ImageFitResult) {
  if (fitted.skippedReason || fitted.fittedBytes > DEFAULT_IMAGE_FIT_MAX_BYTES) {
    throw new Error(
      fitted.skippedReason === "sharp_unavailable"
        ? "Image processing is unavailable on this host."
        : "Cannot prepare this image. Try a smaller, readable still image.",
    );
  }
}

/**
 * Fit a raster image for model vision input (EXIF auto-orient, dimension cap, and byte budget).
 * Hard invariant: `purpose: "desktop_cua"` is ALWAYS returned byte-identical untouched because
 * desktop CUA click coordinates are bound to exact screenshot pixels.
 */
export async function fitImage(
  options:
    | ImageFitOptions
    | {
        path: string;
        sizeBytes: number;
        purpose: "brain_attachment";
        mimeType: string;
      },
): Promise<ImageFitResult> {
  const { mimeType, purpose } = options;
  // A file-backed upload has no in-memory fallback. Its caller handles a skipped fit.
  const bytes = "path" in options ? new Uint8Array() : options.bytes;
  const source = "path" in options ? options.path : bytes;
  const originalBytes = "path" in options ? options.sizeBytes : bytes.byteLength;
  const settings: Partial<ImageFitOptions> = "path" in options ? {} : options;

  // HARD INVARIANT (see sky-desktop.ts): never modify desktop CUA screenshot pixels.
  if (purpose === "desktop_cua") {
    return {
      bytes,
      mimeType,
      originalBytes: bytes.byteLength,
      fittedBytes: bytes.byteLength,
      resized: false,
      oriented: false,
      skippedReason: "desktop_cua_exact_pixels",
    };
  }

  const normalizedMime = normalizeMimeType(mimeType);
  const upload = purpose === "brain_attachment";
  if (!SUPPORTED_RASTER_MIMES.has(normalizedMime) && !(upload && normalizedMime === "image/gif")) {
    return {
      bytes,
      mimeType,
      originalBytes,
      fittedBytes: bytes.byteLength,
      resized: false,
      oriented: false,
      skippedReason: "unsupported_mime",
    };
  }

  const sharp = loadSharp(settings.sharpModulePath);
  if (!sharp) {
    return {
      bytes,
      mimeType,
      originalBytes,
      fittedBytes: bytes.byteLength,
      resized: false,
      oriented: false,
      skippedReason: "sharp_unavailable",
    };
  }

  const maxDimension = Math.max(
    1,
    Math.round(settings.maxDimension ?? DEFAULT_IMAGE_FIT_MAX_DIMENSION),
  );
  const maxBytes = Math.max(1, Math.round(settings.maxBytes ?? DEFAULT_IMAGE_FIT_MAX_BYTES));
  const quality = clampQuality(settings.quality ?? DEFAULT_IMAGE_FIT_QUALITY);

  let metadata: SharpMetadata;
  try {
    metadata = await sharp(source).metadata();
  } catch {
    return {
      bytes,
      mimeType,
      originalBytes,
      fittedBytes: bytes.byteLength,
      resized: false,
      oriented: false,
      skippedReason: "unsupported_mime",
    };
  }

  if (upload && (metadata.pages ?? 1) > 1)
    throw new Error("Choose a still image. Animated or multi-page images are not supported.");
  const originalWidth = metadata.width;
  const originalHeight = metadata.height;
  const needsOrient = typeof metadata.orientation === "number" && metadata.orientation > 1;
  const swapped =
    typeof metadata.orientation === "number" && SWAPPED_ORIENTATIONS.has(metadata.orientation);
  const effectiveWidth = swapped ? originalHeight : originalWidth;
  const effectiveHeight = swapped ? originalWidth : originalHeight;

  const needsResize =
    (effectiveWidth !== undefined && effectiveWidth > maxDimension) ||
    (effectiveHeight !== undefined && effectiveHeight > maxDimension);
  const needsShrinkBytes = originalBytes > maxBytes;

  if (!upload && !needsOrient && !needsResize && !needsShrinkBytes) {
    return {
      bytes,
      mimeType,
      ...(originalWidth !== undefined && { width: originalWidth, originalWidth }),
      ...(originalHeight !== undefined && { height: originalHeight, originalHeight }),
      originalBytes,
      fittedBytes: bytes.byteLength,
      resized: false,
      oriented: false,
      skippedReason: "already_within_limits",
    };
  }

  const buildBasePipeline = () =>
    sharp(source).rotate().resize({
      width: maxDimension,
      height: maxDimension,
      fit: "inside",
      withoutEnlargement: true,
    });

  const hasAlpha = metadata.hasAlpha === true;
  const loweredQuality = clampQuality(Math.max(40, Math.round(quality * 0.7)));

  type Encoded = { data: Buffer; info: SharpOutputInfo; mimeType: string };

  const encodePass = async (
    target: "png" | "png-palette" | "jpeg" | "webp",
    targetQuality: number,
  ): Promise<Encoded> => {
    const pipeline = buildBasePipeline();
    if (target === "png") {
      const out = await pipeline.png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true });
      return { ...out, mimeType: "image/png" };
    }
    if (target === "png-palette") {
      const out = await pipeline
        .png({ compressionLevel: 9, palette: true, quality: targetQuality })
        .toBuffer({ resolveWithObject: true });
      return { ...out, mimeType: "image/png" };
    }
    if (target === "webp") {
      const out = await pipeline
        .webp({ quality: targetQuality })
        .toBuffer({ resolveWithObject: true });
      return { ...out, mimeType: "image/webp" };
    }
    const out = await pipeline
      .jpeg({ quality: targetQuality, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    return { ...out, mimeType: "image/jpeg" };
  };

  let encoded: Encoded;
  try {
    if (hasAlpha) {
      if (normalizedMime === "image/webp") {
        encoded = await encodePass("webp", quality);
        if (encoded.data.byteLength > maxBytes && loweredQuality < quality) {
          const retry = await encodePass("webp", loweredQuality);
          if (retry.data.byteLength < encoded.data.byteLength) encoded = retry;
        }
      } else {
        encoded = await encodePass("png", quality);
        if (encoded.data.byteLength > maxBytes) {
          const retry = await encodePass("png-palette", loweredQuality);
          if (retry.data.byteLength < encoded.data.byteLength) encoded = retry;
        }
      }
    } else if (normalizedMime === "image/webp") {
      encoded = await encodePass("webp", quality);
      if (encoded.data.byteLength > maxBytes && loweredQuality < quality) {
        const retry = await encodePass("webp", loweredQuality);
        if (retry.data.byteLength < encoded.data.byteLength) encoded = retry;
      }
    } else if (normalizedMime === "image/png" && !needsShrinkBytes) {
      encoded = await encodePass("png", quality);
      if (encoded.data.byteLength > maxBytes) {
        const retry = await encodePass("jpeg", loweredQuality);
        if (retry.data.byteLength < encoded.data.byteLength) encoded = retry;
      }
    } else {
      encoded = await encodePass("jpeg", quality);
      if (encoded.data.byteLength > maxBytes && loweredQuality < quality) {
        const retry = await encodePass("jpeg", loweredQuality);
        if (retry.data.byteLength < encoded.data.byteLength) encoded = retry;
      }
    }
  } catch {
    return {
      bytes,
      mimeType,
      ...(originalWidth !== undefined && { width: originalWidth, originalWidth }),
      ...(originalHeight !== undefined && { height: originalHeight, originalHeight }),
      originalBytes,
      fittedBytes: bytes.byteLength,
      resized: false,
      oriented: false,
      skippedReason: "unsupported_mime",
    };
  }

  // Never return a larger buffer than the original when no orientation or resize was needed.
  if (!upload && !needsOrient && !needsResize && encoded.data.byteLength >= bytes.byteLength) {
    return {
      bytes,
      mimeType,
      ...(originalWidth !== undefined && { width: originalWidth, originalWidth }),
      ...(originalHeight !== undefined && { height: originalHeight, originalHeight }),
      originalBytes,
      fittedBytes: bytes.byteLength,
      resized: false,
      oriented: false,
      skippedReason: "already_within_limits",
    };
  }

  const fitted = toUint8Array(encoded.data);
  const resized =
    effectiveWidth !== undefined && effectiveHeight !== undefined
      ? encoded.info.width !== effectiveWidth || encoded.info.height !== effectiveHeight
      : needsResize;

  return {
    bytes: fitted,
    mimeType: encoded.mimeType,
    width: encoded.info.width,
    height: encoded.info.height,
    ...(originalWidth !== undefined && { originalWidth }),
    ...(originalHeight !== undefined && { originalHeight }),
    originalBytes,
    fittedBytes: fitted.byteLength,
    resized,
    oriented: needsOrient,
  };
}

/** Where even a small picture can have more bytes than a provider takes. */
const PICTURE_MAX_BYTES = 3_500_000;
const PICTURE_MAX_PIXELS = 100_000_000;

export type Picture = {
  bytes: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
  /** The size of the original, as it is meant to be seen. */
  original: { width: number; height: number };
};

/**
 * A picture that every vision model takes: one that decodes, as PNG, JPEG or WebP and within the
 * limits of `fitImage`. Undefined or an error if it cannot be made one.
 */
export async function fitPicture(
  bytes: Uint8Array,
  mimeType: string,
  sharpModulePath?: string,
): Promise<Picture | undefined> {
  // This purpose encodes in any case, so nothing passes that does not decode.
  const fitted = await fitImage({
    bytes,
    mimeType,
    purpose: "brain_attachment",
    ...(sharpModulePath !== undefined && { sharpModulePath }),
  });
  if (fitted.skippedReason === "sharp_unavailable") {
    const picture = await fitWithoutSharp(bytes);
    return picture.bytes.byteLength > PICTURE_MAX_BYTES ? undefined : picture;
  }
  const { width, height, originalWidth = width, originalHeight = height, oriented } = fitted;
  if (fitted.skippedReason || !width || !height || fitted.fittedBytes > PICTURE_MAX_BYTES) return;
  const isTurned = oriented && width > height !== originalWidth! > originalHeight!;
  return {
    bytes: fitted.bytes,
    mimeType: fitted.mimeType,
    width,
    height,
    original: isTurned
      ? { width: originalHeight!, height: originalWidth! }
      : { width: originalWidth!, height: originalHeight! },
  };
}

/** The same as a tool result has it, from its bytes as base64. */
export async function pictureForResult(data: string, mimeType: string) {
  const picture = await fitPicture(Buffer.from(data, "base64"), mimeType).catch(() => undefined);
  if (!picture) return undefined;
  const { bytes, width, height, original } = picture;
  return {
    mimeType: picture.mimeType,
    data: Buffer.from(bytes).toString("base64"),
    width,
    height,
    ...((original.width !== width || original.height !== height) && { original }),
  };
}
export type ResultPicture = NonNullable<Awaited<ReturnType<typeof pictureForResult>>>;

/** The bytes of a GIF's color table, by the field that says how large it is. */
const colorTable = (packed = 0) => (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0);

/** Whether a GIF has a second picture. Bun shows the first one without a word. */
function isAnimatedGif(bytes: Uint8Array): boolean {
  if (Buffer.from(bytes.subarray(0, 4)).toString("latin1") !== "GIF8") return false;
  let pictures = 0;
  let at = 13 + colorTable(bytes[10]);
  while (at < bytes.length) {
    const block = bytes[at];
    if (block === 0x2c) {
      if (++pictures > 1) return true;
      at += 11 + colorTable(bytes[at + 9]);
    } else if (block === 0x21) at += 2;
    else return false;
    // The data comes in pieces, each after its length. An empty one ends it.
    while (bytes[at]) at += bytes[at]! + 1;
    at++;
  }
  return false;
}

async function fitWithoutSharp(bytes: Uint8Array): Promise<Picture> {
  if (isAnimatedGif(bytes)) throw new Error("An animated picture cannot be shown.");
  const open = () => new Bun.Image(bytes, { maxPixels: PICTURE_MAX_PIXELS });
  const original = await open().metadata();
  const scale = Math.min(
    1,
    DEFAULT_IMAGE_FIT_MAX_DIMENSION / Math.max(original.width, original.height),
  );
  const width = Math.max(1, Math.round(original.width * scale));
  const height = Math.max(1, Math.round(original.height * scale));
  const sized = () => open().resize(width, height);
  const png = await sized().png().bytes();
  const isSmall = png.byteLength <= DEFAULT_IMAGE_FIT_MAX_BYTES;
  return {
    bytes: isSmall ? png : await sized().jpeg({ quality: DEFAULT_IMAGE_FIT_QUALITY }).bytes(),
    mimeType: isSmall ? "image/png" : "image/jpeg",
    width,
    height,
    original: { width: original.width, height: original.height },
  };
}

/** What messaging services take as a photo. A larger picture goes out as a file. */
const PHOTO_MAX_SIDE = 4096;
const PHOTO_MAX_PIXELS = 8_000_000;
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
/** JPEG quality and scale, tried in turn until the copy is small enough. */
const PHOTO_STEPS = [
  [90, 1],
  [75, 1],
  [75, 0.7],
  [75, 0.5],
  [75, 0.35],
] as const;

export type PhotoCopy = {
  bytes: Uint8Array;
  mime: "image/jpeg" | "image/png";
  width: number;
  height: number;
  /** The size of the original, as it is meant to be seen. */
  original: { width: number; height: number };
};

/** Whether a JPEG has more in it than the picture: camera details, comments, or another file. */
function jpegHidesData(jpeg: Buffer): boolean {
  let at = 2;
  while (jpeg[at] === 0xff && jpeg[at + 1] !== 0xda) {
    const marker = jpeg[at + 1]!;
    // Any number of these may stand before a marker.
    if (marker === 0xff) {
      at++;
      continue;
    }
    const segment = jpeg.subarray(at + 4, at + 16).toString("latin1");
    const drawing = marker === 0xe0 || marker === 0xee || segment.startsWith("ICC_PROFILE\0");
    if (marker === 0xfe || (marker >= 0xe0 && marker <= 0xef && !drawing)) return true;
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
  // Within the picture's own data this mark cannot occur, so the first one is its end.
  return jpeg.indexOf("ffd9", at, "hex") + 2 < jpeg.length;
}

/** Whether a PNG goes on after its end, as cropped screenshots of some phones do. */
function pngGoesOn(png: Buffer): boolean {
  let at = 8;
  while (at + 12 < png.length && png.toString("latin1", at + 4, at + 8) !== "IEND")
    at += 12 + png.readUInt32BE(at);
  return at + 12 < png.length;
}

/**
 * A copy of a still picture that can go out as a photo: JPEG, or PNG where parts are transparent,
 * upright, within the usual limits and without location or other details the camera stored.
 * Undefined if the original already is all of that, or is no still picture that could be. Throws if
 * the original is not fit to go out as a photo and no copy can be made.
 */
export async function photoCopy(
  bytes: Uint8Array,
  {
    maxBytes = PHOTO_MAX_BYTES,
    sharpModulePath,
  }: { maxBytes?: number; sharpModulePath?: string } = {},
): Promise<PhotoCopy | undefined> {
  const sharp = loadSharp(sharpModulePath);
  if (!sharp) throw new Error("Image processing is unavailable on this computer.");
  const heic = isHeic(bytes);
  const source = Buffer.from(heic ? await heicToJpeg(bytes) : bytes);
  const { format, pages = 1, orientation = 1, hasAlpha, ...about } = await sharp(source).metadata();
  if (!["jpeg", "png", "webp", "heif", "tiff"].includes(format ?? "") || pages > 1)
    return undefined;
  const [across = 0, down = 0] = SWAPPED_ORIENTATIONS.has(orientation)
    ? [about.height, about.width]
    : [about.width, about.height];
  const fit = Math.min(
    1,
    PHOTO_MAX_SIDE / Math.max(across, down),
    Math.sqrt(PHOTO_MAX_PIXELS / (across * down)),
  );
  const details = about.exif ?? about.xmp ?? about.iptc ?? about.comments;
  const ready =
    (format === "jpeg" && !heic && !jpegHidesData(source)) ||
    (format === "png" && !pngGoesOn(source));
  if (ready && !details && fit === 1 && source.byteLength <= maxBytes) return undefined;

  const transparent = hasAlpha === true && !(await sharp(source).stats()).isOpaque;
  for (const [quality, step] of PHOTO_STEPS) {
    const upright = sharp(source)
      .rotate()
      .resize({
        width: Math.max(1, Math.floor(across * fit * step)),
        height: Math.max(1, Math.floor(down * fit * step)),
        fit: "fill",
      });
    const { data, info } = await (
      transparent ? upright.png({ compressionLevel: 9 }) : upright.jpeg({ quality })
    ).toBuffer({ resolveWithObject: true });
    if (data.byteLength > maxBytes) continue;
    return {
      bytes: data,
      mime: transparent ? "image/png" : "image/jpeg",
      width: info.width,
      height: info.height,
      original: { width: across, height: down },
    };
  }
  throw new Error("The picture stays too large.");
}
