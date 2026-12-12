import { afterEach, describe, expect, test } from "bun:test";
import type { OperatorContract, OperatorEvent } from "@overseer/operator-contract";
import {
  AnthropicChildManager,
  brainRunReceipt,
  OllamaCloudChildManager,
  type BrainTranscriptRecord,
  type BrainTranscripts,
} from "./index.ts";
import { OLLAMA_CLOUD_PROVIDER } from "./ollama-cloud.ts";
import {
  fixtureOllamaCredentials,
  startCompletionsFixture,
} from "./testing/completions-fixture.ts";

const MODEL = {
  instanceId: OLLAMA_CLOUD_PROVIDER,
  model: "gpt-oss:120b",
  options: [{ id: "reasoningEffort", value: "low" }],
};
const SYSTEM = "You answer one scheduled request.";
const RUN = "run-1";
const THREAD = `routine:${RUN}`;

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.toReversed()) await fn();
  cleanup = [];
});

/** In-memory routine transcript that notes how many requests had arrived at each commit. */
function memoryTranscripts(requests: () => number) {
  const threads = new Map<string, BrainTranscriptRecord[]>();
  const commits: Array<{ kind: string; requestsBefore: number }> = [];
  const store: BrainTranscripts = {
    load: (threadId) => structuredClone(threads.get(threadId) ?? []),
    commit(threadId, record) {
      threads.set(threadId, [...(threads.get(threadId) ?? []), structuredClone(record)]);
      commits.push({ kind: record.kind, requestsBefore: requests() });
    },
  };
  return { store, commits, records: (threadId = THREAD) => threads.get(threadId) ?? [] };
}

async function setup() {
  const fixture = startCompletionsFixture();
  const transcripts = memoryTranscripts(() => fixture.requests.length);
  const manager = new OllamaCloudChildManager({
    credentialsFile: await fixtureOllamaCredentials(),
    baseUrl: fixture.baseUrl,
    routineTranscripts: transcripts.store,
  });
  cleanup.push(
    () => fixture.stop(),
    () => manager.close(),
  );
  return { fixture, manager, transcripts };
}

/** Dispatches `text` and collects events through the run's terminal one. */
async function run(operator: OperatorContract, text: string, commandId = RUN) {
  const controller = new AbortController();
  const events = (await operator.events(controller.signal))[Symbol.asyncIterator]();
  const result = await operator.dispatch({
    kind: "prompt",
    text,
    commandId,
    ingestionPolicy: "exclude",
  });
  const seen: OperatorEvent[] = [];
  if (result.kind === "accepted") {
    const deadline = AbortSignal.timeout(5_000);
    while (!deadline.aborted) {
      const next = await events.next();
      if (next.done) break;
      seen.push(next.value);
      if (["completed", "failed", "cancelled"].includes(next.value.kind)) break;
    }
  }
  controller.abort();
  return { result, terminal: seen.at(-1) };
}

/** Dispatches with a per-run effort and waits for any run it starts to end. */
const dispatchWith = async (operator: OperatorContract, commandId: string, effort: string) => {
  const controller = new AbortController();
  const events = (await operator.events(controller.signal))[Symbol.asyncIterator]();
  const result = await operator.dispatch(
    { kind: "prompt", text: "Summarize", commandId, ingestionPolicy: "exclude" },
    { effort: effort as "low" },
  );
  if (result.kind === "accepted")
    while (true) {
      const next = await events.next();
      if (next.done || ["completed", "failed", "cancelled"].includes(next.value.kind)) break;
    }
  controller.abort();
  return result;
};

describe("Ollama Cloud routine runs", () => {
  test("one capped, toolless request, admitted durably before it is sent", async () => {
    const { fixture, manager, transcripts } = await setup();
    const operator = await manager.createRoutine(RUN, MODEL, SYSTEM, () => true);
    const { result, terminal } = await run(operator, "Summarize the week ahead");
    expect(result.kind).toBe("accepted");
    expect(terminal?.kind).toBe("completed");
    expect(fixture.requests).toHaveLength(1);
    const [request] = fixture.requests;
    expect(request).toMatchObject({
      model: "gpt-oss:120b",
      reasoningEffort: "low",
      tools: 0,
      maxTokens: 16_000,
      roles: ["system", "user"],
      lastUserText: "Summarize the week ahead",
    });
    expect(request!.systemText).toStartWith(SYSTEM);
    expect(request!.fields.every((field) => !["tools", "store", "input"].includes(field))).toBe(
      true,
    );
    const admission = transcripts.commits.find(({ kind }) => kind === "admission");
    expect(admission?.requestsBefore).toBe(0);
    expect(brainRunReceipt(transcripts.records())).toEqual({
      admitted: [RUN],
      terminal: { kind: "completed" },
      open: false,
    });

    // A second prompt on the same run is admitted but never sent: the run had its one request.
    const again = await run(operator, "And the week after", "again");
    expect(again.terminal).toMatchObject({
      kind: "failed",
      message: "Routine request budget exhausted",
    });
    expect(fixture.requests).toHaveLength(1);
  });

  for (const id of ["glm-5.3", "deepseek-v4.1-flash"]) {
    test(`a ${id} routine run pins its bare ID, effort and cap`, async () => {
      const { fixture, manager } = await setup();
      const selection = {
        ...MODEL,
        model: id,
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const operator = await manager.createRoutine(RUN, selection, SYSTEM, () => true);
      expect((await run(operator, "Summarize the week ahead")).terminal?.kind).toBe("completed");
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.requests[0]).toMatchObject({
        model: id,
        reasoningEffort: "high",
        maxTokens: 16_000,
        tools: 0,
      });
    });
  }

  for (const id of ["glm-5.3", "deepseek-v4.1-flash"]) {
    test(`a per-run effort on ${id} is held to low or high on both paths`, async () => {
      const { fixture, manager, transcripts } = await setup();
      const selection = { ...MODEL, model: id };

      const routine = await manager.createRoutine(RUN, selection, SYSTEM, () => true);
      const child = await manager.createEphemeral("c-1", selection, SYSTEM);
      for (const [operator, prefix] of [
        [routine, "r"],
        [child, "e"],
      ] as const)
        for (const effort of ["medium", "max", "minimal"])
          expect(await dispatchWith(operator, `${prefix}-${effort}`, effort)).toMatchObject({
            kind: "rejected",
            reason: "this brain model takes no such effort",
          });
      // Refused before admission: nothing recorded beyond the thread's system message, nothing sent.
      expect(transcripts.commits.map(({ kind }) => kind)).toEqual(["message"]);
      expect(fixture.requests).toHaveLength(0);

      expect((await dispatchWith(routine, RUN, "high")).kind).toBe("accepted");
      expect((await dispatchWith(child, "e-low", "low")).kind).toBe("accepted");
      expect(fixture.requests.map((request) => [request.model, request.reasoningEffort])).toEqual([
        [id, "high"],
        [id, "low"],
      ]);
    });
  }

  for (const [ending, message] of [
    [{ usage: false }, "Routine token usage unavailable"],
    [{ finishReason: "length" }, "Routine response was truncated"],
    [{ toolCall: "send_message" }, "Routine tool budget exhausted"],
    [{ finishReason: "tool_calls" }, "Routine tool budget exhausted"],
  ] as const) {
    test(`fails, without another request, on ${JSON.stringify(ending)}`, async () => {
      const { fixture, manager, transcripts } = await setup();
      fixture.end(ending);
      const operator = await manager.createRoutine(RUN, MODEL, SYSTEM, () => true);
      const { terminal } = await run(operator, "Summarize the week ahead");
      expect(terminal).toMatchObject({ kind: "failed", message });
      expect(fixture.requests).toHaveLength(1);
      expect(brainRunReceipt(transcripts.records()).terminal).toEqual({ kind: "failed", message });
    });
  }

  test("a provider failure is not retried", async () => {
    const { fixture, manager, transcripts } = await setup();
    fixture.fail(503, "overloaded");
    const operator = await manager.createRoutine(RUN, MODEL, SYSTEM, () => true);
    const { terminal } = await run(operator, "Summarize the week ahead");
    expect(terminal?.kind).toBe("failed");
    expect(fixture.requests).toHaveLength(1);
    expect(brainRunReceipt(transcripts.records()).terminal?.kind).toBe("failed");
  });

  test("admission is asked again just before the request leaves", async () => {
    const { fixture, manager, transcripts } = await setup();
    let asked = 0;
    // Admitted when the prompt is recorded, withdrawn by the time the request would leave.
    const operator = await manager.createRoutine(RUN, MODEL, SYSTEM, () => asked++ === 0);
    const { result, terminal } = await run(operator, "Summarize the week ahead");
    expect(result.kind).toBe("accepted");
    expect(terminal?.kind).toBe("failed");
    expect(asked).toBeGreaterThanOrEqual(2);
    expect(fixture.requests).toHaveLength(0);
    expect(brainRunReceipt(transcripts.records()).terminal?.kind).toBe("failed");

    const refused = await manager.createRoutine("run-2", MODEL, SYSTEM, () => false);
    expect((await run(refused, "Summarize", "run-2")).result.kind).toBe("rejected");
    // Only the thread's system message is recorded; no prompt was admitted.
    expect(brainRunReceipt(transcripts.records("routine:run-2"))).toEqual({
      admitted: [],
      open: false,
    });
    expect(fixture.requests).toHaveLength(0);
  });

  test("an ambient setting refuses the run before anything is recorded or sent", async () => {
    const { fixture, manager, transcripts } = await setup();
    const saved = process.env.OPENAI_LOG;
    process.env.OPENAI_LOG = "debug";
    cleanup.push(() => {
      if (saved === undefined) delete process.env.OPENAI_LOG;
      else process.env.OPENAI_LOG = saved;
    });
    const operator = await manager.createRoutine(RUN, MODEL, SYSTEM, () => true);
    const { result } = await run(operator, "Summarize the week ahead");
    expect(result).toMatchObject({ kind: "rejected", unavailable: "credential-invalid" });
    expect(transcripts.commits.filter(({ kind }) => kind !== "message")).toEqual([]);
    expect(fixture.requests).toHaveLength(0);
  });

  test("a run starts once, only with a routine transcript, and only on Ollama Cloud", async () => {
    const { manager } = await setup();
    const operator = await manager.createRoutine(RUN, MODEL, SYSTEM, () => true);
    await run(operator, "Summarize the week ahead");
    await expect(manager.createRoutine(RUN, MODEL, SYSTEM, () => true)).rejects.toThrow(
      "has already started",
    );
    await expect(manager.createRoutine("a/b", MODEL, SYSTEM, () => true)).rejects.toThrow(
      "Invalid routine run",
    );
    const bare = new OllamaCloudChildManager({ credentialsFile: await fixtureOllamaCredentials() });
    cleanup.push(() => bare.close());
    await expect(bare.createRoutine(RUN, MODEL, SYSTEM, () => true)).rejects.toThrow(
      "need a routine transcript",
    );
    const anthropic = new AnthropicChildManager();
    cleanup.push(() => anthropic.close());
    expect("createRoutine" in anthropic).toBe(false);
    // A closed manager still reports itself closed first, before any thread validation.
    await bare.close();
    await expect(bare.createEphemeral("a/b", MODEL, SYSTEM)).rejects.toThrow(
      "Ollama Cloud child manager is closed",
    );
  });
});
