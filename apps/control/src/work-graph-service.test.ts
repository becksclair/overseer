import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roundTrip } from "@overseer/test-support";
import { inBothLanes } from "./test-support.ts";
import {
  workGraphChangedControlMessageSchema,
  workGraphSnapshotSchema,
  type WorkGraphChangedControlMessage,
} from "@overseer/protocol";
import type { OperatorContract } from "@overseer/operator-contract";
import { z } from "zod";
import { createAnalysisToolBinding } from "./analysis-tools.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { DeferredToolRegistry, TOOL_SEARCH_TOOL_NAME } from "./brain-tool-search.ts";
import { Ledger } from "./ledger.ts";
import { NodeReplWorkerPool, NODE_REPL_JS_TOOL_NAME } from "./node-repl-worker.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { createControlService } from "./service.ts";
import { WorkGraphProjector } from "./work-graph.ts";

const ADMIN_TOKEN = "workgraph-test-admin-token";

async function openSocket(url: string, sessionId: string, token = ADMIN_TOKEN) {
  const ws = new WebSocket(url, {
    headers: { Authorization: `Bearer ${token}`, "x-client-id": "desktop-test" },
  } as unknown as string[]);
  const messages: Record<string, unknown>[] = [];
  let sessionMsg: Record<string, unknown> | undefined;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WebSocket handshake timed out")), 5_000);
    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner: "desktop",
        }),
      );
    });
    ws.addEventListener("message", (event) => {
      const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      messages.push(parsed);
      if (parsed.type === "session") {
        sessionMsg = parsed;
        clearTimeout(timer);
        resolve();
      }
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("WebSocket error"));
    });
  });
  return { ws, messages, sessionMsg };
}

test("/v1/work-graph, /v1/sessions/:id/work-graph, device auth boundary, and session-scoped WorkGraphChanged WS broadcast", async () => {
  const ledger = new Ledger(":memory:");
  const deviceA = "11111111-1111-4111-8111-111111111111";
  const deviceB = "22222222-2222-4222-8222-222222222222";
  const tokenA = "wg-device-a-token";

  let activeTask = true;
  const projector = new WorkGraphProjector(
    {
      getThreadGeneration: () => 2,
      listForegroundTasks: (sid) =>
        sid === "sess-a" && activeTask
          ? [
              {
                taskId: "task-1",
                instruction: "Inspect invoices",
                state: "running",
                startedAt: "2026-12-18T00:00:00.000Z",
                updatedAt: "2026-12-18T00:00:05.000Z",
              },
            ]
          : [],
      listSubagents: (sid) =>
        sid === "sess-a"
          ? [
              {
                agentId: "ag_1",
                taskName: "fetch-invoices",
                status: activeTask ? "running" : "cancelled",
                threadGeneration: 2,
                plugins: ["bifrost"],
                updatedAt: "2026-12-18T00:00:04.000Z",
              },
            ]
          : [],
    },
    // Connecting schedules an update as well. Only the flush below may send one.
    { coalesceMs: 60_000 },
  );

  const service = createControlService({
    ledger,
    port: 0,
    workGraph: projector,
    authenticate: (request) => {
      const auth = request.headers.get("authorization");
      if (auth === `Bearer ${ADMIN_TOKEN}`) return { kind: "admin" };
      if (auth === `Bearer ${tokenA}`) return { kind: "device", deviceId: deviceA };
      return false;
    },
  });
  const unsub = projector.subscribe((snapshot) =>
    service.broadcastWorkGraphChanged(snapshot.sessionId, snapshot),
  );
  const baseUrl = `http://127.0.0.1:${service.port}`;
  const wsUrl = `ws://127.0.0.1:${service.port}/v1/control`;
  const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}` };
  const deviceAHeaders = { Authorization: `Bearer ${tokenA}` };

  try {
    ledger.startSessionConnection("sess-a", "openai", "desktop");
    ledger.startSessionConnection("device-a-sess", "openai", "android", undefined, deviceA);
    ledger.startSessionConnection("device-b-sess", "openai", "android", undefined, deviceB);

    // Missing sessionId query param returns 400.
    expect((await fetch(`${baseUrl}/v1/work-graph`, { headers: adminHeaders })).status).toBe(400);

    // Admin can read both route styles.
    const qRes = await fetch(`${baseUrl}/v1/work-graph?sessionId=sess-a`, {
      headers: adminHeaders,
    });
    expect(qRes.status).toBe(200);
    const snap = workGraphSnapshotSchema.parse(await qRes.json());
    expect(snap.sessionId).toBe("sess-a");
    expect(snap.threadGeneration).toBe(2);
    expect(snap.summary.foregroundTaskId).toBe("task-1");
    expect(snap.nodes.some((n) => n.kind === "subagent" && n.state === "running")).toBe(true);

    const pathRes = await fetch(`${baseUrl}/v1/sessions/sess-a/work-graph`, {
      headers: adminHeaders,
    });
    expect(pathRes.status).toBe(200);
    expect(workGraphSnapshotSchema.parse(await pathRes.json()).summary.activeCount).toBe(2);

    // Device authorization enforced on both work-graph endpoints.
    expect(
      (await fetch(`${baseUrl}/v1/sessions/device-a-sess/work-graph`, { headers: deviceAHeaders }))
        .status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/v1/work-graph?sessionId=device-a-sess`, {
          headers: deviceAHeaders,
        })
      ).status,
    ).toBe(200);
    expect(
      (await fetch(`${baseUrl}/v1/sessions/sess-a/work-graph`, { headers: deviceAHeaders })).status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/v1/sessions/device-b-sess/work-graph`, { headers: deviceAHeaders }))
        .status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/v1/work-graph?sessionId=device-b-sess`, { headers: deviceAHeaders }))
        .status,
    ).toBe(403);

    // WebSocket WorkGraphChanged is strictly session-scoped.
    const sockA = await openSocket(wsUrl, "sess-a");
    const sockB = await openSocket(wsUrl, "sess-b");
    try {
      activeTask = false;
      projector.markDirty("sess-a");
      projector.flush("sess-a");
      for (const { ws } of [sockA, sockB]) await roundTrip(ws);

      const updatesA = sockA.messages.filter(
        (m) => m.type === "WorkGraphChanged",
      ) as WorkGraphChangedControlMessage[];
      const updatesB = sockB.messages.filter((m) => m.type === "WorkGraphChanged");
      expect(updatesA).toHaveLength(1);
      expect(updatesB).toHaveLength(0);
      const parsed = workGraphChangedControlMessageSchema.parse(updatesA[0]);
      expect(parsed.sessionId).toBe("sess-a");
      expect(parsed.snapshot.summary.activeCount).toBe(0);
    } finally {
      sockA.ws.close();
      sockB.ws.close();
    }

    // Analysis Mode inspect_work_graph returns live snapshot.
    const analysisBinding = createAnalysisToolBinding({
      sessionId: "sess-a",
      workGraph: { snapshot: (sid) => projector.snapshot(sid) },
      getSessionState: () => ({
        sessionId: "sess-a",
        analysisMode: true,
        standby: false,
        desktopAccess: { mode: "off", expired: false, held: false },
        camera: { active: false },
        tasks: {},
        availableReplayTools: [],
      }),
    });
    const inspected = (await analysisBinding.invoke(
      "inspect_work_graph",
      {},
      { toolCallId: "wg-1" },
    )) as { available: boolean; graph: { sessionId: string; nodes: unknown[] } };
    expect(inspected.available).toBe(true);
    expect(inspected.graph.sessionId).toBe("sess-a");
    expect(inspected.graph.nodes.length).toBeGreaterThanOrEqual(1);
  } finally {
    unsub();
    projector.close();
    await service.close();
    ledger.close();
  }
});

test("bindOperatorTools wires deferred tool_search and gates node_repl strictly to direct desktop Brain turns", async () => {
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  const deferredTools = new DeferredToolRegistry();
  const nodeRepl = new NodeReplWorkerPool();
  const closedSessions: string[] = [];
  const nodeReplStub = {
    available: true,
    bind: nodeRepl.available
      ? nodeRepl.bind.bind(nodeRepl)
      : (opts: Parameters<NodeReplWorkerPool["bind"]>[0]) => ({
          tools: [
            {
              name: NODE_REPL_JS_TOOL_NAME,
              description: "Execute local JS",
              inputSchema: z.strictObject({ code: z.string() }),
              validateRawArguments: true as const,
            },
          ],
          invoke: async () => ({
            kind: "untrusted" as const,
            source: "node-repl",
            data: { sessionId: opts.sessionId },
          }),
        }),
    getStatus: nodeRepl.getStatus.bind(nodeRepl),
    endTurn: nodeRepl.endTurn.bind(nodeRepl),
    closeSession: async (sid: string) => {
      closedSessions.push(sid);
      await nodeRepl.closeSession(sid);
    },
    close: nodeRepl.close.bind(nodeRepl),
  };

  let activeScope:
    | {
        sessionId: string;
        connectionEpoch: number;
        ownerId: string;
        threadGeneration: number;
        contextEpoch: number;
        taskId: string;
        dispatchId: string;
      }
    | undefined;
  const service = createControlService({
    ledger,
    port: 0,
    nodeRepl: inBothLanes(nodeReplStub),
    deferredTools,
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    activeToolDispatches: () => (activeScope ? [activeScope] : []),
    authenticate: (request) =>
      request.headers.get("authorization") === `Bearer ${ADMIN_TOKEN}` ? { kind: "admin" } : false,
  });
  const wsUrl = `ws://127.0.0.1:${service.port}/v1/control`;

  try {
    const sock = await openSocket(wsUrl, "sess-tools");
    try {
      const connectionEpoch = Number(sock.sessionMsg?.connectionEpoch ?? 1);
      const generation = ledger.operatorGeneration("sess-tools")!;
      const gen = generation.threadGeneration;
      activeScope = {
        sessionId: "sess-tools",
        connectionEpoch,
        ownerId: "desktop-test",
        threadGeneration: gen,
        contextEpoch: generation.contextEpoch,
        taskId: "task-tools-1",
        dispatchId: "cmd-tools-1",
      };
      const scope = activeScope;

      // Direct desktop Brain user turn gets deferred tools + js upfront, and defers daemon tools.
      const userBinding = service.bindOperatorTools(
        scope,
        "user",
        Promise.resolve(true),
        () => true,
      );
      expect(userBinding).toBeDefined();
      const userToolNames = userBinding!.tools.map((t) => t.name);
      expect(userToolNames).toContain(NODE_REPL_JS_TOOL_NAME);
      expect(userToolNames).toContain(TOOL_SEARCH_TOOL_NAME);
      expect(userToolNames).not.toContain("list_watch_rules");

      // tool_search loads deferred tools into the same binding.
      const found = await userBinding!.invoke(
        TOOL_SEARCH_TOOL_NAME,
        { query: "watch rules" },
        { toolCallId: "ts-1" },
      );
      expect(found).toMatchObject({ kind: "result" });
      expect(userBinding!.tools.map((t) => t.name)).toContain("list_watch_rules");

      // Read-only wake NEVER receives node_repl js.
      const readOnlyBinding = service.bindOperatorTools(
        scope,
        "read-only",
        Promise.resolve(true),
        () => true,
      );
      expect(readOnlyBinding?.tools.map((t) => t.name) ?? []).not.toContain(NODE_REPL_JS_TOOL_NAME);

      // Analysis Mode ephemeralReplay NEVER receives node_repl js or deferred tool_search wrapper.
      const replayBinding = service.bindOperatorTools(
        scope,
        "user",
        Promise.resolve(true),
        () => true,
        undefined,
        undefined,
        true,
      );
      expect(replayBinding?.tools.map((t) => t.name) ?? []).not.toContain(NODE_REPL_JS_TOOL_NAME);
      expect(replayBinding?.tools.map((t) => t.name) ?? []).not.toContain(TOOL_SEARCH_TOOL_NAME);

      // SessionReset closes node_repl session and clears deferredTools loaded state.
      expect(deferredTools.loadedTools("sess-tools", gen).length).toBeGreaterThan(0);
      sock.ws.send(
        JSON.stringify({
          protocolVersion: 1,
          eventId: "event-reset-1",
          commandId: "reset-1",
          sessionId: "sess-tools",
          provider: "openai",
          connectionEpoch,
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "SessionReset",
          payload: {
            expectedThreadGeneration: generation.threadGeneration,
            expectedContextEpoch: generation.contextEpoch,
          },
        }),
      );
      await roundTrip(sock.ws);
      expect(closedSessions).toContain("sess-tools");
      expect(deferredTools.loadedTools("sess-tools", gen)).toEqual([]);
    } finally {
      sock.ws.close();
    }
  } finally {
    await nodeRepl.close();
    await service.close();
    ledger.close();
  }
});

test("BrainSubagentCoordinator.abortActive cascades abort and triggers onChanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-wg-subagent-"));
  const ledger = new Ledger(":memory:");
  const changedSessions: string[] = [];
  let abortDispatched = false;
  let finishTurn!: () => void;

  const fakeOperator: OperatorContract = {
    target: {
      projectId: "brain",
      threadId: "ag-fake",
      model: { instanceId: "fireworks", model: "deepseek-v4p1-flash-1214", options: [] },
    },
    async events() {
      return (async function* () {
        await new Promise<void>((resolve) => {
          finishTurn = resolve;
        });
        yield { kind: "cancelled", eventId: "ev-cancel", threadId: "ag-fake" } as const;
      })();
    },
    async dispatch(action) {
      if (action.kind === "abort") {
        abortDispatched = true;
        finishTurn?.();
        return { kind: "accepted", commandId: action.commandId };
      }
      return { kind: "accepted", commandId: action.commandId };
    },
    async reconcile() {
      return undefined;
    },
  };

  const grants = new PortableMcpGrants(ledger.database);
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: dir,
  });
  const coordinator = new BrainSubagentCoordinator({
    brain: {
      createSubagent: async () => fakeOperator,
      discard: async () => undefined,
    },
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: dir,
    resolveModel: () => ({
      instanceId: "fireworks",
      model: "deepseek-v4p1-flash-1214",
      options: [],
    }),
    onChanged: (sid) => changedSessions.push(sid),
  });

  try {
    ledger.startSessionConnection("sess-cascade", "openai", "desktop");
    const binding = coordinator.bind({
      sessionId: "sess-cascade",
      threadGeneration: 1,
      isCurrent: () => true,
    });
    const spawned = await binding.invoke(
      "spawn_agent",
      {
        task_name: "long-running",
        message: "do background work",
        agent_type: "general",
        wait: false,
      },
      { toolCallId: "tc-spawn" },
    );
    expect(spawned).toMatchObject({ kind: "untrusted" });
    await Bun.sleep(20);

    const abortedCount = await coordinator.abortActive("sess-cascade", 1, "task");
    expect(abortedCount).toBe(1);
    expect(abortDispatched).toBe(true);
    expect(changedSessions).toContain("sess-cascade");
    const listed = coordinator.listSubagents("sess-cascade");
    expect(listed[0]?.status).toBe("cancelled");
  } finally {
    await coordinator.close();
    await pool.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
