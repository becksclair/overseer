import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const LIMITS = { env: {}, timeout: 120_000 };

/** A still picture in the format that iPhones and many other phones save. */
export function isHeic(bytes: Uint8Array): boolean {
  const type = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(12, bytes.byteLength));
  return /^ftyp(?:hei[cmsx]|mif1)$/.test(type.toString("latin1", 4));
}

/**
 * The same picture as a full-size JPEG, by the system's own decoder: `sips` on a Mac, `heif-dec` of
 * libheif on Linux. Throws if that is missing or cannot read the file.
 */
export async function heicToJpeg(bytes: Uint8Array): Promise<Uint8Array> {
  const folder = await mkdtemp(join(tmpdir(), "overseer-heic-"));
  try {
    const [from, to] = [join(folder, "photo.heic"), join(folder, "photo.jpg")];
    await writeFile(from, bytes, { mode: 0o600 });
    if (process.platform === "darwin") {
      const options = ["-s", "format", "jpeg", "-s", "formatOptions", "95"];
      await run("/usr/bin/sips", [...options, from, "--out", to], LIMITS);
    } else await run("/usr/bin/heif-dec", ["--quiet", "-q", "95", from, to], LIMITS);
    // A file with several pictures gives one numbered file for each.
    const [first] = (await readdir(folder)).filter((name) => name.endsWith(".jpg")).toSorted();
    if (!first) throw new Error("The HEIC file holds no picture.");
    return await readFile(join(folder, first));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** The gallery can keep HEIC on systems with a working HEVC encoder. */
export async function jpegToHeic(bytes: Buffer) {
  const folder = await mkdtemp(join(tmpdir(), "overseer-heic-"));
  try {
    const from = join(folder, "photo.jpg"),
      to = join(folder, "edited.heic");
    await writeFile(from, bytes, { mode: 0o600 });

    if (process.platform === "darwin") {
      await run(
        "/usr/bin/sips",
        ["-s", "format", "heic", "-s", "formatOptions", "95", from, "--out", to],
        LIMITS,
      );
    } else await run("/usr/bin/heif-enc", ["-q", "95", from, "-o", to], LIMITS);
    return await readFile(to);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

// HEIC stores the tile and grid dimensions as ImageSpatialExtents properties.
// Read the largest without decoding a camera original on the main thread.
export function heicPixels(bytes: Buffer) {
  let pixels = 0;
  for (
    let i = bytes.indexOf("ispe");
    i >= 4 && i + 16 <= bytes.length;
    i = bytes.indexOf("ispe", i + 4)
  ) {
    if (bytes.readUInt32BE(i - 4) === 20)
      pixels = Math.max(pixels, bytes.readUInt32BE(i + 8) * bytes.readUInt32BE(i + 12));
  }
  return pixels;
}

export function heicGainMap(bytes: Buffer) {
  // Apple auxiliary type, ISO 21496 tone-map derived image or Adobe gain-map XMP.
  return (
    bytes.includes("aux:hdrgainmap") ||
    bytes.includes("tmap") ||
    bytes.includes("hdr-gain-map/") ||
    bytes.includes("urn:iso:std:iso:ts:21496")
  );
}
