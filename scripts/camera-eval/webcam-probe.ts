/**
 * Measures the two ways a clip can stand in for the webcam in headless Chromium, both read through
 * `camera-capture.ts`. No real camera, window or sound.
 *
 * The test clip shows its own frame number as a bar code, so every captured frame says which part
 * of the clip it shows. Each run compares that with what a runner could know:
 *
 * - `fake-y4m`, `fake-mjpeg`: `--use-file-for-fake-video-capture`, estimating the clip time as the
 *   time since `getUserMedia` resolved.
 * - `element`: a video element's `captureStream()`, reading its `currentTime` at each picture.
 *
 * Usage: bun scripts/camera-eval/webcam-probe.ts [--seconds 240] [--only fake-y4m,element]
 *        [--clip-seconds 5]   a clip shorter than the run, to see what happens at its end
 *        [--mjpeg-as-is]      encode MJPEG at 10 fps, which Chromium then plays three times fast
 */
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { prepareWebcamClip } from "./clip-webcam.ts";
import { EVAL_DATA } from "./spend.ts";

const WIDTH = 640;
const HEIGHT = 360;
const FPS = 10;
/** Chromium plays every MJPEG file at this rate, whatever it was encoded at. */
const MJPEG_FPS = 30;
const BITS = 16;
const RUNS = { "fake-y4m": "y4m", "fake-mjpeg": "mjpeg", element: "webm" } as const;
type Run = keyof typeof RUNS;

/** A clip whose top two bands are the frame number and its inverse, most significant bit first. */
async function barClip(path: string, seconds: number) {
  const input = `-f rawvideo -pix_fmt gray -s ${WIDTH}x${HEIGHT} -r ${FPS} -i -`;
  const output = "-c:v libx264 -preset veryfast -crf 16 -pix_fmt yuv420p";
  const options = `ffmpeg -hide_banner -loglevel error -y ${input} ${output}`;
  const encoder = Bun.spawn([...options.split(" "), path], { stdin: "pipe" });
  const cell = WIDTH / BITS;
  for (let n = 0; n < seconds * FPS; n += 1) {
    const frame = Buffer.alloc(WIDTH * HEIGHT, 128);
    for (let y = 0; y < 120; y += 1)
      for (let bit = 0; bit < BITS; bit += 1) {
        const set = (n >> (BITS - 1 - bit)) & 1;
        const shade = set === (y < 60 ? 1 : 0) ? 235 : 16;
        frame.fill(shade, y * WIDTH + bit * cell, y * WIDTH + (bit + 1) * cell);
      }
    encoder.stdin.write(frame);
    await encoder.stdin.flush();
  }
  await encoder.stdin.end();
  if ((await encoder.exited) !== 0) throw new Error("ffmpeg could not make the test clip");
}

type Sample = { atMs: number; bar: number | null; mediaMs: number | null; bytes: number };

/** Runs in the page. */
async function capture({ run, seconds, bits }: { run: Run; seconds: number; bits: number }) {
  const module = "/camera-capture.js";
  const { captureCamera, browserSurface } = await import(module);
  const video = document.createElement("video");
  let calledAt: number;
  let resolvedAt: number;
  let stream: MediaStream;
  const support = {
    mp4: video.canPlayType('video/mp4; codecs="avc1.64001f"'),
    webm: video.canPlayType('video/webm; codecs="vp9"'),
  };
  if (run === "element") {
    video.src = URL.createObjectURL(await (await fetch("/clip.webm")).blob());
    video.muted = true;
    document.body.append(video);
    await new Promise((resolve) =>
      video.addEventListener("canplaythrough", resolve, { once: true }),
    );
    stream = (video as HTMLVideoElement & { captureStream(): MediaStream }).captureStream();
    calledAt = performance.now();
    await video.play();
    resolvedAt = performance.now();
  } else {
    calledAt = performance.now();
    stream = await navigator.mediaDevices.getUserMedia({ video: true });
    resolvedAt = performance.now();
  }
  const track = stream.getVideoTracks()[0]!;
  const settings = track.getSettings();

  const decode = ({ width, data }: { width: number; data: Uint8Array }) => {
    const cell = width / bits;
    // Each band is a sixth of the picture high.
    const band = (width * 9) / 16 / 6;
    let number = 0;
    for (let bit = 0; bit < bits; bit += 1) {
      const x = Math.floor((bit + 0.5) * cell);
      const high = data[Math.floor(band / 2) * width + x]! > 128;
      const inverse = data[Math.floor(band * 1.5) * width + x]! > 128;
      if (high === inverse) return null;
      number = number * 2 + Number(high);
    }
    return number;
  };
  const samples: Sample[] = [];
  let mediaMs: number | null = null;
  const session = captureCamera(stream, {
    surface: (input: MediaStream, sizes: unknown) => {
      const real = browserSurface(input, sizes);
      return {
        grab() {
          const at = run === "element" ? video.currentTime * 1_000 : null;
          const grab = real.grab();
          if (grab) mediaMs = at;
          return grab;
        },
        release: () => real.release(),
      };
    },
    onFrame: ({ frame, luma }: any) =>
      samples.push({ atMs: frame.atMs, bar: decode(luma), mediaMs, bytes: frame.bytes.length }),
  });
  await new Promise((resolve) => setTimeout(resolve, seconds * 1_000));
  const stats = session.stats();
  const startedAt = session.startedAtMs!;
  const state = track.readyState;
  session.stop();
  // Does a second camera session start the file again, or join it where it is?
  let reopenedBar: number | null = null;
  if (run !== "element") {
    const again = await navigator.mediaDevices.getUserMedia({ video: true });
    const second = await new Promise<number | null>((resolve) => {
      const next = captureCamera(again, {
        onFrame: ({ luma }: any) => {
          next.stop();
          resolve(decode(luma));
        },
      });
    });
    reopenedBar = second;
  }
  return {
    support,
    settings: { width: settings.width, height: settings.height, frameRate: settings.frameRate },
    openMs: resolvedAt - calledAt,
    firstFrameAfterResolveMs: startedAt - resolvedAt,
    stats,
    trackStateAtEnd: state,
    reopenedBar,
    samples,
  };
}

const sorted = (values: number[]) => values.toSorted((a, b) => a - b);
const spread = (values: number[]) => {
  const s = sorted(values);
  const at = (share: number) => Math.round(s[Math.round(share * (s.length - 1))]!);
  return { min: at(0), median: at(0.5), p99: at(0.99), max: at(1) };
};

/** Least-squares slope of `y` over `x`. */
function slope(points: Array<[number, number]>) {
  const n = points.length;
  const mx = points.reduce((sum, [x]) => sum + x, 0) / n;
  const my = points.reduce((sum, [, y]) => sum + y, 0) / n;
  const spreadX = points.reduce((sum, [x]) => sum + (x - mx) ** 2, 0);
  return points.reduce((sum, [x, y]) => sum + (x - mx) * (y - my), 0) / spreadX;
}

/** The middle of the clip frame shown: a bar code is exact to one frame. */
const shownMs = (sample: Sample) => ((sample.bar! + 0.5) * 1_000) / FPS;

function summarize(run: Run, result: Awaited<ReturnType<typeof capture>>) {
  const read = result.samples.filter((s) => s.bar !== null);
  const estimate = (s: Sample) =>
    run === "element" ? s.mediaMs! : s.atMs + result.firstFrameAfterResolveMs;
  const errors = read.map((s): [number, number] => [s.atMs, estimate(s) - shownMs(s)]);
  const wraps = read.filter((s, i) => i > 0 && s.bar! < read[i - 1]!.bar!);
  const gaps = read.slice(1).map((s, i) => s.atMs - read[i]!.atMs);
  const { samples, ...rest } = result;
  return {
    run,
    ...rest,
    frames: samples.length,
    unreadable: samples.length - read.length,
    firstBar: read[0]?.bar,
    lastBar: read.at(-1)?.bar,
    seconds: Math.round(read.at(-1)!.atMs / 100) / 10,
    frameGapMs: spread(gaps),
    jpegBytes: spread(samples.map((s) => s.bytes)),
    wraps: wraps.map((s) => ({ atMs: Math.round(s.atMs), bar: s.bar })),
    /** Estimated clip time minus the time shown. */
    errorMs: spread(errors.map(([, error]) => error)),
    /** The same after taking the first frame's error as a known offset. */
    errorAfterCalibrationMs: spread(errors.map(([, error]) => error - errors[0]![1])),
    driftMsPer4Min: Math.round(slope(errors) * 240_000),
  };
}

function value(name: string) {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
}

if (import.meta.main) {
  const seconds = Number(value("seconds") ?? 240);
  const clipSeconds = Number(value("clip-seconds") ?? seconds + 8);
  const chosen = (value("only")?.split(",") ?? Object.keys(RUNS)) as Run[];
  if (!(seconds > 0) || !(clipSeconds > 0) || !chosen.every((run) => run in RUNS))
    throw new Error("Usage: webcam-probe.ts [--seconds n] [--clip-seconds n] [--only runs]");

  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const directory = join(EVAL_DATA, "runs", `webcam-probe-${stamp}`);
  mkdirSync(directory, { recursive: true });
  const source = join(directory, `bars-${clipSeconds}s.mp4`);
  await barClip(source, clipSeconds);
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "../../apps/desktop/src/camera-capture.ts")],
    target: "browser",
  });
  const script = await built.outputs[0]!.text();

  const results = await Promise.all(
    chosen.map(async (run) => {
      const format = RUNS[run];
      const fps = format === "mjpeg" && !process.argv.includes("--mjpeg-as-is") ? MJPEG_FPS : FPS;
      const clip = prepareWebcamClip(source, { format, fps, directory });
      const browser = await chromium.launch({
        headless: true,
        env: { HOME: process.env.HOME!, PATH: process.env.PATH! },
        args: [
          // Always a fake device: with no file it shows a test pattern, never the real camera.
          "--use-fake-device-for-media-stream",
          "--use-fake-ui-for-media-stream",
          ...(run === "element" ? [] : [`--use-file-for-fake-video-capture=${clip}`]),
          "--disable-audio-output",
          "--mute-audio",
          "--autoplay-policy=no-user-gesture-required",
        ],
      });
      try {
        const page = await browser.newPage();
        await page.route("https://clip.test/**", (route) => {
          const path = new URL(route.request().url()).pathname;
          if (path === "/camera-capture.js")
            return route.fulfill({ contentType: "text/javascript", body: script });
          if (path === "/clip.webm")
            return route.fulfill({ contentType: "video/webm", path: clip });
          return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>clip" });
        });
        await page.goto("https://clip.test/");
        const result = await page.evaluate(capture, { run, seconds, bits: BITS });
        writeFileSync(join(directory, `${run}.json`), JSON.stringify(result));
        return Object.assign(summarize(run, result), {
          browser: browser.version(),
          clipMB: Math.round(statSync(clip).size / 1e5) / 10,
        });
      } catch (error) {
        return { run, error: String(error) };
      } finally {
        await browser.close();
        rmSync(clip, { force: true });
      }
    }),
  );
  rmSync(source, { force: true });
  writeFileSync(join(directory, "summary.json"), JSON.stringify(results, null, 2));
  for (const result of results) console.log(JSON.stringify(result));
  console.log(`Evidence: ${directory}`);
}
