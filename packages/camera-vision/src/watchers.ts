import type { VoiceLocale } from "@overseer/protocol";
import type { ChangeFilter, KeptFrame } from "./change-filter.ts";
import type {
  Answer,
  Approach,
  AskedQuestion,
  CameraFrame,
  FrameCandidate,
  Observation,
  SceneClock,
  SceneMs,
  SceneWatcher,
  VisionClient,
  VisionReply,
  VisionUsage,
} from "./contract.ts";
import { NO_USAGE, addUsage } from "./contract.ts";
import { createChangeFilter } from "./change-filter.ts";
import { FrameBuffer } from "./frame-buffer.ts";
import { pickByWords } from "./frame-picker.ts";
import {
  DEFAULT_MOTION_STABLE_DEG_PER_SEC,
  DEFAULT_TURN_THRESHOLD_DEG,
  type FramePose,
  describeTurnBetween,
  formatPoseTag,
  isMotionStable,
} from "./pose.ts";
import {
  CONFIRM_INSTRUCTIONS,
  DESCRIBE_INSTRUCTIONS,
  EXAMINE_INSTRUCTIONS,
  LATEST_INSTRUCTIONS,
  TIMELINE_INSTRUCTIONS,
  deniesSighting,
  localizedVisionInstructions,
  parseAnswer,
  questionContext,
  timeline,
} from "./prompts.ts";

/** The prompts ask for a sentence or two. This leaves room for models that count thinking too. */
const MAX_OUTPUT_TOKENS = 1_000;

/** Most cited frames shown to the check. More frames made it overlook things that were there. */
const CONFIRM_FRAMES = 6;

/** Log entries to ask the picker for. Neighbours merge, so this is more than the frames shown. */
const PICKED_MOMENTS = 16;

export interface WatcherOptions {
  approach: Approach;
  clock: SceneClock;
  describer: VisionClient;
  examiner: VisionClient;
  filter?: ChangeFilter;
  buffer?: FrameBuffer;
  /** Least time between the starts of two descriptions. */
  describeEveryMs?: number;
  /** Most new frames shown in one description. The rest stay in the buffer. */
  describeFrames?: number;
  /** Earlier log entries shown to the describer, for names and continuity. */
  describeHistory?: number;
  /** Most frames examined for one question. */
  examineFrames?: number;
  /** Check a claimed sighting against its frames, without the log, before answering. On by default. */
  confirmSightings?: boolean;
  /** Rotational speed cutoff in deg/s above which frames are dropped before buffering. */
  motionStableDegPerSec?: number;
  /** Heading delta cutoff in degrees for emitting a turn note into the scene log. */
  turnThresholdDeg?: number;
  /** Spoken-answer locale for descriptions and question answers (line 1 format stays invariant). */
  locale?: VoiceLocale;
  /** Called whenever a frame is dropped by the IMU motion-blur gate. */
  onBlurDrop?: (frame: CameraFrame) => void;
  /** Called whenever the camera turns significantly relative to the previous stable pose. */
  onTurn?: (turn: {
    description: string;
    previousPose: FramePose;
    currentPose: FramePose;
    atMs: SceneMs;
  }) => void;
  /** Optional untrusted spatial hint block (e.g. look-ray nearby places) appended to examine context. */
  resolveSpatialContext?: (input: {
    question: AskedQuestion;
    latestFrame: CameraFrame;
    signal: AbortSignal;
  }) => string | undefined | Promise<string | undefined>;
  onError?: (message: string) => void;
}

/**
 * Watches with one description in flight at a time. All bookkeeping uses the scene clock and each
 * reply's measured latency, so a replay sees a description exactly when a live session would.
 */
export function createSceneWatcher(options: WatcherOptions): SceneWatcher & {
  readonly buffer: FrameBuffer;
} {
  const { approach, clock, describer, examiner } = options;
  const filter = options.filter ?? createChangeFilter({ windowMs: 250 });
  const buffer = options.buffer ?? new FrameBuffer();
  const describeEveryMs = options.describeEveryMs ?? 1_500;
  const describeFrames = options.describeFrames ?? 6;
  const describeHistory = options.describeHistory ?? 4;
  const examineFrames = options.examineFrames ?? 8;
  const confirmSightings = options.confirmSightings ?? true;
  const motionStableDegPerSec = options.motionStableDegPerSec ?? DEFAULT_MOTION_STABLE_DEG_PER_SEC;
  const turnThresholdDeg = options.turnThresholdDeg ?? DEFAULT_TURN_THRESHOLD_DEG;

  const stop = new AbortController();
  let waiting: CameraFrame[] = [];
  let describing = false;
  let nextDescribeAtMs = 0;
  let described = 0;
  let background: VisionUsage = NO_USAGE;
  let headingAnchorPose: FramePose | undefined;
  let pendingTurnNote: string | undefined;

  async function describe(): Promise<void> {
    const requestedAtMs = clock.now();
    const batch = waiting;
    waiting = [];
    describing = true;
    nextDescribeAtMs = requestedAtMs + describeEveryMs;

    const frames = spread(batch, describeFrames);
    const history = buffer.observations({ knownAtMs: requestedAtMs }).slice(-describeHistory);
    const locale = options.locale;
    const latestPoseTag = formatPoseTag(frames.at(-1)?.pose);
    const turnNote = pendingTurnNote;
    pendingTurnNote = undefined;
    const contextParts = [`Earlier log:\n${timeline(history)}`];
    if (latestPoseTag || turnNote) {
      const orientation = [latestPoseTag, turnNote].filter(Boolean).join("; ");
      contextParts.push(`Camera orientation: ${orientation}`);
    }
    let reply: VisionReply;
    try {
      reply = await describer.look({
        purpose: "describe",
        instructions: localizedVisionInstructions(DESCRIBE_INSTRUCTIONS, locale),
        context: contextParts.join("\n\n"),
        frames,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        signal: stop.signal,
      });
    } finally {
      describing = false;
    }
    if (stop.signal.aborted) return;

    const availableAtMs = requestedAtMs + reply.latencyMs;
    nextDescribeAtMs = Math.max(nextDescribeAtMs, availableAtMs);
    if (reply.usage) background = addUsage(background, reply.usage);
    if (!reply.ok) {
      // The frames go back in line. They are still evidence, and the next attempt may succeed. Those
      // the buffer has dropped stay dropped, so a long failure cannot pile frames up here.
      waiting = [...batch, ...waiting].filter((frame) => buffer.frame(frame.id));
      if (turnNote && !pendingTurnNote) pendingTurnNote = turnNote;
      options.onError?.(`Description failed: ${reply.reason}`);
      return;
    }
    described += 1;
    buffer.note({
      id: `log-${described}`,
      fromMs: frames[0]!.atMs,
      toMs: frames.at(-1)!.atMs,
      frameIds: frames.map((frame) => frame.id),
      text: reply.text.replace(/\s+/gu, " ").trim(),
      ...(latestPoseTag ? { poseTag: latestPoseTag } : {}),
      requestedAtMs,
      availableAtMs,
      model: reply.model,
    });
  }

  function keep(kept: KeptFrame): void {
    buffer.keep(kept.candidate.frame.id);
    waiting.push(kept.candidate.frame);
  }

  async function resolveSpatial(
    question: AskedQuestion,
    latestFrame: CameraFrame,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (!options.resolveSpatialContext) return undefined;
    try {
      return await options.resolveSpatialContext({ question, latestFrame, signal });
    } catch {
      return undefined;
    }
  }

  async function look(
    question: AskedQuestion,
    request: {
      instructions: string;
      observations?: readonly Observation[];
      frames: readonly CameraFrame[];
      forgot?: boolean;
      spatialContext?: string;
    },
    signal: AbortSignal,
  ): Promise<Answer> {
    const { observations, frames } = request;
    const reply = await examiner.look({
      purpose: "examine",
      instructions: localizedVisionInstructions(request.instructions, options.locale),
      context: questionContext(
        question.text,
        question.askedAtMs,
        observations,
        request.forgot ?? buffer.forgot,
        request.spatialContext,
      ),
      frames,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      signal,
    });
    const parsed = reply.ok ? parseAnswer(reply.text) : undefined;
    const base = {
      questionId: question.id,
      approach,
      askedAtMs: question.askedAtMs,
      latencyMs: reply.latencyMs,
      ...(reply.ok && reply.firstTextMs !== undefined ? { firstTextMs: reply.firstTextMs } : {}),
      usage: reply.usage ?? NO_USAGE,
    };
    if (!parsed) {
      const text = reply.ok ? "The reply was not in the agreed form." : reply.message;
      return { ...base, outcome: "failed", text, frameIds: [] };
    }
    return {
      ...base,
      outcome: parsed.outcome,
      text: parsed.text,
      frameIds: citedFrames(parsed.cited, frames, observations ?? []),
    };
  }

  async function reexamine(
    question: AskedQuestion,
    latestFrame: CameraFrame,
    signal: AbortSignal,
  ): Promise<Answer> {
    const { askedAtMs } = question;
    const forgot = buffer.forgot;
    const observations = buffer.observations({ knownAtMs: askedAtMs });
    const everything = buffer.between(0, askedAtMs);
    const framesOf = new Map(
      observations.map((entry) => [
        entry.id,
        entry.frameIds.flatMap((id) => buffer.frame(id) ?? []),
      ]),
    );

    const picked = pickByWords({ question: question.text, observations, count: PICKED_MOMENTS });
    const episodes = groupEpisodes(observations, picked);
    const lastMention = Math.max(0, ...episodes.map((episode) => episode.at(-1)!.toMs));
    // Whatever was last mentioned may have moved since, unnoticed by the log.
    const since = everything.filter((frame) => frame.atMs > lastMention);

    const chosen = new Map<string, CameraFrame>();
    const add = (frame: CameraFrame | undefined) => {
      if (frame && chosen.size < examineFrames) chosen.set(frame.id, frame);
    };
    add(everything.at(-1));
    // The end of an episode shows its outcome, such as where something was put down.
    for (const episode of episodes.slice(0, 3)) add(framesOf.get(episode.at(-1)!.id)?.at(-1));
    for (const frame of spread(since, 4)) add(frame);
    for (const episode of episodes) add(framesOf.get(episode[0]!.id)?.[0]);
    for (const episode of episodes.slice(3)) add(framesOf.get(episode.at(-1)!.id)?.at(-1));
    for (const frame of spread(everything, examineFrames).toReversed()) add(frame);

    const frames = [...chosen.values()].toSorted((a, b) => a.atMs - b.atMs);
    const spatialContext = options.resolveSpatialContext
      ? await resolveSpatial(question, latestFrame, signal)
      : undefined;
    if (signal.aborted) {
      return {
        questionId: question.id,
        approach,
        askedAtMs: question.askedAtMs,
        outcome: "failed",
        text: "The question was cancelled.",
        frameIds: [],
        latencyMs: 0,
        usage: NO_USAGE,
      };
    }
    const answer = await look(
      question,
      { instructions: EXAMINE_INSTRUCTIONS, observations, frames, forgot, spatialContext },
      signal,
    );
    if (!confirmSightings || answer.outcome !== "answered") return answer;

    // From what was known when the question was asked, as the buffer may have moved on since.
    const known = [...frames, ...[...framesOf.values()].flat()];
    const cited = answer.frameIds
      .flatMap((id) => known.find((frame) => frame.id === id) ?? [])
      .toSorted((a, b) => a.atMs - b.atMs);
    return confirmed(question, answer, cited.length > 0 ? cited : frames, signal);
  }

  /** The log can name something that was never there, and the answer then repeats it. */
  async function confirmed(
    question: AskedQuestion,
    answer: Answer,
    evidence: readonly CameraFrame[],
    signal: AbortSignal,
  ): Promise<Answer> {
    const check = await examiner.look({
      purpose: "examine",
      instructions: CONFIRM_INSTRUCTIONS,
      context: `Question: ${question.text}`,
      frames: spread(evidence, CONFIRM_FRAMES),
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      signal,
    });
    // Nothing may be spoken before the check is back, so it sets the time to first text as well.
    const latencyMs = answer.latencyMs + check.latencyMs;
    const checked: Answer = {
      ...answer,
      firstTextMs: latencyMs,
      latencyMs,
      usage: addUsage(answer.usage, check.usage ?? NO_USAGE),
    };
    if (signal.aborted)
      return { ...checked, outcome: "failed", text: "The question was cancelled.", frameIds: [] };
    if (!check.ok) {
      options.onError?.(`Sighting check failed: ${check.reason}`);
      return checked;
    }
    if (!deniesSighting(check.text)) return checked;
    return { ...checked, outcome: "not-seen", text: "I haven't clearly seen that.", frameIds: [] };
  }

  return {
    approach,
    buffer,

    async offer(candidate: FrameCandidate) {
      if (stop.signal.aborted) return;
      if (!isMotionStable(candidate.frame.pose, motionStableDegPerSec)) {
        options.onBlurDrop?.(candidate.frame);
        return;
      }
      if (candidate.frame.pose) {
        const nextPose = candidate.frame.pose;
        if (
          headingAnchorPose &&
          nextPose.facing !== undefined &&
          headingAnchorPose.facing !== undefined &&
          nextPose.facing !== headingAnchorPose.facing
        ) {
          // Reset heading anchor on front/rear flip so a lens switch never emits a false turn.
          headingAnchorPose = nextPose.headingDeg !== undefined ? nextPose : undefined;
        } else if (nextPose.headingDeg !== undefined) {
          if (!headingAnchorPose) {
            headingAnchorPose = nextPose;
          } else {
            const turnDescription = describeTurnBetween(
              headingAnchorPose,
              nextPose,
              turnThresholdDeg,
            );
            if (turnDescription) {
              pendingTurnNote = turnDescription;
              options.onTurn?.({
                description: turnDescription,
                previousPose: headingAnchorPose,
                currentPose: nextPose,
                atMs: candidate.frame.atMs,
              });
              headingAnchorPose = nextPose;
            }
          }
        }
      }
      if (approach === "latest-frame") {
        buffer.add(candidate.frame);
        return;
      }

      // After a stall, adding this frame can expire an earlier one the filter has only now chosen.
      const kept = filter.offer(candidate);
      if (kept && kept.candidate !== candidate) keep(kept);
      buffer.add(candidate.frame);
      if (kept?.candidate === candidate) keep(kept);
      if (waiting.length > 0 && !describing && clock.now() >= nextDescribeAtMs) await describe();
    },

    async ask(question, signal) {
      const combined = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
      const latest = buffer.latest();
      if (!latest) {
        return {
          questionId: question.id,
          approach,
          askedAtMs: question.askedAtMs,
          outcome: "unsure",
          text: "I can't see anything yet.",
          frameIds: [],
          latencyMs: 0,
          usage: NO_USAGE,
        };
      }
      if (approach === "latest-frame") {
        if (!options.resolveSpatialContext) {
          return look(question, { instructions: LATEST_INSTRUCTIONS, frames: [latest] }, combined);
        }
        const spatialContext = await resolveSpatial(question, latest, combined);
        if (combined.aborted) {
          return {
            questionId: question.id,
            approach,
            askedAtMs: question.askedAtMs,
            outcome: "failed",
            text: "The question was cancelled.",
            frameIds: [],
            latencyMs: 0,
            usage: NO_USAGE,
          };
        }
        return look(
          question,
          { instructions: LATEST_INSTRUCTIONS, frames: [latest], spatialContext },
          combined,
        );
      }
      if (approach === "reexamine") return reexamine(question, latest, combined);

      const forgot = buffer.forgot;
      const observations = buffer.observations({ knownAtMs: question.askedAtMs });
      if (!options.resolveSpatialContext) {
        return look(
          question,
          { instructions: TIMELINE_INSTRUCTIONS, observations, frames: [], forgot },
          combined,
        );
      }
      const spatialContext = await resolveSpatial(question, latest, combined);
      if (combined.aborted) {
        return {
          questionId: question.id,
          approach,
          askedAtMs: question.askedAtMs,
          outcome: "failed",
          text: "The question was cancelled.",
          frameIds: [],
          latencyMs: 0,
          usage: NO_USAGE,
        };
      }
      return look(
        question,
        { instructions: TIMELINE_INSTRUCTIONS, observations, frames: [], forgot, spatialContext },
        combined,
      );
    },

    usage: () => background,

    close() {
      stop.abort();
      waiting = [];
      headingAnchorPose = undefined;
      pendingTurnNote = undefined;
      filter.reset();
      buffer.clear();
    },
  };
}

/**
 * Joins picked entries that follow each other into one episode, so eight frames are not spent on
 * one long action. Episodes keep the picker's order, best first. Entries inside run in time order.
 */
export function groupEpisodes(
  observations: readonly Observation[],
  picked: readonly string[],
): Observation[][] {
  const rank = new Map(picked.map((id, index) => [id, index]));
  const episodes: Observation[][] = [];
  let previous = -2;
  for (const [index, entry] of observations.entries()) {
    if (!rank.has(entry.id)) continue;
    if (index === previous + 1) episodes.at(-1)!.push(entry);
    else episodes.push([entry]);
    previous = index;
  }
  const best = (episode: Observation[]) =>
    Math.min(...episode.map((entry) => rank.get(entry.id) ?? Number.POSITIVE_INFINITY));
  return episodes.toSorted((a, b) => best(a) - best(b));
}

/** Up to `count` items, evenly spaced, always with the last. */
export function spread<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items];
  if (count <= 1) return count === 1 ? items.slice(-1) : [];
  return Array.from(
    { length: count },
    (_, index) => items[Math.round((index * (items.length - 1)) / (count - 1))]!,
  );
}

/** Keeps only evidence that exists. A log entry stands for the frames it was written from. */
function citedFrames(
  cited: readonly string[],
  frames: readonly CameraFrame[],
  observations: readonly Observation[],
): string[] {
  const shown = new Set(frames.map((frame) => frame.id));
  const entries = new Map(observations.map((entry) => [entry.id, entry.frameIds]));
  return [...new Set(cited.flatMap((id) => (shown.has(id) ? [id] : (entries.get(id) ?? []))))];
}
