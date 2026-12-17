/**
 * Makes the file that stands in for the webcam from an mp4, under `EVAL_DATA` and never in the
 * repository.
 *
 * `webm` is played by a video element whose `captureStream()` takes the camera's place, so the
 * clip time of every frame is known. `y4m` and `mjpeg` are for Chromium's
 * `--use-file-for-fake-video-capture`, which starts and loops the file by itself and plays MJPEG
 * at 30 fps whatever its rate, so `mjpeg` is made at 30 fps. `webcam-probe.ts` measures both.
 *
 * Usage: bun scripts/camera-eval/clip-webcam.ts <clip.mp4> [--format webm|y4m|mjpeg]
 *        [--width 640] [--fps 10] [--seconds 240]
 */
import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { EVAL_DATA } from "./spend.ts";

export const WEBCAM_FORMATS = ["webm", "y4m", "mjpeg"] as const;
export type WebcamFormat = (typeof WEBCAM_FORMATS)[number];

const MJPEG_FPS = 30;
const defaultFps = (format: WebcamFormat) => (format === "mjpeg" ? MJPEG_FPS : 10);

export interface WebcamClipOptions {
  format?: WebcamFormat;
  width?: number;
  fps?: number;
  /** Only the first part of the clip. */
  seconds?: number;
  directory?: string;
}

/** Splits options that hold no paths. */
function words(...options: string[]) {
  return options.join(" ").split(" ");
}

export function webcamClipArgs(input: string, output: string, options: WebcamClipOptions = {}) {
  const { format = "webm", width = 640, fps = defaultFps(format), seconds } = options;
  if (format === "mjpeg" && fps !== MJPEG_FPS)
    throw new Error(`Chromium plays MJPEG at ${MJPEG_FPS} fps, so it must be made at that rate`);
  const codec: Record<WebcamFormat, string[]> = {
    // A key frame every two seconds keeps seeking cheap.
    webm: words(
      `-c:v libvpx-vp9 -b:v 0 -crf 34 -g ${Math.round(fps * 2)}`,
      "-deadline realtime -cpu-used 5 -row-mt 1 -pix_fmt yuv420p -f webm",
    ),
    // Chromium reads only 4:2:0 Y4M.
    y4m: words("-pix_fmt yuv420p -f yuv4mpegpipe"),
    mjpeg: words("-c:v mjpeg -q:v 5 -pix_fmt yuvj420p -f mjpeg"),
  };
  return [
    ...words("ffmpeg -hide_banner -loglevel error -nostdin -y"),
    "-i",
    input,
    "-an",
    ...(seconds === undefined ? [] : ["-t", String(seconds)]),
    "-vf",
    `fps=${fps},scale=${width}:-2:flags=area`,
    ...codec[format],
    output,
  ];
}

export function prepareWebcamClip(input: string, options: WebcamClipOptions = {}): string {
  const { format = "webm", width = 640, fps = defaultFps(format), seconds } = options;
  const directory = options.directory ?? join(EVAL_DATA, "webcam");
  mkdirSync(directory, { recursive: true });
  const part = seconds === undefined ? "" : `-${seconds}s`;
  const name = `${basename(input, extname(input))}-${width}w-${fps}fps${part}.${format}`;
  const output = join(directory, name);
  // Renamed when whole, so a stopped run never leaves a short file under the real name.
  const unfinished = `${output}.part`;
  const made = Bun.spawnSync(webcamClipArgs(input, unfinished, options), { stderr: "pipe" });
  if (!made.success) {
    rmSync(unfinished, { force: true });
    throw new Error(`ffmpeg failed: ${made.stderr.toString().trim()}`);
  }
  renameSync(unfinished, output);
  return output;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (name: string) => {
    const at = args.indexOf(`--${name}`);
    return at < 0 ? undefined : args.splice(at, 2)[1];
  };
  const format = (value("format") ?? "webm") as WebcamFormat;
  const [width, fps, seconds] = [value("width"), value("fps"), value("seconds")].map((text) =>
    text === undefined ? undefined : Number(text),
  );
  const [input, ...rest] = args;
  if (!input || rest.length || !WEBCAM_FORMATS.includes(format))
    throw new Error("Usage: clip-webcam.ts <clip.mp4> [--format webm|y4m|mjpeg] [--width] [--fps]");
  if ([width, fps, seconds].some((n) => n !== undefined && !(n > 0)))
    throw new Error("--width, --fps and --seconds take positive numbers");
  const output = prepareWebcamClip(input, {
    format,
    ...(width && { width }),
    ...(fps && { fps }),
    ...(seconds && { seconds }),
  });
  console.log(`${output}\n${(statSync(output).size / 1e6).toFixed(1)} MB`);
}
