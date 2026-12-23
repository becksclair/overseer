/**
 * Shared types for camera vision: frames in, observations kept, questions answered.
 *
 * Every time is a whole or fractional number of milliseconds on the **scene clock**, which starts
 * at 0 with the first frame of a camera session or a replayed clip. Wall-clock time never appears
 * here, so a live session and a replay follow the same rules.
 *
 * Two rules keep a replay honest:
 * - An answer asked at `t` may use only frames with `atMs <= t`.
 * - A description counts as known only once `availableAtMs <= now`, which is the time it was
 *   requested plus the time the model really took.
 */
import type { FramePose } from "./pose.ts";

export type SceneMs = number;

export interface SceneClock {
  now(): SceneMs;
}

/** One encoded camera image. Live frames stay in memory: never log, persist or serialize `bytes`. */
export interface CameraFrame {
  /** Unique within a session and safe to log. */
  id: string;
  atMs: SceneMs;
  mime: "image/jpeg";
  bytes: Uint8Array;
  width: number;
  height: number;
  /** Optional mobile spatial pose. Stays in memory only; never log or persist coordinates. */
  pose?: FramePose;
  moveId?: number;
}

/** A small grayscale copy of a frame, one byte per pixel, row by row. Used only to compare frames. */
export interface LumaPlane {
  width: number;
  height: number;
  data: Uint8Array;
}

/** The source supplies the luma plane, so nothing downstream has to decode a JPEG. */
export interface FrameCandidate {
  frame: CameraFrame;
  luma: LumaPlane;
}

/** What a vision model said about one or more frames, with the frames that support it. */
export interface Observation {
  id: string;
  /** Times of the earliest and latest frames examined. */
  fromMs: SceneMs;
  toMs: SceneMs;
  frameIds: readonly string[];
  text: string;
  /** Optional privacy-safe orientation tag (never raw coordinates), e.g. `"rear camera, facing NNE (~25°)"`. */
  poseTag?: string;
  requestedAtMs: SceneMs;
  availableAtMs: SceneMs;
  model: string;
}

export interface VisionUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** `null` when the price is unknown. Never report an unknown price as zero. */
  costUsd: number | null;
}

export interface VisionRequest {
  onUsage?: (receipt: { createdAt: string; requestId: string; usage?: VisionUsage }) => void;
  /**
   * `describe` keeps the timeline current. `examine` looks at chosen frames for one question.
   * `plan` reads a question without images to choose which frames `examine` should see.
   */
  purpose: "describe" | "examine" | "plan";
  /** Trusted instructions. Anything read from the scene belongs in `context`. */
  instructions: string;
  /** Untrusted or derived text: the user's question, earlier descriptions. */
  context: string;
  /** Oldest first. The client labels each image with its id and scene time. */
  frames: readonly CameraFrame[];
  maxOutputTokens: number;
  signal?: AbortSignal;
}

export type VisionReply =
  | {
      ok: true;
      text: string;
      model: string;
      latencyMs: number;
      /** Time to the first text, when the client streams. */
      firstTextMs?: number;
      usage: VisionUsage;
    }
  | {
      ok: false;
      reason: "timeout" | "aborted" | "http" | "network" | "empty" | "refused";
      /** Safe to log: no image bytes, request body or credentials. */
      message: string;
      model: string;
      latencyMs: number;
      usage?: VisionUsage;
    };

/** One tool-free request to a model that can see. Failures are returned, never thrown. */
export interface VisionClient {
  readonly model: string;
  /** The tier its requests pay for, when that is not the model's usual one. */
  readonly serviceTier?: string;
  look(request: VisionRequest): Promise<VisionReply>;
}

export const APPROACHES = ["latest-frame", "descriptions", "reexamine"] as const;
export type Approach = (typeof APPROACHES)[number];

export interface AskedQuestion {
  id: string;
  text: string;
  askedAtMs: SceneMs;
}

export interface Answer {
  questionId: string;
  approach: Approach;
  askedAtMs: SceneMs;
  /**
   * `not-seen` means the object or event was looked for and never found. `unsure` means there may
   * be evidence but it does not settle the question. `failed` means no model answer came back.
   */
  outcome: "answered" | "not-seen" | "unsure" | "failed";
  text: string;
  /** Frames the answer rests on. Each has `atMs <= askedAtMs`. */
  frameIds: readonly string[];
  /** From the question to the first usable text, and to the complete answer. */
  firstTextMs?: number;
  latencyMs: number;
  /** Cost of answering only. Descriptions made beforehand are reported by `usage()`. */
  usage: VisionUsage;
}

/**
 * One way of watching a scene and answering questions about it.
 *
 * `offer` must be called in time order. It settles when all work that frame started has finished,
 * so a replay can await it while a live session need not. `ask` captures what is known before its
 * first `await`, so the caller may offer later frames without changing the answer.
 */
export interface SceneWatcher {
  readonly approach: Approach;
  offer(candidate: FrameCandidate): Promise<void>;
  ask(question: AskedQuestion, signal?: AbortSignal): Promise<Answer>;
  /** Background cost so far: descriptions, filters and scene upkeep. */
  usage(): VisionUsage;
  /** Stop all work and drop every frame. */
  close(): void;
}

/** Adds usage. One unknown price makes the total unknown. */
export function addUsage(a: VisionUsage, b: VisionUsage): VisionUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costUsd: a.costUsd === null || b.costUsd === null ? null : a.costUsd + b.costUsd,
  };
}

export const NO_USAGE: VisionUsage = Object.freeze({
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
});
