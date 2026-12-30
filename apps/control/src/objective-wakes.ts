import { goalCodingJobs } from "./coding-starts.ts";
import type { Database } from "bun:sqlite";
import { receiptFor } from "./goal-receipts.ts";
import { goalTexts, type GoalTexts } from "./goal-texts.ts";
import { callNotice, callReceipt } from "./phone-errand-goal.ts";
import { deletedBookingReport } from "./objective-bookings.ts";
import {
  isObjectiveOpen,
  joinSources,
  type Objective,
  type ObjectiveOrigin,
  type ObjectiveResult,
  type Sources,
  type TurnRef,
  type VoiceLocale,
} from "@overseer/protocol";
import { z } from "zod";
import {
  chooseObjectiveTools,
  type ObjectiveToolOffer,
  type ObjectiveTools,
} from "./objective-authority.ts";
import {
  authorTurns,
  dialogueBehind,
  everythingBehind,
  isHeld,
  objectiveSources,
  objectiveTurns,
  seenByOthers,
  type ObjectiveAuthor,
} from "./objective-changes.ts";
import {
  goingOf,
  isDue,
  setObjectiveAlarm,
  type CheckRecord,
  type Going,
  type ObjectiveStore,
  type ObjectiveDecision,
} from "./objective-store.ts";
import {
  OBJECTIVE_EXECUTOR,
  type RoutineClaim,
  type RoutineExecutor,
  type RoutineOutcome,
} from "./routine-runs.ts";
import { writtenTime } from "./owner-clock.ts";
import { dialogueThrough } from "./said-elsewhere.ts";
import { ownerLost, type RoutineOwner } from "./routine-transcripts.ts";

/**
 * What the runner drew on until now, besides the objective, which is always counted. The host tells
 * it, never the model. `read` has only turns whose words the run was given, which can be taken back.
 * Its own check is none of them.
 */
export type RunSources = { sources: Sources; read?: readonly TurnRef[] };
type Bound<K extends "update" | "correct" | "end"> = (
  input: Parameters<ObjectiveStore[K]>[1],
  drawnOn: RunSources,
) => ReturnType<ObjectiveStore[K]>;

/** Everything that a run needs, up to the point where a model starts to think. */
export type PreparedObjectiveRun = {
  codingJobs?: ReturnType<typeof goalCodingJobs> | undefined;
  receipt?: NonNullable<ReturnType<ObjectiveStore["nextReceipt"]>>;
  /** Check only the outcome of an earlier click. Even a closed goal can owe the owner a receipt. */
  orderOnly?: boolean;
  runId: string;
  /** The time it was to look. Any others that passed since then are part of this one. */
  dueAt: string;
  /**
   * With the limits, the steps as they were last recorded and the last look. Of a text that is kept
   * out of memory it says only that there is one.
   */
  objective: Objective;
  origin: ObjectiveOrigin | null;
  /** What the owner reads in the conversation that a message of this run goes to. */
  ownerLanguage: VoiceLocale;
  lastReply?: string;
  agreementSources?: Sources;
  agreementDialogue?: NonNullable<ReturnType<typeof dialogueThrough>>[number]["line"][];
  agreementChange?: ReturnType<ObjectiveStore["agreementChange"]>;
  claimedAt: string;
  refusal: (proposal: ObjectiveDecision, drawnOn: RunSources) => string | undefined;
  /** A purchase message must reach the owner's conversation or inbox before the tool acknowledges it. */
  postPurchase?: (result: ObjectiveRunResult) => string | undefined;
  /** Only tools admitted for this objective, with any live purchase permission. */
  tools: ObjectiveTools;
  /**
   * This objective as it is now, or another one. What another one says may only reach the run through
   * here, so that all that is behind it also stands behind what the run writes.
   */
  read: (id?: string) => Objective | undefined;
  /** New evidence since the run last looked, while the owner's instructions still hold. */
  newFacts?: (revision: number) => Objective | undefined;
  /**
   * All of this objective, for a run that cannot do without what is kept out. From then on
   * everything that it writes is kept out too.
   */
  openKeptOut: () => Objective | undefined;
  update: Bound<"update">;
  correct: Bound<"correct">;
  end: Bound<"end">;
  /** The owner paused, ended or deleted it, something it rests on was removed, or the daemon stops. */
  signal: AbortSignal;
};

export type ObjectiveDelivery = (input: {
  objective: Objective;
  check: CheckRecord;
  message?: string;
  failureSummary?: string;
  eventId: string;
}) => () => void;

export type ObjectiveRunResult = RunSources & { decision?: ObjectiveDecision } & (
    | { outcome: "completed"; saw: string; evidence?: string[] }
    /** It could not look. That is never an answer to what it looked for. */
    | { outcome: "failed"; reason: string }
  );

/** Thinks about one objective, once. */
export type ObjectiveRunner = {
  offers: (
    objective: Objective,
    signal: AbortSignal,
    origin: ObjectiveOrigin | null,
    onSeen?: (current: Objective) => void,
  ) => readonly ObjectiveToolOffer[];
  /** Writes the post and inbox entry in the check transaction. Publish only after commit. */
  deliver?: ObjectiveDelivery;
  postsInChat?: () => boolean;
  routeReplies?: (signal: AbortSignal, onError?: (error: unknown) => void) => void | Promise<void>;
  explainStop?: (
    objective: Objective,
    origin: ObjectiveOrigin | null,
    receipt: string,
    ownerLanguage: VoiceLocale,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  passReply?: (objective: Objective, receipt: NonNullable<PreparedObjectiveRun["receipt"]>) => void;
  forget?: (id: string) => void;
  run: (prepared: PreparedObjectiveRun) => Promise<ObjectiveRunResult>;
};

type OpenRun = {
  claim: RoutineClaim;
  orderOnly: boolean;
  abort: AbortController;
  /** The objective and any other that it read, in each version that it was given. */
  seen: Objective[];
  dialogue?: ReturnType<typeof dialogueThrough>;
  reply?: ReturnType<ObjectiveStore["lastReply"]>;
  /** How it decided that the objective goes on, each time. */
  chosen: Going[];
  /** It ended the objective itself, and may still have to say so. */
  hasEndedIt?: true;
  isInterrupted?: true;
};
type RunTimes = Pick<CheckRecord, "runId" | "dueAt" | "claimedAt">;

function receiptPost(
  deliver: ObjectiveDelivery,
  objective: Objective,
  runId: string,
  { at, text, sources }: { at: string; text: string; sources: Sources },
  message = text,
) {
  return deliver({
    objective: objective.isUnconfirmed ? seenByOthers(objective) : objective,
    check: {
      runId,
      at,
      claimedAt: at,
      dueAt: at,
      text,
      outcome: "completed",
      author: { by: "overseer", sources },
    },
    message,
    eventId: `own-post:objective:${objective.id}:${runId}`,
  });
}

const amountOf = ({ currency, total }: { currency: string; total: number }) =>
  `${currency} ${total}`;

function paymentNotice(
  payment: ReturnType<ObjectiveStore["purchases"]["updates"]>[number],
  pending: boolean,
  text: GoalTexts["payment"],
  isAlerted = false,
) {
  const amount = amountOf(payment);
  if (!pending && payment.state === "bought") return text.withBooking(amount);
  if (!pending && payment.state === "failed") return text.bookedUncharged(amount);
  switch (payment.state) {
    case "checking":
      return text.checking(amount, { isBooked: !pending, isAlerted });
    case "bought":
      return `${text.confirmed(amount)} ${text.unverifiedBooking}`;
    case "failed":
      return `${text.uncharged(amount)} ${text.unverifiedBooking}`;
  }
}

/** What a run writes can repeat anything that it was given, so all of that stands behind it. */
function authorOf(
  { claim, seen, reply, dialogue = [] }: OpenRun,
  { sources, read = [] }: RunSources,
): ObjectiveAuthor {
  const own = objectiveIdOf(claim);
  return {
    by: "kate",
    sources: joinSources([
      sources,
      reply?.sources ?? [],
      ...dialogue.map((row) => row.sources),
      ...seen.map(objectiveSources),
    ]),
    read: [
      ...(reply ? [reply.turn] : []),
      ...(dialogue.length ? [dialogueBehind(own)] : []),
      // Each check would add one that nobody can take back.
      ...read.filter(({ sessionId, id }) => sessionId !== own || id !== claim.runId),
      ...seen.flatMap((objective) =>
        objective.id === own ? objectiveTurns(objective) : everythingBehind(objective.id),
      ),
    ],
  };
}

/** The daemon's own words in one stay. They draw on nothing. */
const withoutWords = (record: CheckRecord): CheckRecord =>
  record.author.by === "overseer"
    ? record
    : { ...record, text: "", evidence: [], author: { by: "overseer" }, isRemoved: true };

/** The objective says why. This record outlives what it was about, so it has no words of it. */
const FAILED: RoutineOutcome = { status: "failed", error: "The check failed or was cut off" };

const objectiveIdOf = ({ action }: RoutineClaim) =>
  z.strictObject({ objectiveId: z.string() }).parse(action).objectiveId;
const wakeId = (objectiveId: string) => `${OBJECTIVE_EXECUTOR}:${objectiveId}`;

/** Removes the wake of an objective with its runs. Belongs in the transaction that deletes it. */
export function purgeObjectiveWake(database: Database, objectiveId: string): void {
  const id = wakeId(objectiveId);
  for (const table of ["routine_executions", "routine_runs", "routines"])
    database.query(`DELETE FROM ${table} WHERE routine_id = ?`).run(id);
}

/**
 * Wakes objectives through the durable runs of ADR 0004: one run for each cause, also across
 * restarts, and one at a time for an objective. Each has a one-time routine that follows its next
 * wake in the same transaction. A start writes it again, since nothing did so without a runner.
 */
export class ObjectiveWakes {
  readonly executor: RoutineExecutor = {
    start: async (claim, { admitted }) => ({
      ref: claim.runId,
      settled: this.#run(claim, admitted),
    }),
    reconcile: async (claim, _ref, owner) => this.#reconcile(claim, owner),
  };
  readonly #database: Database;
  readonly #store: ObjectiveStore;
  readonly #runner: ObjectiveRunner;
  readonly #owner: RoutineOwner;
  readonly #now: () => number;
  readonly #onArmed: () => void;
  readonly #ownerLanguage: (sessionId?: string) => VoiceLocale;
  readonly #ownerTimeZone?: () => string | undefined;
  readonly #onError?: (error: unknown) => void;
  readonly #open = new Map<string, OpenRun>();
  readonly #routing = new AbortController();
  readonly #explaining = new Map<string, AbortController>();
  /** What became of runs, by their ID, while it could not be written. */
  readonly #unsaved = new Map<string, { id: string; record: CheckRecord }>();
  /** Objectives whose wake was not written since the start. */
  readonly #behind = new Set<string>();
  #unsubscribe: (() => void) | undefined;
  #isStopped = false;

  constructor(
    database: Database,
    store: ObjectiveStore,
    runner: ObjectiveRunner,
    options: {
      owner: RoutineOwner;
      /** The clock has to look at its next due time again. */
      onArmed: () => void;
      now?: () => number;
      /**
       * What Overseer writes to the owner itself is in the language of the conversation that it goes
       * to, by their clock.
       */
      ownerLanguage?: (sessionId?: string) => VoiceLocale;
      ownerTimeZone?: () => string | undefined;
      onError?: (error: unknown) => void;
    },
  ) {
    this.#database = database;
    this.#store = store;
    this.#runner = runner;
    this.#owner = options.owner;
    this.#now = options.now ?? Date.now;
    this.#onArmed = options.onArmed;
    this.#ownerLanguage = options.ownerLanguage ?? (() => "en");
    this.#ownerTimeZone = options.ownerTimeZone;
    this.#onError = options.onError;
  }

  /** How the owner reads a notice of this goal. A deleted conversation no longer says where it goes. */
  #ownWords({ isUnconfirmed, origin }: Objective) {
    const locale = this.#ownerLanguage(isUnconfirmed ? undefined : origin?.sessionId);
    return {
      locale,
      words: goalTexts(locale),
      written: (at: string) => writtenTime(at, this.#ownerTimeZone?.(), locale),
    };
  }

  isChecking(id: string) {
    return this.#open.has(id);
  }

  /** Only work in progress, with the same omissions as any other reader of the objective. */
  checkingNow() {
    return [...this.#open.keys()].flatMap((id) => {
      const current = this.#store.readable(id);
      if (!current) return [];
      const shown = seenByOthers(current);
      return [{ title: shown.title, goal: shown.goal, sources: objectiveSources(shown) }];
    });
  }

  /** Call before the clock starts. */
  start(): void {
    if (!this.#store.isAvailable) return;
    this.#unsubscribe = setObjectiveAlarm(this.#database, {
      isSpent: (id, at) => this.#runFor(id, at) !== null,
      follow: (objective) => this.#follow(objective),
      changed: (id, isForgotten) => this.#attempt(() => this.#changed(id, isForgotten)),
    });
    for (const { id } of this.#store.list({ isOpen: true })) this.#behind.add(id);
    for (const { id } of this.#store.pendingReceipts()) this.#behind.add(id);
    for (const { id } of this.#store.bookings.unreportedGoals()) this.#behind.add(id);
    for (const { id } of this.#store.purchases.followUps()) this.#behind.add(id);
    this.catchUp();
  }

  /**
   * Writes the wakes that the start could not write, which stops neither the others nor the daemon.
   * Call it now and then. Nothing else would look at them before the next start.
   */
  catchUp(): void {
    if (this.#isStopped) return;
    void this.#runner.routeReplies?.(this.#routing.signal, this.#onError);
    if (this.#behind.size === 0) return;
    for (const id of this.#behind)
      this.#attempt(() => {
        const objective = this.#store.readable(id);
        if (objective) {
          this.#reportLateReceipts(id);
          this.#saveOrderReport(objective)?.();
          this.#settleQuestion(id);
          const current = this.#store.readable(id);
          if (current && !this.#makeUpFor(current)) this.#follow(current);
        }
        this.#behind.delete(id);
      });
    this.#onArmed();
  }

  /** Call while the ledger is still open. What is cut off here is made up for by the next start. */
  stop(): void {
    this.#isStopped = true;
    this.#routing.abort();
    for (const controller of this.#explaining.values()) controller.abort();
    for (const id of this.#open.keys())
      this.#attempt(() => this.#interrupt(id, "Overseer stopped during this check"));
    for (const runId of this.#unsaved.keys()) this.#attempt(() => this.#saveAgain(runId));
    this.#unsubscribe?.();
  }

  #attempt(work: () => void): void {
    try {
      work();
    } catch (error) {
      this.#onError?.(error);
    }
  }

  #changed(id: string, isForgotten: boolean): void {
    if (isForgotten) {
      this.#runner.forget?.(id);
      this.#forget(id);
      const current = this.#store.readable(id);
      if (current?.isUnconfirmed) {
        this.#behind.add(id);
        this.catchUp();
      }
    }
    const run = this.#open.get(id);
    if (run && !run.isInterrupted && !run.hasEndedIt) {
      const objective = this.#store.readable(id);
      // A receipt check may have started on an already stopped goal. Recording what it
      // observed must not interrupt its own report, or give it any other authority.
      const reporting = run.orderOnly && this.#store.ownerRevision(id) <= run.seen[0]!.revision;
      if (!objective || (!reporting && (objective.isPaused || !isObjectiveOpen(objective)))) {
        run.abort.abort();
        if (objective && !isForgotten) this.#saveOrderReport(objective)?.();
      }
    }
    this.#onArmed();
    try {
      this.#reportLateReceipts(id);
    } catch (error) {
      this.#behind.add(id);
      throw error;
    }
  }

  /** Nothing that a run had read of this objective may come back through what it still writes. */
  #forget(id: string): void {
    // Saving looks up again every turn behind a result. What another objective lost shows in none.
    const isObjective = this.#store.read(id) !== undefined;
    for (const [runId, { id: written, record }] of this.#unsaved)
      if (
        isObjective &&
        written !== id &&
        authorTurns(record.author).some(({ sessionId }) => sessionId === id)
      )
        this.#unsaved.set(runId, { id: written, record: withoutWords(record) });
    for (const [reading, { seen }] of this.#open)
      if (seen.some((objective) => objective.id === id))
        this.#attempt(() => this.#interrupt(reading, "Something it rests on was removed"));
  }

  /** An answer from then on no longer counts. */
  #interrupt(id: string, text: string): void {
    const run = this.#open.get(id)!;
    run.isInterrupted = true;
    run.abort.abort();
    this.#recordInterruption(id, run.claim, text);
  }

  #recordInterruption(id: string, { runId, dueAt, claimedAt }: RunTimes, text: string): void {
    this.#record(id, {
      runId,
      dueAt,
      claimedAt,
      at: this.#isoNow(),
      outcome: "failed",
      text,
      author: { by: "overseer" },
      isInterrupted: true,
    });
  }

  #isoNow(): string {
    return new Date(this.#now()).toISOString();
  }

  /** Without this the wake would never come again. If it fails, the run stays open for another try. */
  #record(id: string, record: CheckRecord): void {
    this.#unsaved.set(record.runId, { id, record });
    this.#store.recordCheck(id, record);
    this.#unsaved.delete(record.runId);
  }

  #saveAgain(runId: string): void {
    const unsaved = this.#unsaved.get(runId);
    if (unsaved) this.#record(unsaved.id, unsaved.record);
  }

  /** Lets the one-time routine of an objective follow its next wake. */
  #follow({ id, nextWakeAt, createdAt, isUnconfirmed }: Objective): void {
    const orderAt = !isUnconfirmed && this.#store.purchases.nextCheck(id);
    if (orderAt && (!nextWakeAt || orderAt < Date.parse(nextWakeAt))) {
      let at = orderAt;
      while (this.#runFor(id, new Date(at).toISOString())) at++;
      nextWakeAt = new Date(at).toISOString();
    }
    if (!nextWakeAt) {
      this.#database
        .query("UPDATE routines SET next_due_at = NULL WHERE routine_id = ?")
        .run(wakeId(id));
      return;
    }
    // Its title is shown where runs are administered, so it says nothing of the owner's.
    this.#database
      .query(`
        INSERT INTO routines (routine_id, kind, title, timezone, run_at, next_due_at, created_at, action)
        VALUES (?1, 'once', 'Objective', 'UTC', ?2, ?2, ?3, ?4)
        ON CONFLICT (routine_id) DO UPDATE SET run_at = excluded.run_at,
          next_due_at = excluded.next_due_at, paused_at = NULL, paused_by_run = NULL
      `)
      .run(
        wakeId(id),
        Date.parse(nextWakeAt),
        Date.parse(createdAt),
        JSON.stringify({ executor: OBJECTIVE_EXECUTOR, input: { objectiveId: id } }),
      );
  }

  #runFor(id: string, at: string) {
    return this.#database
      .query<{ runId: string; claimedAt: number; state: string }, [string, string]>(`
        SELECT run_id AS runId, claimed_at AS claimedAt, state FROM routine_runs
        WHERE routine_id = ? AND occurrence_key = ?
      `)
      .get(wakeId(id), `once:${Date.parse(at)}`);
  }

  /**
   * A run for this very wake was settled, and nobody recorded what it did, as when another version of
   * the daemon could not start it. The wake would never fire again. Returns whether that was so.
   */
  #makeUpFor({ id, nextWakeAt: dueAt }: Objective): boolean {
    const spent = dueAt && this.#runFor(id, dueAt);
    if (!spent || spent.state !== "completed") return false;
    const claimedAt = new Date(spent.claimedAt).toISOString();
    const { runId } = spent;
    // The record decides on a new time, which is followed.
    this.#recordInterruption(id, { runId, dueAt, claimedAt }, "This check did not take place");
    return true;
  }

  /** A late receipt is news for the owner. It never gives a stopped errand another turn. */
  #reportLateReceipts(id: string, report?: { evidenceId: string; text: string; message?: string }) {
    const { deliver, explainStop } = this.#runner;
    if (!deliver) return;
    const stopped = this.#store.readable(id);
    if (!stopped || (isObjectiveOpen(stopped) && !isHeld(stopped))) return;
    // A bank challenge can expire while the writer is explaining this or an earlier receipt.
    if (explainStop && !stopped.isUnconfirmed) {
      const { bookings, purchases } = this.#store;
      for (const payment of purchases.updates(id)) {
        if (
          payment.state !== "checking" ||
          !(
            bookings.confirmation(stopped, payment.attempt) ||
            bookings.pendingPayment(id, payment.attempt)
          )
        )
          continue;
        const at = this.#isoNow();
        const runId = `${payment.attempt}:checking:${crypto.randomUUID()}`;
        const text = this.#ownWords(stopped).words.payment.bankPrompt(amountOf(payment));
        const notify = this.#database
          .transaction(() => {
            bookings.paymentReported(payment);
            return receiptPost(deliver, stopped, runId, { at, text, sources: [] });
          })
          .immediate();
        notify();
      }
    }
    if (this.#explaining.has(id)) return;
    if (!stopped.isUnconfirmed) {
      // Send both facts together before explaining a reservation on its own.
      if (
        !this.#open.has(id) &&
        this.#store.purchases.updates(id).some((o) => o.state === "bought")
      )
        this.#saveOrderReport(stopped)?.();
      this.#store.bookings.reportOpenRequests(id);
      for (const row of this.#store.bookings.pendingPages(id))
        this.#store.bookings.interrupted(row.attempt);
    }
    this.#store.bookings.remind(id, stopped.isUnconfirmed);
    const warning = stopped.isUnconfirmed ? this.#store.bookings.deletedReceipt(id) : undefined;
    for (let receipt; (receipt = this.#store.nextReceipt(id));) {
      const current = this.#store.readable(id);
      if (!current || (isObjectiveOpen(current) && !isHeld(current))) return;
      const { evidenceId, chatId, explain } = receipt;
      const { locale, words, written } = this.#ownWords(current);
      const deleted = (text: GoalTexts) =>
        current.isUnconfirmed
          ? deletedBookingReport(receipt.receiptId, text.deleted, warning)
          : undefined;
      // The writer reads the receipt in English, whatever language the owner's own notice is in.
      const notice = deleted(goalTexts());
      const original = current.isUnconfirmed
        ? notice
          ? { text: notice, at: this.#isoNow(), sources: [] }
          : undefined
        : current.evidence.find((item) => item.id === evidenceId);
      const payment =
        original && !current.isUnconfirmed && explain
          ? this.#store.purchases
              .updates(id)
              .concat(explainStop ? this.#store.purchases.pending(id) : [])
              .find(
                (order) =>
                  this.#store.bookings.confirmation(current, order.attempt)?.notice ===
                    receipt.receiptId ||
                  this.#store.bookings.pendingPayment(id, order.attempt)?.notice ===
                    receipt.receiptId,
              )
          : undefined;
      const pending = payment && this.#store.bookings.pendingPayment(id, payment.attempt);
      const paid = (text: GoalTexts) =>
        payment && paymentNotice(payment, !!pending, text.payment, !!explainStop);
      const paymentText = paid(goalTexts());
      const fact =
        original && paymentText
          ? { ...original, text: `${original.text}\n${paymentText}` }
          : original;
      // Deletion or payment confirmation can change what may be said while Kate is writing.
      const ready = report?.evidenceId === evidenceId && report.text === fact?.text;
      if (fact && explain && explainStop && !ready) {
        const controller = new AbortController();
        this.#explaining.set(id, controller);
        // Keep the receipt pending until the post commits. An interrupted report resumes at startup.
        void explainStop(
          seenByOthers(current),
          this.#store.origin(current),
          fact.text,
          locale,
          controller.signal,
        )
          .catch(() => undefined)
          .then((message) => {
            this.#explaining.delete(id);
            if (this.#isStopped) return;
            this.#behind.add(id);
            this.#attempt(() =>
              this.#reportLateReceipts(id, { evidenceId, text: fact.text, message }),
            );
          });
        return;
      }
      const publish = this.#database
        .transaction(() => {
          if (chatId) this.#runner.passReply?.(current, receipt);
          this.#store.received(id, evidenceId);
          if (!fact || chatId) return;
          this.#store.bookings.delivered(id, receipt.receiptId, payment);
          const { bookings } = this.#store;
          const own =
            deleted(words) ?? receiptFor(this.#database, receipt.receiptId, original!.text, words);
          const message =
            (ready ? report.message : undefined) ??
            (explain
              ? callNotice(bookings, receipt.receiptId, fact.sources, words.call, paid(words))
              : callReceipt(
                  bookings,
                  { receiptId: receipt.receiptId, given: fact.text },
                  words.call,
                  written,
                )) ??
            (pending ? `${own}\n${paid(words)}` : (paid(words) ?? own));
          return receiptPost(deliver, current, `receipt-${evidenceId}`, fact, message);
        })
        .immediate();
      publish?.();
      if (payment) this.#saveOrderReport(current)?.();
    }
  }

  /** A cut-off run, a paused owner or a lost stream can leave no assistant message. A receipt
   * and the notice that it is still pending each go out once, even after daemon recovery. */
  #saveOrderReport(
    objective: Objective,
    result?: { decision?: ObjectiveDecision; check: CheckRecord },
  ) {
    const { id } = objective;
    const { purchases } = this.#store;
    const { deliver } = this.#runner;
    if (!deliver) return;
    // The title, originating session and any words from before deletion stay forgotten.
    const shown = objective.isUnconfirmed ? seenByOthers(objective) : objective;
    const saved = this.#database
      .transaction(() => {
        if (result && this.#store.readable(id)?.revision !== objective.revision) return;
        const updates = purchases.updates(id, objective.isUnconfirmed);
        const last = updates.at(-1);
        const decision = result?.decision;
        // Only the daemon's automatic fallback is once per state. A later sign-in request,
        // for instance, is news even when payment still has exactly the same status.
        if (!last && !decision?.message) return;
        // A stopped goal explains a paid reservation in its own language. Both receipts remain
        // outstanding until the single post commits, including if the daemon restarts meanwhile.
        if (
          !decision?.message &&
          (!isObjectiveOpen(objective) || isHeld(objective)) &&
          updates.some(
            (order) =>
              this.#store.bookings.confirmation(objective, order.attempt) ||
              (!objective.isUnconfirmed && this.#store.bookings.pendingPayment(id, order.attempt)),
          )
        )
          return;
        const next = decision?.progress?.next;
        const question = next?.kind === "waiting" && next.for === "owner";
        // The same state can recur after the owner resumes checks. The transaction records delivery.
        const noticeState =
          objective.isUnconfirmed && last?.state === "checking" ? "stopped" : last?.state;
        const runId =
          result?.check.runId ?? `${last!.attempt}:${noticeState}:${crypto.randomUUID()}`;
        const eventId = `own-post:objective:${id}:${runId}`;
        let recipient = shown;
        const revisit =
          last?.state === "failed" && next?.at && next.at > this.#isoNow() ? next.at : undefined;
        if (question && result && isObjectiveOpen(objective) && !isHeld(objective)) {
          // The receipt has a separate alarm. The errand itself waits for the owner's answer.
          const waiting = this.#store.update(
            id,
            {
              expectedRevision: objective.revision,
              next: { kind: "waiting", for: "owner", text: decision?.message ?? next.text },
            },
            result.check.author,
          );
          if (!waiting.ok) throw new Error(`Could not record the question: ${waiting.reason}`);
          if (this.#runner.postsInChat?.()) result.check.questionEventId = eventId;
          if (decision?.paymentQuestion) result.check.paymentAttempt = this.#pendingAttempt(id);
          if (revisit) result.check.revisitAt = revisit;
          this.#store.recordCheck(id, result.check);
          recipient = this.#store.readable(id)!;
        } else if (
          result &&
          revisit &&
          objective.every &&
          isObjectiveOpen(objective) &&
          !isHeld(objective)
        ) {
          this.#store.recordCheck(id, { ...result.check, revisitAt: revisit });
          recipient = this.#store.readable(id)!;
        } else if (
          last?.state === "failed" &&
          !objective.nextWakeAt &&
          purchases.permission(objective)
        ) {
          const resumed = this.#store.update(
            id,
            { expectedRevision: objective.revision, next: { kind: "wake", at: revisit } },
            { by: "overseer" },
          );
          if (!resumed.ok) throw new Error(`Could not resume after decline: ${resumed.reason}`);
          recipient = resumed.objective;
        }
        const at = this.#isoNow();
        const sources: Sources[] = [];
        const { words, written } = this.#ownWords(objective);
        // The bank settles the payment, even if the owner has already heard about the table.
        const reservations =
          objective.isUnconfirmed || decision?.message
            ? []
            : this.#store.bookings.history(id, true);
        const message =
          (objective.isUnconfirmed ? undefined : decision?.message) ??
          updates
            .map((payment) => {
              const { attempt, state, quantity, submittedAt } = payment;
              const amount = amountOf(payment);
              const order = objective.isUnconfirmed
                ? words.order.unnamed(amount, written(submittedAt))
                : words.order.named(objective.title, quantity, amount);
              if (state === "checking")
                return objective.isUnconfirmed
                  ? words.order.unchecked(order)
                  : words.order.checking(order);
              const reservation = reservations.find((row) => row.payment === attempt);
              if (reservation?.state === "checking" || reservation?.state === "working")
                return paymentNotice(payment, true, words.payment);
              if (reservation?.state === "cancelled" || reservation?.state === "absent")
                return state === "bought"
                  ? words.payment.confirmed(amount)
                  : words.payment.uncharged(amount);
              if (!reservation)
                return state === "bought"
                  ? words.order.confirmed(order)
                  : words.order.notMade(order);
              const notice = paymentNotice(payment, false, words.payment);
              const booking = this.#store.bookings.confirmation(objective, attempt);
              if (!booking) return notice;
              const origin = booking.fact.sources ?? [];
              sources.push(origin);
              this.#store.received(id, booking.fact.id);
              this.#store.bookings.delivered(id, booking.notice);
              const { bookings } = this.#store;
              return callNotice(bookings, booking.notice, origin, words.call, notice) ?? notice;
            })
            .join("\n");
        const check: CheckRecord = result?.check ?? {
          runId,
          at,
          dueAt: at,
          claimedAt: at,
          text: message,
          outcome: "completed",
          author: { by: "overseer", sources: joinSources(sources) },
        };
        const notify = deliver({
          objective: recipient,
          check,
          message,
          eventId,
        });
        // An order-only run can report a booking without writing a regular goal check.
        if (!objective.isUnconfirmed && decision?.message && decision.reportedBookings?.length)
          this.#store.bookings.reported(id, decision.reportedBookings);
        purchases.reported(id, objective.isUnconfirmed);
        return { notify, last, question };
      })
      .immediate();

    // An explicit finish is checked before submission. Neither this write nor the
    // automatic reconciliation below can roll back the already committed receipt.
    if (
      result?.decision?.end?.state === "done" &&
      saved?.last?.state === "bought" &&
      !saved.question &&
      isObjectiveOpen(objective) &&
      !isHeld(objective) &&
      (!objective.waitingFor || objective.waitingFor.paymentAttempt === saved.last.attempt)
    ) {
      const { revision, end, progress } = result.decision;
      this.#attempt(() => {
        const changed = this.#store.decide(
          id,
          { revision, progress: { evidence: progress?.evidence }, end },
          result.check.author,
          "save",
        );
        if (!changed.ok) throw new Error(`Could not record the payment result: ${changed.reason}`);
      });
    }
    return saved?.notify;
  }

  /** The question itself is the durable work item, even if the receipt was already sent. */
  #settleQuestion(id: string) {
    const current = this.#store.readable(id);
    const attempt = current?.waitingFor?.paymentAttempt;
    if (!current || !attempt || current.isUnconfirmed) return;
    const cleared = this.#store.paymentAnswered(id, current.revision, attempt);
    if (!cleared.ok) throw new Error(`Could not clear the payment question: ${cleared.reason}`);
  }

  #pendingAttempt(id: string) {
    const order = this.#store.purchases.attempt(id);
    return order?.state === "checking" ? order.attempt : undefined;
  }

  async #run(claim: RoutineClaim, admitted: Promise<boolean>): Promise<RoutineOutcome> {
    if (!(await admitted) || this.#isStopped) return FAILED;
    const { dueAt } = claim;
    const id = objectiveIdOf(claim);
    const current = this.#store.readable(id);
    if (!current || current.isUnconfirmed) return { status: "completed" };
    const orderOnly = !isDue(current, dueAt);
    const orderAt = this.#store.purchases.nextCheck(id);
    if (orderOnly && (!orderAt || orderAt > Date.parse(dueAt))) return { status: "completed" };
    const order: { only: boolean; nextAt?: string } = { only: orderOnly };
    try {
      return await this.#check(claim, current, order);
    } finally {
      if (!this.#isStopped)
        this.#attempt(() => {
          const latest = this.#store.readable(id);
          if (!latest) return;
          // A normal decision may already have scheduled the first check. Advance only after it ran.
          if (orderAt || this.#store.purchases.pending(id).length) {
            this.#store.purchases.nextCheck(id, !!orderAt, order.nextAt);
            this.#follow(latest);
            this.#onArmed();
          }
          try {
            this.#saveOrderReport(latest)?.();
            this.#settleQuestion(id);
          } catch (error) {
            this.#behind.add(id);
            throw error;
          }
        });
    }
  }

  async #check(
    claim: RoutineClaim,
    current: Objective,
    order: { only: boolean; nextAt?: string },
  ): Promise<RoutineOutcome> {
    const { runId, claimedAt, dueAt } = claim;
    const { id } = current;
    const objective = seenByOthers(current, { withPlan: true });

    const run: OpenRun = {
      claim,
      orderOnly: order.only,
      abort: new AbortController(),
      seen: [objective],
      chosen: [],
    };
    this.#open.set(id, run);
    const receipt = !order.only && this.#store.nextReceipt(id);
    const recordOf = (result: ObjectiveRunResult): CheckRecord => ({
      receipt: receipt
        ? receipt.evidenceId
        : !order.only && result.decision?.end
          ? this.#store.nextReceipt(id)?.evidenceId
          : undefined,
      runId,
      dueAt,
      claimedAt,
      at: this.#isoNow(),
      author: authorOf(run, result),
      chosen: run.chosen,
      hasEndedIt: run.hasEndedIt,
      ...(result.outcome === "completed"
        ? { outcome: result.outcome, text: result.saw, evidence: result.evidence }
        : { outcome: result.outcome, text: result.reason }),
    });
    let posted: RoutineOutcome | undefined;
    let result: ObjectiveRunResult;
    try {
      const prepared = this.#prepare(run, objective, dueAt, order.only);
      if (order.only) prepared.orderOnly = true;
      if (receipt) prepared.receipt = receipt;
      prepared.postPurchase = (proposal) => {
        const { decision } = proposal;
        const latest = this.#store.readable(id);
        if (
          !decision?.message ||
          posted ||
          !latest ||
          run.abort.signal.aborted ||
          latest.revision !== decision.revision ||
          (!order.only && !isDue(latest, dueAt))
        )
          return "Message not sent. The objective changed. Check its current state.";
        const record = recordOf(proposal);
        try {
          const publish = order.only
            ? this.#saveOrderReport(latest, { decision, check: record })
            : this.#database
                .transaction(() => {
                  const notify = this.#commit(id, record, decision);
                  if (!notify) throw new Error("No saved purchase message");
                  return notify;
                })
                .immediate();
          if (!publish) return "Message not sent. Check the objective and try again.";
          if (decision.end) run.hasEndedIt = true;
          order.nextAt = decision.progress?.next?.at;
          posted = proposal.outcome === "completed" ? { status: "completed" } : FAILED;
          publish();
          return;
        } catch (error) {
          this.#onError?.(error);
          if (posted)
            return "The message was saved but the live notification failed. Do not send it twice.";
          return "Message not sent. The conversation or inbox could not be updated. Retry finish_check.";
        }
      };
      result = await this.#runner.run(prepared);
    } catch (error) {
      if (!run.abort.signal.aborted) this.#onError?.(error);
      // An error can repeat what a tool returned, and nobody knows where that came from.
      const reason = "The check broke off";
      result = {
        outcome: "failed",
        reason,
        sources: [],
        // Preparation can fail before the runner has a chance to return a decision.
        // Count that outage and warn the owner through the same transaction as any failed check.
        decision: { revision: objective.revision },
      };
    } finally {
      this.#open.delete(id);
    }

    const isUnwanted = run.abort.signal.aborted;
    run.abort.abort();
    if (run.isInterrupted) this.#saveAgain(runId);
    if (run.isInterrupted || (isUnwanted && result.outcome === "failed")) return FAILED;
    const { outcome } = result;
    if (posted) return posted;
    const record = recordOf(result);
    const planned = result.decision?.progress?.next?.at;
    if (planned && result.decision?.revision === this.#store.readable(id)?.revision)
      order.nextAt = planned;
    if (order.only) {
      const latest = this.#store.readable(id);
      if (latest?.revision === current.revision)
        this.#saveOrderReport(latest, { decision: result.decision, check: record })?.();
      return outcome === "completed" ? { status: "completed" } : FAILED;
    }
    if (result.decision) {
      let publish: (() => void) | undefined;
      try {
        publish = this.#commit(id, record, result.decision);
      } catch (error) {
        this.#onError?.(error);
        const failure: CheckRecord = {
          runId,
          dueAt,
          claimedAt,
          at: record.at,
          author: { by: "overseer" },
          outcome: "failed",
          text: "The check could not be saved",
        };
        try {
          const notify = this.#commit(id, failure, { revision: result.decision.revision });
          if (notify) this.#attempt(notify);
        } catch (failureError) {
          this.#onError?.(failureError);
          this.#record(id, failure);
        }
        return FAILED;
      }
      if (publish) this.#attempt(publish);
    } else this.#record(id, record);
    return outcome === "completed" ? { status: "completed" } : FAILED;
  }

  #commit(id: string, record: CheckRecord, decision: ObjectiveDecision) {
    return this.#database
      .transaction(() => {
        const current = this.#store.readable(id);
        if (!current) return;
        if (decision.unfinished && isObjectiveOpen(current) && !isHeld(current)) {
          // Carry over only observations. The owner may have changed both the goal and its next look.
          const evidence = decision.progress?.evidence;
          if (!isDue(current, record.dueAt)) {
            const kept = this.#store.update(
              id,
              { expectedRevision: current.revision, evidence },
              record.author,
            );
            if (!kept.ok) throw new Error(`Objective evidence refused: ${kept.reason}`);
            return;
          }
          decision = {
            revision: current.revision,
            unfinished: decision.unfinished,
            progress: { evidence },
          };
        }
        if (current.revision !== decision.revision || !isDue(current, record.dueAt)) {
          // A later answer may change the question this run was answering.
          this.#store.recordCheck(id, {
            ...record,
            outcome: "failed",
            isInterrupted: true,
            author: { by: "overseer" },
            text: "The objective changed during the check",
            evidence: [],
          });
          return;
        }
        // The revision check covers every reply shown in the final snapshot.
        // Ending hands unused replies back to the inbox synchronously.
        if (decision.end && record.outcome === "completed") {
          for (let reply; (reply = this.#store.nextReceipt(id, true));) {
            if (decision.passReply) this.#runner.passReply?.(current, reply);
            this.#store.received(id, reply.evidenceId);
          }
          if (record.receipt) this.#store.received(id, record.receipt);
        }
        const updated = this.#store.decide(id, decision, record.author, "save");
        if (!updated.ok) throw new Error(`Objective decision refused: ${updated.reason}`);
        if (decision.progress?.next) record.chosen = [goingOf(updated.objective)];
        if (decision.end) record.hasEndedIt = true;
        record.unfinished = decision.unfinished;
        // A restart or a conflict can count as a failed look without having alerted the owner.
        const failed = record.outcome === "failed";
        const { message } = decision;
        record.reported =
          failed &&
          !!this.#runner.deliver &&
          !current.failureReported &&
          (message
            ? !!decision.reportsFailure
            : !!current.failedChecks || current.unfinished?.bound === "time");
        const eventId = `own-post:objective:${id}:${record.runId}`;
        const next = decision.progress?.next;
        if (next?.kind === "waiting" && next.for === "owner") {
          if (decision.paymentQuestion) record.paymentAttempt = this.#pendingAttempt(id);
          if (message && this.#runner.postsInChat?.()) record.questionEventId = eventId;
          else if (
            !message &&
            current.waitingFor?.kind === "owner" &&
            current.waitingFor.text === next.text
          )
            record.questionEventId = current.waitingFor.eventId;
        }
        if (message && this.#runner.deliver && current.limits.some((l) => l.grant) && !decision.end)
          record.toOwner = message;
        if (
          !decision.end &&
          decision.passReply &&
          record.receipt &&
          record.outcome === "completed"
        ) {
          const receipt = this.#store.nextReceipt(id);
          if (receipt?.evidenceId === record.receipt) this.#runner.passReply?.(current, receipt);
        }
        if (record.outcome === "completed" && !record.unfinished) this.#store.bookings.reviewed(id);
        // A failed lookup can still produce a real message about this reservation.
        if (message && this.#runner.deliver) record.reportedBookings = decision.reportedBookings;
        this.#store.recordCheck(id, record);
        const objective = this.#store.readable(id);
        if (!objective || objective.lastCheck?.isRemoved) return;
        if (message && this.#runner.deliver) this.#store.purchases.reported(id);
        if (message || record.reported)
          return this.#runner.deliver?.({
            objective,
            check: record,
            message,
            failureSummary: decision.failureSummary,
            eventId,
          });
      })
      .immediate();
  }

  #prepare(
    run: OpenRun,
    objective: Objective,
    dueAt: string,
    orderOnly: boolean,
  ): PreparedObjectiveRun {
    const { id } = objective;
    const { signal } = run.abort;
    const origin = this.#store.origin(objective);
    run.reply = this.#store.lastReply(id);
    const agreement = objective.limits.findLast((limit) => limit.purchase || limit.grant)?.from[0];
    if (agreement && !orderOnly) {
      run.dialogue = dialogueThrough(this.#database, agreement);
      if (run.dialogue)
        this.#store.readDialogue(
          id,
          run.dialogue.map((row) => row.turn),
        );
    }
    const tools = chooseObjectiveTools(
      this.#runner
        .offers(objective, signal, origin, (current) => run.seen.push(current))
        .map((offer) =>
          orderOnly && offer.grant ? Object.assign({}, offer, { grant: undefined }) : offer,
        ),
      objective,
    );
    const by = (drawnOn: RunSources) => {
      signal.throwIfAborted();
      return authorOf(run, drawnOn);
    };
    const answered = <T extends ObjectiveResult>(result: T): T => {
      if (result.ok) run.seen.push(result.objective);
      else if ("current" in result) run.seen.push(result.current);
      return result;
    };
    const read = (wanted: string, view: (current: Objective) => Objective) => {
      signal.throwIfAborted();
      const current = this.#store.readable(wanted);
      const shown = current && view(current);
      if (shown) run.seen.push(shown);
      return shown;
    };
    return {
      runId: run.claim.runId,
      dueAt,
      objective,
      origin,
      ownerLanguage: this.#ownWords(objective).locale,
      codingJobs: origin && !orderOnly ? goalCodingJobs(this.#database, id) : undefined,
      lastReply: run.reply?.text,
      agreementChange: this.#store.agreementChange(objective),
      agreementDialogue: run.dialogue?.map((row) => row.line),
      agreementSources: joinSources(
        run.dialogue?.map(({ sources }) =>
          typeof sources === "string" ? [{ kind: "outside" as const }] : sources,
        ) ?? [],
      ),
      claimedAt: run.claim.claimedAt,
      refusal: (proposal, drawnOn) => {
        const result = this.#store.decide(id, proposal, by(drawnOn), "check");
        return result.ok ? undefined : "message" in result ? result.message : result.reason;
      },
      signal,
      tools: {
        tools: tools.tools,
        invoke: async (name, args, call) => {
          signal.throwIfAborted();
          return tools.invoke(name, args, {
            ...call,
            signal: call.signal ? AbortSignal.any([signal, call.signal]) : signal,
          });
        },
      },
      newFacts: (revision) => {
        const current = this.#store.readable(id);
        if (
          !current ||
          current.revision <= revision ||
          this.#store.ownerRevision(id) > revision ||
          current.isUnconfirmed ||
          (!orderOnly && (!isObjectiveOpen(current) || isHeld(current)))
        )
          return;
        const shown = seenByOthers(current, { withPlan: true });
        run.seen.push(shown);
        return shown;
      },
      read: (wanted = id) =>
        read(wanted, (current) => seenByOthers(current, { withPlan: wanted === id })),
      openKeptOut: () =>
        read(id, (current) => (current.isUnconfirmed ? seenByOthers(current) : current)),
      update: (input, drawnOn) => {
        const result = answered(this.#store.update(id, input, by(drawnOn)));
        if (result.ok && input.next) run.chosen.push(goingOf(result.objective));
        return result;
      },
      correct: (input, drawnOn) => answered(this.#store.correct(id, input, by(drawnOn))),
      end: (input, drawnOn) => {
        const result = answered(this.#store.end(id, input, by(drawnOn)));
        if (result.ok) run.hasEndedIt = true;
        return result;
      },
    };
  }

  /** What became of a run that this process does not have. It never starts anything. */
  #reconcile(
    claim: RoutineClaim,
    owner: RoutineOwner | null,
  ): RoutineOutcome | { status: "running" | "unknown" } {
    const id = objectiveIdOf(claim);
    if (this.#open.get(id)?.claim.runId === claim.runId) return { status: "running" };
    if (owner && !ownerLost(owner, this.#owner)) return { status: "unknown" };
    if (this.#unsaved.has(claim.runId)) this.#saveAgain(claim.runId);
    // Any unresolved payment remains claimed across restarts. A new check can inspect it.
    else this.#recordInterruption(id, claim, "It was cut off before its result was saved");
    const last = this.#store.read(id)?.lastCheck;
    return last?.runId === claim.runId && last.outcome === "completed"
      ? { status: "completed" }
      : FAILED;
  }
}
