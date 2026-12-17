import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  addUsage,
  APPROACHES,
  clipQuestionsSchema,
  NO_USAGE,
  PROMPT_VERSION,
} from "../../packages/camera-vision/src/index.ts";
import type {
  Approach,
  RunResult,
  ScoredAnswer,
  VisionUsage,
} from "../../packages/camera-vision/src/index.ts";
import { extractFrames } from "./frames.ts";
import { createOpenAIJudge, JUDGE_MODEL } from "./judge.ts";
import { renderJsonSummary, renderMarkdownReport } from "./report.ts";
import { createSceneClock, replay } from "./replay.ts";
import { scoreAnswer } from "./score.ts";
import type { AnswerJudge } from "./score.ts";
import { EVAL_DATA, SpendLedger } from "./spend.ts";
import { EYES_NAMES, TUNABLE, createEvalVision, makeWatcher } from "./watchers.ts";
import type { EyesName, Tuning } from "./watchers.ts";

const VISION_CALL_RESERVE_USD = 0.05;
const JUDGE_CALL_RESERVE_USD = 0.01;

export interface RunCliOptions {
  clip: string;
  questions: string;
  approaches: Approach[];
  fps: number;
  laneLimitUsd: number;
  out?: string;
  describer: EyesName;
  examiner: EyesName;
  tuning: Tuning;
  /** Repeats with a different number ask the models again instead of reading the cache. */
  sample: number;
}

function parseNumber(name: string, value: string, allowZero: boolean): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || (!allowZero && parsed === 0))
    throw new Error(`${name} must be a ${allowZero ? "nonnegative" : "positive"} number`);
  return parsed;
}

export function parseArgs(argv: readonly string[]): RunCliOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const name = arg.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) throw new Error(`Missing value for --${name}`);
    values.set(name, next);
    index += 1;
  }
  for (const name of values.keys()) {
    if (
      ![
        "clip",
        "questions",
        "approach",
        "fps",
        "lane-limit-usd",
        "out",
        "sample",
        "describer",
        "tune",
        "examiner",
      ].includes(name)
    )
      throw new Error(`Unknown flag --${name}`);
  }
  const clip = values.get("clip");
  const questions = values.get("questions");
  if (!clip) throw new Error("--clip is required");
  if (!questions) throw new Error("--questions is required");
  const approachText = values.get("approach");
  if (!approachText) throw new Error("--approach is required");
  const approaches = approachText.split(",").map((name) => name.trim());
  if (approaches.length === 0 || approaches.some((name) => !name))
    throw new Error("--approach requires at least one approach name");
  for (const name of approaches) {
    if (name === "scene-table") throw new Error("The scene table is not built yet");
    if (!(APPROACHES as readonly string[]).includes(name))
      throw new Error(`Unknown approach "${name}". Expected one of ${APPROACHES.join(", ")}`);
  }
  const laneLimitText = values.get("lane-limit-usd");
  if (laneLimitText === undefined) throw new Error("--lane-limit-usd is required");
  const eyes = (flag: string): EyesName => {
    const name = values.get(flag);
    if (!(EYES_NAMES as string[]).includes(name ?? ""))
      throw new Error(`--${flag} must be one of ${EYES_NAMES.join(", ")}`);
    return name as EyesName;
  };
  return {
    clip,
    questions,
    approaches: approaches as Approach[],
    fps: values.has("fps") ? parseNumber("--fps", values.get("fps")!, false) : 4,
    laneLimitUsd: parseNumber("--lane-limit-usd", laneLimitText, true),
    ...(values.has("out") ? { out: values.get("out")! } : {}),
    describer: eyes("describer"),
    examiner: eyes("examiner"),
    tuning: parseTuning(values.get("tune") ?? ""),
    sample: values.has("sample") ? parseNumber("--sample", values.get("sample")!, true) : 0,
  };
}

/** Reads `name=number,name=number`. */
function parseTuning(text: string): Tuning {
  const tuning: Tuning = {};
  for (const pair of text.split(",").filter(Boolean)) {
    const [name, value = ""] = pair.split("=");
    const known = TUNABLE.find((entry) => entry === name);
    if (!known) throw new Error(`--tune knows ${TUNABLE.join(", ")}`);
    tuning[known] = parseNumber(`--tune ${known}`, value, true);
  }
  return tuning;
}

function resolveOutDir(out: string | undefined, runId: string): string {
  const root = join(EVAL_DATA, "runs");
  if (!out) return join(root, runId);
  const resolved = isAbsolute(out) ? resolve(out) : resolve(root, out);
  const rel = relative(root, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`--out must stay under ${root}`);
  return resolved;
}

interface RunApproachOptions {
  approach: Approach;
  baseRunId: string;
  clipId: string;
  clipDurationMs: number;
  questions: ReturnType<typeof clipQuestionsSchema.parse>["questions"];
  candidates: Awaited<ReturnType<typeof extractFrames>>;
  cacheFolder: string;
  fps: number;
  describer: EyesName;
  examiner: EyesName;
  tuning: Tuning;
  sample: number;
  ledger: SpendLedger;
  judge: AnswerJudge;
  judgeModel: string;
}

async function runApproach(options: RunApproachOptions): Promise<RunResult> {
  const { ledger, judge, judgeModel } = options;
  const runId = `${options.baseRunId}-${options.approach}`;
  let judgeUsage: VisionUsage = { ...NO_USAGE };

  const vision = (eyes: EyesName) =>
    createEvalVision({
      eyes,
      cacheFolder: options.cacheFolder,
      sample: options.sample,
      beforePaidCall: () => ledger.assertRoom(VISION_CALL_RESERVE_USD),
      afterPaidCall: (model, usage) => ledger.recordCall(runId, model, usage),
    });
  const trackedJudge: AnswerJudge = {
    name: judge.name ?? "answer-judge",
    async judge(input) {
      ledger.assertRoom(JUDGE_CALL_RESERVE_USD);
      let usage: VisionUsage | undefined;
      try {
        const result = await judge.judge(input);
        usage = result.usage;
        judgeUsage = addUsage(judgeUsage, usage);
        return result;
      } finally {
        ledger.recordCall(runId, judgeModel, usage);
      }
    },
  };

  const describer = vision(options.describer);
  const examiner = vision(options.examiner);
  const replayResult = await replay({
    candidates: options.candidates,
    questions: options.questions.map((question) => ({
      id: question.id,
      text: question.text,
      askedAtMs: question.askAtMs,
    })),
    makeWatcher: (clock) =>
      makeWatcher(options.approach, { clock, describer, examiner }, options.tuning),
    clock: createSceneClock(),
  });

  const answers: ScoredAnswer[] = await Promise.all(
    options.questions.map((question, index) =>
      scoreAnswer(question, replayResult.answers[index]!, trackedJudge),
    ),
  );

  return {
    version: 1,
    runId,
    clipId: options.clipId,
    approach: options.approach,
    settings: {
      fps: options.fps,
      jpegWidth: 640,
      lumaWidth: 160,
      jpegQuality: 4,
      describer: options.describer,
      examiner: options.examiner,
      judgeModel,
      judgePromptVersion: 2,
      promptVersion: PROMPT_VERSION,
      sample: options.sample,
      ...options.tuning,
    },
    clipDurationMs: options.clipDurationMs,
    framesOffered: replayResult.framesOffered,
    answers,
    backgroundUsage: replayResult.backgroundUsage,
    judgeUsage,
  };
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<string> {
  const options = parseArgs(argv);
  const clipQuestions = clipQuestionsSchema.parse(
    JSON.parse(readFileSync(options.questions, "utf8")),
  );
  const judgeModel = JUDGE_MODEL;
  const judge = createOpenAIJudge(process.env.OPENAI_API_KEY ?? "", { model: judgeModel });

  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const baseRunId = `${clipQuestions.clipId}-${stamp}`;
  const outDir = resolveOutDir(options.out, baseRunId);
  mkdirSync(outDir, { recursive: true });

  const candidates = await extractFrames(options.clip, { fps: options.fps });
  const ledger = new SpendLedger("camera-eval", options.laneLimitUsd);
  const cacheFolder = join(EVAL_DATA, "vision-cache");
  const runs: RunResult[] = [];
  for (const approach of options.approaches) {
    runs.push(
      await runApproach({
        approach,
        baseRunId,
        clipId: clipQuestions.clipId,
        clipDurationMs: clipQuestions.durationMs,
        questions: clipQuestions.questions,
        candidates,
        cacheFolder,
        fps: options.fps,
        describer: options.describer,
        examiner: options.examiner,
        tuning: options.tuning,
        sample: options.sample,
        ledger,
        judge,
        judgeModel,
      }),
    );
    // Written after each approach, so a later failure does not lose finished work.
    writeFileSync(join(outDir, "runs.json"), `${JSON.stringify(runs, null, 2)}\n`);
    writeFileSync(join(outDir, "summary.json"), renderJsonSummary(runs, clipQuestions.questions));
    writeFileSync(join(outDir, "report.md"), renderMarkdownReport(runs, clipQuestions.questions));
  }

  console.log(`Results written to ${outDir} (runs.json, summary.json, report.md)`);
  return outDir;
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
