/**
 * Test support for scheduled learning runs, shared by the in-process tests and the separate
 * daemon processes they start. The daemon never imports it.
 */

import { BRAIN_PROVIDER } from "@overseer/brain-operator";
import type { OperatorContract } from "@overseer/operator-contract";
import type { Ledger } from "./ledger.ts";
import { learningExecutor } from "./learning-executor.ts";
import type { LearnedChanges } from "./learning/review.ts";
import { brainFromEnvironment } from "./operator-drivers.ts";
import type { RoutineTandems } from "./routine-runs.ts";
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

/** One completed request of the owner's, recorded through the ledger's own command and task paths. */
export function seedWork(
  ledger: Ledger,
  id = "c1",
  instruction = "Resume playback on the kitchen speaker",
) {
  const connectionEpoch =
    ledger.currentSessionConnection("voice-1")?.connectionEpoch ??
    startBoundSession(ledger, "voice-1", "openai", "desktop", {
      voiceSessionId: "voice-1",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "voice-1/1",
      directory: "brain",
      agent: "brain",
      providerId: BRAIN_PROVIDER,
      modelId: "gpt-5.6-terra",
      variant: "[]",
    });
  ledger.commitCommand({
    protocolVersion: 1,
    sessionId: "voice-1",
    provider: "openai",
    connectionEpoch,
    eventId: `event-${id}`,
    commandId: id,
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    taskId: `task-${id}`,
    type: "TaskSteer",
    payload: { instruction },
  });
  ledger.claimTaskDispatch(id);
  ledger.transitionTaskDispatch(id, "dispatching", "active");
  ledger.appendTaskEvent(
    id,
    {
      eventId: `completed-${id}`,
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "Playback resumed after reselecting the speaker" },
    },
    "completed",
  );
}

/** A learning routine with one claimed run, as the clock leaves it. Returns the run ID. */
export function scheduleLearning(ledger: Ledger, tandems?: RoutineTandems): string {
  ledger.reminders.createRoutine(
    {
      title: "Daily learning review",
      cron: "0 8 * * *",
      timezone: "UTC",
      // The live routine still has the limit of the review before this one.
      action: { executor: "learning", input: { limit: 12 } },
    },
    LEARNING_NOW - 2 * 60 * 60_000,
  );
  ledger.reminders.fireDue(LEARNING_NOW, LEARNING_NOW - 2 * 60 * 60_000, tandems);
  return ledger.database
    .query<{ run_id: string }, []>("SELECT run_id FROM routine_executions")
    .get()!.run_id;
}

export type ReviewTurn = {
  calls?: { name: string; args?: object }[];
  text?: string;
  usage?: object;
};

export type ReviewStep = (
  input: Record<string, unknown>[],
) => ReviewTurn | undefined | Promise<ReviewTurn>;

/** Script a Codex conversation or choose each step from Pi's actual tool results. */
export function reviewProvider(turns: ReviewTurn[] | ReviewStep) {
  const requests: { model: string; max_output_tokens?: number }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = new Uint8Array(await request.arrayBuffer());
      const bytes =
        request.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(body) : body;
      const bodyJson = JSON.parse(new TextDecoder().decode(bytes));
      const id = requests.push(bodyJson);
      const turn = typeof turns === "function" ? await turns(bodyJson.input ?? []) : turns[id - 1];
      if (!turn) return new Response("Unexpected continuation", { status: 400 });
      const events: object[] = [{ type: "response.created", response: { id: `resp_${id}` } }];
      const items: object[] = (turn.calls ?? []).map(({ name, args }, i) => ({
        type: "function_call",
        id: `fc_${id}_${i}`,
        call_id: `call_${id}_${i}`,
        name,
        arguments: JSON.stringify(args ?? {}),
      }));
      if (turn.text)
        items.push({
          type: "message",
          id: `msg_${id}`,
          role: "assistant",
          content: [{ type: "output_text", text: turn.text }],
        });
      items.forEach((item, output_index) => {
        events.push(
          { type: "response.output_item.added", output_index, item },
          { type: "response.output_item.done", output_index, item },
        );
      });
      const { usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } = turn;
      events.push({
        type: "response.completed",
        response: { id: `resp_${id}`, status: "completed", usage },
      });
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return {
    requests,
    baseUrl: server.url.origin + "/backend-api/codex",
    stop: () => server.stop(true),
  };
}

/** The daemon's learning executor over the brain fixture. */
export function learningParts(
  ledger: Ledger,
  paths: LearningPaths,
  owner: RoutineOwner,
  options: {
    /** Sent instead of the review's own prompt, for a fixture model that does what it says. */
    prompt?: string;
    /** Awaited before each tool call, so a test can hold an admitted run in flight. */
    beforeTool?: () => Promise<void>;
    afterTool?: (name: string) => void;
    records?: Ledger["routineTranscripts"]["records"];
    onOperator?: (operator: OperatorContract) => void;
    onChanged?: (changes: LearnedChanges) => void;
  } = {},
) {
  const brain = brainFromEnvironment(
    { OVERSEER_BRAIN_CREDENTIALS: paths.credentials, OVERSEER_BRAIN_BASE_URL: paths.baseUrl },
    ledger.brainTranscripts.transcripts,
    ledger.routineTranscripts.transcripts,
  );
  const { prompt, beforeTool, afterTool, onChanged } = options;
  const { transcripts } = ledger.routineTranscripts;
  const learning = learningExecutor({
    brain: {
      catalog: () => brain.manager.catalog(),
      async createRoutine(runId, model) {
        const operator = await brain.manager.createRoutine(runId, model);
        const dispatch = operator.dispatch.bind(operator);
        operator.dispatch = (action, { tools, ...rest } = {}) =>
          dispatch(prompt && action.kind === "prompt" ? { ...action, text: prompt } : action, {
            ...rest,
            ...(tools && {
              tools: {
                tools: tools.tools,
                async invoke(name, args, call) {
                  await beforeTool?.();
                  const result = await tools.invoke(name, args, call);
                  afterTool?.(name);
                  return result;
                },
              },
            }),
          });
        options.onOperator?.(operator);
        return operator;
      },
      discard: (operator) => brain.manager.discard(operator),
    },
    model: { instanceId: BRAIN_PROVIDER, model: brain.model, options: [] },
    paths: { workspace: paths.workspace, statePath: paths.state },
    database: ledger.database,
    transcripts: {
      transcripts,
      records: options.records ?? ((runId) => ledger.routineTranscripts.records(runId)),
    },
    owner,
    ...(onChanged && { onChanged }),
  });
  return { manager: brain.manager, executor: learning };
}

/** A process on this host that has exited. */
export async function goneOwner(self: RoutineOwner): Promise<RoutineOwner> {
  const exited = Bun.spawn([process.execPath, "--eval", ""]);
  await exited.exited;
  return { ...self, instance: "gone", pid: exited.pid, started: "Thu Jan  1 00:00:00 2026" };
}

export const tandem = { provider: "openai-codex", model: "gpt-6.2-sol", effort: "high" };
