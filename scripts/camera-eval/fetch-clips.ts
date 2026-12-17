import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { EVAL_DATA } from "./spend.ts";

const CLIP_ID_PATTERN = /^[a-z0-9-]+$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export interface ClipEntry {
  clipId: string;
  sourceVideoId: string;
  url: string;
  startS: number;
  durationS: number;
  sourceByteLength: number;
  sha256: string;
  ffmpegVersion: string;
  ffmpegArgs: readonly string[];
}

export interface ClipManifest {
  version: 1;
  clips: readonly ClipEntry[];
}

export type ChecksumDecision =
  | { status: "match" }
  | { status: "mismatch-warn"; message: string }
  | { status: "mismatch-error"; message: string };

export interface ChecksumDecisionInput {
  clipId: string;
  expectedSha256: string;
  actualSha256: string;
  expectedFfmpegVersion: string;
  currentFfmpegVersion: string;
}

export function parseClipManifest(raw: unknown): ClipManifest {
  if (!isRecord(raw)) throw new Error("Manifest must be a JSON object");
  if (raw.version !== 1) throw new Error(`Unsupported manifest version: ${String(raw.version)}`);
  if (!Array.isArray(raw.clips) || raw.clips.length === 0)
    throw new Error("Manifest must contain a non-empty clips array");

  const seen = new Set<string>();
  const clips: ClipEntry[] = [];

  for (const [index, item] of raw.clips.entries()) {
    const entry = parseClipEntry(item, index);
    if (seen.has(entry.clipId)) throw new Error(`Duplicate clipId in manifest: ${entry.clipId}`);
    seen.add(entry.clipId);
    clips.push(entry);
  }

  return { version: 1, clips };
}

function parseClipEntry(raw: unknown, index: number): ClipEntry {
  const prefix = `clips[${index}]`;
  if (!isRecord(raw)) throw new Error(`${prefix} must be an object`);

  const clipId = requireString(raw.clipId, `${prefix}.clipId`);
  if (!CLIP_ID_PATTERN.test(clipId))
    throw new Error(`${prefix}.clipId must match /^[a-z0-9-]+$/: ${clipId}`);

  const sourceVideoId = requireString(raw.sourceVideoId, `${prefix}.sourceVideoId`);
  const url = requireString(raw.url, `${prefix}.url`);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`${prefix}.url is not a valid URL: ${url}`);
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:")
    throw new Error(`${prefix}.url must use http or https: ${url}`);

  const startS = requireNumber(raw.startS, `${prefix}.startS`);
  if (startS < 0) throw new Error(`${prefix}.startS must be >= 0`);

  const durationS = requireNumber(raw.durationS, `${prefix}.durationS`);
  if (durationS <= 0) throw new Error(`${prefix}.durationS must be > 0`);

  const sourceByteLength = requireNumber(raw.sourceByteLength, `${prefix}.sourceByteLength`);
  if (!Number.isSafeInteger(sourceByteLength) || sourceByteLength <= 0)
    throw new Error(`${prefix}.sourceByteLength must be a positive integer`);

  const sha256 = requireString(raw.sha256, `${prefix}.sha256`);
  if (!SHA256_PATTERN.test(sha256))
    throw new Error(`${prefix}.sha256 must be a 64-character lowercase hex digest`);

  const ffmpegVersion = requireString(raw.ffmpegVersion, `${prefix}.ffmpegVersion`);

  if (!Array.isArray(raw.ffmpegArgs) || raw.ffmpegArgs.length === 0)
    throw new Error(`${prefix}.ffmpegArgs must be a non-empty array of strings`);
  const ffmpegArgs: string[] = [];
  for (const [argIndex, arg] of raw.ffmpegArgs.entries()) {
    ffmpegArgs.push(requireString(arg, `${prefix}.ffmpegArgs[${argIndex}]`));
  }

  return {
    clipId,
    sourceVideoId,
    url,
    startS,
    durationS,
    sourceByteLength,
    sha256,
    ffmpegVersion,
    ffmpegArgs,
  };
}

export function decideChecksumOutcome(input: ChecksumDecisionInput): ChecksumDecision {
  if (input.actualSha256 === input.expectedSha256) return { status: "match" };

  const details =
    `Checksum mismatch for ${input.clipId}: expected ${input.expectedSha256}, ` +
    `got ${input.actualSha256}`;

  if (input.currentFfmpegVersion === input.expectedFfmpegVersion) {
    return {
      status: "mismatch-error",
      message: `${details} (same ffmpeg version ${input.currentFfmpegVersion})`,
    };
  }

  return {
    status: "mismatch-warn",
    message:
      `${details} (manifest used ffmpeg ${input.expectedFfmpegVersion}, ` +
      `current ffmpeg is ${input.currentFfmpegVersion})`,
  };
}

export function parseFfmpegVersion(versionOutput: string): string {
  const firstLine = versionOutput.split(/\r?\n/u, 1)[0] ?? "";
  const match = /^ffmpeg version (\S+)/u.exec(firstLine.trim());
  if (!match?.[1]) throw new Error(`Could not parse ffmpeg version from: ${firstLine}`);
  return match[1];
}

export function parseCliArgs(
  argv: readonly string[],
  defaultManifestPath: string,
): { manifestPath: string } {
  let manifestPath = defaultManifestPath;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--manifest") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("Missing path after --manifest");
      manifestPath = resolve(value);
      i += 1;
      continue;
    }
    if (arg?.startsWith("--manifest=")) {
      const value = arg.slice("--manifest=".length);
      if (!value) throw new Error("Missing path after --manifest=");
      manifestPath = resolve(value);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { manifestPath };
}

export function buildFfmpegCommand(clip: ClipEntry, outputPath: string): string[] {
  return [
    "ffmpeg",
    "-y",
    "-nostdin",
    "-loglevel",
    "error",
    "-ss",
    String(clip.startS),
    "-i",
    clip.url,
    "-t",
    String(clip.durationS),
    ...clip.ffmpegArgs,
    outputPath,
  ];
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function detectFfmpegVersion(): string {
  const result = Bun.spawnSync(["ffmpeg", "-version"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString("utf8").trim();
    throw new Error(`ffmpeg -version failed (exit ${result.exitCode}): ${stderr}`);
  }
  return parseFfmpegVersion(result.stdout.toString("utf8"));
}

async function fetchClip(
  clip: ClipEntry,
  footageDir: string,
  currentFfmpegVersion: string,
): Promise<void> {
  const destination = join(footageDir, `${clip.clipId}.mp4`);
  mkdirSync(dirname(destination), { recursive: true });

  if (existsSync(destination)) {
    const existingSha = await sha256File(destination);
    if (existingSha === clip.sha256) {
      console.log(`skip ${clip.clipId}: already matches ${clip.sha256.slice(0, 12)}`);
      return;
    }
    console.log(
      `re-fetching ${clip.clipId}: existing file digest ${existingSha.slice(0, 12)} differs`,
    );
  }

  const tempPath = join(footageDir, `.${clip.clipId}.${process.pid}.tmp.mp4`);
  const command = buildFfmpegCommand(clip, tempPath);

  try {
    console.log(
      `fetch ${clip.clipId} (${clip.sourceVideoId} @ ${clip.startS}s +${clip.durationS}s)`,
    );
    const proc = Bun.spawn(command, { stdout: "inherit", stderr: "inherit" });
    const exitCode = await proc.exited;
    if (exitCode !== 0)
      throw new Error(`ffmpeg failed for ${clip.clipId} with exit code ${exitCode}`);

    const actualSha256 = await sha256File(tempPath);
    const decision = decideChecksumOutcome({
      clipId: clip.clipId,
      expectedSha256: clip.sha256,
      actualSha256,
      expectedFfmpegVersion: clip.ffmpegVersion,
      currentFfmpegVersion,
    });

    if (decision.status === "mismatch-error") throw new Error(decision.message);
    if (decision.status === "mismatch-warn") console.warn(`warning: ${decision.message}`);

    renameSync(tempPath, destination);
    console.log(`ok ${clip.clipId} -> ${destination} (${actualSha256.slice(0, 12)})`);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0)
    throw new Error(`${field} must be a non-empty string`);
  return value;
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`${field} must be a finite number`);
  return value;
}

if (import.meta.main) {
  const defaultManifestPath = join(import.meta.dir, "clips.json");
  const { manifestPath } = parseCliArgs(process.argv.slice(2), defaultManifestPath);
  const raw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  const manifest = parseClipManifest(raw);
  const currentFfmpegVersion = detectFfmpegVersion();
  const footageDir = join(EVAL_DATA, "footage");

  for (const clip of manifest.clips) {
    await fetchClip(clip, footageDir, currentFfmpegVersion);
  }
}
