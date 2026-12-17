/**
 * The second Computer Use voice scene, for a disposable Mac guest. A YouTube channel is open in
 * Brave and a terminal window is open too, both behind Overseer. Joe asks Kate to find them and to
 * download the newest video with yt-dlp.
 *
 * `setup` checks that the tools are there, so a missing one is never mistaken for a failure of
 * hers, and looks up which video is newest. `score` opens the file that arrived.
 *
 * Usage:
 *   bun run scripts/desktop-video-fixture.ts setup --manifest <abs-json> --folder <abs-dir>
 *     [--channel <url>] [--terminal <name>]
 *   bun run scripts/desktop-video-fixture.ts score --manifest <abs-json>
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { findVideo, parseFixture, type Video } from "./voice-desktop-harness-evidence.ts";

const CHANNEL = "https://www.youtube.com/@OpenAI/videos";
/** A longer one would spend the call on the download. */
const MAX_SECONDS = 900;

export type ExpectedVideo = Video & { seconds: number; channel: string };

function run(command: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command);
  if (exitCode !== 0)
    throw new Error(`${command[0]} failed: ${stderr.toString().trim().slice(-500)}`);
  return stdout.toString().trim();
}

/** Reads yt-dlp's `id`, `duration`, `channel` and `title`, one to a line. */
export function newestVideo(output: string, folder: string): ExpectedVideo {
  const [id, duration, channel, ...title] = output.split("\n");
  const seconds = Number(duration);
  if (!id || !channel || !title.length || !Number.isFinite(seconds))
    throw new Error("yt-dlp did not say which video is newest");
  if (seconds > MAX_SECONDS)
    throw new Error(`The newest video runs ${seconds} s; choose another --channel`);
  return { folder, id, title: title.join(" "), seconds, channel };
}

function setup(manifest: string, folder: string, channel: string, terminal: string) {
  for (const tool of ["yt-dlp", "ffmpeg", "ffprobe"])
    if (!Bun.which(tool)) throw new Error(`${tool} is not installed`);
  if (existsSync(manifest)) throw new Error("The manifest already exists");
  mkdirSync(folder, { recursive: true });

  const look = ["yt-dlp", "--simulate", "--playlist-items", "1", "--print"];
  // Without `--flat-playlist` this also proves that the video can be had from here.
  const video = newestVideo(
    run([...look, "%(id)s\n%(duration)s\n%(channel)s\n%(title)s", channel]),
    folder,
  );
  if (findVideo(video)) throw new Error("The video is already in the folder");

  const fixture = {
    play: "video",
    channel,
    scene: { browserAsHeard: "break", terminal, folder: basename(folder) },
    moved: [],
    created: [],
    downloaded: [video],
    answers: [
      { line: "find-page", says: [video.channel] },
      { line: "find-behind", says: [video.channel, "YouTube"] },
    ],
  };
  parseFixture(JSON.stringify(fixture));
  writeFileSync(manifest, `${JSON.stringify(fixture, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return fixture;
}

export function judgeVideo(
  expected: ExpectedVideo,
  probe: { streams?: Array<{ codec_type?: string }>; format?: { duration?: string } },
) {
  const kinds = new Set(probe.streams?.map(({ codec_type }) => codec_type));
  const seconds = Number(probe.format?.duration);
  const checks = {
    picture: kinds.has("video"),
    sound: kinds.has("audio"),
    // YouTube rounds the length it lists.
    whole: Math.abs(seconds - expected.seconds) <= 2,
  };
  return { ok: Object.values(checks).every(Boolean), seconds, ...checks };
}

function score(manifest: string) {
  const { downloaded } = JSON.parse(readFileSync(manifest, "utf8")) as {
    downloaded: ExpectedVideo[];
  };
  const videos = downloaded.map((expected) => {
    const path = findVideo(expected);
    if (!path) return { ok: false, title: expected.title, file: null };
    const show = "stream=codec_type:format=duration";
    const probe = run(["ffprobe", "-v", "error", "-of", "json", "-show_entries", show, path]);
    const verdict = judgeVideo(expected, JSON.parse(probe));
    return Object.assign(verdict, { title: expected.title, file: path });
  });
  return { ok: videos.length > 0 && videos.every(({ ok }) => ok), videos };
}

if (import.meta.main) {
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        manifest: { type: "string" },
        folder: { type: "string" },
        channel: { type: "string", default: CHANNEL },
        terminal: { type: "string", default: "Terminal" },
      },
    });
    const { manifest, folder } = values;
    if (!manifest || !isAbsolute(manifest)) throw new Error("--manifest needs an absolute path");
    if (positionals[0] === "setup") {
      if (!folder || !isAbsolute(folder)) throw new Error("--folder needs an absolute path");
      console.log(JSON.stringify(setup(manifest, folder, values.channel, values.terminal)));
    } else if (positionals[0] === "score") {
      const result = score(manifest);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.ok ? 0 : 1;
    } else throw new Error("Use setup or score");
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
