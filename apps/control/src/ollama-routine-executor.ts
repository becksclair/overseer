import type { Database } from "bun:sqlite";
import { brainRunReceipt } from "@overseer/brain-operator";
import type {
  OperatorContract,
  OperatorEvent,
  OperatorModelSelection,
} from "@overseer/operator-contract";
import { ownerLost } from "./learning-executor.ts";
import {
  RoutineNotStartedError,
  type RoutineClaim,
  type RoutineExecutor,
  type RoutineOutcome,
  type RoutineStart,
} from "./routine-runs.ts";
import {
  routineThreadId,
  type RoutineOwner,
  type RoutineTranscriptStore,
} from "./routine-transcripts.ts";

/**
 * A scheduled routine run on Ollama Cloud (ADR 0002 §3, ADR 0004): one toolless, capped request
 * with the owner's own prompt, recorded in the routine transcript before it is sent. Nothing
 * registers it yet; the daemon runs no such routine.
 */
export const OLLAMA_ROUTINE_SYSTEM_PROMPT = [
  "You answer one scheduled request from the owner of this assistant.",
  "You have no tools and no other information. Answer from the request alone, briefly.",
].join("\n");

/** UTF-8 bytes of the owner's prompt a run sends. */
export const MAX_OLLAMA_ROUTINE_PROMPT_BYTES = 4_096;

/** What a routine's action pins at staging: the owner's prompt and the tandem it was set up for. */
export type OllamaRoutineInput = { prompt: string; model: string; effort: string };

export type OllamaRoutineExecutorOptions = {
  /** Opens a fresh routine thread on the pinned endpoint (`OllamaCloudChildManager`). */
  manager: {
    createRoutine(
      runId: string,
      selection: OperatorModelSelection,
      systemPrompt: string,
      admit: () => boolean,
    ): Promise<OperatorContract>;
    discard(operator: OperatorContract): Promise<void>;
  };
  /** The configured tandem. A run whose action pinned another one is refused before anything is sent. */
  model: OperatorModelSelection;
  /** The ledger, to check a run is still recorded as running under its ref. */
  database: Database;
  transcripts: Pick<RoutineTranscriptStore, "records">;
  /** This process, as the runner records it with each start. */
  owner: RoutineOwner;
};

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

/**
 * Runs each claimed occurrence as one Ollama request. The prompt is sent only once the runner has
 * durably recorded the run as running under its ref, and that record is checked again just before
 * the request leaves. Recovery reads the receipt and never resends.
 */
export function ollamaRoutineExecutor(options: OllamaRoutineExecutorOptions): RoutineExecutor {
  const { manager, model, database, transcripts, owner } = options;
  /** Runs this process started and has not finished with, from before their first send. */
  const live = new Set<string>();
  const recordedRunning = database.query<unknown, [string, string]>(
    "SELECT 1 FROM routine_executions WHERE run_id = ? AND state = 'running' AND ref = ?",
  );

  async function start(claim: RoutineClaim, run: RoutineStart) {
    const { runId } = claim;
    const input = inputOf(claim.action);
    const effort = model.options.find((option) => option.id === "reasoningEffort")?.value;
    if (input.model !== model.model || input.effort !== effort)
      throw new RoutineNotStartedError("The routine was set up for another Ollama tandem");
    const ref = routineThreadId(runId);
    let ended = false;
    const admit = () => !ended && !!recordedRunning.get(runId, ref);
    live.add(runId);
    let operator: OperatorContract;
    try {
      operator = await manager.createRoutine(runId, model, OLLAMA_ROUTINE_SYSTEM_PROMPT, admit);
    } catch (error) {
      live.delete(runId);
      throw new RoutineNotStartedError(describe(error));
    }
    const controller = new AbortController();
    const finish = async () => {
      ended = true;
      controller.abort();
      try {
        await manager.discard(operator);
      } finally {
        live.delete(runId);
      }
    };
    let events: AsyncIterable<OperatorEvent>;
    try {
      events = await operator.events(controller.signal);
    } catch (error) {
      await finish();
      throw new RoutineNotStartedError(describe(error));
    }
    // `start` must not wait for admission: the runner records the run only once it returns.
    const settled = (async (): Promise<RoutineOutcome> => {
      try {
        if (!(await run.admitted))
          return { status: "failed", error: "The Ollama routine run was not admitted" };
        const result = await operator.dispatch({
          kind: "prompt",
          text: input.prompt,
          commandId: runId,
          ingestionPolicy: "exclude",
        });
        if (result.kind !== "accepted") return { status: "failed", error: result.reason };
        for await (const event of events) if (TERMINAL.has(event.kind)) return outcomeOf(event);
        throw new Error("The Ollama routine run ended without an outcome");
      } finally {
        await finish();
      }
    })();
    return { ref, settled };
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
    // The prompt is admitted durably before it is sent, so an unadmitted run sent nothing.
    if (!receipt.admitted.includes(claim.runId) && !receipt.open)
      return {
        status: "failed" as const,
        error: "The Ollama routine run stopped before it was admitted",
      };
    return {
      status: "interrupted" as const,
      reason: "The Ollama routine run stopped before it finished; its request may have been sent",
    };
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

/** The action's input, checked again at each start: the stored action is not trusted. */
function inputOf(action: unknown): OllamaRoutineInput {
  const input = action as Partial<Record<keyof OllamaRoutineInput, unknown>> | null;
  const { prompt, model, effort } = input ?? {};
  if (typeof prompt !== "string" || !prompt.trim())
    throw new RoutineNotStartedError("The Ollama routine has no prompt");
  if (Buffer.byteLength(prompt) > MAX_OLLAMA_ROUTINE_PROMPT_BYTES)
    throw new RoutineNotStartedError("The Ollama routine prompt is too long");
  if (typeof model !== "string" || typeof effort !== "string")
    throw new RoutineNotStartedError("The Ollama routine names no tandem");
  return { prompt, model, effort };
}

function settledBy(terminal: NonNullable<ReturnType<typeof brainRunReceipt>["terminal"]>) {
  return terminal.kind === "completed"
    ? { status: "completed" as const }
    : {
        status: "failed" as const,
        error: terminal.message ?? `The Ollama routine run was ${terminal.kind}`,
      };
}

function outcomeOf(event: OperatorEvent): RoutineOutcome {
  if (event.kind === "completed") return { status: "completed" };
  if (event.kind === "failed") return { status: "failed", error: event.message };
  return { status: "failed", error: "The Ollama routine run was cancelled" };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "The Ollama routine run could not start";
}
