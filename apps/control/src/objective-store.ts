import { finishGoalCodingCheck, stopGoalCoding } from "./coding-starts.ts";
import type { Database } from "bun:sqlite";
import {
  areNamed,
  isObjectiveOpen,
  needsOwnerWords,
  objectiveCorrectSchema,
  objectiveCreateSchema,
  objectiveEndSchema,
  objectiveGrantSchema,
  objectiveMergeSchema,
  objectiveSchema,
  objectiveUpdateSchema,
  type Objective,
  type ObjectiveAffected,
  type ObjectiveCheck,
  type ObjectiveCorrect,
  type ObjectiveCreate,
  type ObjectiveEnd,
  type ObjectiveEvery,
  type ObjectiveInterval,
  type ObjectiveGrant,
  type Sources,
  type ObjectiveMerge,
  type PurchaseTerms,
  type ObjectiveOrigin,
  type ObjectiveRefusal,
  type ObjectiveResult,
  type ObjectiveState,
  type ObjectiveSummary,
  type ObjectiveUpdate,
  type TurnRef,
} from "@overseer/protocol";
import { z } from "zod";
import { ObjectiveBookings, forgetPageOffers, type BookingReports } from "./objective-bookings.ts";
import { ObjectiveGrants, checkWithdrawals } from "./objective-grants.ts";
import {
  ObjectivePurchases,
  phonePurchaseSource,
  withdrawPermissions,
} from "./objective-purchase-store.ts";
import {
  clipAtWordBoundary,
  CONTEXT_POINTER_MAX_OPEN_LOOP_CHARS,
  CONTEXT_POINTER_MAX_OPEN_LOOPS,
  CONTEXT_POINTER_MAX_SUMMARY_CHARS,
  CONTEXT_POINTER_MAX_TITLE_CHARS,
  ContextPointerStore,
  withoutCredentials,
  type ContextPointerState,
} from "./context-pointers.ts";
import { inOneTransaction, type Withdrawal, withdrawPointer } from "./leg-reads.ts";
import {
  EVENT_TASK,
  isSharedEvent,
  KEEPS_TASK_OUT_OF_RECAPS,
  MainConversation,
  tableExists,
} from "./main-conversation.ts";
import { fingerprint } from "./portable-mcp-target.ts";
import { recordChanged } from "./request-changes.ts";
import { noteWork } from "./requests.ts";
import { recordedSources } from "./source-labels.ts";
import { upcomingSlots } from "./reminders.ts";
import {
  absorb,
  addedTo,
  affectedBy,
  applyLimitOps,
  applyStepOps,
  askToGoOn,
  authorTurns,
  dialogueBehind,
  everythingBehind,
  failedText,
  InvalidObjectiveChange,
  archiveGrant,
  isHeld,
  learned,
  mixedWith,
  newEvidence,
  type ObjectiveAuthor,
  objectiveSources,
  objectiveTurns,
  PART_NOT_SHOWN,
  RESULT_CORRECTED,
  seenByOthers,
  stamper,
  summarize,
  turnKey,
  withBoundedTurns,
  withoutTellingIds,
  withoutTurns,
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
  `);
  migrateObjectiveTurns(database);
}

/**
 * Schema 96. Every turn that something in an objective ever came from, until it is forgotten. A text
 * can be gone from the objective while a thread, a call or another objective still has it. Before,
 * there were only the sessions of those that it has now. Call it before anything is taken back.
 */
export function migrateObjectiveTurns(database: Database): void {
  if (!tableExists(database, "objectives")) return;
  database.exec(`
    CREATE TABLE IF NOT EXISTS objective_turns (
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      PRIMARY KEY (session_id, turn_id, objective_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS objective_turns_objective ON objective_turns (objective_id);
    DROP TABLE IF EXISTS objective_sources;
  `);
  for (const { id } of database
    .query<{ id: string }, []>("SELECT objective_id AS id FROM objectives")
    .all()) {
    const objective = readObjective(database, id)!;
    linkTurns(database, objective);
    // The pointers from before have texts that are kept out.
    writePointer(database, objective);
  }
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

/** A purchase can depend on a phone turn without making that call readable elsewhere. */
function availableSource(database: Database, turn: TurnRef): boolean {
  return isReadable(database, turn) || phonePurchaseSource(database, turn);
}

/**
 * What the owner said or typed in a turn, and nothing that was written about it, such as the title
 * that the voice model gave a task. Undefined if it is not theirs or cannot be read.
 */
function ownerWords(database: Database, turn: TurnRef): ObjectiveOrigin | undefined {
  if (!isReadable(database, turn)) return undefined;
  const words = database
    .query<{ type: string; at: string; text: string }, [string, string]>(`
      SELECT * FROM (
        SELECT e.event_type AS type, e.created_at AS at, json_extract(e.envelope_json,
          IIF(e.event_type = 'UserTurnFinal', '$.payload.text', '$.payload.submission.text')
        ) AS text
        FROM session_events e WHERE e.session_id = ?1 AND (
          (e.event_id = ?2 AND e.event_type = 'UserTurnFinal')
          OR (e.event_type = 'TaskAccepted' AND ${EVENT_TASK("e")} = ?2))
      ) WHERE text IS NOT NULL LIMIT 1
    `)
    .get(turn.sessionId, turn.id);
  return words
    ? { text: words.text, at: words.at, isSpoken: words.type === "UserTurnFinal" }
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
export type ObjectiveDecision = {
  revision: number;
  progress?: Pick<ObjectiveUpdate, "steps" | "evidence" | "latest" | "next">;
  end?: Omit<ObjectiveEnd, "expectedRevision">;
  message?: string;
  paymentQuestion?: boolean;
  passReply?: boolean;
  reportsFailure?: boolean;
  reportedBookings?: BookingReports;
  failureSummary?: string;
  unfinished?: Objective["unfinished"];
};
type Changes = Omit<z.output<typeof objectiveUpdateSchema>, "expectedRevision">;

function readObjective(database: Database, id: string): Objective | undefined {
  const row = database
    .query<Row, [string]>("SELECT body FROM objectives WHERE objective_id = ?")
    .get(id);
  return row ? objectiveSchema.parse(JSON.parse(row.body)) : undefined;
}

export type ObjectiveMessageAttempt = {
  attempt: string;
  chatId: string;
  text: string;
  recipient: string;
  afterId: string | null;
  payment: string | null;
};

export class ObjectiveStore {
  readonly #database: Database;
  readonly #onMerge = new Set<(fromId: string, intoId: string) => void>();
  readonly purchases: ObjectivePurchases;
  readonly grants: ObjectiveGrants;
  readonly bookings: ObjectiveBookings;
  readonly #now: () => Date;

  constructor(database: Database, { now = () => new Date() }: { now?: () => Date } = {}) {
    this.#database = database;
    this.#now = now;
    database.exec(`CREATE TABLE IF NOT EXISTS objective_receipts (
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      receipt_id TEXT NOT NULL, evidence_id TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 1,
      chat_id TEXT, message_id TEXT, fallback TEXT, explain INTEGER NOT NULL, lead TEXT, passed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (objective_id, receipt_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pending_objective_receipts ON objective_receipts(objective_id) WHERE pending=1`);
    database.exec(`CREATE TABLE IF NOT EXISTS objective_owner_revisions (
      objective_id TEXT PRIMARY KEY REFERENCES objectives(objective_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL
    ) STRICT`);
    database.exec(`CREATE TABLE IF NOT EXISTS objective_context_turns (
      session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      PRIMARY KEY (session_id, turn_id, objective_id)
    ) STRICT, WITHOUT ROWID`);
    database.exec(`CREATE TABLE IF NOT EXISTS objective_messages (
      attempt TEXT PRIMARY KEY, proposal TEXT NOT NULL UNIQUE, request TEXT NOT NULL, objective_id TEXT NOT NULL REFERENCES objectives(objective_id) ON DELETE CASCADE,
      started_ms INTEGER NOT NULL, chat_id TEXT NOT NULL, recipient TEXT NOT NULL, body TEXT NOT NULL, after_id TEXT,
      payment TEXT, state TEXT NOT NULL CHECK(state IN ('checking','sent','failed'))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS objective_redacted_messages (
      attempt TEXT PRIMARY KEY REFERENCES objective_messages(attempt) ON DELETE CASCADE,
      digest TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS messages_by_contact ON objective_messages(chat_id);
    CREATE INDEX IF NOT EXISTS requests_by_goal ON objective_messages(objective_id,request)`);
    this.bookings = new ObjectiveBookings(database, this);
    database.exec(`CREATE TABLE IF NOT EXISTS objective_booking_withdrawals (
      message TEXT PRIMARY KEY REFERENCES objective_messages(attempt) ON DELETE CASCADE,
      request TEXT NOT NULL REFERENCES objective_bookings(attempt) ON DELETE CASCADE
    ) STRICT`);
    this.grants = new ObjectiveGrants(database, this, () => now().getTime());
    this.purchases = new ObjectivePurchases(database, this, () => now().getTime());
  }

  /** Register context before exposing it, including to a run interrupted before its first save. */
  readDialogue(id: string, turns: readonly TurnRef[]) {
    inOneTransaction(this.#database, () => {
      const link = this.#database.query(
        "INSERT OR IGNORE INTO objective_context_turns VALUES (?,?,?)",
      );
      for (const turn of turns) link.run(turn.sessionId, turn.id, id);
    });
  }

  /** Only a change by the owner supersedes instructions. Evidence and reports have their own revisions. */
  ownerRevision(id: string): number {
    return (
      this.#database
        .query<{ revision: number }, [string]>(
          "SELECT revision FROM objective_owner_revisions WHERE objective_id=?",
        )
        .get(id)?.revision ?? 0
    );
  }

  /** Not there while the move to the main conversation could not be made. */
  get isAvailable(): boolean {
    return tableExists(this.#database, "objectives");
  }

  read(id: string): Objective | undefined {
    return readObjective(this.#database, id);
  }

  /** Unless it is about to be deleted. */
  readable(id: string): Objective | undefined {
    return isReadable(this.#database, { sessionId: id, id }) ? this.read(id) : undefined;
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

  /** The receipt, its evidence and the wake commit together. Even a stopped call can have booked. */
  recordReceipt(
    id: string,
    receipt: {
      receiptId: string;
      text: string;
      sources?: Sources;
      at?: string;
      reply?: { chatId: string; messageId: string };
      fallback?: string;
      explain?: boolean;
      /** The running check is already looking at this result. */
      observed?: boolean;
      lead?: string;
    },
  ): boolean {
    return inOneTransaction(this.#database, () => {
      const current = this.readable(id);
      if (!current) return false;
      const now = this.#now().toISOString();
      const { receiptId, text, sources = [{ kind: "outside" }], at, reply } = receipt;
      const fact = newEvidence(
        { text, sources: areNamed(sources) ? [...sources] : sources, ...(at && { at }) },
        stamper(DAEMON, now),
      );
      const saved = this.#database
        .query(
          "INSERT OR IGNORE INTO objective_receipts(objective_id,receipt_id,evidence_id,chat_id,message_id,fallback,explain,lead) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          receiptId,
          fact.id,
          reply?.chatId ?? null,
          reply?.messageId ?? null,
          receipt.fallback ?? null,
          Number(!!receipt.explain),
          receipt.lead ?? null,
        );
      if (!saved.changes) return false;
      const changed: Objective = {
        ...current,
        evidence: [...current.evidence, fact],
        updatedAt: now,
        updatedBy: "overseer",
      };
      if (receipt.observed) this.received(id, fact.id);
      this.#save(receipt.observed ? changed : this.#wakeForReceipt(changed, now));
      return true;
    });
  }

  #wakeForReceipt(current: Objective, now: string) {
    if (
      !isObjectiveOpen(current) ||
      isHeld(current) ||
      (current.nextWakeAt && current.nextWakeAt <= now)
    )
      return current;
    return this.#wakes({ ...current, nextWakeAt: now }, now);
  }

  /** Failure to deliver a request can free it. A confirmed booking or a payment stands on its own. */
  undeliveredRequest(attempt: string) {
    this.#database
      .query("UPDATE objective_bookings SET state='absent' WHERE attempt=? AND state='checking'")
      .run(attempt);
  }

  pendingMessage(id: string, chatId?: string) {
    return this.#database
      .query<ObjectiveMessageAttempt, [string, string | null]>(
        "SELECT attempt,chat_id AS chatId,recipient,body AS text,after_id AS afterId,payment FROM objective_messages WHERE objective_id=? AND state='checking' AND (?2 IS NULL OR chat_id=?2) ORDER BY rowid",
      )
      .get(id, chatId ?? null);
  }

  pendingReceipts() {
    return this.#database
      .query<{ id: string }, []>(
        "SELECT DISTINCT objective_id AS id FROM objective_receipts WHERE pending=1",
      )
      .all();
  }

  nextReceipt(id: string, repliesOnly = false) {
    return this.#database
      .query<
        {
          receiptId: string;
          evidenceId: string;
          chatId: string | null;
          messageId: string | null;
          explain: number;
          lead: string | null;
        },
        [string]
      >(
        `SELECT receipt_id AS receiptId,evidence_id AS evidenceId,chat_id AS chatId,message_id AS messageId,explain,lead FROM objective_receipts WHERE objective_id=? AND pending=1 ${repliesOnly ? "AND chat_id IS NOT NULL" : ""} ORDER BY rowid LIMIT 1`,
      )
      .get(id);
  }

  received(id: string, evidenceId: string) {
    this.#database
      .query(
        "UPDATE objective_receipts SET pending=0, fallback=NULL WHERE objective_id=? AND evidence_id=?",
      )
      .run(id, evidenceId);
  }

  /** The words that started it, as the conversation still has them. */
  origin({ origin }: Pick<Objective, "origin">): ObjectiveOrigin | null {
    return (origin && ownerWords(this.#database, origin)) ?? null;
  }

  /** A plan and the messages already sent can still describe the earlier agreement. */
  agreementChange({ limits }: Objective) {
    const index = limits.findIndex((limit) => limit.grant);
    const current = limits[index];
    if (!current?.grant) return;
    // A merge can append another goal's archived grants after the active one.
    const previous = limits.slice(0, index).findLast((limit) => limit.previousGrant)?.previousGrant;
    if (!previous) return;

    const changes: Partial<Record<keyof ObjectiveGrant, { before: unknown; now: unknown }>> = {};
    for (const key of objectiveGrantSchema.keyof().options) {
      const before = previous[key];
      const now = current.grant[key];
      if (!Bun.deepEquals(before, now)) changes[key] = { before: before ?? null, now: now ?? null };
    }
    if (!Object.keys(changes).length) return;

    // The confirming turn comes first in the stamp. Only quote it while it's readable.
    const words = this.origin({ origin: current.from[0] ?? null });
    return { at: current.at, owner: words && withoutCredentials(words.text), changes };
  }

  /** What Kate most recently told the owner about this work, if a later turn may still read it. */
  lastReply(id: string) {
    const row = this.#database
      .query<{ sessionId: string; source: string; text: string }, [string]>(`
      SELECT session_id AS sessionId, coalesce(envelope_json ->> '$.taskId',event_id) AS source,
        coalesce(envelope_json ->> '$.payload.text',envelope_json ->> '$.payload.summary') AS text
      FROM session_events WHERE event_type IN ('AssistantTurnFinal','TaskCompleted')
        AND envelope_json -> '$.objectiveIds' IS NOT NULL
        AND ? IN (SELECT value FROM json_each(envelope_json,'$.objectiveIds'))
      ORDER BY created_at DESC,sequence DESC LIMIT 1
    `)
      .get(id);
    if (!row?.text) return;
    const turn = { sessionId: row.sessionId, id: row.source };
    const sources = recordedSources(this.#database, row.sessionId, row.source);
    if (areNamed(sources) && isReadable(this.#database, turn))
      return { text: row.text, sources, turn };
  }

  /** The owner's turn that asks for it becomes its origin. */
  create(input: ObjectiveCreate, author: ObjectiveAuthor): ObjectiveResult {
    return this.#change(author, undefined, (now) => {
      const { title, goal, seenOpen, until, ...changes } = objectiveCreateSchema.parse(input);
      if (!author.turn || !this.#ownerTurn(author))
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
      const objective = this.#save(
        withoutTellingIds(this.#apply(blank, { until, ...changes }, author, now)),
      );
      noteWork(this.#database, { kind: "objective", id });
      return { objective };
    });
  }

  /** Check and commit the same proposal. A refusal at submission can still be corrected this run. */
  decide(
    id: string,
    proposal: ObjectiveDecision,
    author: ObjectiveAuthor,
    mode: "check" | "save",
  ): ObjectiveResult {
    return this.#change(author, id, (now) => {
      const { revision, progress, end } = proposal;
      const current = this.#current(author, id, revision);
      let objective = current;
      if (progress) {
        const { expectedRevision: _, ...changes } = objectiveUpdateSchema.parse({
          ...progress,
          expectedRevision: revision,
        });
        objective = this.#apply(current, changes, author, now);
      }
      if (end) {
        const reservations = this.bookings.history(id, true);
        const pending = reservations.filter((r) => r.state === "checking" || r.state === "working");
        if (pending.length)
          throw new InvalidObjectiveChange(
            "A reservation is unresolved. Check each request and record booking_outcome, or tell the owner and leave the question open. " +
              JSON.stringify(
                pending.map(({ attempt, destination, state }) => ({
                  attempt,
                  destination: JSON.parse(destination),
                  state,
                })),
              ),
          );
        const unreported = reservations.filter(
          (r) =>
            (r.state === "booked" || r.state === "cancelled") &&
            r.notice &&
            r.reported !== r.state &&
            !proposal.reportedBookings?.some((x) => x.attempt === r.attempt && x.state === r.state),
        );
        if (unreported.length)
          throw new InvalidObjectiveChange(
            "Tell the owner the result and identify it in reportedBookings. " +
              JSON.stringify(unreported.map(({ attempt, state }) => ({ attempt, state }))),
          );
        const { state, result } = objectiveEndSchema.parse({ ...end, expectedRevision: revision });
        objective = {
          ...ended(objective, state, author, now),
          result: learned(result, stamper(author, now, objective.evidence)),
        };
      }
      if (objective === current) return { objective };
      objective = withoutTellingIds(objective, current);
      return {
        objective: mode === "save" ? this.#save(objective) : objectiveSchema.parse(objective),
      };
    });
  }

  update(id: string, input: ObjectiveUpdate, author: ObjectiveAuthor): ObjectiveResult {
    return this.#change(author, id, (now) => {
      const { expectedRevision, ...changes } = objectiveUpdateSchema.parse(input);
      const current = this.#current(author, id, expectedRevision);
      const objective = this.#apply(current, changes, author, now);
      return { objective: this.#save(withoutTellingIds(objective, current)) };
    });
  }

  allowGrant(
    id: string,
    input: Pick<ObjectiveUpdate, "expectedRevision" | "next"> & {
      grant: ObjectiveGrant;
      purchase?: PurchaseTerms;
      afterOrders?: string[];
      undelivered?: string;
    },
    author: ObjectiveAuthor,
  ): ObjectiveResult {
    return this.#change(author, id, (now) => {
      if (!author.turn || !this.#ownerTurn(author))
        throw new Refused({
          ok: false,
          reason: "needs_owner",
          message: "Only the owner can grant permission.",
        });
      const { expectedRevision, next } = objectiveUpdateSchema
        .pick({ expectedRevision: true, next: true })
        .parse({
          expectedRevision: input.expectedRevision,
          next: input.next,
        });
      const current = this.#current(author, id, expectedRevision);
      if (current.isUnconfirmed)
        throw new InvalidObjectiveChange("The owner must first confirm the objective.");
      const changed = this.#apply(current, next ? { next } : {}, author, now);
      const granted = this.grants.allow(changed, input.grant, author, now);
      if (input.undelivered) {
        // The owner resolved delivery only. The outcome of a payment still needs its own evidence.
        const failed = this.#database
          .query(
            "UPDATE objective_messages SET state='failed' WHERE objective_id=? AND attempt=? AND state='checking'",
          )
          .run(id, input.undelivered);
        if (!failed.changes)
          throw new InvalidObjectiveChange("This delivery has already been resolved.");
        this.undeliveredRequest(input.undelivered);
      }
      const objective = input.purchase
        ? this.purchases.allow(granted, input.purchase, author, now, {
            purchaseGrantId: granted.limits.find((item) => item.grant)!.id,
            afterOrders: input.afterOrders,
          })
        : granted;
      return { objective: this.#save(withoutTellingIds(dueBy(objective, now), current)) };
    });
  }

  /** Only the conversation can supply the owner turn, never an app edit or a wake. */
  allowPurchase(
    id: string,
    input: Pick<ObjectiveUpdate, "expectedRevision" | "next"> & {
      terms: PurchaseTerms;
      afterOrders?: string[];
    },
    author: ObjectiveAuthor,
  ): ObjectiveResult {
    return this.#change(author, id, (now) => {
      if (!author.turn || !this.#ownerTurn(author))
        throw new Refused({
          ok: false,
          reason: "needs_owner",
          message: "Only the owner can authorize a purchase.",
        });
      const { expectedRevision, next } = objectiveUpdateSchema
        .pick({ expectedRevision: true, next: true })
        .parse({
          expectedRevision: input.expectedRevision,
          next: input.next,
        });
      const current = this.#current(author, id, expectedRevision);
      const changed = this.#apply(current, next ? { next } : {}, author, now);
      return {
        objective: this.#save(
          withoutTellingIds(
            this.purchases.allow(changed, input.terms, author, now, {
              afterOrders: input.afterOrders,
            }),
            current,
          ),
        ),
      };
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
    return this.#change(author, id, (now) => {
      const { expectedRevision, evidenceId, evidence } = objectiveCorrectSchema.parse(input);
      const current = this.#current(author, id, expectedRevision, { evenEnded: true });
      const index = current.evidence.findIndex(({ id: known }) => known === evidenceId);
      const wrong = current.evidence[index];
      if (!wrong) throw new InvalidObjectiveChange(`There is no evidence ${evidenceId}`);
      if (wrong.correctedBy)
        throw new InvalidObjectiveChange(`It was corrected already, by ${wrong.correctedBy}`);

      const right = addedTo(wrong, newEvidence(evidence, stamper(author, now)));
      const corrected = {
        ...current,
        evidence: [...current.evidence.with(index, { ...wrong, correctedBy: right.id }), right],
        updatedAt: now,
        updatedBy: author.by,
      };
      const objective = this.#save(withoutTellingIds(corrected, current));
      const affected = affectedBy(shownTo(author, objective), evidenceId);
      return { objective, evidenceId: objective.evidence.at(-1)!.id, affected };
    });
  }

  /** Move durable effects along with a merged goal, inside the same transaction. */
  onMerge(move: (fromId: string, intoId: string) => void) {
    this.#onMerge.add(move);
    return () => {
      this.#onMerge.delete(move);
    };
  }

  /** Moves the work of one objective into another. The first one ends and names the other. */
  merge(input: ObjectiveMerge, author: ObjectiveAuthor): ObjectiveResult {
    return this.#change({ ...author, revisesInstructions: true }, undefined, (now) => {
      const { from, into, differentPurchases } = objectiveMergeSchema.parse(input);
      if (from.id === into.id)
        throw new InvalidObjectiveChange("An objective cannot be merged into itself");
      const source = this.#current(author, from.id, from.expectedRevision);
      const target = this.#current(author, into.id, into.expectedRevision);
      // Nobody else may see what an unconfirmed one says, and it would come along.
      if (source.isUnconfirmed || target.isUnconfirmed)
        throw new InvalidObjectiveChange("The owner has to say first whether each one goes on");
      if (isHeld(source) || isHeld(target)) this.#needsOwner(author);
      if (source.every && target.every && !Bun.deepEquals(source.every, target.every))
        throw new InvalidObjectiveChange(
          "The owner asked for both to be checked, each at its own interval",
        );
      const fromGrant = this.grants.current(source.id);
      const intoGrant = this.grants.current(target.id);
      if (
        fromGrant &&
        (isHeld(target) || (intoGrant && !Bun.deepEquals(fromGrant.terms, intoGrant.terms)))
      )
        throw new InvalidObjectiveChange(
          "Merging would lose an active grant. Keep these instructions separate or resolve the differing terms first.",
        );
      const by = { updatedAt: now, updatedBy: author.by };
      const merged = {
        ...this.purchases.merge(source, absorb(target, source), differentPurchases),
        ...by,
      };
      const db = this.#database;
      db.query("UPDATE objective_messages SET objective_id=? WHERE objective_id=?").run(
        into.id,
        from.id,
      );
      db.query(
        "UPDATE OR IGNORE objective_calendar_entries SET objective_id=? WHERE objective_id=?",
      ).run(into.id, from.id);
      // Keep both entries if the surviving goal already had the same occasion.
      db.query(
        "UPDATE objective_calendar_entries SET occasion=objective_id || ':' || occasion, objective_id=? WHERE objective_id=?",
      ).run(into.id, from.id);
      db.query("UPDATE OR IGNORE objective_grants SET objective_id=? WHERE objective_id=?").run(
        into.id,
        from.id,
      );
      db.query("UPDATE OR IGNORE objective_receipts SET objective_id=? WHERE objective_id=?").run(
        into.id,
        from.id,
      );
      db.query("DELETE FROM objective_receipts WHERE objective_id=?").run(from.id);
      db.query("UPDATE objective_receipts SET lead=? WHERE lead=?").run(into.id, from.id);
      const objective = this.#save(
        this.nextReceipt(into.id)
          ? this.#wakeForReceipt(merged, now)
          : merged.nextWakeAt === target.nextWakeAt
            ? dueBy(merged, now)
            : this.#wakes(merged, now),
      );
      for (const move of this.#onMerge) move(source.id, target.id);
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
    return this.#change(author, undefined, (now) => {
      const { nextWakeAt: _, ...current } = this.#current(author, id, expectedRevision, {
        ownerStop: true,
      });
      const objective = this.#save({
        ...current,
        state: "waiting",
        waitingFor: current.waitingFor ?? askToGoOn("It was active when it was paused", now),
        isPaused: true,
        pausedAt: now,
        updatedAt: now,
        updatedBy: author.by,
      });
      stopGoalCoding(this.#database, id);
      return { objective };
    });
  }

  end(id: string, input: ObjectiveEnd, author: ObjectiveAuthor): ObjectiveResult {
    return this.#change(author, id, (now) => {
      const { expectedRevision, state, result } = objectiveEndSchema.parse(input);
      const current = this.#current(author, id, expectedRevision, { ownerStop: true });
      return {
        objective: this.#save({
          ...ended(current, state, author, now),
          result: learned(result, stamper(author, now, current.evidence)),
        }),
      };
    });
  }

  /** A receipt answers only the question about that payment. Keep the owner's interval intact. */
  paymentAnswered(id: string, revision: number, attempt: string) {
    return this.#change(DAEMON, id, (now) => {
      const current = this.#current(DAEMON, id, revision);
      const { waitingFor, ...rest } = current;
      if (current.isUnconfirmed || waitingFor?.paymentAttempt !== attempt)
        return { objective: current };
      const payment = this.purchases.attempts(id).find((row) => row.attempt === attempt);
      if (!payment || payment.state === "checking") return { objective: current };
      if (current.isPaused) {
        // A decline leaves the question for the owner. Stop reconciling it on resume.
        const { paymentAttempt: _, ...question } = waitingFor;
        return {
          objective: this.#save({
            ...rest,
            waitingFor:
              payment.state === "bought"
                ? askToGoOn("The purchase went through while this was paused", now)
                : question,
            updatedAt: now,
            updatedBy: "overseer",
          }),
        };
      }
      return {
        objective: this.#save(
          this.#wakes(
            {
              ...rest,
              state: "active",
              nextWakeAt: current.nextWakeAt ?? now,
              updatedAt: now,
              updatedBy: "overseer",
            },
            now,
          ),
        ),
      };
    });
  }

  /**
   * Records what became of a look, once for each run, and when the next one is. Whatever was decided
   * meanwhile about how it goes on stands, and one that ended keeps what it ended with. A failed look
   * is tried again, and says nothing about what it looked for. One that was cut off after the end has
   * nothing to say.
   */
  recordCheck(id: string, check: CheckRecord): void {
    inOneTransaction(this.#database, () => {
      const current = this.read(id);
      if (!current || current.lastCheck?.runId === check.runId) return;
      if (check.isInterrupted && !isObjectiveOpen(current)) return;
      const now = this.#now().toISOString();
      const { runId, outcome } = check;
      if (outcome === "completed" && !check.unfinished) finishGoalCodingCheck(this.#database, id);
      const isRemoved =
        check.isRemoved ||
        authorTurns(check.author).some((turn) => !availableSource(this.#database, turn));
      const isDiscarded = !isObjectiveOpen(current) && !check.hasEndedIt;
      const text = isDiscarded ? DISCARDED : isRemoved ? "" : check.text;
      const evidence = isDiscarded ? [] : check.evidence;
      const author = isDiscarded || isRemoved ? DAEMON : check.author;
      const known = new Set(current.evidence.map((fact) => fact.id));
      const saw = learned(
        { text, evidence: evidence?.filter((cited) => known.has(cited)) },
        stamper(author, check.at, current.evidence),
      );
      const { failedChecks = 0, failureReported, unfinished: _, ...rest } = current;
      const failures =
        outcome === "failed" ? failedChecks + 1 : check.unfinished ? failedChecks : 0;
      const checked: Objective = {
        ...rest,
        ...(check.toOwner && {
          limits: rest.limits.map((l) =>
            l.grant?.expires && l.grant.expires <= now ? archiveGrant(l) : l,
          ),
        }),
        ...(check.revisitAt && { revisitAt: check.revisitAt }),
        ...((check.questionEventId || check.paymentAttempt) &&
          rest.waitingFor?.kind === "owner" && {
            waitingFor: {
              ...rest.waitingFor,
              ...(check.questionEventId && { eventId: check.questionEventId }),
              ...(check.paymentAttempt && { paymentAttempt: check.paymentAttempt }),
            },
          }),
        lastCheck: { ...saw, ...(!text && isRemoved && { isRemoved: true }), runId, outcome },
        ...(check.unfinished && { unfinished: check.unfinished }),
        ...(failures && { failedChecks: failures }),
        ...(failures && (check.reported || failureReported) && { failureReported: true }),
        updatedAt: now,
        updatedBy: "overseer",
      };
      // Retire only warnings in a deliverable message before deciding whether another receipt is due.
      if (check.reportedBookings?.length && !isRemoved && !isDiscarded)
        this.bookings.reported(id, check.reportedBookings);
      if (check.toOwner && !isRemoved && !isDiscarded) {
        const sent = newEvidence(
          { text: "Sent to the owner: " + check.toOwner, sources: [] },
          stamper(author, check.at, current.evidence),
        );
        checked.evidence = [...current.evidence, sent];
      }
      if (
        check.receipt &&
        outcome === "completed" &&
        !check.unfinished &&
        !isRemoved &&
        !isDiscarded
      ) {
        this.received(id, check.receipt);
      }
      // A receipt can arrive after this check took its snapshot, including the first reply.
      if (
        outcome === "completed" &&
        !check.unfinished &&
        isObjectiveOpen(checked) &&
        !isHeld(checked) &&
        this.nextReceipt(id)
      )
        return this.#save(this.#wakes({ ...checked, nextWakeAt: now }, now));
      if (check.unfinished && outcome === "completed" && isDue(checked, check.dueAt)) {
        // This is still the same look, even on the end date. Preserve any question and cadence.
        const nextWakeAt = new Date(
          Math.max(Date.parse(now), Date.parse(check.dueAt) + 1),
        ).toISOString();
        return this.#save(this.#wakes({ ...checked, nextWakeAt }, now));
      }
      if (isLastCheck(current, check)) return this.#save(afterLastCheck(checked, now));
      if (!isDue(checked, check.dueAt))
        return this.#save(check.revisitAt ? this.#wakes(checked, now) : checked);
      // The clock can have been set back since the claim. That does not bring back what was due.
      const from = now > check.claimedAt ? now : check.claimedAt;
      return this.#save(this.#wakes(afterCheck(checked, check, from), from));
    });
  }

  /**
   * One transaction. A refusal is an answer, and leaves everything as it was. With the objective that
   * is changed, it says no more of it than its author may read.
   */
  #change<T extends { objective: Objective }>(
    author: ObjectiveAuthor,
    id: string | undefined,
    work: (now: string) => T,
  ): ({ ok: true } & T) | ObjectiveRefusal {
    try {
      return inOneTransaction(this.#database, () => {
        if (
          (author.phoneCall
            ? !this.#ownerTurn(author)
            : author.turn && !isReadable(this.#database, author.turn)) ||
          author.read?.some((turn) => !availableSource(this.#database, turn))
        )
          throw new Refused({ ok: false, reason: "source_unavailable" });
        const made = work(this.#now().toISOString());
        if (author.revisesInstructions || this.#isOwner(author))
          this.#database
            .query(`INSERT INTO objective_owner_revisions VALUES (?,?)
            ON CONFLICT(objective_id) DO UPDATE SET revision=excluded.revision`)
            .run(made.objective.id, made.objective.revision);
        return { ok: true as const, ...made, objective: shownTo(author, made.objective) };
      });
    } catch (error) {
      if (error instanceof Refused) return error.refusal;
      const isZod = error instanceof z.ZodError;
      if (!isZod && !(error instanceof InvalidObjectiveChange)) throw error;
      const isHidden = author.by !== "user" && id && this.read(id)?.isUnconfirmed;
      const message = isHidden
        ? "It does not fit something that is not shown until the owner has confirmed the objective"
        : isZod
          ? [...new Set(error.issues.map((issue) => issue.message))].join(". ")
          : error.message;
      return { ok: false, reason: "invalid", message };
    }
  }

  #current(
    author: ObjectiveAuthor,
    id: string,
    expectedRevision: number,
    { evenEnded = false, ownerStop = false } = {},
  ): Objective {
    const objective = this.read(id);
    if (!objective) throw new Refused({ ok: false, reason: "not_found" });
    const current = shownTo(author, objective);
    if (objective.revision !== expectedRevision && !(ownerStop && this.#isOwner(author)))
      throw new Refused({ ok: false, reason: "conflict", current });
    if (!evenEnded && !isObjectiveOpen(objective))
      throw new Refused({ ok: false, reason: "ended", current });
    return objective;
  }

  /** Whether the owner asks for this, in the app or in the turn that is answered. */
  #ownerTurn({ turn, phoneCall }: ObjectiveAuthor): boolean {
    if (!turn) return false;
    return phoneCall
      ? phonePurchaseSource(this.#database, turn, phoneCall)
      : ownerWords(this.#database, turn) !== undefined;
  }

  #isOwner(author: ObjectiveAuthor): boolean {
    return author.by === "user" || this.#ownerTurn(author);
  }

  #needsOwner(
    author: ObjectiveAuthor,
    message = "It waits for the owner to say whether it should go on",
  ): void {
    if (!this.#isOwner(author)) throw new Refused({ ok: false, reason: "needs_owner", message });
  }

  #apply(current: Objective, changes: Changes, author: ObjectiveAuthor, now: string): Objective {
    const { title, goal, until, every, next, limits, steps, evidence, latest } = changes;
    if (limits?.length) this.#needsOwner(author, "Only the owner sets or lifts a limit");
    // A question or a reason to wait can join an interval, which goes on.
    const movesWake = next && (next.kind === "wake" || next.at);
    if (every !== undefined || (movesWake && current.every))
      this.#needsOwner(author, "Only the owner sets how often it is checked");
    const isPlanned = title !== undefined || goal !== undefined || until !== undefined;
    const isWholePlan =
      title !== undefined && goal !== undefined && (until !== undefined || !current.until);
    if (isPlanned)
      this.#needsOwner(
        author,
        "Only the owner changes the title, the goal and the end date. Propose it as a question that waits for them",
      );

    const { until: oldUntil, every: oldEvery, ...rest } = current;
    const firstCheck = (next?.kind === "wake" && next.at) || now;
    const interval =
      every === null ? undefined : every ? intervalOf(every, firstCheck, now) : oldEvery;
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
      ...(isPlanned && { plan: (isWholePlan ? addedTo : mixedWith)(current.plan, stamp()) }),
      ...(interval && { every: interval }),
      limits: applyLimitOps(current.limits, limits ?? [], stamp),
      evidence: known,
      steps: applyStepOps(current.steps, steps ?? [], stamp),
      ...(latest && { latest: addedTo(current.latest, learned(latest, stamp)) }),
      updatedAt: now,
      updatedBy: author.by,
    };
    if ((goal !== undefined && goal !== current.goal) || (next && isHeld(current))) {
      delete changed.failedChecks;
      delete changed.failureReported;
      delete changed.unfinished;
    }
    if (next) return this.#wakes(this.#goOn(changed, next, author, now), now);
    if (isHeld(changed) || (!every && until === undefined)) return changed;
    if (every) changed.nextWakeAt = nextCheck(interval!, now);
    const due = dueBy(changed, now);
    // The wake that it had may be the one that it runs for now, and then it still counts.
    return due.nextWakeAt === current.nextWakeAt ? due : this.#wakes(due, now);
  }

  /** For a wake that was just decided on. A time that a run was started for never starts another. */
  #wakes(objective: Objective, now: string): Objective {
    const alarm = alarms.get(this.#database);
    const isSpent = (at: string | undefined) => !!at && !!alarm?.isSpent(objective.id, at);
    let { nextWakeAt } = objective;
    const revisit = objective.revisitAt;
    if (revisit && revisit > now && (!nextWakeAt || revisit < nextWakeAt)) nextWakeAt = revisit;
    while (nextWakeAt && isSpent(nextWakeAt)) nextWakeAt = afterSpent(objective.every, nextWakeAt);
    const moved = { ...objective, ...(nextWakeAt && { nextWakeAt }) };
    if (revisit && revisit <= now) delete moved.revisitAt;
    const due = dueBy(moved, now);
    return isSpent(due.nextWakeAt) ? moved : due;
  }

  #goOn(current: Objective, next: Next, author: ObjectiveAuthor, now: string): Objective {
    const {
      waitingFor,
      isPaused: _,
      pausedAt: _pause,
      isUnconfirmed: __,
      nextWakeAt: ___,
      revisitAt: ____,
      ...rest
    } = current;
    if (next.at && next.at <= now)
      throw new InvalidObjectiveChange("The next wake is in the past. Leave the time out for now");
    if (isHeld(current)) {
      this.#needsOwner(author);
      rest.origin ??= author.turn ?? null;
    }
    const wakeAt = next.at ?? (rest.every && nextCheck(rest.every, now));
    const wake = wakeAt && { nextWakeAt: wakeAt };
    if (next.kind === "wake") {
      // The app only says to go on, which does not answer a question.
      if (needsOwnerWords(current) && author.by === "user" && !author.turn) {
        if (!isHeld(current))
          throw new Refused({
            ok: false,
            reason: "needs_owner",
            message: "It waits for an answer, which belongs in the chat",
          });
        return { ...rest, ...wake, state: "waiting", waitingFor };
      }
      return { ...rest, state: "active", nextWakeAt: next.at ?? now };
    }
    return {
      ...rest,
      state: "waiting",
      waitingFor: {
        ...addedTo(waitingFor, learned(next, stamper(author, now, current.evidence))),
        kind: next.for,
      },
      ...wake,
    };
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

/** For the daemon's own words, which draw on nothing. */
const DAEMON: ObjectiveAuthor = { by: "overseer" };

/** What a run hands back, in the words of whoever made it. */
export type CheckRecord = {
  receipt?: string;
  toOwner?: string;
  runId: string;
  /** The wake that it was for. */
  dueAt: string;
  claimedAt: string;
  /** The time of the look. It can be saved much later. */
  at: string;
  outcome: ObjectiveCheck["outcome"];
  /** What it saw, or why it failed. */
  text: string;
  evidence?: string[];
  author: ObjectiveAuthor;
  questionEventId?: string;
  paymentAttempt?: string;
  revisitAt?: string;
  reported?: boolean;
  reportedBookings?: BookingReports;
  unfinished?: Objective["unfinished"];
  /** It was cut off rather than tried, so the first time it is made up for at once. */
  isInterrupted?: boolean;
  /** How this run decided that it goes on, each time, as others than the owner read it. */
  chosen?: readonly Going[];
  /** It ended the objective itself. */
  hasEndedIt?: boolean;
  /** Something it had read was forgotten before it was saved. */
  isRemoved?: boolean;
};

/** When it goes on and what it waits for. Either can be left out. */
export type Going = Pick<Objective, "nextWakeAt" | "waitingFor">;
export const goingOf = ({ nextWakeAt, waitingFor }: Objective): Going => ({
  nextWakeAt,
  waitingFor,
});

const DISCARDED = "The objective ended before this check did, so the check was discarded";

/** Whether the wake that a run was claimed for still stands. Any later decision has another time. */
export const isDue = (objective: Objective, dueAt: string): boolean =>
  isObjectiveOpen(objective) && !isHeld(objective) && objective.nextWakeAt === dueAt;

const FIRST_RETRY_MS = 15 * 60_000;
const LAST_RETRY_MS = 24 * 60 * 60_000;

/**
 * Whether the look on its end date has taken place. After that the work has no point, so neither an
 * interval nor what this run chose goes on. What someone else decided meanwhile stands.
 */
const isLastCheck = (
  objective: Objective,
  { dueAt, claimedAt, outcome, chosen = [] }: CheckRecord,
): boolean =>
  (outcome === "completed" || (chosen.length > 0 && objective.waitingFor?.kind === "owner")) &&
  isObjectiveOpen(objective) &&
  !isHeld(objective) &&
  !!objective.until &&
  objective.until <= claimedAt &&
  (objective.nextWakeAt === dueAt ||
    chosen.some((going) => Bun.deepEquals(going, goingOf(seenByOthers(objective)))));

function afterLastCheck(objective: Objective, now: string): Objective {
  const { nextWakeAt: _, ...checked } = objective;
  if (needsOwnerWords(checked)) return checked;
  const waitingFor = askToGoOn("Its date has passed, and the last check did not end it", now);
  return { ...checked, state: "waiting", waitingFor };
}

function afterCheck(
  objective: Objective,
  { claimedAt, outcome, isInterrupted }: CheckRecord,
  now: string,
): Objective {
  const { nextWakeAt: _, ...checked } = objective;
  const { every, failedChecks = 0 } = checked;
  const inMs = (delay: number) => new Date(Date.parse(now) + delay).toISOString();
  const nextWakeAt =
    isInterrupted && failedChecks === 1
      ? inMs(0)
      : every
        ? // One that came due during this run is made up for by the next, together with any after it.
          nextCheck(every, claimedAt)
        : outcome === "failed"
          ? inMs(Math.min(FIRST_RETRY_MS * 2 ** (failedChecks - 1), LAST_RETRY_MS))
          : undefined;
  if (nextWakeAt) return { ...checked, nextWakeAt };
  if (checked.state === "waiting") return checked;
  const waitingFor = askToGoOn("The last check ended without saying what happens next", now);
  return { ...checked, state: "waiting", waitingFor };
}

function intervalOf(every: ObjectiveEvery, firstCheck: string, now: string): ObjectiveInterval {
  if ("minutes" in every) return { ...every, from: firstCheck };
  try {
    upcomingSlots(every.cron, every.timezone, Date.parse(now), 1);
  } catch (error) {
    throw new InvalidObjectiveChange((error as Error).message);
  }
  return every;
}

/** The first look strictly after an instant. Undefined for dates that never come again. */
function nextCheck(every: ObjectiveInterval, after: string): string | undefined {
  const at = Date.parse(after);
  if ("cron" in every) {
    try {
      return upcomingSlots(every.cron, every.timezone, at, 1)[0];
    } catch {
      return undefined;
    }
  }
  const from = Date.parse(every.from);
  const step = every.minutes * 60_000;
  return new Date(from + Math.max(Math.floor((at - from) / step) + 1, 0) * step).toISOString();
}

/** The next look instead of one that has begun, or for any other time the first moment after it. */
function afterSpent(every: ObjectiveInterval | undefined, at: string): string {
  const moved = (ms: number) => new Date(Date.parse(at) + ms).toISOString();
  const next = every && nextCheck(every, moved(-1)) === at && nextCheck(every, at);
  return next || moved(1);
}

/** What wakes the objectives. Without one, nothing does. */
export type ObjectiveAlarm = {
  /** Whether a run was started for a wake at this time. */
  isSpent(id: string, at: string): boolean;
  /** Takes over the next wake. Belongs to the transaction that changes the objective. */
  follow(objective: Objective): void;
  /**
   * Called after the transaction that changed an objective, or that took something out of it. The
   * transaction can have failed, so this reads what is there now.
   */
  changed(id: string, isForgotten: boolean): void;
};
const alarms = new WeakMap<Database, ObjectiveAlarm>();

export function setObjectiveAlarm(database: Database, alarm: ObjectiveAlarm): () => void {
  alarms.set(database, alarm);
  return () => void alarms.delete(database);
}

/** A transaction never spans a turn of the event loop, so it is over by then. */
const announce = (database: Database, id: string, isForgotten = false): void =>
  queueMicrotask(() => {
    checkWithdrawals(database, id);
    alarms.get(database)?.changed(id, isForgotten);
  });

function ended(
  current: Objective,
  state: "done" | "stopped",
  { by }: ObjectiveAuthor,
  now: string,
): Objective {
  const { nextWakeAt: _, waitingFor: __, isPaused: ___, pausedAt: _pause, ...rest } = current;
  return { ...rest, state, endedAt: now, updatedAt: now, updatedBy: by };
}

/** Looks once more on the date after which the work has no point, so that nothing stays open past it. */
function dueBy(objective: Objective, now: string): Objective {
  const { nextWakeAt } = objective;
  const expires = objective.limits.find((item) => item.grant)?.grant?.expires;
  const until =
    expires && expires > now && (!objective.until || expires < objective.until)
      ? expires
      : objective.until;
  return until && until > now && (!nextWakeAt || nextWakeAt > until)
    ? { ...objective, nextWakeAt: until }
    : objective;
}

/** Adds the turns behind it to its list. What stands for the list is not in it. */
function linkTurns(database: Database, objective: Objective): void {
  const list = everythingBehind(objective.id);
  const link = database.query("INSERT OR IGNORE INTO objective_turns VALUES (?, ?, ?)");
  for (const { sessionId, id } of objectiveTurns(objective))
    if (sessionId !== list.sessionId || id !== list.id) link.run(sessionId, id, objective.id);
}

/** Writes the next revision with its pointer. Belongs in a transaction. */
function saveObjective(database: Database, changed: Objective): Objective {
  const objective = objectiveSchema.parse({
    ...withBoundedTurns(withdrawPermissions(changed)),
    revision: changed.revision + 1,
  });
  const { id, state, nextWakeAt, updatedAt } = objective;
  if (
    state === "stopped" &&
    !objective.mergedInto &&
    readObjective(database, id)?.state !== "stopped"
  )
    stopGoalCoding(database, id);
  database
    .query(`
      INSERT INTO objectives (objective_id, state, next_wake_at, updated_at, body)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET state = excluded.state, next_wake_at = excluded.next_wake_at,
        updated_at = excluded.updated_at, body = excluded.body
    `)
    .run(id, state, nextWakeAt ?? null, updatedAt, JSON.stringify(objective));

  if (objective.mergedInto && tableExists(database, "coding_job_starts"))
    database.run("UPDATE coding_job_starts SET goal_id=? WHERE goal_id=?", [
      objective.mergedInto,
      id,
    ]);

  // With those that a text no longer names itself.
  linkTurns(database, changed);
  writePointer(database, objective);
  alarms.get(database)?.follow(objective);
  announce(database, id);
  // One that was merged into it stands as it does.
  for (const { one } of database
    .query<{ one: string }, [string]>(
      "SELECT ?1 AS one UNION SELECT objective_id FROM objectives WHERE body ->> '$.mergedInto' = ?1",
    )
    .all(id))
    recordChanged(database, { kind: "objective", id: one });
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
      isObjectiveOpen(objective) && failedText(objective),
      latest ?? objective.goal,
      waitingFor && `Waiting: ${waitingFor.text}`,
    ]
      .filter(Boolean)
      .join("\n"),
    openLoops: objective.steps
      .filter(({ status, text }) => status !== "done" && text !== PART_NOT_SHOWN)
      .slice(0, CONTEXT_POINTER_MAX_OPEN_LOOPS)
      .map(({ text }) => clipAtWordBoundary(text, CONTEXT_POINTER_MAX_OPEN_LOOP_CHARS)),
  };
}

/** What opening it shows is read then, by the same rule. */
function writePointer(database: Database, objective: Objective): void {
  const { id, state, updatedAt, isUnconfirmed } = objective;
  const shown = seenByOthers(objective);
  const { title, summary, openLoops } = shortForm(shown);
  const sources = objectiveSources(shown);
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
 * they read. If only one turn changed, it is named: one that can still be read, such as a request that
 * showed a file, takes nothing back. Belongs in the transaction that takes the source back.
 */
export function forgetInObjectives(database: Database, sessionId: string, turnId?: string): void {
  if (!tableExists(database, "objectives")) return;
  if (turnId && availableSource(database, { sessionId, id: turnId })) return;
  // It can be the session of an objective that is about to be deleted.
  announce(database, sessionId, true);
  const gone = database
    .query<TurnRow, [string]>(`
      SELECT session_id AS sessionId, turn_id AS id, objective_id AS objectiveId
      FROM objective_turns WHERE session_id = ?
    `)
    .all(sessionId)
    .filter((turn) => !availableSource(database, turn));
  const why = turnId ? "kept-out" : "cleared";
  const contextLost = new Set<string>();
  // A context link never implicates the '*' behind the agreement itself.
  const context = database
    .query<TurnRow, [string]>(`
    SELECT session_id AS sessionId, turn_id AS id, objective_id AS objectiveId
    FROM objective_context_turns WHERE session_id=?
  `)
    .all(sessionId);
  const unlink = database.query(
    "DELETE FROM objective_context_turns WHERE session_id=? AND turn_id=?",
  );
  for (const turn of context) {
    if (availableSource(database, turn)) continue;
    unlink.run(sessionId, turn.id);
    contextLost.add(turn.objectiveId);
  }
  // Keep the two kinds of loss distinct across the whole graph. Seeing an
  // open goal in chat can put its '*' behind another goal's plan.
  const contextTurns = Array.from(contextLost, (objectiveId) => ({
    objectiveId,
    ...dialogueBehind(objectiveId),
  }));
  const basis = lostWith(database, gone, false);
  const dialogue = lostWith(database, contextTurns, true);
  for (const id of new Set([...basis.keys(), ...dialogue.keys()]))
    forget(database, id, basis.get(id) ?? [], dialogue.get(id) ?? [], why);
}

type TurnRow = TurnRef & { objectiveId: string };

/** What each objective loses with these turns, also through another one that it learned from. */
function lostWith(
  database: Database,
  gone: readonly TurnRow[],
  contextOnly: boolean,
): Map<string, TurnRef[]> {
  const lost = new Map<string, TurnRef[]>();
  const learnedFrom = database.query<TurnRow, [string]>(`
    SELECT session_id AS sessionId, turn_id AS id, objective_id AS objectiveId
    FROM objective_turns WHERE session_id = ?1 AND objective_id <> ?1
  `);
  const open = [...gone];
  for (const { objectiveId, sessionId, id } of open) {
    const known = lost.get(objectiveId);
    if (known) known.push({ sessionId, id });
    else {
      const turns = contextOnly ? [] : [everythingBehind(objectiveId)];
      turns.push({ sessionId, id });
      lost.set(objectiveId, turns);
      // Nothing says which part of it the others have. What it worked out in its own leg says itself
      // what it rests on.
      open.push(...learnedFrom.all(objectiveId));
    }
  }
  return lost;
}

function forget(
  database: Database,
  id: string,
  turns: readonly TurnRef[],
  context: readonly TurnRef[],
  why: Withdrawal,
): void {
  const now = new Date().toISOString();
  const gone = new Set(turns.map(turnKey));
  const objective = readObjective(database, id)!;
  const canStillBeRead = (turn: TurnRef) => availableSource(database, turn);
  const kept = withoutTurns(objective, (turn) => gone.has(turnKey(turn)), now, canStillBeRead);
  const hidden = new Set(context.map(turnKey));
  let cleaned = withoutTurns(kept, (turn) => hidden.has(turnKey(turn)), now, canStillBeRead, true);
  // A checkout offer can repeat the owner's words. Keep the attempt to prevent a second click.
  if (context.length || (cleaned.isUnconfirmed && !objective.isUnconfirmed))
    cleaned = forgetPageOffers(database, cleaned);
  if (context.length && !cleaned.isUnconfirmed) {
    // Match a quoted reply or an uncertain send without retaining the original words.
    const remember = database.query(
      "INSERT OR IGNORE INTO objective_redacted_messages VALUES (?,?)",
    );
    for (const { attempt, body } of database
      .query<{ attempt: string; body: string }, [string]>(
        "SELECT attempt,body FROM objective_messages WHERE objective_id=? AND body<>''",
      )
      .all(id))
      remember.run(attempt, fingerprint(body));
    database
      .query("UPDATE objective_messages SET body='',recipient='' WHERE objective_id=?")
      .run(id);
  }
  if (cleaned.isUnconfirmed && !objective.isUnconfirmed) {
    database
      .query(
        "DELETE FROM objective_redacted_messages WHERE attempt IN (SELECT attempt FROM objective_messages WHERE objective_id=?)",
      )
      .run(id);
    // Outgoing words may contain any part of the withdrawn plan. Keep the claim for deduplication.
    database
      .query(
        "UPDATE objective_messages SET body='',recipient='',after_id=NULL WHERE objective_id=?",
      )
      .run(id);
  }
  if (cleaned !== objective)
    saveObjective(database, { ...cleaned, updatedAt: now, updatedBy: "overseer" });
  const unlink = database.query(
    "DELETE FROM objective_turns WHERE session_id = ? AND turn_id = ? AND objective_id = ?",
  );
  for (const turn of turns) if (!canStillBeRead(turn)) unlink.run(turn.sessionId, turn.id, id);

  // Whoever read it can have a text that it no longer has.
  const pointer = new ContextPointerStore(database, { ensureSchema: false }).getByRef(
    id,
    "objective",
    id,
  );
  if (pointer) withdrawPointer(database, pointer.pointerId, { why });
  announce(database, id, true);
}
