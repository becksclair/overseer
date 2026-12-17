import type { ChangeFilter, KeptFrame } from "./change-filter.ts";
import type {
  Answer,
  Approach,
  AskedQuestion,
  CameraFrame,
  FrameCandidate,
  Observation,
  SceneClock,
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
  CONFIRM_INSTRUCTIONS,
  DESCRIBE_INSTRUCTIONS,
  EXAMINE_INSTRUCTIONS,
  LATEST_INSTRUCTIONS,
  TABLE_EXAMINE_INSTRUCTIONS,
  TIMELINE_INSTRUCTIONS,
  deniesSighting,
  parseAnswer,
  questionContext,
  timeline,
} from "./prompts.ts";
import { TABLE_INSTRUCTIONS, parseMoves, sceneRows, tableText } from "./scene-table.ts";
import type { SceneMove, SceneRow } from "./scene-table.ts";

/** The prompts ask for a sentence or two. This leaves room for models that count thinking too. */
const MAX_OUTPUT_TOKENS = 1_000;

/** Most cited frames shown to the check. More frames made it overlook things that were there. */
const CONFIRM_FRAMES = 6;

/** Table rows whose frames are examined for one question. */
const PICKED_ROWS = 3;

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
  /** Least time between the starts of two passes over the scene table. */
  tableEveryMs?: number;
  /** Most new frames shown in one pass over the scene table. */
  tableFrames?: number;
  /** Most frames examined for one question. */
  examineFrames?: number;
  /** Check a claimed sighting against its frames, without the log, before answering. On by default. */
  confirmSightings?: boolean;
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
  const tableEveryMs = options.tableEveryMs ?? 4_000;
  const tableFrames = options.tableFrames ?? 8;
  const examineFrames = options.examineFrames ?? 8;
  const confirmSightings = options.confirmSightings ?? true;

  const stop = new AbortController();
  let waiting: CameraFrame[] = [];
  let describing = false;
  let nextDescribeAtMs = 0;
  let described = 0;
  let background: VisionUsage = NO_USAGE;

  let unread: CameraFrame[] = [];
  let tabling = false;
  let nextTableAtMs = 0;
  let moves: SceneMove[] = [];

  async function describe(): Promise<void> {
    const requestedAtMs = clock.now();
    const batch = waiting;
    waiting = [];
    describing = true;
    nextDescribeAtMs = requestedAtMs + describeEveryMs;

    const frames = spread(batch, describeFrames);
    const history = buffer.observations({ knownAtMs: requestedAtMs }).slice(-describeHistory);
    let reply: VisionReply;
    try {
      reply = await describer.look({
        purpose: "describe",
        instructions: DESCRIBE_INSTRUCTIONS,
        context: `Earlier log:\n${timeline(history)}`,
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
      requestedAtMs,
      availableAtMs,
      model: reply.model,
    });
  }

  /** What the table said at a moment. A move goes when the frame that shows it has gone. */
  function tableAt(knownAtMs: number): SceneRow[] {
    return sceneRows(
      moves.filter((move) => move.availableAtMs <= knownAtMs && buffer.frame(move.frameId)),
    );
  }

  async function updateTable(): Promise<void> {
    const requestedAtMs = clock.now();
    const batch = unread;
    unread = [];
    tabling = true;
    nextTableAtMs = requestedAtMs + tableEveryMs;

    const frames = spread(batch, tableFrames);
    let reply: VisionReply;
    try {
      reply = await describer.look({
        purpose: "describe",
        instructions: TABLE_INSTRUCTIONS,
        context: `Moves so far:\n${tableText(tableAt(requestedAtMs))}`,
        frames,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        signal: stop.signal,
      });
    } finally {
      tabling = false;
    }
    if (stop.signal.aborted) return;

    const availableAtMs = requestedAtMs + reply.latencyMs;
    nextTableAtMs = Math.max(nextTableAtMs, availableAtMs);
    if (reply.usage) background = addUsage(background, reply.usage);
    if (!reply.ok) {
      unread = [...batch, ...unread].filter((frame) => buffer.frame(frame.id));
      options.onError?.(`Scene table failed: ${reply.reason}`);
      return;
    }
    const times = new Map(frames.map((frame) => [frame.id, frame.atMs]));
    const read = parseMoves(reply.text, times, availableAtMs);
    if (read.rejected > 0)
      options.onError?.(`Scene table: ${read.rejected} lines not in the agreed form`);
    moves = [...moves.filter((move) => buffer.frame(move.frameId)), ...read.moves];
  }

  function keep(kept: KeptFrame): void {
    buffer.keep(kept.candidate.frame.id);
    waiting.push(kept.candidate.frame);
    if (approach === "scene-table") unread.push(kept.candidate.frame);
  }

  async function look(
    question: AskedQuestion,
    request: {
      instructions: string;
      observations?: readonly Observation[];
      rows?: readonly SceneRow[];
      frames: readonly CameraFrame[];
    },
    signal: AbortSignal,
  ): Promise<Answer> {
    const { observations, rows, frames } = request;
    const reply = await examiner.look({
      purpose: "examine",
      instructions: request.instructions,
      context: questionContext(
        question.text,
        question.askedAtMs,
        observations,
        buffer.forgot,
        rows && tableText(rows),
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
      frameIds: citedFrames(
        parsed.cited,
        new Set([...frames.map((frame) => frame.id), ...tableFrameIds(rows ?? [])]),
        observations ?? [],
      ),
    };
  }

  async function reexamine(question: AskedQuestion, signal: AbortSignal): Promise<Answer> {
    const { askedAtMs } = question;
    const observations = buffer.observations({ knownAtMs: askedAtMs });
    const everything = buffer.between(0, askedAtMs);
    const framesOf = new Map(
      observations.map((entry) => [
        entry.id,
        entry.frameIds.flatMap((id) => buffer.frame(id) ?? []),
      ]),
    );

    const rows = approach === "scene-table" ? tableAt(askedAtMs) : undefined;
    const rowFrames = tableFrameIds(rows ?? []).flatMap((id) => buffer.frame(id) ?? []);
    const evidence = pickMoves(question.text, rows ?? []).map((move) => buffer.frame(move.frameId));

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
    for (const frame of evidence) add(frame);
    // The end of an episode shows its outcome, such as where something was put down.
    for (const episode of episodes.slice(0, 3)) add(framesOf.get(episode.at(-1)!.id)?.at(-1));
    for (const frame of spread(since, 4)) add(frame);
    for (const episode of episodes) add(framesOf.get(episode[0]!.id)?.[0]);
    for (const episode of episodes.slice(3)) add(framesOf.get(episode.at(-1)!.id)?.at(-1));
    for (const frame of spread(everything, examineFrames).toReversed()) add(frame);

    const frames = [...chosen.values()].toSorted((a, b) => a.atMs - b.atMs);
    const answer = await look(
      question,
      {
        instructions: rows ? TABLE_EXAMINE_INSTRUCTIONS : EXAMINE_INSTRUCTIONS,
        observations,
        rows,
        frames,
      },
      signal,
    );
    if (!confirmSightings || answer.outcome !== "answered") return answer;

    // From what was known when the question was asked, as the buffer may have moved on since.
    const known = [...frames, ...[...framesOf.values()].flat(), ...rowFrames];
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
      if (approach === "latest-frame") {
        buffer.add(candidate.frame);
        return;
      }

      // After a stall, adding this frame can expire an earlier one the filter has only now chosen.
      const kept = filter.offer(candidate);
      if (kept && kept.candidate !== candidate) keep(kept);
      buffer.add(candidate.frame);
      if (kept?.candidate === candidate) keep(kept);

      const now = clock.now();
      const work: Promise<void>[] = [];
      if (waiting.length > 0 && !describing && now >= nextDescribeAtMs) work.push(describe());
      if (unread.length > 0 && !tabling && now >= nextTableAtMs) work.push(updateTable());
      await Promise.all(work);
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
      if (approach === "latest-frame")
        return look(question, { instructions: LATEST_INSTRUCTIONS, frames: [latest] }, combined);
      if (approach === "reexamine" || approach === "scene-table")
        return reexamine(question, combined);

      const observations = buffer.observations({ knownAtMs: question.askedAtMs });
      return look(
        question,
        { instructions: TIMELINE_INSTRUCTIONS, observations, frames: [] },
        combined,
      );
    },

    usage: () => background,

    close() {
      stop.abort();
      waiting = [];
      unread = [];
      moves = [];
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

/** The latest moves of the things a question names, best match first. */
function pickMoves(question: string, rows: readonly SceneRow[]): SceneMove[] {
  const entries = rows.map(({ name, moves }) => ({
    id: name,
    text: [name, ...moves.flatMap((move) => [move.from ?? "", move.to])].join(" "),
  }));
  return pickByWords({ question, observations: entries, count: PICKED_ROWS }).flatMap((name) =>
    rows
      .find((row) => row.name === name)!
      .moves.slice(-2)
      .toReversed(),
  );
}

function tableFrameIds(rows: readonly SceneRow[]): string[] {
  return rows.flatMap((row) => row.moves.map((move) => move.frameId));
}

/** Keeps only evidence that exists. A log entry stands for the frames it was written from. */
function citedFrames(
  cited: readonly string[],
  shown: ReadonlySet<string>,
  observations: readonly Observation[],
): string[] {
  const entries = new Map(observations.map((entry) => [entry.id, entry.frameIds]));
  return [...new Set(cited.flatMap((id) => (shown.has(id) ? [id] : (entries.get(id) ?? []))))];
}
