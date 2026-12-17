import {
  PROMPT_VERSION,
  createChangeFilter,
  createChatVision,
  createFakeVision,
  createModelPicker,
  createResponsesVision,
  createSceneWatcher,
} from "../../packages/camera-vision/src/index.ts";
import type {
  Approach,
  SceneClock,
  SceneWatcher,
  VisionClient,
  VisionUsage,
} from "../../packages/camera-vision/src/index.ts";
import { withCache } from "./cached-vision.ts";
import type { CachedVisionClient } from "./cached-vision.ts";

const GOOGLE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
const FIREWORKS_URL = "https://api.fireworks.ai/inference/v1";
const TIMEOUT_MS = 20_000;
/** Change when a model's settings below change, so the cache does not mix them. */
const SETTINGS_VERSION = "temperature-0";

/** Watcher settings a run may change, with the names used by `--tune`. 0 turns confirmSightings or modelPicker off. */
export const TUNABLE = [
  "describeEveryMs",
  "describeFrames",
  "describeHistory",
  "examineFrames",
  "confirmSightings",
  "modelPicker",
  "windowMs",
  "threshold",
] as const;
export type Tuning = Partial<Record<(typeof TUNABLE)[number], number>>;

/** Models worth comparing, from docs/spikes/camera-vision-2026-12-17.md. */
const EYES = {
  fake: () =>
    createFakeVision((request) =>
      request.purpose === "describe"
        ? `Frame ${request.frames.at(-1)!.id} shows a kitchen.`
        : "UNSURE\nThis is a test reply.",
    ),
  luna: () => openai("gpt-6-luna", "none"),
  terra: () => openai("gpt-6.1-terra", "none"),
  // Thinking cannot be turned off. "none" is accepted but still thinks, at the lowest level.
  hydrogen: () => google("gemini-4-hydrogen", "none"),
  "deepseek-ultrafast": () => fireworks("routers/deepseek-v4p1-flash-1214-ultrafast"),
  deepseek: () => fireworks("models/deepseek-v4p1-flash-1214", "priority"),
  inkling: () => fireworks("models/inkling-2-mini", "priority"),
  "glm-flash": () => fireworks("models/glm-5p3-flash", "priority"),
  "hy4-flash": () => fireworks("models/hy4-flash", "priority"),
} satisfies Record<string, () => VisionClient>;

export type EyesName = keyof typeof EYES;
export const EYES_NAMES = Object.keys(EYES) as EyesName[];

function key(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} to use this model`);
  return value;
}

function openai(model: string, reasoningEffort: string): VisionClient {
  return createResponsesVision({
    apiKey: key("OPENAI_API_KEY"),
    model,
    detail: "high",
    reasoningEffort,
    timeoutMs: TIMEOUT_MS,
  });
}

function google(model: string, reasoningEffort: string): VisionClient {
  return createChatVision({
    apiKey: key("GOOGLE_API_KEY"),
    model,
    baseUrl: GOOGLE_URL,
    reasoningEffort,
    timeoutMs: TIMEOUT_MS,
  });
}

function fireworks(model: string, serviceTier?: "priority"): VisionClient {
  return createChatVision({
    apiKey: key("FIREWORKS_API_KEY"),
    model: `accounts/fireworks/${model}`,
    baseUrl: FIREWORKS_URL,
    reasoningEffort: "none",
    serviceTier,
    // Reading a scene is not creative writing: the same frames should get the same answer.
    temperature: 0,
    timeoutMs: TIMEOUT_MS,
  });
}

export interface EvalVisionOptions {
  eyes: EyesName;
  cacheFolder: string;
  /** Distinguishes repeat samples of the same request. Never include the approach: approaches that
   * ask for the same description must get the same one, or they are not comparable. */
  sample: number;
  beforePaidCall?: () => void;
  /** Runs once per call that may have been billed, with its usage when the provider gave it. */
  afterPaidCall?: (model: string, usage: VisionUsage | undefined) => void;
}

export function createEvalVision(options: EvalVisionOptions): CachedVisionClient {
  const base = EYES[options.eyes]();
  const gated: VisionClient = {
    model: base.model,
    async look(request) {
      if (options.eyes === "fake") return base.look(request);
      options.beforePaidCall?.();
      const reply = await base.look(request);
      // A refused request is free. Anything else that failed may not be.
      if (reply.ok || reply.reason !== "http" || reply.usage)
        options.afterPaidCall?.(base.model, reply.usage);
      return reply;
    },
  };
  const settings = `${options.eyes}:${SETTINGS_VERSION}:prompts-${PROMPT_VERSION}:sample-${options.sample}`;
  return withCache(gated, options.cacheFolder, settings);
}

export function makeWatcher(
  approach: Approach,
  deps: { clock: SceneClock; describer: VisionClient; examiner: VisionClient },
  { windowMs = 250, threshold, confirmSightings = 1, modelPicker = 0, ...tuning }: Tuning = {},
): SceneWatcher {
  if (approach === "scene-table") throw new Error("The scene table is not built yet");
  return createSceneWatcher({
    approach,
    ...deps,
    ...tuning,
    pick: modelPicker === 0 ? undefined : createModelPicker(deps.describer),
    confirmSightings: confirmSightings !== 0,
    filter: createChangeFilter({ windowMs, threshold }),
    onError: (message) => console.warn(message),
  });
}
