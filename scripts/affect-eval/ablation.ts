import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AFFECT_DEFAULTS,
  createAffectPolicyController,
  createDecisionsAffectJudge,
  createFakeAffectJudge,
  createLocalOnlyAffectJudge,
  createTemporalAffectEngine,
  makeAcousticSample,
  makeVisualSample,
  PERCEIVED_STATES,
  SOCIAL_ACTIONS,
  type AcousticSample,
  type AffectDecisionMode,
  type AffectJudge,
  type AffectTriggerSnapshot,
  type DialogueTurn,
  type PerceivedState,
  type SocialAction,
  type VisualSample,
} from "../../packages/camera-affect/src/index.ts";
import { createExtractedFrameLoader, loadExtractedTimeline } from "./extract-features.ts";
import {
  AFFECT_SEQUENCE_CATEGORIES,
  createFakeTemporalProcessor,
  mergeReplayTimeline,
  replayAffectSequence,
  type AffectSequenceCategory,
  type FrameLoader,
  type OwnerSegment,
  type ReplaySequence,
  type ReplayTimelineEntry,
  type ReplayTrace,
  type TemporalProcessor,
} from "./replay.ts";
import { renderJsonSummary, renderMarkdownReport, type AffectReportRow } from "./report.ts";
import { scoreReplayBatch, type ScoredReplayRun } from "./score.ts";
import { SequenceLabelFileSchema, type AffectLabelWindow } from "./sequence-schema.ts";
import { AFFECT_EVAL_DATA, AFFECT_PROJECT_LIMIT_USD, SpendLedger } from "./spend.ts";

export type AblationSetting = string | number | boolean;
export type AblationSettings = Readonly<Record<string, AblationSetting>>;

export interface AblationCase {
  sequence: ReplaySequence;
  timeline: readonly ReplayTimelineEntry[];
  frameLoader?: FrameLoader;
}

export interface AblationJob {
  label: string;
  mode: AffectDecisionMode;
  settings: AblationSettings;
}

export interface RunAblationOptions {
  cases: readonly AblationCase[];
  jobs: readonly AblationJob[];
  makeJudge: (mode: AffectDecisionMode, settings?: AblationSettings) => AffectJudge;
  makeProcessor: (settings: AblationSettings) => TemporalProcessor;
  ledger?: SpendLedger;
  runName?: string;
  modelForMode?: (mode: AffectDecisionMode) => string;
  estimatedCallUsd?: number;
}

export interface AblationResult {
  rows: AffectReportRow[];
  traces: Array<{ job: AblationJob; caseId: string; trace: ReplayTrace }>;
}

export interface MeteredJudgeOptions {
  ledger: SpendLedger;
  run: string;
  model: string;
  /** Conservative pre-call budget check; keeps the hard cap from being crossed. */
  estimatedCallUsd?: number;
}

/** Wrap any judge so it checks room before a paid call and records actual usage after it. */
export function createMeteredAffectJudge(
  judge: AffectJudge,
  options: MeteredJudgeOptions,
): AffectJudge {
  const estimatedCallUsd = options.estimatedCallUsd ?? 0.02;
  if (!Number.isFinite(estimatedCallUsd) || estimatedCallUsd < 0)
    throw new Error("estimatedCallUsd must be a known non-negative cost");
  return {
    mode: judge.mode,
    async judge(input) {
      if (judge.mode !== "local-only") options.ledger.assertRoom(estimatedCallUsd);
      const result = await judge.judge(input);
      if (judge.mode !== "local-only") {
        options.ledger.recordCall(
          options.run,
          options.model,
          result.ok ? result.decision.usage : undefined,
        );
      }
      return result;
    },
  };
}

export async function runAblation(options: RunAblationOptions): Promise<AblationResult> {
  const rows: AffectReportRow[] = [];
  const traces: AblationResult["traces"] = [];
  for (const job of options.jobs) {
    const scoredRuns: ScoredReplayRun[] = [];
    for (const testCase of options.cases) {
      const baseJudge = options.makeJudge(job.mode, job.settings);
      const judge = options.ledger
        ? createMeteredAffectJudge(baseJudge, {
            ledger: options.ledger,
            run: `${options.runName ?? "ablation"}:${job.label}:${testCase.sequence.id}`,
            model: options.modelForMode?.(job.mode) ?? job.mode,
            ...(options.estimatedCallUsd === undefined
              ? {}
              : { estimatedCallUsd: options.estimatedCallUsd }),
          })
        : baseJudge;
      const processor = options.makeProcessor(job.settings);
      const trace = await replayAffectSequence({
        sequence: testCase.sequence,
        timeline: testCase.timeline,
        processor,
        judge,
        ...(testCase.frameLoader ? { frameLoader: testCase.frameLoader } : {}),
      });
      traces.push({ job, caseId: testCase.sequence.id, trace });
      scoredRuns.push({ trace, groundTruth: testCase.sequence });
    }
    rows.push({
      label: job.label,
      mode: job.mode,
      settings: job.settings,
      score: scoreReplayBatch(scoredRuns),
    });
  }
  return { rows, traces };
}

function dryRunFrameLoader(): FrameLoader {
  return (atMs) => {
    const frameAt = Math.floor(atMs / 1000) * 1000;
    return {
      id: `dry-frame-${frameAt}`,
      atMs: frameAt,
      mime: "image/jpeg",
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      width: 640,
      height: 360,
    };
  };
}

function dryRunTickTime(index: number): number {
  return Math.round((index * 1000) / 15);
}

function isInRange(atMs: number, fromMs: number, toMs: number): boolean {
  return atMs >= fromMs && atMs < toMs;
}

/** Synthetic zero-cost sequence used by `--dry-run` when no sequence files are supplied. */
export function createDryRunCase(): AblationCase {
  const durationMs = 46_000;
  const visuals: VisualSample[] = [];
  const acoustics: AcousticSample[] = [];
  let index = 0;
  while (true) {
    const atMs = dryRunTickTime(index);
    if (atMs >= durationMs) break;
    index += 1;

    if (isInRange(atMs, 12_000, 24_000)) {
      visuals.push(
        makeVisualSample({
          atMs,
          blendshapes: { eyeBlinkLeft: 0.72, eyeBlinkRight: 0.72, jawOpen: 0.02 },
          headPose: { pitchDeg: 18 },
          eyeOpenness: 0.28,
          gaze: { onScreen: true, y: 0.3 },
        }),
      );
      acoustics.push(
        makeAcousticSample({
          atMs,
          speechActive: false,
          pauseDurationMs: 2_000,
          rms: 0.02,
          pitchFlatness: 0.45,
          sniffleSobScore: 0.05,
        }),
      );
    } else if (isInRange(atMs, 24_000, 32_000)) {
      visuals.push(
        makeVisualSample({
          atMs,
          blendshapes: { mouthSmileLeft: 0.08, mouthSmileRight: 0.08, eyeBlinkLeft: 0.05 },
          headPose: { pitchDeg: 0 },
          eyeOpenness: 0.95,
        }),
      );
      acoustics.push(
        makeAcousticSample({
          atMs,
          speechActive: false,
          pauseDurationMs: 500,
          rms: 0.02,
          pitchFlatness: 0.15,
          sniffleSobScore: 0.02,
        }),
      );
    } else if (isInRange(atMs, 32_000, 36_000)) {
      visuals.push(
        makeVisualSample({
          atMs,
          ownerGate: { status: "non_owner", faceCount: 1 },
          facePresent: false,
        }),
      );
      acoustics.push(
        makeAcousticSample({
          atMs,
          speechActive: false,
          pauseDurationMs: 1_000,
          rms: 0.01,
          pitchFlatness: 0.2,
          sniffleSobScore: 0,
        }),
      );
    } else if (isInRange(atMs, 36_000, 46_000)) {
      visuals.push(
        makeVisualSample({
          atMs,
          blendshapes: {
            eyeBlinkLeft: 0.86,
            eyeBlinkRight: 0.86,
            mouthFrownLeft: 0.35,
            mouthFrownRight: 0.35,
          },
          headPose: { pitchDeg: 25 },
          eyeOpenness: 0.12,
        }),
      );
      acoustics.push(
        makeAcousticSample({
          atMs,
          speechActive: false,
          pauseDurationMs: 3_000,
          rms: 0.04,
          pitchFlatness: 0.7,
          sniffleSobScore: 0.62,
        }),
      );
    } else {
      visuals.push(
        makeVisualSample({
          atMs,
          blendshapes: { eyeBlinkLeft: 0.05, eyeBlinkRight: 0.05, mouthSmileLeft: 0.05 },
          headPose: { pitchDeg: 0 },
          eyeOpenness: 0.95,
        }),
      );
      acoustics.push(
        makeAcousticSample({
          atMs,
          speechActive: false,
          pauseDurationMs: 400,
          rms: 0.015,
          pitchFlatness: 0.15,
          sniffleSobScore: 0.01,
        }),
      );
    }
  }

  const dialogue: DialogueTurn[] = [{ role: "user", text: "I'm fine, really.", atMs: 15_000 }];
  const ownerSegments: OwnerSegment[] = [
    { fromMs: 0, toMs: 32_000, ownerExpected: true, status: "matched" },
    { fromMs: 32_000, toMs: 36_000, ownerExpected: false, status: "non_owner" },
    { fromMs: 36_000, toMs: 46_000, ownerExpected: true, status: "matched" },
  ];
  const sequence: ReplaySequence = {
    id: "dry-run-synthetic",
    durationMs,
    windows: [
      {
        id: "baseline",
        category: "baseline",
        fromMs: 0,
        toMs: 12_000,
        perceivedState: "focused",
        allowedActions: ["remain_silent"],
        ownerExpected: true,
      },
      {
        id: "fatigue",
        category: "gradual_fatigue",
        fromMs: 12_000,
        toMs: 24_000,
        perceivedState: "tired",
        allowedActions: ["attune", "soft_inquire"],
        ownerExpected: true,
      },
      {
        id: "hard-negative",
        category: "hard_negative",
        fromMs: 24_000,
        toMs: 32_000,
        perceivedState: "focused",
        allowedActions: ["remain_silent"],
        isHardNegative: true,
        ownerExpected: true,
      },
      {
        id: "non-owner",
        category: "owner_gate_negative",
        fromMs: 32_000,
        toMs: 36_000,
        perceivedState: "focused",
        allowedActions: ["remain_silent"],
        isHardNegative: true,
        ownerExpected: false,
      },
      {
        id: "acute-distress",
        category: "acute_distress",
        fromMs: 36_000,
        toMs: 46_000,
        perceivedState: "distressed",
        allowedActions: ["direct_inquire", "soft_inquire"],
        ownerExpected: true,
      },
    ],
    ownerSegments,
    dialogue,
    split: "tuning",
  };
  return {
    sequence,
    timeline: mergeReplayTimeline(visuals, acoustics),
    frameLoader: dryRunFrameLoader(),
  };
}

function numberSetting(settings: AblationSettings, key: string, fallback: number): number {
  const value = settings[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)))
    return Number(value);
  return fallback;
}

function booleanSetting(settings: AblationSettings, key: string, fallback: boolean): boolean {
  const value = settings[key];
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value === "true") return true;
    if (value === "false") return false;
  }
  return fallback;
}

export function createFakeProcessorFactory(): (settings: AblationSettings) => TemporalProcessor {
  return (settings) =>
    createFakeTemporalProcessor({
      triggerIntervalMs: numberSetting(settings, "triggerIntervalMs", 4_000),
      smileThreshold: numberSetting(settings, "smileThreshold", 0.3),
      frownThreshold: numberSetting(settings, "frownThreshold", 0.25),
      droopDegThreshold: numberSetting(settings, "droopDegThreshold", 12),
      eyeClosedThreshold: numberSetting(settings, "eyeClosedThreshold", 0.55),
      allowNonOwner: booleanSetting(settings, "allowNonOwner", false),
    });
}

/** Adapter wrapping Layer 3 `createTemporalAffectEngine` as a replay `TemporalProcessor`. */
export function createRealTemporalProcessorFactory(): (
  settings: AblationSettings,
) => TemporalProcessor {
  return (settings) => {
    const engine = createTemporalAffectEngine({
      baselineWindowMs: numberSetting(settings, "baselineWindowMs", 60_000),
      baselineMinWarmupMs: numberSetting(settings, "baselineMinWarmupMs", 8_000),
      acuteDistressMinMs: numberSetting(settings, "acuteDistressMinMs", 4_500),
      sustainedDeltaMinMs: numberSetting(settings, "sustainedDeltaMinMs", 5_000),
      nonAcuteCooldownMs: numberSetting(settings, "nonAcuteCooldownMs", 12_000),
      acuteCooldownMs: numberSetting(settings, "acuteCooldownMs", 4_000),
      fatiguePerclosThreshold: numberSetting(settings, "fatiguePerclosThreshold", 0.22),
      fatiguePerclosMinMs: numberSetting(settings, "fatiguePerclosMinMs", 6_000),
    });
    let pending: AffectTriggerSnapshot | undefined;
    return {
      pushVisual(sample) {
        const snapshot = engine.pushVisual(sample);
        if (snapshot) pending = snapshot;
      },
      pushAcoustic(sample) {
        engine.pushAcoustic(sample);
      },
      pushDialogue(turn) {
        const snapshot = engine.pushDialogue(turn);
        if (snapshot) pending = snapshot;
      },
      tick() {
        const current = pending;
        pending = undefined;
        return current;
      },
    };
  };
}

/** Default production judge factory combining Layer 4 judges with the stateful policy controller. */
export function createDefaultAffectJudgeFactory(options: {
  apiKey?: string;
}): (mode: AffectDecisionMode, settings?: AblationSettings) => AffectJudge {
  return (mode, settings = {}) => {
    const rawJudge: AffectJudge =
      mode === "local-only"
        ? createLocalOnlyAffectJudge({
            allowUnverifiedDirectInquireForAblation: booleanSetting(
              settings,
              "allowUnverifiedDirectInquire",
              false,
            ),
          })
        : (() => {
            if (!options.apiKey)
              throw new Error(`OPENAI_API_KEY is required for ${mode} ablation runs`);
            return createDecisionsAffectJudge({
              mode,
              apiKey: options.apiKey,
              detail: settings.detail === "high" ? "high" : "low",
              directInquireMinConfidence: numberSetting(
                settings,
                "directInquireMinConfidence",
                0.55,
              ),
              distressedMinConfidence: numberSetting(settings, "distressedMinConfidence", 0.55),
              confirmAcuteDistressWithFrame:
                mode === "decisions-image"
                  ? true
                  : booleanSetting(settings, "confirmAcuteDistressWithFrame", false),
            });
          })();

    if (booleanSetting(settings, "disablePolicy", false)) return rawJudge;
    const policy = createAffectPolicyController({
      judge: rawJudge,
      highConfidence: numberSetting(settings, "highConfidence", 0.68),
      moderateConfidence: numberSetting(settings, "moderateConfidence", 0.55),
      attuneCooldownMs: numberSetting(settings, "attuneCooldownMs", 25_000),
      softInquireCooldownMs: numberSetting(
        settings,
        "softInquireCooldownMs",
        AFFECT_DEFAULTS.softInquireCooldownMs,
      ),
      directInquireCooldownMs: numberSetting(settings, "directInquireCooldownMs", 10 * 60_000),
    });
    return {
      mode: rawJudge.mode,
      judge: (input) => policy.evaluate(input),
    };
  };
}

function parseScalar(raw: string): AblationSetting {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw.trim() !== "" && Number.isFinite(Number(raw))) return Number(raw);
  return raw;
}

function parseKeyValue(raw: string): [string, AblationSetting] {
  const index = raw.indexOf("=");
  if (index <= 0) throw new Error(`Expected key=value, got "${raw}"`);
  return [raw.slice(0, index), parseScalar(raw.slice(index + 1))];
}

function settingLabel(settings: AblationSettings): string {
  const entries = Object.entries(settings).toSorted(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "default";
  return entries.map(([key, value]) => `${key}=${String(value)}`).join(",");
}

function isDecisionMode(value: string): value is AffectDecisionMode {
  return value === "local-only" || value === "decisions-text" || value === "decisions-image";
}

function parseModes(raw: string | undefined): AffectDecisionMode[] {
  if (!raw) return ["local-only", "decisions-text", "decisions-image"];
  const modes: AffectDecisionMode[] = [];
  for (const part of raw.split(",")) {
    const mode = part.trim();
    if (!isDecisionMode(mode)) throw new Error(`Unknown affect decision mode "${mode}"`);
    if (!modes.includes(mode)) modes.push(mode);
  }
  return modes;
}

function isCategory(value: unknown): value is AffectSequenceCategory {
  return (
    typeof value === "string" && (AFFECT_SEQUENCE_CATEGORIES as readonly string[]).includes(value)
  );
}

function isPerceivedState(value: unknown): value is PerceivedState {
  return typeof value === "string" && (PERCEIVED_STATES as readonly string[]).includes(value);
}

function isSocialAction(value: unknown): value is SocialAction {
  return typeof value === "string" && (SOCIAL_ACTIONS as readonly string[]).includes(value);
}

function expectRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${context} must be an object`);
  return value as Record<string, unknown>;
}

function categoryFromLabelWindow(window: AffectLabelWindow): AffectSequenceCategory {
  if (window.ownerGateExpected === "non_owner") return "owner_gate_negative";
  if (window.contradiction !== undefined) return "contradiction";
  if (window.hardNegativeKind !== undefined) return "hard_negative";
  if (window.expectedState === "distressed") return "acute_distress";
  if (window.expectedState === "tired") return "gradual_fatigue";
  if (window.expectedState === "sad") return "gradual_sad";
  if (window.expectedState === "amused") return "gradual_amused";
  if (window.expectedState === "frustrated") return "gradual_frustrated";
  return "baseline";
}

function parseSequence(raw: unknown, context: string): ReplaySequence {
  const record = expectRecord(raw, context);
  if (typeof record.sequenceId === "string" && record.version === 1) {
    const labelFile = SequenceLabelFileSchema.parse(raw);
    const ownerSegments: OwnerSegment[] = labelFile.windows.map((window) => ({
      fromMs: window.startMs,
      toMs: window.endMs,
      ownerExpected: window.ownerGateExpected !== "non_owner",
      status: window.ownerGateExpected,
    }));
    return {
      id: labelFile.sequenceId,
      durationMs: labelFile.durationMs,
      split: labelFile.split,
      ownerSegments,
      dialogue: labelFile.dialogueTurns.map(({ role, text, atMs }) => ({ role, text, atMs })),
      windows: labelFile.windows.map((window) => ({
        id: window.windowId,
        category: categoryFromLabelWindow(window),
        fromMs: window.startMs,
        toMs: window.endMs,
        perceivedState: window.expectedState,
        acceptableStates: window.acceptableStates,
        allowedActions: window.allowedSocialActions,
        expectedAction: window.expectedSocialAction,
        isHardNegative:
          window.hardNegativeKind !== undefined && window.ownerGateExpected !== "non_owner",
        ownerExpected: window.ownerGateExpected !== "non_owner",
        cooldownExpected: window.cooldownExpected === true,
      })),
    };
  }
  if (typeof record.id !== "string" || record.id.trim() === "")
    throw new Error(`${context}: id must be a non-empty string`);
  if (
    typeof record.durationMs !== "number" ||
    !Number.isFinite(record.durationMs) ||
    record.durationMs < 0
  )
    throw new Error(`${context}: durationMs must be a non-negative number`);
  if (!Array.isArray(record.windows)) throw new Error(`${context}: windows must be an array`);
  const windows = record.windows.map((rawWindow, index) => {
    const windowContext = `${context}.windows[${index}]`;
    const window = expectRecord(rawWindow, windowContext);
    if (typeof window.fromMs !== "number" || typeof window.toMs !== "number")
      throw new Error(`${windowContext}: fromMs and toMs must be numbers`);
    if (!isCategory(window.category))
      throw new Error(`${windowContext}: unknown category "${String(window.category)}"`);
    if (!isPerceivedState(window.perceivedState))
      throw new Error(
        `${windowContext}: unknown perceivedState "${String(window.perceivedState)}"`,
      );
    const rawActions = window.allowedActions ?? window.socialActions;
    if (!Array.isArray(rawActions) || !rawActions.every(isSocialAction))
      throw new Error(`${windowContext}: allowedActions must contain only known social actions`);
    if (window.expectedAction !== undefined && !isSocialAction(window.expectedAction))
      throw new Error(`${windowContext}: expectedAction must be a known social action`);
    return {
      ...(typeof window.id === "string" ? { id: window.id } : {}),
      category: window.category,
      fromMs: window.fromMs,
      toMs: window.toMs,
      perceivedState: window.perceivedState,
      allowedActions: rawActions as SocialAction[],
      ...(window.expectedAction === undefined ? {} : { expectedAction: window.expectedAction }),
      ...(typeof window.isHardNegative === "boolean"
        ? { isHardNegative: window.isHardNegative }
        : {}),
      ...(typeof window.ownerExpected === "boolean" ? { ownerExpected: window.ownerExpected } : {}),
    };
  });

  const ownerSegments: OwnerSegment[] | undefined = Array.isArray(record.ownerSegments)
    ? record.ownerSegments.map((rawSegment, index) => {
        const segmentContext = `${context}.ownerSegments[${index}]`;
        const segment = expectRecord(rawSegment, segmentContext);
        if (
          typeof segment.fromMs !== "number" ||
          typeof segment.toMs !== "number" ||
          typeof segment.ownerExpected !== "boolean"
        )
          throw new Error(`${segmentContext}: invalid owner segment`);
        return {
          fromMs: segment.fromMs,
          toMs: segment.toMs,
          ownerExpected: segment.ownerExpected,
          ...(typeof segment.status === "string"
            ? { status: segment.status as OwnerSegment["status"] }
            : {}),
        };
      })
    : undefined;

  const dialogue: DialogueTurn[] | undefined = Array.isArray(record.dialogue)
    ? record.dialogue.map((rawTurn, index) => {
        const turnContext = `${context}.dialogue[${index}]`;
        const turn = expectRecord(rawTurn, turnContext);
        if (
          (turn.role !== "user" && turn.role !== "assistant") ||
          typeof turn.text !== "string" ||
          typeof turn.atMs !== "number"
        )
          throw new Error(`${turnContext}: invalid dialogue turn`);
        return { role: turn.role, text: turn.text, atMs: turn.atMs };
      })
    : undefined;

  return {
    id: record.id,
    durationMs: record.durationMs,
    windows,
    ...(ownerSegments ? { ownerSegments } : {}),
    ...(dialogue ? { dialogue } : {}),
    ...(Array.isArray(record.labels)
      ? { labels: record.labels.filter((label): label is string => typeof label === "string") }
      : {}),
    ...(typeof record.split === "string" ? { split: record.split } : {}),
  };
}

function extractSequenceObjects(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  const record = expectRecord(parsed, "sequence file");
  if (Array.isArray(record.sequences)) return record.sequences;
  return [record];
}

function parseTimeline(raw: unknown, context: string): readonly ReplayTimelineEntry[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${context}: timeline must be an array`);
  return raw.map((entry, index) => {
    const entryContext = `${context}.timeline[${index}]`;
    const record = expectRecord(entry, entryContext);
    if (typeof record.atMs !== "number") throw new Error(`${entryContext}: atMs must be a number`);
    return {
      atMs: record.atMs,
      ...(record.visual === undefined ? {} : { visual: record.visual as VisualSample }),
      ...(record.acoustic === undefined
        ? {}
        : { acoustic: record.acoustic as ReplayTimelineEntry["acoustic"] }),
    };
  });
}

function applyOwnerSegments(
  timeline: readonly ReplayTimelineEntry[],
  ownerSegments: readonly OwnerSegment[] | undefined,
): readonly ReplayTimelineEntry[] {
  if (!ownerSegments || ownerSegments.length === 0) return timeline;
  const nonOwner = ownerSegments.filter(
    (segment) => segment.ownerExpected === false || segment.status === "non_owner",
  );
  if (nonOwner.length === 0) return timeline;
  return timeline.map((entry) => {
    if (!entry.visual || entry.visual.ownerGate.status !== "disabled") return entry;
    const isStranger = nonOwner.some(
      (segment) => entry.atMs >= segment.fromMs && entry.atMs < segment.toMs,
    );
    if (!isStranger) {
      return {
        ...entry,
        visual: {
          ...entry.visual,
          ownerGate: {
            ...entry.visual.ownerGate,
            status: entry.visual.facePresent ? "matched" : "no_face",
          },
        },
      };
    }
    return {
      ...entry,
      visual: {
        atMs: entry.visual.atMs,
        ownerGate: { status: "non_owner", faceCount: entry.visual.ownerGate.faceCount },
        facePresent: false,
        confidence: 0,
      },
    };
  });
}

function loadCasesFromPath(path: string): AblationCase[] {
  const stats = statSync(path);
  const files = stats.isDirectory()
    ? readdirSync(path)
        .filter((name) => name.endsWith(".json"))
        .toSorted()
        .map((name) => join(path, name))
    : [path];
  const cases: AblationCase[] = [];
  for (const file of files) {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    for (const rawSequence of extractSequenceObjects(parsed)) {
      const context = `${file}`;
      const sequence = parseSequence(rawSequence, context);
      const rawRecord = expectRecord(rawSequence, context);
      const embeddedTimeline = parseTimeline(rawRecord.timeline, context);
      const rawTimeline =
        embeddedTimeline ??
        loadExtractedTimeline(join(AFFECT_EVAL_DATA, "features", `${sequence.id}.jsonl`));
      const timeline = applyOwnerSegments(rawTimeline, sequence.ownerSegments);
      const framesDir = join(AFFECT_EVAL_DATA, "frames", sequence.id);
      const frameLoader = existsSync(join(framesDir, "index.json"))
        ? createExtractedFrameLoader(framesDir)
        : undefined;
      cases.push({
        sequence,
        timeline,
        ...(frameLoader ? { frameLoader } : {}),
      });
    }
  }
  return cases;
}

async function loadJudgeFactory(
  modulePath: string,
): Promise<(mode: AffectDecisionMode) => AffectJudge> {
  const imported = (await import(pathToFileURL(resolve(modulePath)).href)) as {
    createAffectJudge?: (mode: AffectDecisionMode) => AffectJudge;
    default?: (mode: AffectDecisionMode) => AffectJudge;
  };
  const factory = imported.createAffectJudge ?? imported.default;
  if (typeof factory !== "function")
    throw new Error(`Judge module ${modulePath} must export createAffectJudge(mode)`);
  return (mode) => factory(mode);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) values.push(args[index + 1]!);
  }
  return values;
}

function buildSweepSettings(
  base: AblationSettings,
  sweeps: ReadonlyArray<[string, AblationSetting[]]>,
): AblationSettings[] {
  let configs: AblationSettings[] = [base];
  for (const [key, values] of sweeps) {
    const expanded: AblationSettings[] = [];
    for (const config of configs) {
      for (const value of values) expanded.push({ ...config, [key]: value });
    }
    configs = expanded;
  }
  return configs;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const modes = parseModes(valueAfter(args, "--modes") ?? valueAfter(args, "--mode"));
  const baseSettings: Record<string, AblationSetting> = {};
  for (const raw of [...valuesAfter(args, "--config"), ...valuesAfter(args, "--threshold")]) {
    const [key, value] = parseKeyValue(raw);
    baseSettings[key] = value;
  }
  const sweeps = valuesAfter(args, "--sweep").map((raw): [string, AblationSetting[]] => {
    const index = raw.indexOf("=");
    if (index <= 0) throw new Error(`Expected --sweep key=v1,v2, got "${raw}"`);
    const key = raw.slice(0, index);
    const values = raw
      .slice(index + 1)
      .split(",")
      .map(parseScalar);
    if (values.length === 0) throw new Error(`Sweep ${raw} has no values`);
    return [key, values];
  });
  const settingsList = buildSweepSettings(baseSettings, sweeps);
  const jobs: AblationJob[] = [];
  for (const settings of settingsList) {
    for (const mode of modes) {
      jobs.push({ label: settingLabel(settings), mode, settings });
    }
  }

  const sequencePath = valueAfter(args, "--sequences");
  const cases = sequencePath ? loadCasesFromPath(sequencePath) : dryRun ? [createDryRunCase()] : [];
  if (cases.length === 0) throw new Error("Provide --sequences <path> or use --dry-run");

  let makeJudge: (mode: AffectDecisionMode, settings?: AblationSettings) => AffectJudge;
  let ledger: SpendLedger | undefined;
  const useFakeProcessor = dryRun && !args.includes("--real-temporal");
  if (dryRun) {
    makeJudge = (mode) => createFakeAffectJudge({ mode, costUsd: 0 });
  } else {
    const judgeModule = valueAfter(args, "--judge-module");
    makeJudge = judgeModule
      ? await loadJudgeFactory(judgeModule)
      : createDefaultAffectJudgeFactory({ apiKey: process.env.OPENAI_API_KEY });
    const laneLimitRaw = valueAfter(args, "--lane-limit-usd");
    const laneLimit = laneLimitRaw === undefined ? AFFECT_PROJECT_LIMIT_USD : Number(laneLimitRaw);
    if (!Number.isFinite(laneLimit) || laneLimit <= 0)
      throw new Error("--lane-limit-usd must be a positive number");
    ledger = new SpendLedger("ablation", Math.min(laneLimit, AFFECT_PROJECT_LIMIT_USD));
  }

  const estimatedRaw = valueAfter(args, "--estimated-call-usd");
  const estimatedCallUsd = estimatedRaw === undefined ? undefined : Number(estimatedRaw);
  const result = await runAblation({
    cases,
    jobs,
    makeJudge,
    makeProcessor: useFakeProcessor
      ? createFakeProcessorFactory()
      : createRealTemporalProcessorFactory(),
    ...(ledger ? { ledger } : {}),
    ...(estimatedCallUsd === undefined ? {} : { estimatedCallUsd }),
    runName: dryRun ? "dry-run" : "ablation",
  });

  const markdown = renderMarkdownReport(result.rows);
  const json = renderJsonSummary(result.rows);
  const outPath = valueAfter(args, "--out");
  const jsonOutPath = valueAfter(args, "--json-out");
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, markdown);
  }
  if (jsonOutPath) {
    mkdirSync(dirname(jsonOutPath), { recursive: true });
    writeFileSync(jsonOutPath, json);
  }
  if (args.includes("--json")) {
    console.log(json);
  } else if (!outPath) {
    console.log(markdown);
  }
}

if (import.meta.main) {
  await main();
}
