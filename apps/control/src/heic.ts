import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const LIMITS = { env: {}, timeout: 30_000 };
const SIPS_TO_JPEG = ["-s", "format", "jpeg", "-s", "formatOptions"];

/** A still picture in the format that iPhones and many other phones save. */
export function isHeic(bytes: Uint8Array): boolean {
  const type = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(12, bytes.byteLength));
  return /^ftyp(?:hei[cmsx]|mif1)$/.test(type.toString("latin1", 4));
}

/**
 * The same picture as a full-size JPEG of at most `maxBytes`, with the details the camera stored.
 * It uses the system's own decoder: `sips` on a Mac, `heif-dec` of libheif on Linux. Undefined if
 * that is missing, cannot read the file or cannot make it small enough.
 */
export async function heicToJpeg(
  bytes: Uint8Array,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  const folder = await mkdtemp(join(tmpdir(), "overseer-heic-"));
  try {
    const [from, to] = [join(folder, "photo.heic"), join(folder, "photo.jpg")];
    await writeFile(from, bytes, { mode: 0o600 });
    for (const quality of ["95", "85", "70"]) {
      await (process.platform === "darwin"
        ? run("/usr/bin/sips", [...SIPS_TO_JPEG, quality, from, "--out", to], LIMITS)
        : run("/usr/bin/heif-dec", ["--quiet", "-q", quality, from, to], LIMITS));
      const jpeg = await readFile(to);
      if (jpeg.byteLength <= maxBytes) return jpeg;
    }
  } catch {
    return undefined;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
