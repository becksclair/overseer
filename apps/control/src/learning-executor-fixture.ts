/**
 * Test support for scheduled learning runs, shared by the in-process tests and the separate
 * daemon processes they start. The daemon never imports it.
 */
import { BRAIN_PROVIDER } from "@overseer/brain-operator";
import type { OperatorContract } from "@overseer/operator-contract";
import type { Ledger } from "./ledger.ts";
import { learningExecutor } from "./learning-executor.ts";
import { learningRoutineTools } from "./learning/routine-tools.ts";
import { brainFromEnvironment } from "./operator-drivers.ts";
import type { RoutineExecutor } from "./routine-runs.ts";
import type { RoutineOwner } from "./routine-transcripts.ts";
import { startBoundSession } from "./test-support.ts";

export const LEARNING_NOW = Date.UTC(2026, 11, 10, 8);

export type LearningPaths = {
  ledger: string;
  state: string;
  workspace: string;
  credentials: string;
  baseUrl: string;
};

/**
 * One completed T3 task the learning review may serve, recorded through the ledger's own command
 * and task paths. Returns its source ref.
 */
export function seedEvidence(ledger: Ledger): string {
  const epoch = startBoundSession(ledger, "voice-1", "openai", "desktop", {
    voiceSessionId: "voice-1",
    threadGeneration: 1,
    contextEpoch: 1,
    opencodeSessionId: "t3-thread",
    directory: "t3-project",
    agent: "t3",
    providerId: "codex",
    modelId: "gpt-5.6-terra",
    variant: "[]",
  });
  ledger.commitCommand({
    protocolVersion: 1,
    sessionId: "voice-1",
    provider: "openai",
    connectionEpoch: epoch,
    eventId: "event-c1",
    commandId: "c1",
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    taskId: "task-c1",
    type: "TaskSteer",
    payload: { instruction: "Resume playback on the kitchen speaker" },
  });
  return ledger.appendTaskEvent("c1", {
    eventId: "t3:run-1:completed:completed",
    source: "operator",
    ingestionPolicy: "eligible",
    type: "TaskCompleted",
    payload: { summary: "Playback resumed after reselecting the speaker" },
  }).eventId;
}

/** A learning routine with one claimed run, as the clock leaves it. Returns the run ID. */
export function scheduleLearning(ledger: Ledger): string {
  ledger.reminders.createRoutine(
    {
      title: "Daily learning review",
      cron: "0 8 * * *",
      timezone: "UTC",
      action: { executor: "learning", input: { limit: 12 } },
    },
    LEARNING_NOW - 2 * 60 * 60_000,
  );
  ledger.reminders.fireDue(LEARNING_NOW, LEARNING_NOW - 2 * 60 * 60_000);
  return ledger.database
    .query<{ run_id: string }, []>("SELECT run_id FROM routine_executions")
    .get()!.run_id;
}

/**
 * The daemon's learning executor over the brain fixture. The fixture model makes one tool call
 * per prompt, so with `serveFirst` a skill write is preceded by the evidence read it settles.
 */
export function learningParts(
  ledger: Ledger,
  paths: LearningPaths,
  owner: RoutineOwner,
  options: {
    prompt?: string;
    serveFirst?: boolean;
    /** Holds each start's answer this long, as a slow start would. */
    holdStartMs?: number;
    transcripts?: Pick<Ledger["routineTranscripts"], "records">;
    onOperator?: (operator: OperatorContract) => void;
  } = {},
) {
  const brain = brainFromEnvironment(
    { OVERSEER_BRAIN_CREDENTIALS: paths.credentials, OVERSEER_BRAIN_BASE_URL: paths.baseUrl },
    ledger.brainTranscripts.transcripts,
    ledger.routineTranscripts.transcripts,
  );
  const routine = learningRoutineTools({
    ledgerPath: paths.ledger,
    statePath: paths.state,
    workspace: paths.workspace,
  });
  const tools: typeof routine = options.serveFirst
    ? {
        bind(run) {
          const binding = routine.bind(run);
          return {
            ...binding,
            async invoke(name, args, call) {
              if (name === "learning_write_skill")
                await binding.invoke("learning_next_evidence", {}, call);
              return binding.invoke(name, args, call);
            },
          };
        },
      }
    : routine;
  const learning = learningExecutor({
    brain: {
      async createRoutine(runId, model) {
        const operator = await brain.manager.createRoutine(runId, model);
        options.onOperator?.(operator);
        return operator;
      },
      discard: (operator) => brain.manager.discard(operator),
    },
    model: { instanceId: BRAIN_PROVIDER, model: brain.model, options: [] },
    tools,
    database: ledger.database,
    transcripts: options.transcripts ?? ledger.routineTranscripts,
    owner,
    ...(options.prompt && { prompt: options.prompt }),
  });
  const hold = options.holdStartMs;
  const executor: RoutineExecutor = hold
    ? {
        async start(claim, run) {
          const started = await learning.start(claim, run);
          await Bun.sleep(hold);
          return started;
        },
        reconcile: (claim, ref, runOwner) => learning.reconcile(claim, ref, runOwner),
      }
    : learning;
  return { manager: brain.manager, executor };
}
