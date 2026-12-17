import { spawn } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import type { FrameCandidate, LumaPlane } from "../../packages/camera-vision/src/index.ts";
import { EVAL_DATA } from "./spend.ts";

export interface FrameExtractionOptions {
  fps?: number;
  jpegWidth?: number;
  lumaWidth?: number;
  /** ffmpeg JPEG qscale: 2 (best) to 31 (worst). */
  jpegQuality?: number;
}

interface CommandResult {
  stdout: string;
  stderr: string;
}

function runCommand(command: string, args: readonly string[]): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else
        reject(
          new Error(`${command} exited with code ${code}: ${stderr.trim() || "no error output"}`),
        );
    });
  });
}

async function probeVideoSize(clipPath: string): Promise<{ width: number; height: number }> {
  const { stdout } = await runCommand("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height",
    "-of",
    "csv=s=x:p=0",
    clipPath,
  ]);
  const match = /^(\d+)x(\d+)$/u.exec(stdout.trim());
  if (!match) throw new Error(`Could not read video dimensions from ${clipPath}`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8)
    throw new Error("ffmpeg output is not a JPEG");
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    const isFrameHeader =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isFrameHeader) {
      if (offset + 9 > bytes.length) break;
      const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
      return { width, height };
    }
    offset += 2 + length;
  }
  throw new Error("Could not read JPEG dimensions");
}

/** Frame N is at N * 1000 / fps on the scene clock. */
export function frameAtMs(index: number, fps: number): number {
  return (index * 1000) / fps;
}

export function frameIdForAtMs(atMs: number): string {
  const text = Number.isInteger(atMs) ? String(atMs) : atMs.toFixed(3);
  return `f-${text.padStart(6, "0")}`;
}

/**
 * Decodes a clip once with ffmpeg into JPEG frames and a small grayscale luma plane per frame.
 * Temporary files stay under EVAL_DATA and the luma file is read one frame at a time.
 */
export async function extractFrames(
  clipPath: string,
  options: FrameExtractionOptions = {},
): Promise<FrameCandidate[]> {
  const fps = options.fps ?? 4;
  const jpegWidth = options.jpegWidth ?? 640;
  const lumaWidth = options.lumaWidth ?? 160;
  const jpegQuality = options.jpegQuality ?? 4;
  if (!(fps > 0) || !Number.isFinite(fps)) throw new Error("fps must be a positive number");
  if (!(jpegWidth > 0) || !Number.isInteger(jpegWidth))
    throw new Error("jpegWidth must be a positive integer");
  if (!(lumaWidth > 0) || !Number.isInteger(lumaWidth))
    throw new Error("lumaWidth must be a positive integer");
  if (!Number.isInteger(jpegQuality) || jpegQuality < 2 || jpegQuality > 31)
    throw new Error("jpegQuality must be an ffmpeg qscale from 2 to 31");

  const source = await probeVideoSize(clipPath);
  const lumaHeight = Math.max(1, Math.round((lumaWidth * source.height) / source.width));

  mkdirSync(EVAL_DATA, { recursive: true });
  const folder = mkdtempSync(join(EVAL_DATA, "frames-"));
  try {
    const jpegPattern = join(folder, "%06d.jpg");
    const lumaPath = join(folder, "luma.gray");
    // By default ffmpeg takes the nearest source frame, which can be later than the time it stands for.
    const sampled = `fps=${fps}:round=up`;
    await runCommand("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      clipPath,
      "-map",
      "0:v:0",
      "-vf",
      `${sampled},scale=${jpegWidth}:-2`,
      "-q:v",
      String(jpegQuality),
      jpegPattern,
      "-map",
      "0:v:0",
      "-vf",
      `${sampled},scale=${lumaWidth}:${lumaHeight}:flags=area,format=gray`,
      "-f",
      "rawvideo",
      lumaPath,
    ]);

    const jpegNames = readdirSync(folder)
      .filter((name) => /^\d+\.jpg$/u.test(name))
      .toSorted();
    const lumaFileBytes = statSync(lumaPath).size;
    const lumaFrameBytes = lumaWidth * lumaHeight;
    if (lumaFileBytes % lumaFrameBytes !== 0)
      throw new Error(
        `Luma stream size ${lumaFileBytes} is not a multiple of one ${lumaWidth}x${lumaHeight} frame`,
      );
    const lumaCount = lumaFileBytes / lumaFrameBytes;
    if (jpegNames.length !== lumaCount)
      throw new Error(`JPEG count ${jpegNames.length} does not match luma count ${lumaCount}`);
    if (jpegNames.length === 0) throw new Error("ffmpeg produced no frames");

    const lumaFd = openSync(lumaPath, "r");
    try {
      const candidates: FrameCandidate[] = [];
      let jpegSize = { width: 0, height: 0 };
      for (const [index, name] of jpegNames.entries()) {
        const bytes = readFileSync(join(folder, name));
        if (index === 0) jpegSize = jpegDimensions(bytes);
        const lumaData = new Uint8Array(lumaFrameBytes);
        let read = 0;
        while (read < lumaData.length) {
          const count = readSync(
            lumaFd,
            lumaData,
            read,
            lumaData.length - read,
            index * lumaFrameBytes + read,
          );
          if (count === 0) throw new Error("Unexpected end of luma stream");
          read += count;
        }
        const atMs = frameAtMs(index, fps);
        const luma: LumaPlane = { width: lumaWidth, height: lumaHeight, data: lumaData };
        candidates.push({
          frame: {
            id: frameIdForAtMs(atMs),
            atMs,
            mime: "image/jpeg",
            bytes,
            width: jpegSize.width,
            height: jpegSize.height,
          },
          luma,
        });
      }
      return candidates;
    } finally {
      closeSync(lumaFd);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
