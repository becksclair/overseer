/**
 * The daemon learning routine's status for Settings. The administrator GET also carries the
 * routine's ID, revision, action and run errors; only the fields below ever reach the renderer.
 */
export type LearningRuns = {
  latest?: {
    occurrence: "run" | "overlap" | "skipped";
    dueAt: string;
    execution?: "unknown";
  };
  open?: {
    state: "claimed" | "starting" | "running" | "indeterminate";
    dueAt: string;
    interrupted?: true;
  };
  lastSettled?: { state: "completed" | "failed"; dueAt: string; settledAt: string };
};

export type LearningStatus =
  | { provisioned: false }
  | { provisioned: true; state: "active"; nextDueAt: string; runs?: LearningRuns }
  | { provisioned: true; state: "paused"; pausedByRun: boolean; runs?: LearningRuns };

/** A failure carries only its HTTP status: the daemon's message never reaches the renderer. */
export type LearningStatusResult =
  | { available: true; status: LearningStatus }
  | { available: false; status?: number };

type ControlResult = { available: true; body: unknown } | { available: false; status?: number };

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) throw new Error("unexpected learning status");
  return value as T;
}

/** The daemon sends canonical `toISOString()` times; anything else is refused. */
function time(value: unknown): string {
  const parsed = typeof value === "string" ? new Date(value) : undefined;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value)
    throw new Error("unexpected learning status");
  return value;
}

/** An optional object: absent is fine, present must be an object. */
function optional(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  const object = record(value);
  if (!object) throw new Error("unexpected learning status");
  return object;
}

function projectRuns(value: unknown): LearningRuns {
  const runs = record(value);
  if (!runs) throw new Error("unexpected learning status");
  const latest = optional(runs.latest);
  const open = optional(runs.open);
  const settled = optional(runs.lastSettled);
  return {
    ...(latest && {
      latest: {
        occurrence: oneOf(latest.occurrence, ["run", "overlap", "skipped"]),
        dueAt: time(latest.dueAt),
        ...(latest.execution === "unknown" && { execution: "unknown" as const }),
      },
    }),
    ...(open && {
      open: {
        state: oneOf(open.state, ["claimed", "starting", "running", "indeterminate"]),
        dueAt: time(open.dueAt),
        ...(open.interrupted === true && { interrupted: true as const }),
      },
    }),
    ...(settled && {
      lastSettled: {
        state: oneOf(settled.state, ["completed", "failed"]),
        dueAt: time(settled.dueAt),
        settledAt: time(settled.settledAt),
      },
    }),
  };
}

/** Projects `GET /v1/routines/learning`; throws on a shape it does not recognize. */
export function projectLearningStatus(body: unknown): LearningStatus {
  const response = record(body);
  if (!response || !("routine" in response)) throw new Error("unexpected learning status");
  if (response.routine === null) return { provisioned: false };
  const routine = record(response.routine);
  if (!routine) throw new Error("unexpected learning status");
  // A daemon from before run summaries sends no `runs`.
  const runs = response.runs === undefined ? {} : { runs: projectRuns(response.runs) };
  const state = oneOf(routine.state, ["active", "paused"]);
  return state === "active"
    ? { provisioned: true, state, nextDueAt: time(routine.nextDueAt), ...runs }
    : { provisioned: true, state, pausedByRun: record(routine.pausedBy) !== undefined, ...runs };
}

/** Reads the status through the authenticated control request; never forwards daemon text. */
export async function readLearningStatus(
  request: (path: string) => Promise<ControlResult>,
): Promise<LearningStatusResult> {
  const result = await request("/v1/routines/learning");
  if (!result.available)
    return result.status === undefined
      ? { available: false }
      : { available: false, status: result.status };
  try {
    return { available: true, status: projectLearningStatus(result.body) };
  } catch {
    return { available: false };
  }
}

const OPEN_TEXT = {
  claimed: "A review is queued for the slot at",
  starting: "A review is starting for the slot at",
  running: "A review is running for the slot at",
  indeterminate: "A review's outcome is being checked for the slot at",
} as const;

// The daemon cannot see the T3 scheduled task, whatever state its own routine is in.
const T3_NOTE = "A T3 scheduled task may also run reviews; it isn't shown here.";

/** The lines Settings shows. `dueAt` is always a scheduled slot, never when work started. */
export function learningStatusLines(
  result: LearningStatusResult,
  format: (iso: string) => string,
): string[] {
  if (!result.available) {
    if (result.status === 403) return ["Needs this service's owner connection."];
    if (result.status === 404) return ["This service doesn't offer daemon learning."];
    return ["Unavailable right now."];
  }
  const status = result.status;
  if (!status.provisioned) return ["Not set up in the daemon.", T3_NOTE];
  const lines = [
    status.state === "active"
      ? `Scheduled in the daemon. Next slot ${format(status.nextDueAt)}.`
      : status.pausedByRun
        ? "Paused in the daemon after a review's outcome became unknown."
        : "Paused in the daemon.",
  ];
  const runs = status.runs;
  if (!runs) return [...lines, "Run history needs a newer service.", T3_NOTE];
  const { latest, open, lastSettled } = runs;
  if (open)
    lines.push(
      open.interrupted
        ? `A review stopped unexpectedly (slot ${format(open.dueAt)}).`
        : `${OPEN_TEXT[open.state]} ${format(open.dueAt)}.`,
    );
  if (latest?.occurrence === "overlap")
    lines.push(`The slot at ${format(latest.dueAt)} was skipped: a review was still open then.`);
  else if (latest?.occurrence === "skipped")
    lines.push(`The slot at ${format(latest.dueAt)} was skipped.`);
  else if (latest?.execution === "unknown")
    lines.push(`No outcome is recorded for the slot at ${format(latest.dueAt)}.`);
  if (lastSettled)
    lines.push(
      `Last review ${lastSettled.state} ${format(lastSettled.settledAt)} (slot ${format(lastSettled.dueAt)}).`,
    );
  else if (!open && !latest) lines.push("No reviews yet.");
  return [...lines, T3_NOTE];
}

/**
 * Refreshes the Settings row: one read per call. A reply to an earlier call is dropped, and nothing
 * from an earlier read stays shown while one is pending or after one fails.
 */
export function learningStatusRefresher(io: {
  load(): Promise<LearningStatusResult>;
  show(lines: string[]): void;
  format(iso: string): string;
  checkedAt(): string;
}) {
  let generation = 0;
  return async () => {
    const current = ++generation;
    io.show(["Checking…"]);
    const result = await io.load().catch((): LearningStatusResult => ({ available: false }));
    if (current !== generation) return;
    const lines = learningStatusLines(result, io.format);
    io.show(result.available ? [...lines, `Checked ${io.checkedAt()}.`] : lines);
  };
}
