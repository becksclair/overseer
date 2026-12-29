import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { until } from "@overseer/test-support";
import { T3McpClient, T3OperatorManager } from "./index.ts";
import { type OperatorTarget } from "@overseer/operator-contract";

type Item = {
  position: number;
  itemId: string;
  runId: string | null;
  type: string;
  status: string;
  text?: string;
  title?: string;
  messageId?: string;
  visibility?: string;
  sourceThreadId?: string;
};
type Thread = {
  threadId: string;
  projectId: string;
  status: string;
  latestRunId: string | null;
  activeRunId: string | null;
  runCount: number;
  pendingRequestCount: number;
  pendingBackgroundTasks: unknown[];
  blockedOnThreadWait: boolean;
  archived: boolean;
  settled: boolean;
};
type Call = { tool: string; args: Record<string, any> };

type Reply = Record<string, unknown> | { error: string; code?: string } | { httpStatus: number };
type Override = (args: Record<string, any>) => Reply | Promise<Reply> | undefined;

const PROJECT = "project-1";
const unavailable = () => ({ httpStatus: 503 });
const MODEL = { instanceId: "codex", model: "gpt-6.1-terra", options: [] };

function fakeT3() {
  const thread: Thread = {
    threadId: "thread-1",
    projectId: PROJECT,
    status: "idle",
    latestRunId: null,
    activeRunId: null,
    runCount: 0,
    pendingRequestCount: 0,
    pendingBackgroundTasks: [],
    blockedOnThreadWait: false,
    archived: false,
    settled: false,
  };
  const items: Item[] = [];
  const questions = new Map<string, unknown[]>();
  const calls: Call[] = [];
  const overrides = new Map<string, Override[]>();
  const uploads: Array<{ mime: string | null; bytes: Buffer }> = [];
  let latestRunStart: string;
  let position = 0;

  const handle = async (tool: string, args: Record<string, any>): Promise<Reply> => {
    const override = overrides.get(tool)?.shift();
    const overridden = await override?.(args);
    if (overridden) return overridden;
    switch (tool) {
      case "t3_attachment_prepare_upload":
        return { attachmentId: `pending-${uploads.length}`, relativeUrl: "/upload" };
      case "t3_thread_launch":
        return { threadId: thread.threadId, projectId: thread.projectId };
      case "t3_thread_read": {
        if (args.view !== "activity") return { thread, items: [] };
        const textPage = (item: Item) => {
          const offset = args.textOffset ?? 0;
          const end = offset + (args.maxCharsPerItem ?? Infinity);
          if (!item.text || (offset === 0 && item.text.length <= end)) return item;
          return {
            ...item,
            text: item.text.slice(offset, end),
            textTruncated: item.text.length > end,
            nextTextOffset: item.text.length > end ? end : null,
          };
        };
        if (args.itemId)
          return {
            thread,
            items: items.filter((item) => item.itemId === args.itemId).map(textPage),
          };
        if (args.afterPosition === undefined) {
          const older =
            args.beforePosition === undefined
              ? items
              : items.filter((item) => item.position < args.beforePosition);
          const page = older.slice(-(args.limit ?? 50));
          return {
            thread,
            items: page.toReversed(),
            nextPosition: items.at(-1)?.position ?? null,
            earlierPosition: page.length < older.length ? (page[0]?.position ?? null) : null,
          };
        }
        const after = items.filter((item) => item.position > args.afterPosition);
        return {
          thread,
          recentRuns:
            args.runLimit > 0 && thread.latestRunId
              ? [{ runId: thread.latestRunId, requestedAt: latestRunStart }]
              : [],
          items: after.map(textPage),
          nextPosition: after.at(-1)?.position ?? null,
          hasMore: false,
        };
      }
      case "t3_thread_send":
        return { messageId: `message:${args.clientRequestId}`, delivery: "started" };
      case "t3_thread_interrupt":
        return thread.activeRunId
          ? { status: "interrupt_requested", runId: thread.activeRunId }
          : { status: "no_active_run", runId: null };
      case "t3_pending_request":
        if (args.action === "list") return { requestIds: [...questions.keys()] };
        if (args.action === "read")
          return { requestId: args.requestId, questions: questions.get(args.requestId) ?? [] };
        questions.delete(args.requestId);
        thread.pendingRequestCount = questions.size;
        return { sequence: 1 };
      case "t3_thread_organize":
        if (args.action === "archive") thread.archived = true;
        if (args.action === "unarchive") thread.archived = false;
        if (args.action === "settle") thread.settled = true;
        return { sequence: 1 };
      case "orchestrator_capabilities":
        return {
          providers: [
            {
              providerInstanceId: "codex",
              displayName: "Codex",
              models: [
                { id: "gpt-6.1-terra", options: [{ id: "reasoningEffort", values: ["low"] }] },
              ],
              constraints: [],
            },
            {
              providerInstanceId: "grok",
              displayName: "Grok",
              models: [{ id: "grok-build" }],
              constraints: ["Provider instance is disabled."],
            },
          ],
        };
      default:
        return { error: `unknown tool ${tool}` };
    }
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/upload") {
        uploads.push({
          mime: request.headers.get("content-type"),
          bytes: Buffer.from(await request.arrayBuffer()),
        });
        return new Response(null, { status: 204 });
      }
      const message = (await request.json()) as {
        id?: number;
        method: string;
        params?: { name: string; arguments: Record<string, any> };
      };
      const headers = { "content-type": "application/json", "mcp-session-id": "session-1" };
      if (message.id === undefined) return new Response(null, { status: 202, headers });
      if (message.method !== "tools/call")
        return Response.json({ jsonrpc: "2.0", id: message.id, result: {} }, { headers });
      const { name, arguments: args } = message.params!;
      calls.push({ tool: name, args });
      const reply = await handle(name, args);
      // A 404 is T3's reply to a session it no longer knows; other statuses are opaque failures.
      if ("httpStatus" in reply && reply.httpStatus === 404)
        return Response.json(
          {
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32600,
              message:
                "Unknown or expired MCP-Session-Id; send initialize without an MCP-Session-Id header to start a new session",
            },
          },
          { status: 404 },
        );
      if ("httpStatus" in reply) return new Response("boom", { status: Number(reply.httpStatus) });
      const result =
        "error" in reply
          ? {
              isError: true,
              content: [
                { type: "text", text: JSON.stringify({ code: reply.code, message: reply.error }) },
              ],
            }
          : { structuredContent: reply };
      return Response.json({ jsonrpc: "2.0", id: message.id, result }, { headers });
    },
  });

  return {
    thread,
    calls,
    questions,
    uploads,
    stop: () => server.stop(true),
    override(tool: string, ...replies: Override[]) {
      overrides.set(tool, [...(overrides.get(tool) ?? []), ...replies]);
    },
    item(runId: string | null, type: string, status: string, text?: string): Item {
      const item: Item = {
        position: ++position,
        itemId: `item-${position}`,
        runId,
        type,
        status,
        text,
        visibility: "local",
        sourceThreadId: thread.threadId,
      };
      items.push(item);
      return item;
    },
    startRun(runId: string, requestedAt = "2026-01-01T00:00:00.000Z") {
      latestRunStart = requestedAt;
      thread.latestRunId = runId;
      thread.activeRunId = runId;
      thread.status = "running";
      thread.runCount += 1;
    },
    finishRun(status = "completed") {
      thread.activeRunId = null;
      thread.status = status;
    },
    manager() {
      const client = new T3McpClient({
        origin: `http://127.0.0.1:${server.port}`,
        accessToken: () => "token",
      });
      return new T3OperatorManager({
        client,
        projectId: PROJECT,
        settlePollMs: 5,
      });
    },
  };
}

let current: ReturnType<typeof fakeT3> | undefined;
afterEach(() => {
  current?.stop();
  current = undefined;
});
const setup = () => (current = fakeT3());
const target: OperatorTarget = { projectId: PROJECT, threadId: "thread-1", model: MODEL };

describe("T3OperatorManager", () => {
  test("launches one report from the source project's remote default with images, full evidence and chosen effort", async () => {
    const t3 = setup();
    const scratch = await mkdtemp(join(tmpdir(), "overseer-report-"));
    const project = await realpath(scratch);
    const development = join(scratch, "development");
    const previousProject = process.env.OVERSEER_PROJECT_DIR;
    const previousT3 = process.env.T3CODE_HOME;
    try {
      await $`git init -b trunk ${scratch}`.quiet();
      await $`git -C ${scratch} -c user.name=Test -c user.email=test@example.test -c commit.gpgsign=false commit --allow-empty -m initial`.quiet();
      // A local remote with its HEAD at trunk; the daemon runs in a linked development worktree.
      await $`git -C ${scratch} remote add origin ${scratch}`.quiet();
      await $`git -C ${scratch} worktree add -b development ${development}`.quiet();
      process.env.OVERSEER_PROJECT_DIR = development;
      process.env.T3CODE_HOME = join(scratch, "t3");
      const settings = join(process.env.T3CODE_HOME, "userdata");
      await mkdir(settings, { recursive: true });
      const defaultModel = {
        ...MODEL,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "serviceTier", value: "priority" },
        ],
      };
      await writeFile(
        join(settings, "settings.json"),
        JSON.stringify({ defaultModelSelection: defaultModel }),
      );
      const source = { id: "source", workspaceRoot: project, defaultModelSelection: null };
      const list = () => ({ projects: [source], nextCursor: null });
      t3.override(
        "t3_project_list",
        () => ({
          projects: [{ id: PROJECT, title: "Overseer", workspaceRoot: "/voice-operator" }],
          nextCursor: 1,
        }),
        list,
        list,
        list,
        list,
      );
      const manager = t3.manager();
      expect(await manager.reportDefaultModel()).toEqual({
        instanceId: MODEL.instanceId,
        model: MODEL.model,
        effort: "high",
      });

      const receipt = {
        projectId: source.id,
        threadId: "repair",
        link: "https://app.t3.codes/threads/local/repair",
      };
      t3.override(
        "t3_thread_launch",
        unavailable,
        () => receipt,
        () => receipt,
        () => receipt,
      );
      const request = {
        requestId: "session-report",
        title: "Report",
        message: "x".repeat(120_001),
        choice: { instanceId: MODEL.instanceId, model: MODEL.model, effort: "low" },
        images: [
          {
            name: "broken.png",
            mime: "image/png",
            dataBase64: Buffer.from([11, 29]).toString("base64"),
          },
        ],
      };
      expect(await manager.launchProblemReport(request)).toEqual({
        threadId: receipt.threadId,
        link: receipt.link,
      });
      const launches = t3.calls.filter((call) => call.tool === "t3_thread_launch");
      expect(launches).toHaveLength(2);
      expect(launches[1]!.args).toEqual(launches[0]!.args);
      expect(launches[0]!.args).toMatchObject({
        clientRequestId: "overseer-report:session-report",
        projectId: source.id,
        interactionMode: "default",
        workspaceStrategy: { type: "worktree", baseRef: "origin/trunk", startFromOrigin: true },
        modelSelection: {
          ...MODEL,
          options: [
            { id: "serviceTier", value: "priority" },
            { id: "reasoningEffort", value: "low" },
          ],
        },
        attachments: [
          { type: "image", id: "pending-0", name: "broken.png" },
          { type: "file", id: "pending-1", name: "overseer-report.txt" },
        ],
      });
      expect(launches[0]!.args.runtimeMode).toBeUndefined();
      expect(t3.uploads).toEqual([
        { mime: "image/png", bytes: Buffer.from([11, 29]) },
        { mime: "text/plain", bytes: Buffer.from(request.message) },
      ]);
      // A daemon restarted after acceptance has no upload handles. The durable launch key
      // names the same T3 thread and first turn even when it prepares fresh attachments.
      expect(await t3.manager().launchProblemReport(request)).toEqual({
        threadId: receipt.threadId,
        link: receipt.link,
      });
      const replay = t3.calls.at(-1)!.args;
      expect(replay.clientRequestId).toBe(launches[0]!.args.clientRequestId);
      expect(replay.attachments.map((file: { id: string }) => file.id)).toEqual([
        "pending-2",
        "pending-3",
      ]);
      await manager.launchProblemReport({
        ...request,
        requestId: "next",
        images: [],
        message: "A small report",
        choice: undefined,
      });
      const last = t3.calls.at(-1)!.args;
      expect(last.message).toBe("A small report");
      expect(last.modelSelection).toBeUndefined();

      await writeFile(
        join(settings, "settings.json"),
        JSON.stringify({ defaultModelSelection: { ...MODEL, options: null } }),
      );
      t3.override("t3_project_list", list, list);
      t3.override("t3_thread_launch", () => receipt);
      expect(await manager.reportDefaultModel()).toEqual({
        instanceId: MODEL.instanceId,
        model: MODEL.model,
      });
      await manager.launchProblemReport({
        ...request,
        requestId: "null-options",
        images: [],
        message: "Report",
      });
      expect(t3.calls.at(-1)!.args.modelSelection).toEqual({
        ...MODEL,
        options: [{ id: "reasoningEffort", value: "low" }],
      });

      // What it says is checked again after each wait, up to the launch and between attempts.
      const sent = () => t3.calls.filter((call) => call.tool === "t3_thread_launch").length;
      for (const [checks, launched, uploaded] of [
        [0, 0, 0],
        [1, 0, 1],
        [2, 1, 1],
      ] as const) {
        const earlier = [sent(), t3.uploads.length];
        let passed = 0;
        t3.override("t3_project_list", list);
        t3.override("t3_thread_launch", unavailable, () => receipt);
        await expect(
          manager.launchProblemReport({
            ...request,
            requestId: `overtaken-${checks}`,
            message: "Report",
            assertCurrent: () => {
              if (passed++ === checks) throw new Error("reset");
            },
          }),
        ).rejects.toThrow("reset");
        expect([sent(), t3.uploads.length]).toEqual([
          earlier[0]! + launched,
          earlier[1]! + uploaded,
        ]);
      }
    } finally {
      if (previousProject === undefined) delete process.env.OVERSEER_PROJECT_DIR;
      else process.env.OVERSEER_PROJECT_DIR = previousProject;
      if (previousT3 === undefined) delete process.env.T3CODE_HOME;
      else process.env.T3CODE_HOME = previousT3;
      await rm(scratch, { recursive: true, force: true });
    }
  });

  test("reads a thread model with default options and rejects malformed wire data", async () => {
    const t3 = setup();
    const manager = t3.manager();
    const model = { instanceId: MODEL.instanceId, model: MODEL.model };
    t3.override(
      "t3_thread_configure",
      () => ({ modelSelection: model }),
      () => ({ modelSelection: { ...model, options: null } }),
      () => ({ modelSelection: { ...model, options: [{ id: "effort" }] } }),
    );
    expect(await manager.threadModel("thread-1")).toEqual(model);
    expect(await manager.threadModel("thread-1")).toEqual(model);
    await expect(manager.threadModel("thread-1")).rejects.toThrow();
  });

  test("reads the whole text of an item that T3 gives in pages", async () => {
    const t3 = setup();
    const text = Array.from({ length: 9_000 }, (_, index) => index).join(" ");
    const { itemId } = t3.item("run-1", "assistant_message", "completed", text);
    const inspector = t3.manager().readOnlyInspector();
    expect(await inspector.readItemText!("thread-1", itemId)).toBe(text);
    expect(await inspector.readItemText!("thread-1", "gone")).toBe("");
  });

  test("deletion archives and verifies", async () => {
    const t3 = setup();
    const result = await t3.manager().deleteTarget(target);
    expect(result.kind).toBe("verified-absent");
    expect(t3.thread.archived).toBe(true);
  });

  test("a missing thread counts as deleted", async () => {
    const t3 = setup();
    t3.override("t3_thread_organize", () => ({ error: "Thread not found", code: "not_found" }));
    t3.override("t3_thread_read", () => ({ error: "Thread not found", code: "not_found" }));
    expect((await t3.manager().deleteTarget(target)).kind).toBe("verified-absent");
  });

  test("settles only once the thread has stopped working", async () => {
    const t3 = setup();
    t3.startRun("run-1");
    t3.manager().settleWhenIdle(target);
    // It has looked, and looked again, at a thread that works.
    await until(() => t3.calls.filter(({ tool }) => tool === "t3_thread_read").length > 1);
    expect(t3.thread.settled).toBe(false);
    t3.finishRun();
    await until(() => t3.thread.settled);
  });

  test("changes only the chosen model and effort on the bound T3 thread", async () => {
    const t3 = setup();
    const existing = { ...MODEL, options: [{ id: "serviceTier", value: "priority" }] };
    const chosen = { instanceId: "codex", model: "gpt-6.1-terra", effort: "low" };
    const next = {
      ...existing,
      options: [...existing.options, { id: "reasoningEffort", value: "low" }],
    };
    t3.override(
      "t3_thread_configure",
      () => ({ modelSelection: existing }),
      (args) => {
        expect(args).toEqual({ threadId: "thread-1", modelSelection: next });
        return { sequence: 2 };
      },
      () => ({ modelSelection: next }),
    );
    expect(await t3.manager().threadModel("thread-1", chosen)).toEqual(chosen);
    t3.override("t3_thread_configure", () => ({ modelSelection: next }));
    await expect(
      t3.manager().threadModel("thread-1", { ...chosen, effort: "unsupported" }),
    ).rejects.toThrow("Unsupported reasoning effort");
  });

  test("returns the acknowledged model choice when the subsequent read fails", async () => {
    const t3 = setup();
    const chosen = { instanceId: "codex", model: MODEL.model, effort: "low" };
    t3.override(
      "t3_thread_configure",
      () => ({ modelSelection: MODEL }),
      (args) => {
        expect(args.modelSelection).toEqual({
          ...MODEL,
          options: [{ id: "reasoningEffort", value: "low" }],
        });
        return { sequence: 2 };
      },
      unavailable,
    );
    expect(await t3.manager().threadModel(target.threadId, chosen)).toEqual(chosen);
  });

  test("catalog drops disabled providers", async () => {
    const t3 = setup();
    const catalog = await t3.manager().catalog();
    expect(catalog.providers.map((provider) => provider.instanceId)).toEqual(["codex"]);
    expect(catalog.providers[0]!.models[0]).toEqual({
      id: "gpt-6.1-terra",
      label: "gpt-6.1-terra",
      options: [{ id: "reasoningEffort", values: ["low"] }],
    });
  });

  test("catalog forwards T3 favorite flags and omits non-true values", async () => {
    const t3 = setup();
    t3.override("orchestrator_capabilities", () => ({
      providers: [
        {
          providerInstanceId: "codex",
          displayName: "Codex",
          models: [
            { id: "gpt-6.2-sol", favorite: true },
            { id: "gpt-6.1-terra", favorite: null },
            { id: "gpt-6-luna", favorite: false },
            { id: "gpt-6-astra" },
          ],
          constraints: [],
        },
      ],
    }));
    const catalog = await t3.manager().catalog();
    expect(catalog.providers[0]!.models).toEqual([
      { id: "gpt-6.2-sol", label: "gpt-6.2-sol", favorite: true, options: [] },
      { id: "gpt-6.1-terra", label: "gpt-6.1-terra", options: [] },
      { id: "gpt-6-luna", label: "gpt-6-luna", options: [] },
      { id: "gpt-6-astra", label: "gpt-6-astra", options: [] },
    ]);
  });

  test("searches a truncated catalog before applying the exact provider instance and model", async () => {
    const t3 = setup();
    const wantedModel = { instanceId: "work-pi", model: "labs/special" };
    const provider = {
      providerInstanceId: wantedModel.instanceId,
      driverKind: "pi",
      displayName: "Work",
    };
    const shortlist = { providers: [{ ...provider, models: [], omittedModels: 1 }] };
    const results = {
      providers: [
        { ...provider, providerInstanceId: "other-pi", models: [{ id: wantedModel.model }] },
        {
          ...provider,
          models: [
            { id: wantedModel.model, options: [{ id: "reasoningEffort", values: ["high"] }] },
          ],
        },
      ],
    };
    t3.override(
      "orchestrator_capabilities",
      () => shortlist,
      () => shortlist,
      () => results,
    );
    const manager = t3.manager();
    expect((await manager.catalog()).providers).toEqual([
      {
        instanceId: "work-pi",
        displayName: "Work",
        driverKind: "pi",
        models: [],
        omittedModels: 1,
      },
    ]);
    const selection = { ...wantedModel, options: [{ id: "reasoningEffort", value: "high" }] };
    t3.override(
      "t3_thread_configure",
      () => ({ modelSelection: MODEL }),
      () => ({ sequence: 2 }),
      () => ({ modelSelection: selection }),
    );
    const choice = { ...wantedModel, effort: "high" };
    expect(await manager.threadModel("thread-1", choice)).toEqual(choice);
    expect(
      t3.calls.filter((call) => call.tool === "orchestrator_capabilities").map((c) => c.args),
    ).toEqual([{}, {}, { search: wantedModel.model }]);
    expect(t3.calls.find((call) => call.args.modelSelection)?.args).toEqual({
      threadId: "thread-1",
      modelSelection: selection,
    });
  });
});
