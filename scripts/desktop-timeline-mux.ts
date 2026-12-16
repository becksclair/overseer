import { spawnSync } from "node:child_process";
import { chmodSync, linkSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

type Mux = {
  video: string;
  audio: string;
  output: string;
  videoStartMs: number | null;
  audioStartMs: number | null;
};

function durationMs(file: string) {
  const probe = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-show_entries",
      "format=duration",
      "-of",
      "default=nw=1:nk=1",
      file,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  return probe.status === 0 ? Number(probe.stdout) * 1000 : NaN;
}

/** Preserve every delivery frame and limit the audio to the take. Never touch the native source. */
export function muxDesktopVideo({ video, audio, output, videoStartMs, audioStartMs }: Mux) {
  if (
    videoStartMs === null ||
    audioStartMs === null ||
    !Number.isFinite(videoStartMs) ||
    !Number.isFinite(audioStartMs)
  )
    return { ok: false, offsetMs: null, error: "missing-clock" };
  const offsetMs = Math.round(audioStartMs - videoStartMs);
  let scratch: string | undefined;
  try {
    if (
      ![video, audio, output].every(isAbsolute) ||
      !output.endsWith(".mp4") ||
      !video.endsWith(".mp4") ||
      !/\.(wav|m4a)$/.test(audio) ||
      !statSync(video).isFile() ||
      !statSync(audio).isFile()
    )
      return { ok: false, offsetMs, error: "invalid-media" };
    const duration = durationMs(video);
    const audioDuration = durationMs(audio);
    if (!(duration > 0 && audioDuration > 0)) return { ok: false, offsetMs, error: "probe-failed" };
    if (offsetMs >= duration || offsetMs + audioDuration <= 0)
      return { ok: false, offsetMs, error: "no-media-overlap" };

    scratch = mkdtempSync(join(dirname(output), ".mux-"));
    const copy = join(scratch, "copy.mp4");
    const align =
      offsetMs < 0
        ? `atrim=start=${-offsetMs / 1000},asetpts=PTS-STARTPTS`
        : `adelay=${offsetMs}:all=1`;
    const result = spawnSync(
      "ffmpeg",
      [
        "-nostdin",
        "-n",
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-i",
        video,
        "-protocol_whitelist",
        "file",
        "-i",
        audio,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        // The default two-loop encoder stalled on a 16 kHz rehearsal after
        // applying the measured delay. Keep sample timing and video unchanged.
        "-aac_coder",
        "fast",
        "-af",
        `${align},atrim=duration=${duration / 1000}`,
        "-movflags",
        "+faststart",
        copy,
      ],
      { stdio: "ignore", timeout: 120_000, killSignal: "SIGKILL" },
    );
    if (result.status !== 0) return { ok: false, offsetMs, error: "ffmpeg-failed" };
    // Atomic no-clobber publication, even if an input was also passed as output.
    chmodSync(copy, 0o600);
    linkSync(copy, output);
    return { ok: true, offsetMs };
  } catch {
    return { ok: false, offsetMs, error: "media-io" };
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
