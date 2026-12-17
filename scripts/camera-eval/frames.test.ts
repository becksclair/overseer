import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { extractFrames, frameAtMs, frameIdForAtMs } from "./frames.ts";
import { EVAL_DATA } from "./spend.ts";

const hasFfmpeg =
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0 &&
  spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status === 0;

test("frame time and id helpers are deterministic", () => {
  expect(frameAtMs(3, 4)).toBe(750);
  expect(frameIdForAtMs(0)).toBe("f-000000");
  expect(frameIdForAtMs(750)).toBe("f-000750");
  expect(frameIdForAtMs(333.333)).toBe("f-333.333");
});

if (!hasFfmpeg) {
  test.skip("extracts JPEG frames and luma planes from a generated clip (skipped: ffmpeg/ffprobe not installed)", () => {});
} else {
  test("extracts JPEG frames and luma planes from a generated clip", async () => {
    mkdirSync(EVAL_DATA, { recursive: true });
    const folder = mkdtempSync(join(EVAL_DATA, "frames-test-"));
    try {
      const clipPath = join(folder, "testsrc.mp4");
      const result = spawnSync("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x240:rate=10:duration=1",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "mpeg4",
        clipPath,
      ]);
      expect(result.status).toBe(0);

      const frames = await extractFrames(clipPath, { fps: 4, jpegWidth: 640, lumaWidth: 160 });
      expect(frames).toHaveLength(4);
      expect(frames.map((entry) => entry.frame.id)).toEqual([
        "f-000000",
        "f-000250",
        "f-000500",
        "f-000750",
      ]);
      expect(frames.map((entry) => entry.frame.atMs)).toEqual([0, 250, 500, 750]);
      for (const entry of frames) {
        expect(entry.frame.mime).toBe("image/jpeg");
        expect(entry.frame.width).toBe(640);
        expect(entry.frame.height).toBe(480);
        expect(Array.from(entry.frame.bytes.subarray(0, 2))).toEqual([0xff, 0xd8]);
        expect(entry.luma.width).toBe(160);
        expect(entry.luma.height).toBe(120);
        expect(entry.luma.data).toHaveLength(160 * 120);
        expect(new Set(entry.luma.data).size).toBeGreaterThan(1);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("a frame never shows the scene later than its time", async () => {
    mkdirSync(EVAL_DATA, { recursive: true });
    const folder = mkdtempSync(join(EVAL_DATA, "frames-test-"));
    try {
      // Each source frame is a little brighter than the one before, so brightness tells its number.
      const clipPath = join(folder, "ramp.mkv");
      const source = "nullsrc=size=64x64:rate=60:duration=1,geq=lum='16+N*3':cb=128:cr=128";
      const made = spawnSync(
        "ffmpeg",
        `-loglevel error -y -f lavfi -i ${source} -pix_fmt yuv420p -c:v ffv1 ${clipPath}`.split(
          " ",
        ),
      );
      expect(made.status).toBe(0);

      const frames = await extractFrames(clipPath, { fps: 4, jpegWidth: 64, lumaWidth: 64 });
      const shown = frames.map(({ luma }) => Math.round((luma.data[0]! * 219) / 255 / 3));
      expect(shown).toEqual([0, 15, 30, 45]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
}
