import type { Database } from "bun:sqlite";
import { brainRunReceipt } from "@overseer/brain-operator";
import type {
  OperatorCatalog,
  OperatorContract,
  OperatorEvent,
  OperatorModelSelection,
} from "@overseer/operator-contract";
import { learnedSkills } from "./learning/learned-skills.ts";
import { recentWork } from "./learning/recent-work.ts";
import {
  reviewedUntil,
  reviewPrompt,
  reviewTools,
  type LearnedChanges,
  type ReviewPaths,
} from "./learning/review.ts";
import { skillUses } from "./learning/skill-uses.ts";
import {
  RoutineNotStartedError,
  type RoutineClaim,
  type RoutineExecutor,
  type RoutineOutcome,
  type RoutineSettlement,
  type RoutineStart,
} from "./routine-runs.ts";
import {
  ownerLost,
  routineThreadId,
  type RoutineOwner,
  type RoutineTranscriptStore,
} from "./routine-transcripts.ts";
import { claimedLearningModel } from "./subagents-config.ts";

export { LEARNING_EXECUTOR } from "./learning-routine.ts";

const NOT_ADMITTED = "The learning run was not admitted";
const BROKE_OFF = "The learning run stopped before it finished";

export type LearningExecutorOptions = {
  /** Opens a fresh brain thread for one run, recorded in the routine transcript. */
  brain: {
    catalog(): Promise<OperatorCatalog>;
    createRoutine(runId: string, model: OperatorModelSelection): Promise<OperatorContract>;
    discard(operator: OperatorContract): Promise<void>;
  };
  /** The original Brain default, also used for unpinned claims made before opt-in. */
  model: OperatorModelSelection;
  /** Resolved by the host, never from a claim or a model tool. */
  paths: ReviewPaths;
  /** The ledger: what she did lately, and whether a run is still recorded as running. */
  database: Database;
  transcripts: Pick<RoutineTranscriptStore, "records" | "transcripts">;
  /** This process, as the runner records it with each start. */
  owner: RoutineOwner;
  signal?: AbortSignal;
  /** Tells the owner what a review changed. */
  onChanged?: (changes: LearnedChanges) => void;
};

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/**
 * The nightly review: she looks back at what she did since the last one, and keeps what will help
 * her next time. Recovery reads the receipt and never resumes, re-prompts or reissues a write. What
 * a review saved stays, and after one that broke off the next looks at the same work again. So none
 * is ever left open for the owner to decide on, which would pause the routine.
 */
export function learningExecutor(options: LearningExecutorOptions): RoutineExecutor {
  const { brain, model, paths, database, transcripts, owner, signal } = options;
  const work = recentWork(database);
  const position = reviewedUntil(paths);
  /** Runs this process started and has not finished with, from before their first dispatch. */
  const live = new Set<string>();
  const recordedRunning = database.query<unknown, [string, string]>(
    "SELECT 1 FROM routine_executions WHERE run_id = ? AND state = 'running' AND ref = ?",
  );

  async function start(claim: RoutineClaim, run: RoutineStart) {
    const { runId } = claim;
    const ref = routineThreadId(runId);
    if (live.has(runId)) throw new Error("Learning review already running");
    live.add(runId);
    const done = () => {
      live.delete(runId);
    };
    try {
      const { settled } = await review(claim, run, ref);
      return {
        ref,
        settled: settled
          .catch((error: unknown) => ({ status: "failed" as const, error: describe(error) }))
          .finally(done),
      };
    } catch (error) {
      done();
      throw new RoutineNotStartedError(describe(error));
    }
  }

  /** Resolves once it can begin, with what comes of it. */
  async function review(claim: RoutineClaim, run: RoutineStart, ref: string) {
    const { runId } = claim;
    const isRunning = () => !signal?.aborted && !!recordedRunning.get(runId, ref);
    const until = new Date().toISOString();
    const recent = work.list(await position.read(), until);
    if (!recent.tasks.length && !recent.calls.length)
      return { settled: nothingNew(run, runId, ref, isRunning) };

    const skills = (await learnedSkills(paths.workspace).list()).filter((each) => !each.isSetAside);
    const { since } = await skillUses(paths.workspace).read();
    const selection =
      claim.tandem === undefined
        ? model
        : claimedLearningModel(claim.tandem, await brain.catalog());
    const operator = await brain.createRoutine(runId, selection);
    const controller = new AbortController();
    const tools = reviewTools({
      workspace: paths.workspace,
      work,
      isCurrent: () => !controller.signal.aborted && isRunning(),
    });
    const finish = async () => {
      controller.abort();
      await brain.discard(operator);
      // Also of a run that failed later on: what it wrote stays.
      const changes = tools.changes();
      if (Object.values(changes).some((titles) => titles.length)) options.onChanged?.(changes);
    };
    let events: AsyncIterable<OperatorEvent>;
    try {
      events = await operator.events(
        signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      );
    } catch (error) {
      await finish();
      throw error;
    }

    const settled = (async (): Promise<RoutineSettlement> => {
      try {
        // The runner needs our ref to admit the run. Until then even a text-only dispatch could
        // leave a successful Brain receipt for work the runner never authorized.
        if (!(await run.admitted) || !isRunning()) return { status: "failed", error: NOT_ADMITTED };
        let result: Awaited<ReturnType<OperatorContract["dispatch"]>>;
        try {
          result = await operator.dispatch(
            {
              kind: "prompt",
              text: reviewPrompt(recent, skills, since),
              commandId: runId,
              ingestionPolicy: "exclude",
            },
            { tools: tools.binding },
          );
        } catch (error) {
          return { status: "failed", error: describe(error) };
        }
        if (result.kind !== "accepted") return { status: "failed", error: result.reason };
        for await (const event of events) {
          if (!TERMINAL.has(event.kind)) continue;
          if (event.kind === "completed") {
            // At the turn limit the next review goes on with what she did not get to.
            const reached = event.atTurnLimit ? tools.openedUntil(recent) : until;
            if (reached) await position.write(reached);
          }
          return outcomeOf(event);
        }
        return { status: "failed", error: BROKE_OFF };
      } finally {
        await finish();
      }
    })();
    return { settled };
  }

  /** Needs no model. The receipt says why there was nothing to report. */
  async function nothingNew(
    run: RoutineStart,
    runId: string,
    ref: string,
    isRunning: () => boolean,
  ): Promise<RoutineSettlement> {
    if (!(await run.admitted) || !isRunning()) return { status: "failed", error: NOT_ADMITTED };
    const record = (kind: "admission" | "event", payload: object) =>
      transcripts.transcripts.commit(ref, { kind, payload: JSON.stringify(payload) });
    const event: OperatorEvent = { kind: "completed", threadId: ref, eventId: runId };
    record("admission", { commandId: runId, run: 1, eligible: false });
    record("event", { event, review: { reason: "nothing-new" } });
    return { status: "completed" };
  }

  async function reconcile(
    claim: RoutineClaim,
    _ref: string | null,
    runOwner: RoutineOwner | null,
  ) {
    if (live.has(claim.runId)) return { status: "running" as const };
    const first = receiptOf(claim.runId);
    if (!first) return { status: "unknown" as const };
    if (first.terminal) return settledBy(first.terminal);
    // Without a recorded outcome, only an owner known to be gone lets anything be concluded.
    if (!ownerLost(runOwner, owner)) return { status: "unknown" as const };
    // The owner may have recorded more before it went; nothing can be added once it has.
    const receipt = receiptOf(claim.runId);
    if (!receipt) return { status: "unknown" as const };
    if (receipt.terminal) return settledBy(receipt.terminal);
    if (!receipt.admitted.includes(claim.runId) && !receipt.open)
      return {
        status: "failed" as const,
        error: "The learning run stopped before it was admitted",
      };
    return { status: "failed" as const, error: BROKE_OFF };
  }

  function receiptOf(runId: string) {
    try {
      return brainRunReceipt(transcripts.records(runId));
    } catch {
      return null;
    }
  }

  return { start, reconcile };
}

function settledBy(terminal: NonNullable<ReturnType<typeof brainRunReceipt>["terminal"]>) {
  return terminal.kind === "completed"
    ? { status: "completed" as const }
    : {
        status: "failed" as const,
        error: terminal.message ?? `The learning run was ${terminal.kind}`,
      };
}

function outcomeOf(event: OperatorEvent): RoutineOutcome {
  if (event.kind === "completed") return { status: "completed" };
  if (event.kind === "failed") return { status: "failed", error: event.message };
  return { status: "failed", error: "The learning run was cancelled" };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "The learning run could not start";
}
