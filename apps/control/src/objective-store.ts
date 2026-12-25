import type { Database } from "bun:sqlite";
import {
  areNamed,
  isObjectiveOpen,
  needsOwnerWords,
  objectiveCorrectSchema,
  objectiveCreateSchema,
  objectiveEndSchema,
  objectiveMergeSchema,
  objectiveSchema,
  objectiveUpdateSchema,
  voiceTurnLeg,
  type Objective,
  type ObjectiveAffected,
  type ObjectiveCorrect,
  type ObjectiveCreate,
  type ObjectiveEnd,
  type ObjectiveMerge,
  type ObjectiveOrigin,
  type ObjectiveRefusal,
  type ObjectiveResult,
  type ObjectiveState,
  type ObjectiveSummary,
  type ObjectiveUpdate,
  type TurnRef,
} from "@overseer/protocol";
import { z } from "zod";
import {
  clipAtWordBoundary,
  CONTEXT_POINTER_MAX_OPEN_LOOP_CHARS,
  CONTEXT_POINTER_MAX_OPEN_LOOPS,
  CONTEXT_POINTER_MAX_SUMMARY_CHARS,
  CONTEXT_POINTER_MAX_TITLE_CHARS,
  ContextPointerStore,
  type ContextPointerState,
} from "./context-pointers.ts";
import { inOneTransaction, withdrawPointer } from "./leg-reads.ts";
import {
  EVENT_TASK,
  isSharedEvent,
  KEEPS_TASK_OUT_OF_RECAPS,
  MainConversation,
  tableExists,
} from "./main-conversation.ts";
import {
  absorb,
  addedTo,
  affectedBy,
  applyLimitOps,
  applyStepOps,
  askToGoOn,
  InvalidObjectiveChange,
  isHeld,
  learned,
  newEvidence,
  objectiveSources,
  objectiveTurns,
  RESULT_CORRECTED,
  seenByOthers,
  stamper,
  summarize,
  withoutTurns,
  type ObjectiveAuthor,
} from "./objective-changes.ts";

/**
 * Schema 86. The objective itself is one document, so that its revision covers all of it. What the
 * database has to find or guarantee has a column.
 */
export function migrateObjectives(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS objectives (
      -- Also the ID of its own session, which is a leg of the main conversation.
      objective_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK (state IN ('active', 'waiting', 'done', 'stopped')),
      next_wake_at TEXT,
      updated_at TEXT NOT NULL,
      body TEXT NOT NULL CHECK (json_valid(body)),
      -- An open one always goes on at some time, or says what it waits for.
      CHECK (state <> 'active' OR next_wake_at IS NOT NULL),
      CHECK (state <> 'waiting' OR COALESCE(json_extract(body, '$.waitingFor.text'), '') <> ''),
      CHECK (state NOT IN ('done', 'stopped') OR next_wake_at IS NULL)
    ) STRICT;
    -- The sessions that something in an objective came from. The body names the turns.
    CREATE TABLE IF NOT EXISTS objective_sources (
      session_id TEXT NOT NULL,
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      PRIMARY KEY (session_id, objective_id)
    ) STRICT, WITHOUT ROWID;
  `);
}

const POINTER_STATES: Record<ObjectiveState, ContextPointerState> = {
  active: "active",
  waiting: "waiting",
  done: "completed",
  stopped: "cancelled",
};

/**
 * Whether the other legs may still read a turn. An objective also works in its own leg without one,
 * so there everything counts that was not kept out.
 */
function isReadable(database: Database, { sessionId, id }: TurnRef): boolean {
  const keepsOut = (hidden: string) => KEEPS_TASK_OUT_OF_RECAPS(database, hidden);
  return (
    database
      .query(`
        SELECT 1 FROM conversation_legs leg WHERE leg.session_id = ?1 AND leg.withheld = 0 AND (
          EXISTS (
            SELECT 1 FROM session_events e WHERE e.event_id = ?2 AND e.session_id = ?1
              AND ${isSharedEvent("e", "leg", keepsOut)}
          ) OR EXISTS (
            SELECT 1 FROM session_events e INDEXED BY session_events_task_projection
            WHERE e.session_id = ?1 AND e.event_type = 'TaskAccepted' AND ${EVENT_TASK("e")} = ?2
              AND ${isSharedEvent("e", "leg", keepsOut)}
          ) OR leg.kind = 'objective' AND NOT EXISTS (
            SELECT 1 FROM session_events e WHERE e.event_id = ?2 AND e.session_id = ?1
          ) AND NOT EXISTS (
            SELECT 1 FROM session_events e INDEXED BY session_events_kept_out
            WHERE e.session_id = ?1 AND ${keepsOut("e")} AND ${EVENT_TASK("e")} = ?2))
      `)
      .get(sessionId, id) !== null
  );
}

/**
 * What the owner said or typed in a turn, and nothing that was written about it, such as the title
 * that the voice model gave a task. Undefined if it is not theirs or cannot be read.
 */
function ownerWords(database: Database, turn: TurnRef): ObjectiveOrigin | undefined {
  if (!isReadable(database, turn)) return undefined;
  const words = database
    .query<{ eventId: string; at: string; text: string }, [string, string]>(`
      SELECT * FROM (
        SELECT e.event_id AS eventId, e.created_at AS at, json_extract(e.envelope_json,
          IIF(e.event_type = 'UserTurnFinal', '$.payload.text', '$.payload.submission.text')
        ) AS text
        FROM session_events e WHERE e.session_id = ?1 AND (
          (e.event_id = ?2 AND e.event_type = 'UserTurnFinal')
          OR (e.event_type = 'TaskAccepted' AND ${EVENT_TASK("e")} = ?2))
      ) WHERE text IS NOT NULL LIMIT 1
    `)
    .get(turn.sessionId, turn.id);
  return words
    ? { text: words.text, at: words.at, isSpoken: voiceTurnLeg(words.eventId) !== undefined }
    : undefined;
}

/** Stops a transaction. What was written in it goes. */
class Refused extends Error {
  constructor(readonly refusal: ObjectiveRefusal) {
    super(refusal.reason);
  }
}

type Row = { body: string };
type Next = z.output<typeof objectiveCreateSchema>["next"];
type Changes = Omit<z.output<typeof objectiveUpdateSchema>, "expectedRevision">;

function readObjective(database: Database, id: string): Objective | undefined {
  const row = database
    .query<Row, [string]>("SELECT body FROM objectives WHERE objective_id = ?")
    .get(id);
  return row ? objectiveSchema.parse(JSON.parse(row.body)) : undefined;
}

export class ObjectiveStore {
  readonly #database: Database;
  readonly #now: () => Date;

  constructor(database: Database, { now = () => new Date() }: { now?: () => Date } = {}) {
    this.#database = database;
    this.#now = now;
  }

  /** Not there while the move to the main conversation could not be made. */
  get isAvailable(): boolean {
    return tableExists(this.#database, "objectives");
  }

  read(id: string): Objective | undefined {
    return readObjective(this.#database, id);
  }

  /** Those that go on soonest come first, then those that wait, then the finished ones. */
  list(which: { isOpen?: boolean } = {}): ObjectiveSummary[] {
    return this.#all(which).map(summarize);
  }

  #all({ isOpen }: { isOpen?: boolean }): Objective[] {
    return this.#database
      .query<Row, [number | null]>(`
        SELECT body FROM objectives
        WHERE ?1 IS NULL OR (state IN ('active', 'waiting')) = ?1
        ORDER BY state IN ('done', 'stopped'), next_wake_at IS NULL, next_wake_at,
          updated_at DESC, objective_id
      `)
      .all(isOpen === undefined ? null : Number(isOpen))
      .map(({ body }) => objectiveSchema.parse(JSON.parse(body)));
  }

  /** The words that started it, as the conversation still has them. */
  origin({ origin }: Objective): ObjectiveOrigin | null {
    return (origin && ownerWords(this.#database, origin)) ?? null;
  }

  /** The owner's turn that asks for it becomes its origin. */
  create(input: ObjectiveCreate, author: ObjectiveAuthor): ObjectiveResult {
    return this.#change(author, (now) => {
      const { title, goal, seenOpen, until, ...changes } = objectiveCreateSchema.parse(input);
      if (!author.turn || !ownerWords(this.#database, author.turn))
        throw new Refused({
          ok: false,
          reason: "needs_owner",
          message: "An objective starts from something the owner said",
        });
      const open = this.#all({ isOpen: true }).map((known) => summarize(shownTo(author, known)));
      if (open.some(({ id }) => !seenOpen.includes(id)))
        throw new Refused({ ok: false, reason: "unseen", open });

      const id = crypto.randomUUID();
      this.#createLeg(id, now);
      const blank: Objective = {
        id,
        revision: 0,
        state: "active",
        title,
        goal,
        plan: stamper(author, now)(),
        limits: [],
        origin: author.turn,
        steps: [],
        evidence: [],
        createdAt: now,
        updatedAt: now,
        updatedBy: author.by,
      };
      return { objective: this.#save(this.#apply(blank, { until, ...changes }, author, now)) };
    });
  }

  update(id: string, input: ObjectiveUpdate, author: ObjectiveAuthor): ObjectiveResult {
    return this.#change(author, (now) => {
      const { expectedRevision, ...changes } = objectiveUpdateSchema.parse(input);
      const current = this.#current(author, id, expectedRevision);
      return { objective: this.#save(this.#apply(current, changes, author, now)) };
    });
  }

  /**
   * Replaces a fact that turned out wrong and returns what was built on it. A finished objective can
   * be corrected too. The wrong fact stays cited until each step was looked at again.
   */
  correct(
    id: string,
    input: ObjectiveCorrect,
    author: ObjectiveAuthor,
  ): ObjectiveResult<{ evidenceId: string; affected: ObjectiveAffected }> {
    return this.#change(author, (now) => {
      const { expectedRevision, evidenceId, evidence } = objectiveCorrectSchema.parse(input);
      const current = this.#current(author, id, expectedRevision, { evenEnded: true });
      const index = current.evidence.findIndex(({ id: known }) => known === evidenceId);
      const wrong = current.evidence[index];
      if (!wrong) throw new InvalidObjectiveChange(`There is no evidence ${evidenceId}`);
      if (wrong.correctedBy)
        throw new InvalidObjectiveChange(`It was corrected already, by ${wrong.correctedBy}`);

      const right = addedTo(wrong, newEvidence(evidence, stamper(author, now)));
      const objective = this.#save({
        ...current,
        evidence: [...current.evidence.with(index, { ...wrong, correctedBy: right.id }), right],
        updatedAt: now,
        updatedBy: author.by,
      });
      const affected = affectedBy(shownTo(author, objective), evidenceId);
      return { objective, evidenceId: right.id, affected };
    });
  }

  /** Moves the work of one objective into another. The first one ends and names the other. */
  merge(input: ObjectiveMerge, author: ObjectiveAuthor): ObjectiveResult {
    return this.#change(author, (now) => {
      const { from, into } = objectiveMergeSchema.parse(input);
      if (from.id === into.id)
        throw new InvalidObjectiveChange("An objective cannot be merged into itself");
      const source = this.#current(author, from.id, from.expectedRevision);
      const target = this.#current(author, into.id, into.expectedRevision);
      // Nobody else may see what an unconfirmed one says, and it would come along.
      if (source.isUnconfirmed || target.isUnconfirmed)
        throw new InvalidObjectiveChange("The owner has to say first whether each one goes on");
      if (isHeld(source) || isHeld(target)) this.#needsOwner(author);
      const by = { updatedAt: now, updatedBy: author.by };
      const objective = this.#save({ ...absorb(target, source), ...by });
      this.#save({ ...ended(source, "stopped", author, now), mergedInto: target.id });
      return { objective };
    });
  }

  /**
   * Kate may do it too. Nothing wakes it until the owner lets it go on, which is an update with a
   * `next`. It still says what it waited for.
   */
  pause(
    id: string,
    { expectedRevision }: { expectedRevision: number },
    author: ObjectiveAuthor,
  ): ObjectiveResult {
    return this.#change(author, (now) => {
      const { nextWakeAt: _, ...current } = this.#current(author, id, expectedRevision);
      const objective = this.#save({
        ...current,
        state: "waiting",
        waitingFor: current.waitingFor ?? askToGoOn("Paused", now),
        isPaused: true,
        updatedAt: now,
        updatedBy: author.by,
      });
      return { objective };
    });
  }

  end(id: string, input: ObjectiveEnd, author: ObjectiveAuthor): ObjectiveResult {
    return this.#change(author, (now) => {
      const { expectedRevision, state, result } = objectiveEndSchema.parse(input);
      const current = this.#current(author, id, expectedRevision);
      return {
        objective: this.#save({
          ...ended(current, state, author, now),
          result: learned(result, stamper(author, now, current.evidence)),
        }),
      };
    });
  }

  /** One transaction. A refusal is an answer, and leaves everything as it was. */
  #change<T extends { objective: Objective }>(
    author: ObjectiveAuthor,
    work: (now: string) => T,
  ): ({ ok: true } & T) | ObjectiveRefusal {
    try {
      return inOneTransaction(this.#database, () => {
        if (author.turn && !isReadable(this.#database, author.turn))
          throw new Refused({ ok: false, reason: "source_unavailable" });
        const made = work(this.#now().toISOString());
        return { ok: true as const, ...made, objective: shownTo(author, made.objective) };
      });
    } catch (error) {
      if (error instanceof Refused) return error.refusal;
      if (error instanceof InvalidObjectiveChange)
        return { ok: false, reason: "invalid", message: error.message };
      if (error instanceof z.ZodError)
        return {
          ok: false,
          reason: "invalid",
          message: [...new Set(error.issues.map(({ message }) => message))].join(". "),
        };
      throw error;
    }
  }

  #current(
    author: ObjectiveAuthor,
    id: string,
    expectedRevision: number,
    { evenEnded = false } = {},
  ): Objective {
    const objective = this.read(id);
    if (!objective) throw new Refused({ ok: false, reason: "not_found" });
    const current = shownTo(author, objective);
    if (objective.revision !== expectedRevision)
      throw new Refused({ ok: false, reason: "conflict", current });
    if (!evenEnded && !isObjectiveOpen(objective))
      throw new Refused({ ok: false, reason: "ended", current });
    return objective;
  }

  /** Whether the owner asks for this, in the app or in the turn that is answered. */
  #isOwner({ by, turn }: ObjectiveAuthor): boolean {
    return by === "user" || (!!turn && ownerWords(this.#database, turn) !== undefined);
  }

  #needsOwner(
    author: ObjectiveAuthor,
    message = "It waits for the owner to say whether it should go on",
  ): void {
    if (!this.#isOwner(author)) throw new Refused({ ok: false, reason: "needs_owner", message });
  }

  #apply(current: Objective, changes: Changes, author: ObjectiveAuthor, now: string): Objective {
    const { title, goal, until, next, limits, steps, evidence, latest } = changes;
    if (limits?.length) this.#needsOwner(author, "Only the owner sets or lifts a limit");
    const isPlanned = title !== undefined || goal !== undefined || until !== undefined;
    if (isPlanned)
      this.#needsOwner(
        author,
        "Only the owner changes the title, the goal and the end date. Propose it as a question that waits for them",
      );

    const { until: oldUntil, ...rest } = current;
    const deadline = until === null ? undefined : (until ?? oldUntil);
    if (until && until <= now) throw new InvalidObjectiveChange("The date in until has passed");
    const facts = (evidence ?? []).map((fact) => newEvidence(fact, stamper(author, now)));
    const known = [...current.evidence, ...facts];
    const stamp = stamper(author, now, known);
    const changed: Objective = {
      ...rest,
      ...(title !== undefined && { title }),
      ...(goal !== undefined && { goal }),
      ...(deadline && { until: deadline }),
      ...(isPlanned && { plan: addedTo(current.plan, stamp()) }),
      limits: applyLimitOps(current.limits, limits ?? [], stamp),
      evidence: known,
      steps: applyStepOps(current.steps, steps ?? [], stamp),
      ...(latest && {
        latest: addedTo(shownInApp(author, current)?.latest, learned(latest, stamp)),
      }),
      updatedAt: now,
      updatedBy: author.by,
    };
    if (next) return this.#goOn(changed, next, author, now);
    return until === undefined || isHeld(changed) ? changed : dueBy(changed, now);
  }

  #goOn(current: Objective, next: Next, author: ObjectiveAuthor, now: string): Objective {
    const { waitingFor, isPaused: _, isUnconfirmed: __, nextWakeAt: ___, ...rest } = current;
    if (next.at && next.at <= now)
      throw new InvalidObjectiveChange("The next wake is in the past. Leave the time out for now");
    if (isHeld(current)) {
      this.#needsOwner(author);
      rest.origin ??= author.turn ?? null;
    }
    if (next.kind === "wake") {
      // The app only says to go on, which does not answer a question.
      if (needsOwnerWords(current) && author.by === "user" && !author.turn) {
        if (!isHeld(current))
          throw new Refused({
            ok: false,
            reason: "needs_owner",
            message: "It waits for an answer, which belongs in the chat",
          });
        return dueBy({ ...rest, state: "waiting", waitingFor }, now);
      }
      return dueBy({ ...rest, state: "active", nextWakeAt: next.at ?? now }, now);
    }
    return dueBy(
      {
        ...rest,
        state: "waiting",
        waitingFor: {
          ...addedTo(
            shownInApp(author, current)?.waitingFor,
            learned(next, stamper(author, now, current.evidence)),
          ),
          kind: next.for,
        },
        ...(next.at && { nextWakeAt: next.at }),
      },
      now,
    );
  }

  #createLeg(id: string, now: string): void {
    this.#database
      .query(`
        INSERT INTO sessions (
          session_id, provider, history_generation, connection_epoch, created_at, updated_at
        ) SELECT ?1, 'openai', history_generation, 1, ?2, ?2 FROM authority_state
      `)
      .run(id, now);
    new MainConversation(this.#database).join(id, "objective", now);
  }

  #save(objective: Objective): Objective {
    return saveObjective(this.#database, objective);
  }
}

/** Kate reads what others read, also when she answers the owner. */
const shownTo = ({ by }: ObjectiveAuthor, objective: Objective): Objective =>
  by === "user" ? objective : seenByOthers(objective);

/** In the app the owner writes over what is there, and nobody says what that draws on. */
const shownInApp = ({ by }: ObjectiveAuthor, objective: Objective) =>
  by === "user" ? objective : undefined;

function ended(
  current: Objective,
  state: "done" | "stopped",
  { by }: ObjectiveAuthor,
  now: string,
): Objective {
  const { nextWakeAt: _, waitingFor: __, isPaused: ___, ...rest } = current;
  return { ...rest, state, endedAt: now, updatedAt: now, updatedBy: by };
}

/** Looks once more on the date after which the work has no point, so that nothing stays open past it. */
function dueBy(objective: Objective, now: string): Objective {
  const { until, nextWakeAt } = objective;
  return until && until > now && (!nextWakeAt || nextWakeAt > until)
    ? { ...objective, nextWakeAt: until }
    : objective;
}

/** Writes the next revision with its pointer. Belongs in a transaction. */
function saveObjective(database: Database, changed: Objective): Objective {
  const objective = objectiveSchema.parse({ ...changed, revision: changed.revision + 1 });
  const { id, state, nextWakeAt, updatedAt } = objective;
  database
    .query(`
      INSERT INTO objectives (objective_id, state, next_wake_at, updated_at, body)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET state = excluded.state, next_wake_at = excluded.next_wake_at,
        updated_at = excluded.updated_at, body = excluded.body
    `)
    .run(id, state, nextWakeAt ?? null, updatedAt, JSON.stringify(objective));

  database.query("DELETE FROM objective_sources WHERE objective_id = ?").run(id);
  const link = database.query("INSERT OR IGNORE INTO objective_sources VALUES (?, ?)");
  for (const { sessionId } of objectiveTurns(objective)) link.run(sessionId, id);

  writePointer(database, objective);
  return objective;
}

/** What the other legs read of it without opening it. */
function shortForm(objective: Objective) {
  const { latest, waitingFor, mergedInto, isResultCorrected } = summarize(objective);
  return {
    title: objective.title,
    summary: [
      mergedInto && "Another objective has its work now",
      isResultCorrected && RESULT_CORRECTED,
      latest ?? objective.goal,
      waitingFor && `Waiting: ${waitingFor.text}`,
    ]
      .filter(Boolean)
      .join("\n"),
    openLoops: objective.steps
      .filter(({ status }) => status !== "done")
      .slice(0, CONTEXT_POINTER_MAX_OPEN_LOOPS)
      .map(({ text }) => clipAtWordBoundary(text, CONTEXT_POINTER_MAX_OPEN_LOOP_CHARS)),
  };
}

/** Opening it shows the objective whole. */
function writePointer(database: Database, objective: Objective): void {
  const { id, state, updatedAt, isUnconfirmed } = objective;
  const { title, summary, openLoops } = shortForm(seenByOthers(objective));
  const sources = objectiveSources(objective);
  new ContextPointerStore(database, { ensureSchema: false }).upsertPointer({
    parentSessionId: id,
    kind: "objective",
    refId: id,
    title: clipAtWordBoundary(title, CONTEXT_POINTER_MAX_TITLE_CHARS),
    summary: clipAtWordBoundary(summary, CONTEXT_POINTER_MAX_SUMMARY_CHARS),
    openLoops,
    state: POINTER_STATES[state],
    trust: areNamed(sources) && sources.length === 0 ? "owner_memory" : "untrusted_external",
    createdAt: objective.createdAt,
    now: updatedAt,
    completedAt: objective.endedAt ?? null,
  });
  database
    .query(`
      UPDATE context_pointers SET sources = ?, kept_out = ?
      WHERE parent_session_id = ? AND kind = 'objective'
    `)
    .run(JSON.stringify(sources), Number(!!isUnconfirmed), id);
}

/**
 * Takes out of every objective what came from this session and can no longer be read: a turn kept out
 * of memory, or all of it after a Reset or a deletion. The threads that read the objective lose what
 * they read. Belongs in the transaction that takes the source back.
 */
export function forgetInObjectives(database: Database, sessionId: string): void {
  if (!tableExists(database, "objectives")) return;
  forget(database, sessionId, (turn) => !isReadable(database, turn));
}

function forget(
  database: Database,
  sessionId: string,
  isGone: (turn: TurnRef, objectiveId: string) => boolean,
): void {
  const now = new Date().toISOString();
  for (const { id } of database
    .query<{ id: string }, [string]>(
      "SELECT objective_id AS id FROM objective_sources WHERE session_id = ?",
    )
    .all(sessionId)) {
    // Another one of them may have changed it by now.
    const objective = readObjective(database, id)!;
    const cleaned = withoutTurns(
      objective,
      (turn) => turn.sessionId === sessionId && isGone(turn, id),
      now,
    );
    if (cleaned === objective) continue;
    saveObjective(database, { ...cleaned, updatedAt: now, updatedBy: "overseer" });
    const pointer = new ContextPointerStore(database, { ensureSchema: false }).getByRef(
      id,
      "objective",
      id,
    );
    if (pointer) withdrawPointer(database, pointer.pointerId);
    // Another objective may have learned it from this one. Nothing says which part. What this one
    // worked out in its own leg says itself what it rests on.
    if (id !== sessionId) forget(database, id, (_, learner) => learner !== id);
  }
}
