import { describe, expect, test } from "bun:test";
import { T3McpError } from "./mcp-client.ts";
import { CodingThreadChanged, codingWorkerHost, type CodingWorkerTarget } from "./worker-host.ts";

const target = {
  projectId: "project-synthetic",
  instanceId: "claudeAgent",
  model: "claude-haiku-5-5",
};
const namespace = "stock-full-access:connection-a";
const modelSelection = { instanceId: target.instanceId, model: target.model };
const modes = { runtimeMode: "full-access", interactionMode: "default" };
const provider = {
  providerInstanceId: target.instanceId,
  canRunChildTask: true,
  models: [{ id: target.model }],
};
const capabilities = { ...modes, providers: [provider] };
const threadId = "worker-thread";
const receipt = {
  threadId,
  projectId: target.projectId,
  modelSelection,
  runId: null,
  status: null,
};
const thread = {
  threadId,
  projectId: target.projectId,
  providerInstanceId: target.instanceId,
  model: target.model,
  ...modes,
  archived: false,
  status: "idle",
  activeRunId: null,
  latestRunId: null,
  runCount: 0,
};
const ack = {
  threadId,
  messageId: "message-1",
  runId: "run-1",
  status: "running",
  delivery: "started",
};
const stop = { threadId, runId: "run-1", status: "interrupt_requested" };
const check = { tool: "t3_thread_read", args: { threadId, limit: 1 } };

/** Script stock MCP replies in call order, including lost responses. */
function fakeT3(replies: unknown[], connection = namespace, worker: CodingWorkerTarget = target) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const client = {
    async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
      calls.push({ tool, args });
      const reply = replies.shift();
      if (reply === undefined) throw new Error(`Unexpected call to ${tool}`);
      if (reply instanceof Error) throw reply;
      return reply as T;
    },
  };
  return { host: codingWorkerHost(client, worker, connection), calls };
}

const astra = {
  projectId: target.projectId,
  instanceId: "codex",
  model: "gpt-6.3-astra",
  reasoningEffort: "high",
} as const;
const high = { id: "reasoningEffort", value: "high" };
const standard = { id: "serviceTier", value: "default" };
const effortOption = { id: high.id, values: ["medium", "high"], default: "medium" };
const tierOption = { id: standard.id, values: ["default", "priority"], default: "priority" };
const catalog = (options: unknown) => ({
  ...modes,
  providers: [
    {
      ...provider,
      providerInstanceId: astra.instanceId,
      models: [
        { id: astra.model, options },
        { id: "other", options: [effortOption] },
      ],
    },
  ],
});
const astraSelection = {
  instanceId: astra.instanceId,
  model: astra.model,
  options: [high, standard],
};
const astraThread = {
  thread: { ...thread, providerInstanceId: astra.instanceId, model: astra.model },
};
const configuration = { threadId, ...modes, modelSelection: astraSelection };
const configureRead = { tool: "t3_thread_configure", args: { threadId } };
const fakeAstra = (replies: unknown[]) => fakeT3(replies, namespace, astra);

test("Astra requires exact reasoning support on the selected model before launch", async () => {
  for (const options of [
    undefined,
    [],
    [{ id: "effort", values: ["high"] }],
    [{ id: high.id, values: ["xhigh", "HIGH"], default: "high" }],
    [{ id: high.id, values: "high" }],
    [effortOption, { id: high.id, values: ["medium"] }],
  ]) {
    const { host, calls } = fakeAstra([catalog(options)]);
    expect(await host.binding()).toMatchObject({ canSend: false });
    await expect(host.launch("id", "job")).rejects.toMatchObject({ kind: "definite" });
    await expect(host.send(threadId, "Task", "id")).rejects.toMatchObject({ kind: "definite" });
    expect(calls.map(({ tool }) => tool)).toEqual(["orchestrator_capabilities"]);
  }
});

test("Astra launches at high with the default tier when advertised and checks the effective selection", async () => {
  for (const tier of [true, false]) {
    const expected = { ...astraSelection, options: tier ? [high, standard] : [high] };
    const config = { ...configuration, modelSelection: expected };
    const { host, calls } = fakeAstra([
      catalog(tier ? [effortOption, tierOption] : [effortOption]),
      { ...receipt, modelSelection: expected },
      astraThread,
      config,
      astraThread,
      config,
      ack,
    ]);
    expect(await host.binding()).toMatchObject({ ...astra, canSend: true });
    expect(await host.launch("id", "Job")).toBe(threadId);
    await host.send(threadId, "Run lint", "send");
    expect(calls[1]?.tool).toBe("t3_thread_launch");
    expect(calls[1]?.args.modelSelection).toEqual(expected);
    expect(calls.slice(2, 6)).toEqual([check, configureRead, check, configureRead]);
    expect(calls[6]?.tool).toBe("t3_thread_send");
  }
});

test("missing or changed worker options invalidate both the receipt and later thread checks", async () => {
  for (const options of [
    null,
    [standard],
    [high],
    [high, { ...standard, value: "priority" }],
    [{ ...high, value: "medium" }, standard],
    [high, { ...high, value: "medium" }, standard],
  ]) {
    const changed = { ...astraSelection, options };
    const read = [astraThread, { ...configuration, modelSelection: changed }];
    const { host, calls } = fakeAstra([
      catalog([effortOption, tierOption]),
      { ...receipt, modelSelection: changed },
      { ...receipt, modelSelection: astraSelection },
      ...read,
      ...read,
      ...read,
      ...read,
    ]);
    await host.binding();
    await expect(host.launch("1", "Job")).rejects.toMatchObject({ kind: "definite" });
    expect(calls).toHaveLength(2);
    await expect(host.launch("2", "Job")).rejects.toBeInstanceOf(CodingThreadChanged);
    await expect(host.read(threadId)).rejects.toBeInstanceOf(CodingThreadChanged);
    await expect(host.send(threadId, "Run lint", "send")).rejects.toBeInstanceOf(
      CodingThreadChanged,
    );
    await expect(host.interrupt(threadId, "cancel")).rejects.toBeInstanceOf(CodingThreadChanged);
    expect(
      calls.slice(3).every(({ tool }) => tool === check.tool || tool === configureRead.tool),
    ).toBe(true);
  }
});

test("offline jobs still check effort and a lost preflight remains retryable", async () => {
  const { host, calls } = fakeAstra([
    catalog([]),
    astraThread,
    configuration,
    astraThread,
    { ...configuration, threadId: "other" },
    catalog([effortOption]),
    astraThread,
    new T3McpError("Timeout", "ambiguous"),
  ]);
  expect(await host.binding()).toMatchObject({ canSend: false });
  expect((await host.read(threadId)).status).toBe("idle");
  await expect(host.interrupt(threadId, "cancel")).rejects.toBeInstanceOf(CodingThreadChanged);
  expect(await host.binding()).toMatchObject({ canSend: true });
  await expect(host.send(threadId, "Task", "id")).rejects.toMatchObject({
    kind: "definite",
    code: "unreachable",
  });
  expect(calls.at(-1)).toEqual(configureRead);
});

test("binding uses the caller's connection identity and the advertised instance, model and modes", async () => {
  const { host, calls } = fakeT3([capabilities]);
  expect(await host.binding()).toEqual({ ...target, namespace, canSend: true });
  expect(calls).toEqual([{ tool: "orchestrator_capabilities", args: {} }]);
  expect(await fakeT3([], "").host.binding()).toBeUndefined();

  for (const reply of [
    {},
    { ...capabilities, runtimeMode: "approval-required" },
    { ...capabilities, interactionMode: "plan" },
  ]) {
    expect(await fakeT3([reply]).host.binding()).toBeUndefined();
  }
});

test("a provider outage or hidden model keeps the binding for status and cancellation", async () => {
  for (const reply of [
    { ...modes, providers: [{ ...provider, providerInstanceId: "codex" }] },
    { ...modes, providers: [{ ...provider, canRunChildTask: false }] },
    { ...modes, providers: [{ ...provider, runtimeModes: ["auto"] }] },
    { ...modes, providers: [{ ...provider, models: [{ id: "other", label: target.model }] }] },
  ]) {
    expect(await fakeT3([reply]).host.binding()).toEqual({ ...target, namespace, canSend: false });
  }
});

test("a truncated catalog triggers one search, still requiring an exact match on the same instance", async () => {
  const truncated = { ...modes, providers: [{ ...provider, models: [], omittedModels: 1 }] };
  const { host, calls } = fakeT3([truncated, capabilities]);
  expect(await host.binding()).toEqual({ ...target, namespace, canSend: true });
  expect(calls).toEqual([
    { tool: "orchestrator_capabilities", args: {} },
    { tool: "orchestrator_capabilities", args: { search: target.model } },
  ]);
  for (const result of [
    truncated,
    { ...modes, providers: [{ ...provider, providerInstanceId: "other" }] },
    { ...modes, providers: [{ ...provider, models: [{ id: target.model + "-other" }] }] },
  ]) {
    expect(await fakeT3([truncated, result]).host.binding()).toEqual({
      ...target,
      namespace,
      canSend: false,
    });
  }
  expect(
    await fakeT3([truncated, { ...capabilities, runtimeMode: "auto" }]).host.binding(),
  ).toBeUndefined();
});

test("Haiku launches idle with full access and no added options or configuration reads", async () => {
  for (const options of [undefined, null, [], [{ id: "fastMode", value: false }]]) {
    const { host, calls } = fakeT3([
      capabilities,
      { ...receipt, modelSelection: { ...modelSelection, options } },
      { thread },
    ]);
    expect(await host.binding()).toMatchObject({ canSend: true });
    expect(await host.launch("overseer-worker:job", "Overseer coding job")).toBe(threadId);
    expect(calls).toEqual([
      { tool: "orchestrator_capabilities", args: {} },
      {
        tool: "t3_thread_launch",
        args: {
          clientRequestId: "overseer-worker:job",
          projectId: target.projectId,
          title: "Overseer coding job",
          modelSelection,
          ...modes,
        },
      },
      check,
    ]);
  }
});

test("an unidentified launch is ambiguous and a contradictory receipt is refused", async () => {
  await expect(fakeT3([{}]).host.launch("launch-id", "Job")).rejects.toMatchObject({
    kind: "ambiguous",
  });
  for (const change of [
    { projectId: "other-project" },
    { modelSelection: undefined },
    { modelSelection: { ...modelSelection, instanceId: "codex" } },
    { modelSelection: { ...modelSelection, model: "other-model" } },
    { runId: "run-1" },
    { status: "running" },
    { status: undefined },
    { runId: undefined },
  ]) {
    const { host, calls } = fakeT3([{ ...receipt, ...change }]);
    await expect(host.launch("launch-id", "Job")).rejects.toMatchObject({ kind: "definite" });
    expect(calls.map(({ tool }) => tool)).toEqual(["t3_thread_launch"]);
  }
});

test("launch refuses a used or unsettled thread, even on a replay", async () => {
  for (const change of [
    { runCount: 1 },
    { runCount: undefined },
    { status: "running" },
    { status: "completed" },
    { activeRunId: "run-1" },
    { activeRunId: undefined },
    { latestRunId: "run-1" },
  ]) {
    const { host, calls } = fakeT3([receipt, { thread: { ...thread, ...change } }]);
    await expect(host.launch("launch-id", "Job")).rejects.toMatchObject({ kind: "definite" });
    expect(calls.map(({ tool }) => tool)).toEqual(["t3_thread_launch", "t3_thread_read"]);
  }
});

test("a mismatched read never yields a job, exposes a reply, sends or stops", async () => {
  for (const change of [
    { threadId: "other-thread" },
    { projectId: "other-project" },
    { providerInstanceId: "codex" },
    { model: "other-model" },
    { runtimeMode: "approval-required" },
    { interactionMode: "plan" },
    { runtimeMode: undefined },
    { archived: true },
    { archived: undefined },
    { readOnly: true },
    { movedTo: { environmentId: "asgard", label: "Asgard", threadId: "continued-thread" } },
    undefined,
  ]) {
    const wrong = {
      thread: change ? { ...thread, ...change } : undefined,
      items: [{ type: "assistant_message", text: "Not ours" }],
    };
    const { host, calls } = fakeT3([receipt, wrong, wrong, wrong, wrong]);
    await expect(host.launch("launch-id", "Job")).rejects.toMatchObject({ kind: "definite" });
    await expect(host.read(threadId)).rejects.toMatchObject({ kind: "definite" });
    await expect(host.send(threadId, "Run lint", "send-id")).rejects.toMatchObject({
      kind: "definite",
    });
    await expect(host.interrupt(threadId, "cancel-id")).rejects.toMatchObject({ kind: "definite" });
    expect(calls.slice(1).map(({ tool }) => tool)).toEqual(Array(4).fill("t3_thread_read"));
  }
});

const page = (createdBy: string, earlierPosition: number | null = null, latestRunId = "run-1") => ({
  thread: { ...thread, status: "running", activeRunId: latestRunId, latestRunId },
  items: [
    { type: "user_message", createdBy, text: "D" },
    { type: "assistant_message", createdBy: "agent", text: "D" },
  ],
  earlierPosition,
});

describe("an interrupt of one run only", () => {
  const ours = page("agent");
  const over = { ...ours, thread: { ...ours.thread, activeRunId: null, status: "completed" } };

  test.each<[string, unknown[], boolean]>([
    ["goes out while that runs and only Overseer has written", [ours, ours, ours, stop], true],
    ["stays back if the owner wrote long ago", [page("agent", 40), page("user", 10)], false],
    ["stays back if the owner writes just then", [ours, ours, page("user")], false],
    ["stays back if that has just ended", [ours, ours, over], false],
    ["stays back if another run has just begun", [ours, ours, page("agent", null, "run-2")], false],
  ])("%s", async (_what, replies, isSent) => {
    const { host, calls } = fakeT3(replies);
    let committed = 0;
    const commit = () => {
      committed += 1;
      // Nothing is awaited between this and the request.
      expect(calls).toHaveLength(3);
    };
    await host.interrupt(threadId, "stop-id", { runId: "run-1", commit });
    expect(committed).toBe(isSent ? 1 : 0);
    expect(calls.some(({ tool }) => tool === "t3_thread_interrupt")).toBe(isSent);
    expect(replies).toEqual([]);
  });

  test("reads back through all messages", async () => {
    const { host, calls } = fakeT3([page("agent", 40), page("user", 10)]);
    await host.interrupt(threadId, "stop-id", { runId: "run-1", commit() {} });
    expect(calls.map(({ args }) => args["beforePosition"])).toEqual([undefined, 40]);
  });
});

test("a deleted thread is no longer a valid job for reads, sends or cancellation", async () => {
  const missing = new T3McpError("Thread not found", "definite", "thread_not_found");
  const { host, calls } = fakeT3([missing, missing, missing]);
  await expect(host.read(threadId)).rejects.toBeInstanceOf(CodingThreadChanged);
  await expect(host.send(threadId, "Run lint", "send-id")).rejects.toBeInstanceOf(
    CodingThreadChanged,
  );
  await expect(host.interrupt(threadId, "stop-id")).rejects.toBeInstanceOf(CodingThreadChanged);
  expect(calls.map(({ tool }) => tool)).toEqual(Array(3).fill("t3_thread_read"));
});

test("a caller can withdraw an instruction after the thread read and before the send", async () => {
  const { host, calls } = fakeT3([{ thread }, ack]);
  await expect(
    host.send(threadId, "Run lint", "send-id", () => {
      expect(calls).toEqual([check]);
      throw new Error("Reset");
    }),
  ).rejects.toThrow("Reset");
  expect(calls).toEqual([check]);
});

test("a run that ended before speaking never repeats a previous run's answer", async () => {
  const { host } = fakeT3([
    {
      thread: { ...thread, status: "failed", latestRunId: "run-2", runCount: 2 },
      items: [
        { type: "assistant_message", runId: "run-1", text: "The first job succeeded." },
        { type: "user_message", runId: "run-2", text: "Now do another." },
        { type: "error", runId: "run-2", text: "Failed before speaking." },
      ],
    },
  ]);
  expect((await host.read(threadId)).latest).toBeUndefined();
});

test("send and stop recheck the current thread and keep their own request ids", async () => {
  const running = {
    thread: {
      ...thread,
      status: "running",
      activeRunId: "run-1",
      latestRunId: "run-1",
      runCount: 1,
    },
    items: [
      { type: "assistant_message", text: "Earlier reply" },
      { type: "assistant_message", runId: "run-1", text: "Latest reply" },
      { type: "user_message", text: "Run lint" },
    ],
  };
  const { host, calls } = fakeT3([
    running,
    { ...ack, delivery: "steered" },
    running,
    running,
    stop,
  ]);
  await host.send(threadId, "Run lint", "send-id");
  expect(await host.read(threadId)).toEqual({
    status: "running",
    running: true,
    latest: "Latest reply",
    runId: "run-1",
  });
  await host.interrupt(threadId, "cancel-id");
  expect(calls).toEqual([
    check,
    {
      tool: "t3_thread_send",
      args: { threadId, message: "Run lint", clientRequestId: "send-id", mode: "auto" },
    },
    { tool: "t3_thread_read", args: { threadId, view: "activity", limit: 20 } },
    check,
    {
      tool: "t3_thread_interrupt",
      args: {
        threadId,
        clientRequestId: "cancel-id",
        reason: "Cancelled from Overseer",
        stop: true,
      },
    },
  ]);
});

test("a lost preflight read is definitely unsent, a lost send reply is ambiguous", async () => {
  const lost = new T3McpError("Timeout", "ambiguous");
  const { host, calls } = fakeT3([lost, { thread }, lost]);
  await expect(host.send(threadId, "Run lint", "send-id")).rejects.toMatchObject({
    kind: "definite",
    code: "unreachable",
  });
  expect(calls).toEqual([check]);
  await expect(host.send(threadId, "Run lint", "send-id")).rejects.toMatchObject({
    kind: "ambiguous",
  });
});

test("a refused preflight read cannot settle an earlier unconfirmed send", async () => {
  const failed = new T3McpError("Read failed", "definite", "orchestration_error");
  const { host, calls } = fakeT3([failed]);
  await expect(host.send(threadId, "Run lint", "send-id")).rejects.toMatchObject({
    kind: "definite",
    code: "unreachable",
  });
  expect(calls).toEqual([check]);
});

test("only complete stock send acknowledgements count as sent", async () => {
  for (const reply of [ack, { ...ack, delivery: "queued", status: "queued" }]) {
    await fakeT3([{ thread }, reply]).host.send(threadId, "Run lint", "send-id");
  }
  for (const reply of [
    {},
    { ...ack, threadId: "other-thread" },
    { ...ack, messageId: "" },
    { ...ack, runId: null, delivery: "queued" },
    { ...ack, runId: undefined },
    { ...ack, status: "unknown" },
    { ...ack, delivery: "unknown" },
    { ...ack, delivery: undefined },
  ]) {
    const { host } = fakeT3([{ thread }, reply]);
    await expect(host.send(threadId, "Run lint", "send-id")).rejects.toMatchObject({
      kind: "ambiguous",
    });
  }
});

test("stop requires a matching stock acknowledgement", async () => {
  await fakeT3([{ thread }, { threadId, runId: null, status: "no_active_run" }]).host.interrupt(
    threadId,
    "cancel-id",
  );
  for (const reply of [
    {},
    { ...stop, threadId: "other-thread" },
    { ...stop, runId: null },
    { ...stop, status: "unknown" },
    { ...stop, status: "no_active_run" },
  ]) {
    const { host } = fakeT3([{ thread }, reply]);
    await expect(host.interrupt(threadId, "cancel-id")).rejects.toMatchObject({
      kind: "ambiguous",
    });
  }
});

test("only a settled read with explicitly no active run counts as stopped", async () => {
  for (const [change, running] of [
    [{ status: "running" }, true],
    [{ status: "idle", activeRunId: "run-1" }, true],
    [{ status: undefined }, true],
    [{ status: "completed", activeRunId: undefined }, true],
    [{ status: "interrupted" }, false],
    [{ status: "idle" }, false],
  ] as const) {
    const { host } = fakeT3([{ thread: { ...thread, ...change } }]);
    expect((await host.read(threadId)).running).toBe(running);
  }
});

test("a question that T3 still counts is read, whatever the status of its thread", async () => {
  const running = { ...thread, status: "running", activeRunId: "run", latestRunId: "run" };
  const asking = { thread: { ...running, pendingRequestCount: 1 } };
  const question = { requestId: "pending", prompt: "Which color?" };
  const { host } = fakeT3([asking, { requestIds: ["pending"] }, question]);
  expect((await host.read(threadId)).questions).toEqual([question]);
  const { host: answered } = fakeT3([{ thread: { ...running, pendingRequestCount: 0 } }]);
  expect((await answered.read(threadId)).questions).toEqual([]);
});

test("nothing shows that a question is gone unless T3 gives a count or a whole list", async () => {
  const running = { ...thread, status: "running", activeRunId: "run", latestRunId: "run" };
  const { host } = fakeT3([{ thread: running }]);
  expect(await host.read(threadId)).not.toHaveProperty("questions");
  for (const list of [
    {},
    { requestIds: "pending" },
    { requestIds: ["pending", " "] },
    { requestIds: [null] },
    { requests: [{}] },
    { requests: [null] },
    { requests: {} },
    { requests: "pending" },
  ]) {
    const { host: unclear } = fakeT3([{ thread: { ...running, pendingRequestCount: 1 } }, list]);
    const read = await unclear.read(threadId);
    expect(read).toMatchObject({ status: "running", running: true });
    expect(read).not.toHaveProperty("questions");
  }
});

test("waiting reads structured questions and answers only a still pending question", async () => {
  const waiting = {
    thread: { ...thread, status: "waiting", activeRunId: "run", latestRunId: "run" },
  };
  const requestId = "pending";
  const request = {
    requestId,
    questions: [{ id: "color", question: "Which color?", options: [{ label: "Blue" }] }],
  };
  const { host, calls } = fakeT3([
    waiting,
    { requests: [{ requestId }] },
    request,
    waiting,
    { requestIds: [requestId] },
    request,
    {},
    waiting,
    { requestIds: [] },
  ]);
  expect(await host.read(threadId)).toMatchObject({ running: true, questions: [request] });
  const answers = { color: "Blue" };
  expect(await host.answer!(threadId, requestId, answers, () => true)).toBe(true);
  expect(calls.at(-1)).toEqual({
    tool: "t3_pending_request",
    args: { action: "respond", threadId, requestId, answers },
  });
  expect(await host.answer!(threadId, requestId, answers, () => true)).toBe(false);
  expect(calls.filter(({ args }) => args.action === "respond")).toHaveLength(1);
});
