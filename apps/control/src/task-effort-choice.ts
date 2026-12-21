import type { Database } from "bun:sqlite";
import type { OperatorModelSelection } from "@overseer/operator-contract";
import type { TandemPicker, UsageOwner } from "@overseer/provider-openai";
import type { ResolvedTandem, TandemSelection } from "./subagents-config.ts";

/**
 * One reasoning effort chosen per task, on the brain's bound model. A typed task the desktop owner
 * submits may have a picker choose among same-model tandems before its first send. The choice is
 * reserved before anything is asked, settled once, and then reused for every prompt that task
 * sends: follow-ups, steers, send-backs and redelivery after restart. A choice is never made
 * twice; a reservation a previous process left open settles as abandoned.
 *
 * Rows go with their task dispatch. They hold identifiers, names, a model ID and an enum only: never an instruction or a reply.
 */
export type RunEffort = "low" | "medium" | "high";

export type TaskEffortOptions = {
  selection: TandemSelection;
  /**
   * Production: the brain credential probe. It runs before the picker is asked anything; the
   * signal ends it on Cancel, close or the deadline.
   */
  probe: (signal: AbortSignal) => Promise<void>;
  /** Sent the raw submitted instruction and the candidates' names and descriptions only. */
  pick: TandemPicker;
  /** Bounds the probe and the pick together. */
  timeoutMs?: number;
};

export type NoChoiceReason = "failed" | "timeout" | "cancelled" | "unconfident" | "abandoned";

export type TaskEffortChoice =
  | { state: "reserved" }
  | { state: "chosen"; name: string; modelId: string; effort?: RunEffort }
  | { state: "none"; reason: NoChoiceReason };

const RUN_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high"]);
const isRunEffort = (value: unknown): value is RunEffort =>
  typeof value === "string" && RUN_EFFORTS.has(value);
const REASONS = ["failed", "timeout", "cancelled", "unconfident", "abandoned"] as const;
export const DEFAULT_TASK_EFFORT_TIMEOUT_MS = 4_000;

const ABORTED = Symbol("aborted");

const list = (values: Iterable<string>) => [...values].map((value) => `'${value}'`).join(", ");

export function migrateTaskEffortChoices(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS task_effort_choices (
      command_id TEXT PRIMARY KEY REFERENCES task_dispatches(command_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('reserved', 'chosen', 'none')),
      reason TEXT CHECK (reason IN (${list(REASONS)})),
      choice_name TEXT,
      model_id TEXT,
      effort TEXT CHECK (effort IN (${list(RUN_EFFORTS)})),
      reserved_at INTEGER NOT NULL,
      settled_at INTEGER,
      CHECK ((state = 'none') = (reason IS NOT NULL)),
      CHECK ((state = 'chosen') = (choice_name IS NOT NULL AND model_id IS NOT NULL)),
      CHECK (state = 'chosen' OR effort IS NULL),
      CHECK ((state = 'reserved') = (settled_at IS NULL))
    ) STRICT;
  `);
}

type Row = {
  state: TaskEffortChoice["state"];
  reason: NoChoiceReason | null;
  choice_name: string | null;
  model_id: string | null;
  effort: RunEffort | null;
};

export class TaskEffortChoices {
  readonly #database: Database;
  readonly #now: () => number;

  constructor(database: Database, now: () => number = Date.now) {
    this.#database = database;
    this.#now = now;
  }

  /** True for the one caller that may ask; any earlier reservation, settled or not, wins. */
  reserve(task: { commandId: string; sessionId: string; taskId: string }): boolean {
    return (
      this.#database
        .query(`
          INSERT INTO task_effort_choices (command_id, session_id, task_id, state, reserved_at)
          VALUES (?, ?, ?, 'reserved', ?)
          ON CONFLICT (command_id) DO NOTHING
        `)
        .run(task.commandId, task.sessionId, task.taskId, this.#now()).changes === 1
    );
  }

  /** Only a reservation settles, and only once. */
  settle(
    commandId: string,
    outcome:
      | { state: "chosen"; name: string; modelId: string; effort?: RunEffort }
      | { state: "none"; reason: NoChoiceReason },
  ): boolean {
    const chosen = outcome.state === "chosen" ? outcome : undefined;
    return (
      this.#database
        .query(`
          UPDATE task_effort_choices
          SET state = ?, reason = ?, choice_name = ?, model_id = ?, effort = ?, settled_at = ?
          WHERE command_id = ? AND state = 'reserved'
        `)
        .run(
          outcome.state,
          outcome.state === "none" ? outcome.reason : null,
          chosen?.name ?? null,
          chosen?.modelId ?? null,
          chosen?.effort ?? null,
          this.#now(),
          commandId,
        ).changes === 1
    );
  }

  lookup(commandId: string): TaskEffortChoice | undefined {
    const row = this.#database
      .query<Row, [string]>(
        "SELECT state, reason, choice_name, model_id, effort FROM task_effort_choices WHERE command_id = ?",
      )
      .get(commandId);
    if (!row) return undefined;
    if (row.state === "reserved") return { state: "reserved" };
    if (row.state === "none") return { state: "none", reason: row.reason! };
    return {
      state: "chosen",
      name: row.choice_name!,
      modelId: row.model_id!,
      ...(row.effort ? { effort: row.effort } : {}),
    };
  }

  /**
   * Tasks claimed but provably never sent: a reservation settles before its task's first send, so
   * one still open belongs to a send that never happened. `queued` when she chose to hold it.
   */
  unsentReservations(): { commandId: string; queued: boolean }[] {
    return this.#database
      .query<{ command_id: string; queued_at: string | null }, []>(`
        SELECT c.command_id, d.queued_at FROM task_effort_choices c
        JOIN task_dispatches d ON d.command_id = c.command_id
        WHERE c.state = 'reserved' AND d.state = 'dispatching'
          AND d.session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
      `)
      .all()
      .map((row) => ({ commandId: row.command_id, queued: row.queued_at !== null }));
  }

  /** At startup: a reservation a previous process left open is never asked about again. */
  abandonUnsettled(): number {
    return this.#database
      .query(`
        UPDATE task_effort_choices SET state = 'none', reason = 'abandoned', settled_at = ?
        WHERE state = 'reserved' AND session_id NOT IN (SELECT session_id FROM legacy_operator_quarantine)
      `)
      .run(this.#now()).changes;
  }
}

const effortOf = (model: OperatorModelSelection) =>
  model.options.find((option) => option.id === "reasoningEffort")?.value;

/**
 * The picker's candidates when the option applies to this bound model, or undefined to leave it
 * inert. As the subagents file defines it, `candidates` is the whole list and includes the static
 * tandem. It applies only while the bound model and its effort are still the static tandem's, so
 * an owner who set anything else keeps it; and only when there are at least two candidates, each
 * on that model at its own effort, so a choice can change nothing but the effort.
 */
export function applicableCandidates(
  selection: TandemSelection,
  bound: OperatorModelSelection,
): readonly ResolvedTandem[] | undefined {
  const base = selection.static.model;
  if (bound.instanceId !== base.instanceId || bound.model !== base.model) return undefined;
  if (effortOf(bound) !== effortOf(base)) return undefined;
  const { candidates } = selection;
  if (candidates.length < 2) return undefined;
  const listed = candidates.find((candidate) => candidate.name === selection.static.name);
  if (!listed || effortOf(listed.model) !== effortOf(base)) return undefined;
  const names = new Set(candidates.map((candidate) => candidate.name));
  const efforts = new Set(candidates.map((candidate) => effortOf(candidate.model)));
  if (names.size !== candidates.length || efforts.size !== candidates.length) return undefined;
  for (const { model } of candidates) {
    const effort = effortOf(model);
    if (model.instanceId !== base.instanceId || model.model !== base.model) return undefined;
    if (!isRunEffort(effort)) return undefined;
  }
  return candidates;
}

/**
 * The effort a settled choice gives a send on `bound`, if any. A choice of the static tandem is
 * stored without one, so the generation's own effort stands; so does a choice recorded for another
 * model. It reads only the row, so a later change of configuration cannot reinterpret it.
 */
export function storedEffort(
  choice: TaskEffortChoice | undefined,
  bound: OperatorModelSelection,
): RunEffort | undefined {
  if (choice?.state !== "chosen" || !choice.effort) return undefined;
  if (choice.modelId !== bound.model || !isRunEffort(choice.effort)) return undefined;
  return choice.effort;
}

export type ChoiceOutcome =
  | { state: "chosen"; tandem: ResolvedTandem }
  | { state: "none"; reason: NoChoiceReason };

/**
 * Probes, then asks the picker, within one deadline. `stillWanted` is checked after each await:
 * a task cancelled, closed or handed to another owner meanwhile ends as cancelled, and a late
 * answer is ignored. The signal aborts a stuck probe or pick alike.
 */
export async function chooseTandem(
  options: Pick<TaskEffortOptions, "probe" | "pick" | "timeoutMs">,
  request: {
    usageCall?: UsageOwner;
    excerpt: string;
    candidates: readonly ResolvedTandem[];
    signal: AbortSignal;
    stillWanted: () => boolean;
  },
): Promise<ChoiceOutcome> {
  const deadline = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TASK_EFFORT_TIMEOUT_MS);
  const signal = AbortSignal.any([request.signal, deadline]);
  const ended = (): ChoiceOutcome | undefined => {
    if (request.signal.aborted || !request.stillWanted())
      return { state: "none", reason: "cancelled" };
    if (deadline.aborted) return { state: "none", reason: "timeout" };
    return undefined;
  };
  const aborted = new Promise<typeof ABORTED>((resolve) => {
    if (signal.aborted) resolve(ABORTED);
    else signal.addEventListener("abort", () => resolve(ABORTED), { once: true });
  });

  try {
    // The race still ends the wait for a probe that ignores its signal.
    const probed = await Promise.race([options.probe(signal).then(() => "ok" as const), aborted]);
    if (probed === ABORTED) return ended() ?? { state: "none", reason: "cancelled" };
  } catch {
    return ended() ?? { state: "none", reason: "failed" };
  }
  const afterProbe = ended();
  if (afterProbe) return afterProbe;

  let answer: string | undefined;
  try {
    const picked = await Promise.race([
      options.pick(
        {
          excerpt: request.excerpt,
          candidates: request.candidates.map(({ name, description }) => ({ name, description })),
          signal,
        },
        request.usageCall,
      ),
      aborted,
    ]);
    if (picked === ABORTED) return ended() ?? { state: "none", reason: "cancelled" };
    answer = picked;
  } catch {
    return ended() ?? { state: "none", reason: "failed" };
  }
  const afterPick = ended();
  if (afterPick) return afterPick;
  const tandem = request.candidates.find((candidate) => candidate.name === answer);
  return tandem ? { state: "chosen", tandem } : { state: "none", reason: "unconfident" };
}

export function effortOfTandem(tandem: ResolvedTandem): RunEffort | undefined {
  const effort = effortOf(tandem.model);
  return isRunEffort(effort) ? effort : undefined;
}
