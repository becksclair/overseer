import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  WorkGraphProjector,
  type WorkGraphApprovalInput,
  type WorkGraphCodingThreadInput,
  type WorkGraphDraftInput,
  type WorkGraphForegroundTaskInput,
  type WorkGraphNode,
  type WorkGraphNodeReplInput,
  type WorkGraphRoutineRunInput,
  type WorkGraphSnapshot,
  type WorkGraphSources,
  type WorkGraphSubagentInput,
} from "./work-graph.ts";

ownClock();

function createFixture() {
  const state: {
    threadGeneration: number | null;
    foreground: WorkGraphForegroundTaskInput | null;
    subagents: WorkGraphSubagentInput[];
    codingThreads: WorkGraphCodingThreadInput[];
    routineRuns: WorkGraphRoutineRunInput[];
    approvals: WorkGraphApprovalInput[];
    drafts: WorkGraphDraftInput[];
    nodeRepl: WorkGraphNodeReplInput | null;
  } = {
    threadGeneration: 4,
    foreground: {
      taskId: "task-1",
      label: "Morning triage",
      state: "running",
      startedAt: "2026-12-17T09:00:00.000Z",
      updatedAt: "2026-12-17T09:00:01.000Z",
    },
    subagents: [
      {
        agentId: "agent-fore",
        taskName: "Check inbox",
        status: "running",
        threadGeneration: 4,
        startedAt: "2026-12-17T09:00:01.500Z",
        updatedAt: "2026-12-17T09:00:02.000Z",
      },
      {
        agentId: "agent-bg",
        taskName: "Weekend research",
        status: "idle",
        threadGeneration: 3,
        startedAt: "2026-12-16T08:00:00.000Z",
        updatedAt: "2026-12-17T09:00:01.000Z",
      },
    ],
    codingThreads: [
      {
        threadId: "thread-9",
        label: "Fix flaky test",
        status: "waiting_approval",
        updatedAt: "2026-12-17T09:00:04.000Z",
      },
    ],
    routineRuns: [
      {
        runId: "run-1",
        routineId: "routine-1",
        title: "Daily briefing",
        state: "running",
        dueAt: "2026-12-17T09:00:00.000Z",
        startedAt: "2026-12-17T09:00:00.000Z",
        updatedAt: "2026-12-17T09:00:05.000Z",
      },
    ],
    approvals: [
      {
        approvalId: "appr-1",
        title: "Send email to Sam",
        subagentId: "agent-fore",
        requestedAt: "2026-12-17T09:00:03.000Z",
        updatedAt: "2026-12-17T09:00:03.000Z",
      },
    ],
    drafts: [
      {
        draftId: "draft-1",
        title: "Reply to Sam",
        channel: "email",
        recipientName: "Sam",
        subagentId: "agent-fore",
        createdAt: "2026-12-17T09:00:03.000Z",
        updatedAt: "2026-12-17T09:00:03.000Z",
      },
    ],
    nodeRepl: {
      running: true,
      activeCallTitle: "summarize inbox",
      startedAt: "2026-12-17T09:00:02.000Z",
      updatedAt: "2026-12-17T09:00:06.000Z",
    },
  };
  const sources: WorkGraphSources = {
    getThreadGeneration: () => state.threadGeneration,
    listForegroundTasks: () => (state.foreground ? [state.foreground] : []),
    listSubagents: () => state.subagents,
    listCodingThreads: () => state.codingThreads,
    listRoutineRuns: () => state.routineRuns,
    listPendingApprovals: () => state.approvals,
    listPendingDrafts: () => state.drafts,
    listNodeRepls: () => (state.nodeRepl ? [state.nodeRepl] : []),
  };
  return { state, sources };
}

function byId(snapshot: WorkGraphSnapshot): Map<string, WorkGraphNode> {
  return new Map(snapshot.nodes.map((node) => [node.id, node]));
}

const fixedNow = () => Date.parse("2026-12-17T09:10:00.000Z");

test("snapshot builds the deterministic parent-child work tree and summary", () => {
  const { sources } = createFixture();
  const projector = new WorkGraphProjector(sources, { now: fixedNow });
  const snapshot = projector.snapshot("sess-1");

  expect(snapshot.sessionId).toBe("sess-1");
  expect(snapshot.threadGeneration).toBe(4);
  expect(snapshot.revision).toBe(0);
  expect(snapshot.generatedAt).toBe("2026-12-17T09:10:00.000Z");
  expect(snapshot.nodes[0]?.id).toBe("session:sess-1");
  expect(snapshot.nodes).toHaveLength(9);

  const nodes = byId(snapshot);
  expect(nodes.get("session:sess-1")).toMatchObject({
    id: "session:sess-1",
    parentId: null,
    kind: "session",
    label: "Main session",
    ownership: "foreground",
    state: "blocked",
    waitingReason: "Waiting for owner approval",
    updatedAt: "2026-12-17T09:00:06.000Z",
  });
  expect(nodes.get("task:task-1")).toMatchObject({
    parentId: "session:sess-1",
    kind: "foreground_task",
    label: "Morning triage",
    ownership: "foreground",
    state: "running",
  });
  expect(nodes.get("subagent:agent-fore")).toMatchObject({
    parentId: "task:task-1",
    kind: "subagent",
    label: "Check inbox",
    ownership: "foreground",
    state: "running",
  });
  expect(nodes.get("subagent:agent-bg")).toMatchObject({
    parentId: "session:sess-1",
    kind: "subagent",
    label: "Weekend research",
    ownership: "background",
    state: "idle",
  });
  expect(nodes.get("approval:appr-1")).toMatchObject({
    parentId: "subagent:agent-fore",
    kind: "approval",
    label: "Send email to Sam",
    ownership: "foreground",
    state: "blocked",
    waitingReason: "Waiting for owner approval",
  });
  expect(nodes.get("draft:draft-1")).toMatchObject({
    parentId: "subagent:agent-fore",
    kind: "draft",
    label: "Reply to Sam",
    ownership: "foreground",
    state: "blocked",
    waitingReason: "Waiting for owner review",
  });
  expect(nodes.get("coding:thread-9")).toMatchObject({
    parentId: "session:sess-1",
    kind: "coding_thread",
    label: "Fix flaky test",
    ownership: "background",
    state: "blocked",
    waitingReason: "Waiting for approval",
  });
  expect(nodes.get("routine:run-1")).toMatchObject({
    parentId: "session:sess-1",
    kind: "routine_run",
    label: "Daily briefing",
    ownership: "background",
    state: "running",
    startedAt: "2026-12-17T09:00:00.000Z",
  });
  expect(nodes.get("node_repl:sess-1")).toMatchObject({
    parentId: "task:task-1",
    kind: "node_repl",
    label: "summarize inbox",
    ownership: "foreground",
    state: "running",
  });

  expect(snapshot.summary).toEqual({
    totalNodes: 9,
    activeCount: 4,
    waitingCount: 3,
    backgroundCount: 3,
    foregroundTaskId: "task-1",
  });

  const order = snapshot.nodes.map((node) => node.id);
  expect(order.indexOf("session:sess-1")).toBeLessThan(order.indexOf("task:task-1"));
  expect(order.indexOf("task:task-1")).toBeLessThan(order.indexOf("subagent:agent-fore"));
  expect(order.indexOf("subagent:agent-fore")).toBeLessThan(order.indexOf("approval:appr-1"));
  expect(order.indexOf("approval:appr-1")).toBeLessThan(order.indexOf("draft:draft-1"));
  expect(order.indexOf("draft:draft-1")).toBeLessThan(order.indexOf("node_repl:sess-1"));

  expect(projector.snapshot("sess-1")).toEqual(snapshot);
  projector.close();
});

test("a helper of a thread with no request at work belongs under the session", () => {
  const { state, sources } = createFixture();
  Object.assign(state.foreground!, { thread: 4 });
  state.subagents = [
    { ...state.subagents[0]!, agentId: "of-the-call", threadGeneration: 4, thread: 4 },
    { ...state.subagents[0]!, agentId: "of-the-chat", threadGeneration: 4, thread: 5 },
  ];
  const projector = new WorkGraphProjector(sources);
  const parents = projector
    .snapshot("session-1")
    .nodes.filter(({ kind }) => kind === "subagent")
    .map(({ id, parentId }) => [id, parentId]);
  expect(Object.fromEntries(parents)).toEqual({
    "subagent:of-the-call": "task:task-1",
    "subagent:of-the-chat": "session:session-1",
  });
  projector.close();
});

test("coalesces rapid markDirty bursts into one snapshot and skips duplicate digests", async () => {
  const { state, sources } = createFixture();
  const projector = new WorkGraphProjector(sources, { coalesceMs: 25, now: fixedNow });
  const emitted: WorkGraphSnapshot[] = [];
  const unsubscribe = projector.subscribe((snapshot) => emitted.push(snapshot));

  state.foreground = { ...state.foreground!, label: "Updated triage" };
  projector.markDirty("sess-1");
  projector.markDirty("sess-1");
  state.foreground = { ...state.foreground!, label: "Final triage" };
  projector.markDirty("sess-1");
  expect(emitted).toHaveLength(0);

  await new Promise((resolve) => setTimeout(resolve, 75));
  expect(emitted).toHaveLength(1);
  expect(emitted[0]?.revision).toBe(1);
  expect(byId(emitted[0]!).get("task:task-1")?.label).toBe("Final triage");

  // Same source state must not emit a spurious update.
  projector.markDirty("sess-1");
  projector.flush("sess-1");
  expect(emitted).toHaveLength(1);
  expect(projector.snapshot("sess-1").revision).toBe(1);

  state.foreground = { ...state.foreground!, label: "After flush" };
  projector.markDirty("sess-1");
  projector.flush("sess-1");
  expect(emitted).toHaveLength(2);
  expect(emitted[1]?.revision).toBe(2);
  expect(byId(emitted[1]!).get("task:task-1")?.label).toBe("After flush");

  projector.markDirty("sess-1");
  projector.flush("sess-1");
  expect(emitted).toHaveLength(2);

  unsubscribe();
  projector.close();
});

test("cascade cancellation and clearing increment revision cleanly down to idle", () => {
  const { state, sources } = createFixture();
  const projector = new WorkGraphProjector(sources, { now: fixedNow });
  const emitted: WorkGraphSnapshot[] = [];
  projector.subscribe((snapshot) => emitted.push(snapshot));

  projector.markDirty("sess-1");
  projector.flush("sess-1");
  expect(emitted).toHaveLength(1);
  expect(emitted[0]?.revision).toBe(1);
  expect(emitted[0]?.nodes[0]?.state).toBe("blocked");

  state.foreground = {
    ...state.foreground!,
    state: "cancelled",
    updatedAt: "2026-12-17T09:01:00.000Z",
  };
  state.subagents = state.subagents.map((subagent) => ({
    ...subagent,
    status: "cancelled",
    updatedAt: "2026-12-17T09:01:00.000Z",
  }));
  state.approvals = [];
  state.drafts = [];
  state.codingThreads = [];
  state.routineRuns = [];
  state.nodeRepl = { running: false, updatedAt: "2026-12-17T09:01:00.000Z" };
  projector.markDirty("sess-1");
  projector.flush("sess-1");

  expect(emitted).toHaveLength(2);
  const cancelled = emitted[1]!;
  expect(cancelled.revision).toBe(2);
  expect(cancelled.nodes[0]?.state).toBe("idle");
  const cancelledNodes = byId(cancelled);
  expect(cancelledNodes.get("task:task-1")?.state).toBe("cancelled");
  expect(cancelledNodes.get("subagent:agent-fore")?.state).toBe("cancelled");
  expect(cancelledNodes.get("subagent:agent-bg")?.state).toBe("cancelled");
  expect(cancelledNodes.has("approval:appr-1")).toBe(false);
  expect(cancelledNodes.has("draft:draft-1")).toBe(false);
  expect(cancelledNodes.has("coding:thread-9")).toBe(false);
  expect(cancelledNodes.has("routine:run-1")).toBe(false);
  expect(cancelledNodes.has("node_repl:sess-1")).toBe(false);
  expect(cancelled.summary).toEqual({
    totalNodes: 4,
    activeCount: 0,
    waitingCount: 0,
    backgroundCount: 1,
    foregroundTaskId: null,
  });

  state.foreground = null;
  state.subagents = [];
  projector.markDirty("sess-1");
  projector.flush("sess-1");
  expect(emitted).toHaveLength(3);
  expect(emitted[2]?.revision).toBe(3);
  expect(emitted[2]?.nodes).toHaveLength(1);
  expect(emitted[2]?.nodes[0]).toMatchObject({
    id: "session:sess-1",
    state: "idle",
    parentId: null,
  });
  expect(emitted[2]?.summary).toEqual({
    totalNodes: 1,
    activeCount: 0,
    waitingCount: 0,
    backgroundCount: 0,
    foregroundTaskId: null,
  });

  projector.markDirty("sess-1");
  projector.flush("sess-1");
  expect(emitted).toHaveLength(3);
  expect(projector.snapshot("sess-1").revision).toBe(3);
  projector.close();
});

test("flush is synchronous, unsubscribe stops delivery, and forget/close clear timers", async () => {
  const { state, sources } = createFixture();
  const projector = new WorkGraphProjector(sources, { coalesceMs: 200 });
  const emitted: WorkGraphSnapshot[] = [];
  const unsubscribe = projector.subscribe((snapshot) => emitted.push(snapshot));

  projector.markDirty("sess-1");
  projector.flush("sess-1");
  expect(emitted).toHaveLength(1);
  expect(emitted[0]?.revision).toBe(1);

  unsubscribe();
  state.foreground = { ...state.foreground!, label: "No listener" };
  projector.markDirty("sess-1");
  projector.flush("sess-1");
  expect(emitted).toHaveLength(1);
  expect(projector.snapshot("sess-1").revision).toBe(2);

  const forgetProjector = new WorkGraphProjector(sources, {
    coalesceMs: 25,
    now: fixedNow,
  });
  const forgetEmitted: WorkGraphSnapshot[] = [];
  forgetProjector.subscribe((snapshot) => forgetEmitted.push(snapshot));
  forgetProjector.markDirty("sess-2");
  forgetProjector.forgetSession("sess-2");
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(forgetEmitted).toHaveLength(0);
  expect(forgetProjector.snapshot("sess-2").revision).toBe(0);

  const closeProjector = new WorkGraphProjector(sources, { coalesceMs: 25 });
  const closeEmitted: WorkGraphSnapshot[] = [];
  closeProjector.subscribe((snapshot) => closeEmitted.push(snapshot));
  closeProjector.markDirty("sess-3");
  closeProjector.close();
  await new Promise((resolve) => setTimeout(resolve, 60));
  closeProjector.markDirty("sess-3");
  expect(closeEmitted).toHaveLength(0);

  projector.close();
  forgetProjector.close();
});
