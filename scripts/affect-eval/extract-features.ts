import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BLENDSHAPE_NAMES,
  type AcousticSample,
  type BlendshapeName,
  type BlendshapeScores,
  type CameraFrame,
  type GazeDirection,
  type HandFaceCue,
  type HeadPose,
  type OwnerGateResult,
  type SceneMs,
  type VisualSample,
} from "../../packages/camera-affect/src/index.ts";
import type { FrameLoader, ReplayTimelineEntry } from "./replay.ts";
import { AFFECT_EVAL_DATA } from "./spend.ts";

const BLENDSHAPE_SET: ReadonlySet<string> = new Set(BLENDSHAPE_NAMES);
const OWNER_GATE_STATUSES = new Set([
  "disabled",
  "unenrolled",
  "matched",
  "non_owner",
  "no_face",
  "occluded",
]);

/** One extracted 15 fps timeline record: a VisualSample and AcousticSample at the same scene time. */
export interface ExtractedTimelineEntry extends ReplayTimelineEntry {
  atMs: SceneMs;
  visual: VisualSample;
  acoustic: AcousticSample;
}

export interface ExtractFeaturesOptions {
  inputPath: string;
  outputPath: string;
  framesDir?: string;
  modelPath?: string;
  durationMs?: number;
  cwd?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(context: string, message: string): never {
  throw new Error(`${context}: ${message}`);
}

function expectRecord(value: unknown, context: string, field: string): Record<string, unknown> {
  if (!isRecord(value)) fail(context, `${field} must be an object`);
  return value;
}

function expectNumber(value: unknown, context: string, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    fail(context, `${field} must be a finite number`);
  return value;
}

function expectRange(
  value: unknown,
  context: string,
  field: string,
  low: number,
  high: number,
): number {
  const number = expectNumber(value, context, field);
  if (number < low || number > high) fail(context, `${field} must be in [${low}, ${high}]`);
  return number;
}

function expectBoolean(value: unknown, context: string, field: string): boolean {
  if (typeof value !== "boolean") fail(context, `${field} must be a boolean`);
  return value;
}

function expectString(value: unknown, context: string, field: string): string {
  if (typeof value !== "string") fail(context, `${field} must be a string`);
  return value;
}

function validateOwnerGate(value: unknown, context: string): OwnerGateResult {
  const record = expectRecord(value, context, "ownerGate");
  const status = expectString(record.status, context, "ownerGate.status");
  if (!OWNER_GATE_STATUSES.has(status)) fail(context, `unknown ownerGate status "${status}"`);
  const faceCount = expectNumber(record.faceCount, context, "ownerGate.faceCount");
  if (!Number.isInteger(faceCount) || faceCount < 0)
    fail(context, "ownerGate.faceCount must be a non-negative integer");
  const result: OwnerGateResult = {
    status: status as OwnerGateResult["status"],
    faceCount,
  };
  if (record.similarity !== undefined && record.similarity !== null) {
    result.similarity = expectNumber(record.similarity, context, "ownerGate.similarity");
  }
  if (record.ownerFaceIndex !== undefined) {
    const index = expectNumber(record.ownerFaceIndex, context, "ownerGate.ownerFaceIndex");
    if (!Number.isInteger(index) || index < 0)
      fail(context, "ownerGate.ownerFaceIndex must be a non-negative integer");
    result.ownerFaceIndex = index;
  }
  return result;
}

function validateBlendshapes(value: unknown, context: string): BlendshapeScores {
  const record = expectRecord(value, context, "blendshapes");
  const scores: BlendshapeScores = {};
  for (const [name, score] of Object.entries(record)) {
    if (!BLENDSHAPE_SET.has(name)) fail(context, `unknown blendshape "${name}"`);
    scores[name as BlendshapeName] = expectRange(score, context, `blendshapes.${name}`, 0, 1);
  }
  return scores;
}

function validateHeadPose(value: unknown, context: string): HeadPose {
  const record = expectRecord(value, context, "headPose");
  return {
    pitchDeg: expectNumber(record.pitchDeg, context, "headPose.pitchDeg"),
    yawDeg: expectNumber(record.yawDeg, context, "headPose.yawDeg"),
    rollDeg: expectNumber(record.rollDeg, context, "headPose.rollDeg"),
  };
}

function validateGaze(value: unknown, context: string): GazeDirection {
  const record = expectRecord(value, context, "gaze");
  return {
    x: expectRange(record.x, context, "gaze.x", -1, 1),
    y: expectRange(record.y, context, "gaze.y", -1, 1),
    onScreen: expectBoolean(record.onScreen, context, "gaze.onScreen"),
  };
}

function validateHandFace(value: unknown, context: string): HandFaceCue {
  const record = expectRecord(value, context, "handFace");
  return {
    handNearFace: expectBoolean(record.handNearFace, context, "handFace.handNearFace"),
    handCoveringEyes: expectBoolean(record.handCoveringEyes, context, "handFace.handCoveringEyes"),
    handCoveringMouth: expectBoolean(
      record.handCoveringMouth,
      context,
      "handFace.handCoveringMouth",
    ),
    headInHands: expectBoolean(record.headInHands, context, "handFace.headInHands"),
    confidence: expectRange(record.confidence, context, "handFace.confidence", 0, 1),
  };
}

function validateVisual(value: unknown, atMs: number, context: string): VisualSample {
  const record = expectRecord(value, context, "visual");
  const visualAtMs = expectNumber(record.atMs, context, "visual.atMs");
  if (visualAtMs !== atMs) fail(context, `visual.atMs ${visualAtMs} does not match ${atMs}`);
  const visual: VisualSample = {
    atMs,
    ownerGate: validateOwnerGate(record.ownerGate, context),
    facePresent: expectBoolean(record.facePresent, context, "visual.facePresent"),
    confidence: expectRange(record.confidence, context, "visual.confidence", 0, 1),
  };
  if (record.blendshapes !== undefined)
    visual.blendshapes = validateBlendshapes(record.blendshapes, context);
  if (record.headPose !== undefined) visual.headPose = validateHeadPose(record.headPose, context);
  if (record.gaze !== undefined) visual.gaze = validateGaze(record.gaze, context);
  if (record.handFace !== undefined) visual.handFace = validateHandFace(record.handFace, context);
  if (record.eyeOpenness !== undefined)
    visual.eyeOpenness = expectRange(record.eyeOpenness, context, "visual.eyeOpenness", 0, 1);
  return visual;
}

function validateAcoustic(value: unknown, atMs: number, context: string): AcousticSample {
  const record = expectRecord(value, context, "acoustic");
  const acousticAtMs = expectNumber(record.atMs, context, "acoustic.atMs");
  if (acousticAtMs !== atMs) fail(context, `acoustic.atMs ${acousticAtMs} does not match ${atMs}`);
  const pauseDurationMs = expectNumber(record.pauseDurationMs, context, "acoustic.pauseDurationMs");
  if (pauseDurationMs < 0) fail(context, "acoustic.pauseDurationMs must be non-negative");
  const acoustic: AcousticSample = {
    atMs,
    speechActive: expectBoolean(record.speechActive, context, "acoustic.speechActive"),
    pauseDurationMs,
    rms: expectRange(record.rms, context, "acoustic.rms", 0, 1),
    pitchFlatness: expectRange(record.pitchFlatness, context, "acoustic.pitchFlatness", 0, 1),
    sniffleSobScore: expectRange(record.sniffleSobScore, context, "acoustic.sniffleSobScore", 0, 1),
  };
  if (record.pitchHz !== undefined) {
    const pitchHz = expectNumber(record.pitchHz, context, "acoustic.pitchHz");
    if (pitchHz <= 0) fail(context, "acoustic.pitchHz must be positive");
    acoustic.pitchHz = pitchHz;
  }
  return acoustic;
}

/** Load and validate an extracted JSONL timeline. Rejects malformed or out-of-order rows. */
export function loadExtractedTimeline(jsonlPath: string): readonly ExtractedTimelineEntry[] {
  const text = readFileSync(jsonlPath, "utf8");
  const entries: ExtractedTimelineEntry[] = [];
  let previousAtMs = -1;
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    const context = `${jsonlPath}:${index + 1}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      fail(context, `invalid JSON (${error instanceof Error ? error.message : String(error)})`);
    }
    const record = expectRecord(parsed, context, "record");
    const atMs = expectNumber(record.atMs, context, "atMs");
    if (atMs < 0) fail(context, "atMs must be non-negative");
    if (atMs < previousAtMs)
      fail(context, `atMs ${atMs} is earlier than previous tick ${previousAtMs}`);
    const visual = validateVisual(record.visual, atMs, context);
    const acoustic = validateAcoustic(record.acoustic, atMs, context);
    entries.push({ atMs, visual, acoustic });
    previousAtMs = atMs;
  }
  return entries;
}

interface FrameIndexEntry {
  atMs: SceneMs;
  file: string;
  width: number;
  height: number;
}

function loadFrameIndex(framesDir: string): FrameIndexEntry[] {
  const indexPath = join(framesDir, "index.json");
  if (!existsSync(indexPath)) return [];
  const context = indexPath;
  const parsed = JSON.parse(readFileSync(indexPath, "utf8")) as unknown;
  const record = expectRecord(parsed, context, "index");
  if (!Array.isArray(record.frames)) fail(context, "frames must be an array");
  const frames: FrameIndexEntry[] = [];
  for (const [index, raw] of record.frames.entries()) {
    const frameContext = `${context}[${index}]`;
    const frame = expectRecord(raw, frameContext, "frame");
    const atMs = expectNumber(frame.atMs, frameContext, "atMs");
    const width = expectNumber(frame.width, frameContext, "width");
    const height = expectNumber(frame.height, frameContext, "height");
    const file = expectString(frame.file, frameContext, "file");
    if (width <= 0 || height <= 0) fail(frameContext, "width and height must be positive");
    frames.push({ atMs, file, width, height });
  }
  return frames.toSorted((a, b) => a.atMs - b.atMs);
}

/**
 * Build a strict replay frame loader for optional 640 px JPEG frames written by `extract-features.py`.
 * Returns the newest frame at or before the requested scene time, or undefined before the first frame.
 */
export function createExtractedFrameLoader(
  framesDir: string,
  options: { maxFrames?: number; spacingMs?: number } = {},
): FrameLoader {
  const index = loadFrameIndex(framesDir);
  const maxFrames = Math.max(1, Math.min(2, options.maxFrames ?? 2));
  const spacingMs = Math.max(250, options.spacingMs ?? 1_500);
  const toFrame = (entry: FrameIndexEntry): CameraFrame => ({
    id: `frame-${entry.atMs}`,
    atMs: entry.atMs,
    mime: "image/jpeg",
    bytes: readFileSync(join(framesDir, entry.file)),
    width: entry.width,
    height: entry.height,
  });

  return (atMs: SceneMs): CameraFrame | readonly CameraFrame[] | undefined => {
    let newestIndex = -1;
    for (let i = 0; i < index.length; i += 1) {
      if (index[i]!.atMs > atMs) break;
      newestIndex = i;
    }
    if (newestIndex < 0) return undefined;
    const newest = index[newestIndex]!;
    if (maxFrames === 1) return toFrame(newest);

    let earlier: FrameIndexEntry | undefined;
    for (let i = newestIndex - 1; i >= 0; i -= 1) {
      const candidate = index[i]!;
      if (newest.atMs - candidate.atMs >= spacingMs) {
        earlier = candidate;
        break;
      }
    }
    return earlier ? [toFrame(earlier), toFrame(newest)] : toFrame(newest);
  };
}

const EXTRACTOR_SCRIPT = join(import.meta.dir, "extract-features.py");

/** Run the offline Python feature extractor through `uv`, installing its runtime deps on demand. */
export async function extractFeatures(options: ExtractFeaturesOptions): Promise<void> {
  const args = [
    "run",
    "--with",
    "mediapipe",
    "--with",
    "opencv-python-headless",
    "--with",
    "numpy",
    EXTRACTOR_SCRIPT,
    "--input",
    options.inputPath,
    "--output",
    options.outputPath,
  ];
  if (options.framesDir !== undefined) args.push("--frames-dir", options.framesDir);
  if (options.modelPath !== undefined) args.push("--model", options.modelPath);
  if (options.durationMs !== undefined) args.push("--duration-ms", String(options.durationMs));
  const child = Bun.spawn(["uv", ...args], {
    cwd: options.cwd ?? process.cwd(),
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    throw new Error(`Feature extraction failed with exit code ${exitCode}`);
  }
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const inputPath = valueAfter(args, "--input");
  if (!inputPath)
    throw new Error("Usage: extract-features.ts --input <mp4> [--id <id>] [--output <jsonl>]");
  const id =
    valueAfter(args, "--id") ??
    inputPath
      .split("/")
      .pop()
      ?.replace(/\.[^.]+$/u, "") ??
    "sequence";
  const outputPath =
    valueAfter(args, "--output") ?? join(AFFECT_EVAL_DATA, "features", `${id}.jsonl`);
  const framesDir =
    valueAfter(args, "--frames-dir") ??
    (args.includes("--frames") ? join(AFFECT_EVAL_DATA, "frames", id) : undefined);
  const durationRaw = valueAfter(args, "--duration-ms");
  await extractFeatures({
    inputPath,
    outputPath,
    ...(framesDir === undefined ? {} : { framesDir }),
    ...(valueAfter(args, "--model") === undefined
      ? {}
      : { modelPath: valueAfter(args, "--model") }),
    ...(durationRaw === undefined ? {} : { durationMs: Number(durationRaw) }),
  });
}

if (import.meta.main) {
  await main();
}
