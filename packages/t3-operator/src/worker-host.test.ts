import { afterEach, expect, test } from "bun:test";
import { T3McpClient, T3McpError } from "./mcp-client.ts";
import { CODING_WORKER_POLICY, codingWorkerHost } from "./worker-host.ts";

const target = { projectId: "project-synthetic", instanceId: "claude", model: "claude-model" };
const receipt = {
  threadId: "worker-thread",
  projectId: target.projectId,
  modelSelection: { instanceId: target.instanceId, model: target.model },
  runtimeMode: "approval-required",
  interactionMode: "default",
  workerPolicy: CODING_WORKER_POLICY,
  resumed: false,
};
const lookupPolicy = { version: 1, kind: "lookup", tools: ["Read"] };

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

/** A synthetic T3 /mcp endpoint that answers each tool from `replies`. */
function fakeT3(replies: Record<string, unknown>) {
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const message = (await request.json()) as {
        id?: number;
        method: string;
        params?: { name: string; arguments: Record<string, unknown> };
      };
      const headers = { "content-type": "application/json", "mcp-session-id": "s1" };
      if (message.id === undefined) return new Response(null, { status: 202, headers });
      if (message.method !== "tools/call")
        return Response.json({ jsonrpc: "2.0", id: message.id, result: {} }, { headers });
      const { name, arguments: args } = message.params!;
      calls.push({ tool: name, args });
      const reply = replies[name] ?? {};
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            structuredContent: reply,
            content: [{ type: "text", text: JSON.stringify(reply) }],
          },
        },
        { headers },
      );
    },
  });
  const client = new T3McpClient({
    origin: `http://127.0.0.1:${server.port}`,
    accessToken: () => "synthetic-token",
  });
  return { host: codingWorkerHost(client, target), calls };
}

const capabilities = (providers: unknown[], workerNamespace: unknown = "namespace-a") => ({
  orchestrator_capabilities: { providers, workerNamespace },
});
const coding = [{ providerInstanceId: "claude", workerPolicies: [CODING_WORKER_POLICY] }];

test("the binding needs the exact coding policy on the configured instance and a namespace", async () => {
  {
    const { host } = fakeT3(capabilities(coding));
    expect(await host.binding()).toEqual({ ...target, namespace: "namespace-a" });
    server!.stop(true);
  }
  for (const reply of [
    { orchestrator_capabilities: { providers: coding } },
    capabilities(coding, ""),
    capabilities([{ providerInstanceId: "claude" }]),
    capabilities([{ providerInstanceId: "claude", workerPolicies: [lookupPolicy] }]),
    capabilities([{ providerInstanceId: "codex", workerPolicies: [CODING_WORKER_POLICY] }]),
    capabilities([
      {
        providerInstanceId: "claude",
        workerPolicies: [{ ...CODING_WORKER_POLICY, tools: ["Read", "Edit", "Write", "Bash"] }],
      },
    ]),
  ]) {
    const { host } = fakeT3(reply);
    expect(await host.binding()).toBeUndefined();
    server!.stop(true);
  }
});

const shell = {
  thread: { threadId: "worker-thread", projectId: target.projectId, archived: false, runCount: 0 },
};

test("a matching receipt yields the thread without sending anything", async () => {
  const { host, calls } = fakeT3({ t3_worker_launch: receipt, t3_thread_read: shell });
  expect(await host.launch("overseer-worker:job", "Overseer coding job")).toBe("worker-thread");
  expect(calls.map(({ tool }) => tool)).toEqual(["t3_worker_launch", "t3_thread_read"]);
  expect(calls.slice(0, 1)).toEqual([
    {
      tool: "t3_worker_launch",
      args: {
        clientRequestId: "overseer-worker:job",
        projectId: target.projectId,
        title: "Overseer coding job",
        modelSelection: { instanceId: "claude", model: "claude-model" },
        workerPolicy: CODING_WORKER_POLICY,
      },
    },
  ]);
});

test("any difference in the receipt or thread fails definitely and leaves the thread alone", async () => {
  for (const change of [
    { workerPolicy: lookupPolicy },
    { workerPolicy: { ...CODING_WORKER_POLICY, tools: ["Read", "Edit", "Write", "Bash"] } },
    { projectId: "other-project" },
    { modelSelection: { instanceId: "codex", model: target.model } },
    { runtimeMode: "full-access" },
    { interactionMode: "plan" },
    { resumed: undefined },
  ]) {
    const { host, calls } = fakeT3({ t3_worker_launch: { ...receipt, ...change } });
    const error = await host.launch("overseer-worker:job", "Overseer coding job").catch((e) => e);
    expect(error).toBeInstanceOf(T3McpError);
    expect((error as T3McpError).kind).toBe("definite");
    expect(calls.map(({ tool }) => tool)).toEqual(["t3_worker_launch"]);
    server!.stop(true);
  }
  for (const thread of [
    { ...shell.thread, threadId: "other-thread" },
    { ...shell.thread, projectId: "other-project" },
    { ...shell.thread, archived: true },
    { ...shell.thread, archived: undefined },
    { ...shell.thread, runCount: undefined },
    { ...shell.thread, runCount: 1 },
  ]) {
    const { host, calls } = fakeT3({ t3_worker_launch: receipt, t3_thread_read: { thread } });
    const error = await host.launch("overseer-worker:job", "Overseer coding job").catch((e) => e);
    expect((error as T3McpError).kind).toBe("definite");
    expect(calls.map(({ tool }) => tool)).toEqual(["t3_worker_launch", "t3_thread_read"]);
    server!.stop(true);
  }
  // A resumed launch may already have run.
  const { host } = fakeT3({
    t3_worker_launch: { ...receipt, resumed: true },
    t3_thread_read: { thread: { ...shell.thread, runCount: 1 } },
  });
  expect(await host.launch("overseer-worker:job", "Overseer coding job")).toBe("worker-thread");
});

const ack = {
  threadId: "worker-thread",
  messageId: "message-1",
  runId: "run-1",
  delivery: "started",
};

test("only a complete acknowledgement for this thread counts as sent", async () => {
  for (const [reply, sent] of [
    [ack, true],
    [{ ...ack, runId: null, delivery: "queued" }, true],
    [{}, false],
    [{ ...ack, threadId: undefined }, false],
    [{ ...ack, threadId: "other-thread" }, false],
    [{ ...ack, messageId: "" }, false],
    [{ ...ack, runId: undefined }, false],
    [{ ...ack, delivery: undefined }, false],
  ] as const) {
    const { host } = fakeT3({ t3_thread_send: reply });
    const error = await host.send("worker-thread", "Run lint", "send-id").catch((e) => e);
    if (sent) expect(error).toBeUndefined();
    else expect((error as T3McpError).kind).toBe("ambiguous");
    server!.stop(true);
  }
});

test("follow-ups use T3's ordinary thread tools with their own request ids", async () => {
  // T3 returns items oldest first, even for the newest page.
  const { host, calls } = fakeT3({
    t3_thread_send: ack,
    t3_thread_read: {
      thread: { threadId: "worker-thread", projectId: target.projectId, status: "running" },
      items: [
        { type: "assistant_message", text: "Earlier reply" },
        { type: "assistant_message", text: "Latest reply" },
        { type: "user_message", text: "Run lint" },
      ],
    },
  });
  await host.send("worker-thread", "Run lint", "send-id");
  expect(await host.read("worker-thread")).toEqual({
    status: "running",
    running: true,
    latest: "Latest reply",
  });
  await host.interrupt("worker-thread", "cancel-id");
  expect(calls.map(({ tool }) => tool)).toEqual([
    "t3_thread_send",
    "t3_thread_read",
    "t3_thread_interrupt",
  ]);
  expect(calls).toEqual([
    {
      tool: "t3_thread_send",
      args: {
        threadId: "worker-thread",
        message: "Run lint",
        clientRequestId: "send-id",
        mode: "auto",
      },
    },
    { tool: "t3_thread_read", args: { threadId: "worker-thread", view: "activity", limit: 20 } },
    {
      tool: "t3_thread_interrupt",
      args: {
        threadId: "worker-thread",
        clientRequestId: "cancel-id",
        reason: "Cancelled from Overseer",
        stop: true,
      },
    },
  ]);
});

test("a thread counts as stopped only once it is settled with no active run", async () => {
  for (const [thread, running] of [
    [{ status: "running" }, true],
    [{ status: "idle", activeRunId: "run-1" }, true],
    [{}, true],
    [{ status: "interrupted", activeRunId: null }, false],
    [{ status: "idle" }, false],
  ] as const) {
    const { host } = fakeT3({
      t3_thread_read: {
        thread: { threadId: "worker-thread", projectId: target.projectId, ...thread },
        items: [],
      },
    });
    expect((await host.read("worker-thread")).running).toBe(running);
    server!.stop(true);
  }
});

test("a read that names another thread or project is refused, even when it looks settled", async () => {
  for (const thread of [
    { threadId: "other-thread", projectId: target.projectId },
    { threadId: "worker-thread", projectId: "other-project" },
    {},
    undefined,
  ]) {
    const { host } = fakeT3({
      t3_thread_read: {
        ...(thread ? { thread: { ...thread, status: "completed" } } : {}),
        items: [{ type: "assistant_message", text: "Not ours" }],
      },
    });
    await expect(host.read("worker-thread")).rejects.toMatchObject({ kind: "definite" });
    server!.stop(true);
  }
});
