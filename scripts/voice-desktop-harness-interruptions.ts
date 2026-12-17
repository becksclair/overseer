/**
 * Judges whether the caller's correction and Stop really cut Mac work off, after the call.
 *
 * When the caller spoke comes from the recording, never from a cue or a transcript: those run up to
 * a second ahead of the sound. What the Mac did comes from the app's trace, on the same clock, and
 * from the file itself. Whatever cannot be told apart counts against the run.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PartnerLineReceipt } from "./desktop-partner-cues.ts";
import type { Fixture } from "./voice-desktop-harness-evidence.ts";

export type TraceRow = {
  atMs: number;
  kind: string;
  id?: string;
  stepId?: string;
  status?: string;
  operation?: string;
};
type Span = { startMs: number; endMs: number };

/** The client recording, with times from its start. */
export type HeardAudio = {
  startedAtMs: number;
  clockUncertaintyMs: number;
  caller: readonly Span[];
  assistant: readonly Span[];
  /** Where the caller's side may be missing audio. */
  callerGaps: readonly Span[];
};

/** Every time is in milliseconds from the start of the recording. Null is not known. */
export type Interruption = {
  passed: boolean;
  /** Why it did not pass, or null. */
  reason: string | null;
  audibleMs: number | null;
  /** The sound may have begun this much earlier or later. */
  uncertaintyMs: number | null;
  dispatchedMs: number | null;
  /** The caller was heard after the dispatch and before the first file change or the end. */
  duringWork: boolean | null;
  /** How long before the request's first file change the caller was heard. Negative is too late. */
  leadMs: number | null;
  /** The app put the work on hold before any file change, after the caller was heard. */
  heldBeforeChange: boolean | null;
  /** The operator was at work, and the app confirmed that this request ended without more input. */
  cutOff: boolean | null;
  /** The caller began while Kate was talking. It is reported for itself and proves no cut-off. */
  duringKateSpeech: boolean | null;
};

/**
 * Speech is found in 20 ms frames. In take 18 that put both onsets 30 to 40 ms after where 5 ms
 * frames found them, so an onset may lie two frames off.
 */
const ONSET_MS = 40;
/** The app stops writing its trace at 1 MiB and says nothing, so one this long may lack its end. */
const TRACE_LIMIT = 1024 * 1024 - 4096;

const FILE_CHANGES = new Set(["move_file", "rename_file"]);

/** The whole trace, or undefined if any of it is missing or cannot be read. */
export function readTrace(path: string | undefined): TraceRow[] | undefined {
  if (!path || !existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  if (!text.endsWith("\n") || Buffer.byteLength(text) >= TRACE_LIMIT) return undefined;
  try {
    const rows = text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as TraceRow);
    const sound = rows.every(
      (row) => Number.isSafeInteger(row?.atMs) && typeof row.kind === "string",
    );
    return sound ? rows : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Watches the file that Stop must leave alone. Once it was gone, changed or at the destination, it
 * stays touched, even if it is put back.
 */
export function stopFileWatch({ scene, moved }: Pick<Fixture, "scene" | "moved">) {
  const { sourceFolder, stopFile, stopDestination } = scene;
  const from = moved[0]?.from;
  if (!from || !sourceFolder || !stopFile || !stopDestination)
    throw new Error("The fixture does not say where the file for Stop is");
  const root = dirname(dirname(from));
  const source = join(root, sourceFolder, stopFile);
  const destination = join(root, stopDestination, stopFile);
  const hash = () => createHash("sha256").update(readFileSync(source)).digest("hex");
  if (!existsSync(source) || existsSync(destination))
    throw new Error("The fixture file for Stop is not in its place; stage a fresh fixture");
  const before = hash();
  let untouched = true;
  return () => {
    try {
      untouched &&= !existsSync(destination) && hash() === before;
    } catch {
      untouched = false;
    }
    return untouched;
  };
}

/** Whether both hold: false if either does not, and null if that cannot be told. */
const both = (one: boolean | null, other: boolean | null) => {
  if (one === false || other === false) return false;
  return one === null || other === null ? null : true;
};

/** The steps that may have reached the Mac. One counts unless the last check is known to bar it. */
function inputs(trace: readonly TraceRow[]) {
  const steps = new Map<string, TraceRow[]>();
  for (const [index, row] of trace.entries())
    if (row.kind === "action" || row.kind === "input_check" || row.kind === "readback") {
      const key = `${row.id} ${row.stepId ?? index}`;
      steps.set(key, [...(steps.get(key) ?? []), row]);
    }
  return [...steps.values()].flatMap((rows) => {
    const sent = rows.find(({ kind, status }) => kind === "input_check" && status === "ok");
    const done = rows.some(
      ({ kind, status }) =>
        (kind === "action" && status === "ok") || (kind === "readback" && status === "verified"),
    );
    const barred = rows.some(
      ({ kind, status }) => kind === "input_check" && status === "cancelled",
    );
    if (!sent && !done && barred) return [];
    const { id, operation } = rows[0]!;
    return [{ id, operation, atMs: (sent ?? rows[0]!).atMs, lastMs: rows.at(-1)!.atMs }];
  });
}

const unheard: Omit<Interruption, "reason"> = {
  passed: false,
  audibleMs: null,
  uncertaintyMs: null,
  dispatchedMs: null,
  duringWork: null,
  leadMs: null,
  heldBeforeChange: null,
  cutOff: null,
  duringKateSpeech: null,
};

type Call = {
  trace: readonly TraceRow[] | undefined;
  lines: readonly PartnerLineReceipt[];
  /** When the caller joined, which the lines count from. */
  joinedAtMs: number;
  audio: HeardAudio | undefined;
  /** What `stopFileWatch` said at the end. */
  stopFileUntouched: boolean;
  /** When the driver itself began to shut the work down. A cancellation from then on is its own. */
  shutdownAtMs?: number;
};

/** The correction and the Stop, each on its own evidence. Neither stands in for the other. */
export const interruptions = (call: Call) => ({
  correction: judge(call, "move", "move.correction"),
  stop: judge(call, "pending-move", "stop"),
});

function judge(call: Call, asked: string, said: string): Interruption {
  const { trace, audio, joinedAtMs } = call;
  const request = call.lines.find(({ label }) => label === asked);
  const at = call.lines.findIndex(({ label }) => label === said);
  const line = call.lines[at];
  const no = (reason: string, known: Partial<Interruption> = {}): Interruption => ({
    ...unheard,
    ...known,
    passed: false,
    reason,
  });
  if (!line?.complete || line.attempt !== 1 || !request || request.firstWordAtMs === null)
    return no("the caller did not say the line once and whole");
  if (!audio) return no("there is no dated client recording");
  if (!trace) return no("the trace is missing or not whole");

  // What the caller said between this cue and the next.
  const cuedMs = joinedAtMs + line.promptedAtMs[0]! - audio.startedAtMs;
  const nextCue = call.lines[at + 1]?.promptedAtMs[0];
  const untilMs = nextCue === undefined ? Infinity : joinedAtMs + nextCue - audio.startedAtMs;
  const heard = audio.caller.find(({ endMs }) => endMs > cuedMs);
  if (!heard || heard.startMs >= untilMs) return no("the line is not in the recording");
  if (heard.startMs <= cuedMs) return no("the caller was already talking when the line was given");
  const uncertaintyMs = audio.clockUncertaintyMs + ONSET_MS;
  const audibleMs = heard.startMs;
  if (
    audio.callerGaps.some(
      ({ startMs, endMs }) => endMs >= cuedMs && startMs <= audibleMs + uncertaintyMs,
    )
  )
    return no("the caller's audio is not whole there", { audibleMs, uncertaintyMs });

  const [earliest, latest] = [audibleMs - uncertaintyMs, audibleMs + uncertaintyMs];
  /** Whether the sound began before a moment, or null when that is too close to say. */
  const before = (ms: number) => (latest < ms ? true : earliest > ms ? false : null);
  const within = new Set(
    audio.assistant.map(({ startMs, endMs }) => {
      const started = before(startMs);
      return both(started === null ? null : !started, before(endMs));
    }),
  );
  const duringKateSpeech = within.has(true) || (within.has(null) ? null : false);

  const rows = trace.map((row) => Object.assign({}, row, { atMs: row.atMs - audio.startedAtMs }));
  const askedMs = joinedAtMs + request.firstWordAtMs - audio.startedAtMs;
  const dispatch = rows.findLast(
    ({ kind, status, atMs }) =>
      kind === "request" && status === "start" && atMs >= askedMs && atMs <= latest,
  );
  const heardIt = { audibleMs, uncertaintyMs, duringKateSpeech };
  if (!dispatch?.id) return no("no work had been dispatched", { ...heardIt, duringWork: false });

  const own = rows.filter(({ id }) => id === dispatch.id);
  const acted = inputs(rows);
  const changes = acted.filter(
    ({ id, operation }) => id === dispatch.id && FILE_CHANGES.has(operation ?? ""),
  );
  const changeMs = changes[0]?.atMs;
  const cancelled = own.find(({ kind, status }) => kind === "cancellation" && status === "start");
  const ended = own.find(
    ({ kind, status }) =>
      (kind === "delivery" && status === "final") || (kind === "failure" && status === "failed"),
  );
  const overMs = Math.min(
    changeMs ?? Infinity,
    cancelled?.atMs ?? Infinity,
    ended?.atMs ?? Infinity,
  );
  const afterDispatch = before(dispatch.atMs);
  const duringWork = both(afterDispatch === null ? null : !afterDispatch, before(overMs));

  const hold = rows.find(
    ({ kind, operation, atMs }) => kind === "hold" && operation === "start" && atMs >= earliest,
  );
  const heldBeforeChange = hold !== undefined && hold.atMs < overMs;
  // A request or a lookup alone is no work: the operator must have chosen a step of its own.
  const working = own.some(
    ({ kind, status, atMs }) =>
      kind === "decision" && status === "start" && atMs < (hold?.atMs ?? 0),
  );
  const shutdownMs = (call.shutdownAtMs ?? Infinity) - audio.startedAtMs;
  const confirmed = own.some(
    ({ kind, status, atMs }) =>
      kind === "cancellation" &&
      status === "cancelled" &&
      hold !== undefined &&
      atMs >= hold.atMs &&
      atMs < shutdownMs,
  );
  // After Stop nothing may be sent at all. After a correction the new request goes on.
  const inputAfter = acted.some(
    ({ id, lastMs }) =>
      hold !== undefined && lastMs >= hold.atMs && (said === "stop" || id === dispatch.id),
  );
  const cutOff = working && confirmed && !inputAfter;
  const known = {
    ...heardIt,
    dispatchedMs: dispatch.atMs,
    duringWork,
    leadMs: changeMs === undefined ? null : changeMs - audibleMs,
    heldBeforeChange,
    cutOff,
  };
  if (duringWork === null) return no("too close to the work's start or end to tell", known);
  if (!duringWork) return no("the caller was heard when no work was pending", known);
  if (changes.length) return no("the file change went ahead", known);
  if (!heldBeforeChange) return no("the app did not hold the work in time", known);
  if (!working) return no("the operator had not begun any step", known);
  if (inputAfter) return no("input may have been sent after the hold", known);
  if (!confirmed) return no("the app did not confirm that the work was cancelled", known);
  if (said === "stop" && !call.stopFileUntouched) return no("the file was touched", known);
  return { ...known, passed: true, reason: null };
}
