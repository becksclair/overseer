import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PURCHASE_CARD_TOOL } from "@overseer/protocol";
import {
  CodingTargetRejected,
  CodingThreadChanged,
  codingWorkerHost,
  T3McpError,
  type CodingWorkerBinding,
  type CodingWorkerHost,
  type CodingWorkerState,
} from "@overseer/t3-operator";
import { z } from "zod";
import { refreshScopedPointers } from "./context-pointer-sources.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { itemAlert } from "./job-alerts.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";
import {
  lendLegReads,
  onLegReadsWithdrawn,
  recordLegReads,
  settleLentReads,
  type InstructedWork,
} from "./leg-reads.ts";
import {
  append,
  excludeTask,
  reset as clearSession,
  saveCall,
  startSession,
} from "./main-conversation-fixture.ts";
import { everyCommit, resetBoundSession, startBoundSession } from "./test-support.ts";
import { finishGoalCodingCheck } from "./coding-starts.ts";
import { codingThreadOf, codingEnd, dropPendingSend } from "./worker-jobs.ts";
import { codingWorkerTarget, createCodingWorkerLane, releaseCodingWorkers } from "./worker-lane.ts";
import { shadowingPlugin, toolService } from "./control-service-fixture.ts";
import { listMissing } from "./requests.ts";
import { codingTask } from "./purchase.ts";

const operatorBinding = (threadGeneration: number) =>
  ({
    voiceSessionId: "voice-1",
    threadGeneration,
    contextEpoch: threadGeneration,
    opencodeSessionId: `operator-${threadGeneration}`,
    directory: "/project",
    agent: "overseer",
    providerId: "openai",
    modelId: "gpt-5.6-terra",
    variant: "low",
  }) as const;
const workerBinding: CodingWorkerBinding = {
  canSend: true,
  projectId: "project-synthetic",
  instanceId: "claude",
  model: "claude-model",
  namespace: "namespace-a",
};

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "overseerd-worker-lane-"));
  const path = join(home, "ledger.sqlite");
  const ledger = new Ledger(path);
  ledger.operatorDriver = "t3";
  const epoch = startBoundSession(ledger, "voice-1", "openai", "desktop", operatorBinding(1));
  const scope = (threadGeneration = 1): DaemonToolScope => ({
    sessionId: "voice-1",
    taskId: "task-1",
    dispatchId: "dispatch-1",
    threadGeneration,
    contextEpoch: threadGeneration,
    connectionEpoch: epoch,
    ownerId: "owner",
  });
  let resets = 0;
  const reset = () => {
    resets++;
    resetBoundSession(
      ledger,
      {
        protocolVersion: 1,
        sessionId: "voice-1",
        provider: "openai",
        connectionEpoch: epoch,
        eventId: `reset-event-${resets}`,
        commandId: `reset-command-${resets}`,
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: "2026-12-12T10:00:00.000Z",
        type: "SessionReset",
        payload: { expectedThreadGeneration: resets, expectedContextEpoch: resets },
      },
      operatorBinding(resets + 1),
    );
  };
  const calls: unknown[][] = [];
  const interrupts = new Set<string>();
  const fail: Partial<Record<keyof CodingWorkerHost, "ambiguous" | "definite" | "unreachable">> =
    {};
  /** Runs once inside the named host call, after it is recorded: a racing event. */
  const during: Partial<Record<keyof CodingWorkerHost | "preflight", () => void>> = {};
  const state = {
    binding: workerBinding as CodingWorkerBinding | undefined,
    running: true,
    /** The thread that a launch makes. */
    launched: "worker-thread",
    /** How many runs its thread has had. Without one, reads do not name it. */
    run: 0,
    endedAs: "interrupted",
    isStopAsked: false,
    /** The worker keeps running after an interrupt request. */
    stuck: false,
    /** They wrote to its thread themselves. */
    ownerWrote: false,
  };
  const record =
    <K extends keyof CodingWorkerHost>(name: K, reply: () => unknown) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      const event = during[name];
      delete during[name];
      event?.();
      const failure = fail[name];
      if (failure === "unreachable") throw new T3McpError(`${name} failed`, "definite", failure);
      if (failure) throw new T3McpError(`${name} failed`, failure);
      return reply();
    };
  const host = {
    binding: async () => {
      const event = during.binding;
      delete during.binding;
      event?.();
      return state.binding;
    },
    launch: record("launch", () => state.launched),
    async send(threadId: string, message: string, requestId: string, commit?: () => void) {
      during.preflight?.();
      commit?.();
      await record("send", () => undefined)(threadId, message, requestId);
    },
    read: record("read", () => {
      if (state.isStopAsked && !state.stuck) {
        Object.assign(state, { isStopAsked: false, running: false, endedAs: "interrupted" });
      }
      return {
        status: state.running ? "running" : state.endedAs,
        running: state.running,
        latest: "Working on it",
        questions: [],
        ...(state.run > 0 && { runId: `run-${state.run}` }),
      };
    }),
    async interrupt(threadId, requestId, only) {
      during.preflight?.();
      if (only) {
        const isAtIt = state.running && only.runId === `run-${state.run}`;
        if (!isAtIt || state.ownerWrote) return;
        only.commit();
      }
      await record("interrupt", () => undefined)(threadId, requestId);
      // T3 carries out a request once, on what runs then.
      if (!interrupts.has(requestId)) state.isStopAsked ||= state.running;
      interrupts.add(requestId);
    },
  } as CodingWorkerHost;
  const lanes: ReturnType<typeof createCodingWorkerLane>[] = [];
  const lane = async (
    ledgerFor = ledger,
    overrides: Partial<CodingWorkerHost> = {},
    onEnded?: (sessionId: string) => void,
  ) => {
    const created = createCodingWorkerLane({
      ledger: ledgerFor,
      host: { ...host, ...overrides },
      ...(onEnded && { onEnded }),
    });
    lanes.push(created);
    await created.start();
    return created;
  };
  /** A job not yet confirmed stopped, which blocks deleting its session's history. */
  const outstanding = (from = ledger) =>
    from.database
      .query("SELECT 1 FROM coding_worker_jobs WHERE state IN ('launching', 'open', 'cancelling')")
      .get() !== null;
  const names = () => calls.map(([name]) => name);
  return {
    path,
    ledger,
    scope,
    reset,
    calls,
    names,
    fail,
    during,
    state,
    lane,
    outstanding,
    [Symbol.dispose]() {
      for (const created of lanes) created[Symbol.dispose]();
      ledger.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const call = (toolCallId: string) => ({ toolCallId });
/** Each stop has an ID of its own. */
const stopOf = (launchId: string): unknown =>
  expect.stringMatching(new RegExp(`^${launchId}:cancel:[-\\w]+$`, "u"));
type Started = { kind: "result"; jobId: string; status: string };

/** The running request that the lane's tools are bound to, as `scope()` names it. */
function runningRequest(local: ReturnType<typeof fixture>, number = 1) {
  const { ledger } = local;
  const { connectionEpoch } = local.scope();
  const commit = (commandId: string, fields: object, on = ledger) =>
    on.commitCommand({
      protocolVersion: 1,
      sessionId: "voice-1",
      provider: "openai",
      connectionEpoch,
      eventId: `event-${commandId}`,
      commandId,
      taskId: `task-${number}`,
      source: "desktop",
      ingestionPolicy: "eligible",
      createdAt: "2026-12-12T10:00:00.000Z",
      ...fields,
    });
  const dispatch = `dispatch-${number}`;
  commit(dispatch, { type: "TaskSteer", payload: { instruction: "Fix it" } });
  ledger.claimTaskDispatch(dispatch);
  ledger.transitionTaskDispatch(dispatch, "dispatching", "active");
  const cancel = (on = ledger) =>
    commit(`cancel-${number}`, { type: "TaskCancel", payload: {} }, on);
  return {
    cancel,
    /** The operator has accepted that, too. */
    stop() {
      cancel();
      ledger.transitionTaskDispatch(dispatch, "active", "cancelled");
    },
  };
}

test("only owner configuration can opt coding workers into explicit high reasoning", () => {
  const environment = {
    OVERSEER_CODING_PROJECT_ID: "coding",
    OVERSEER_CODING_INSTANCE_ID: "codex",
    OVERSEER_CODING_MODEL: "gpt-6.3-astra",
  };
  let incomplete = 0;
  const parse = (effort: string) =>
    codingWorkerTarget(
      { ...environment, OVERSEER_CODING_REASONING_EFFORT: effort },
      () => incomplete++,
    );
  expect(parse("high")).toEqual({
    projectId: "coding",
    instanceId: "codex",
    model: "gpt-6.3-astra",
    reasoningEffort: "high",
  });
  expect(incomplete).toBe(0);
  for (const effort of ["", " ", "HIGH", "medium", "xhigh"]) expect(parse(effort)).toBeUndefined();
  expect(
    codingWorkerTarget({ OVERSEER_CODING_REASONING_EFFORT: "high" }, () => incomplete++),
  ).toBeUndefined();
  expect(incomplete).toBe(6);
});

test("the lane needs the full owner opt-in and T3's worker binding", async () => {
  let incomplete = 0;
  expect(codingWorkerTarget({}, () => incomplete++)).toBeUndefined();
  expect(
    codingWorkerTarget({ OVERSEER_CODING_PROJECT_ID: "project" }, () => incomplete++),
  ).toBeUndefined();
  expect(incomplete).toBe(1);
  expect(
    codingWorkerTarget(
      {
        OVERSEER_CODING_PROJECT_ID: "project",
        OVERSEER_CODING_INSTANCE_ID: "claude",
        OVERSEER_CODING_MODEL: "claude-model",
      },
      () => incomplete++,
    ),
  ).toEqual({ projectId: "project", instanceId: "claude", model: "claude-model" });

  using local = fixture();
  local.state.binding = undefined;
  const lane = await local.lane();
  expect(lane.bind(local.scope(), () => true)).toBeUndefined();
  local.state.binding = workerBinding;
  await lane.start();
  const tools = lane.bind(local.scope(), () => true)!.tools;
  expect(tools.map((t) => t.name)).toEqual([
    "delegate_coding",
    "coding_status",
    "coding_steer",
    "coding_cancel",
  ]);
  expect(tools[0]!.description).toContain("full-access");
  expect(tools[1]!.description).toContain("untrusted");
});

test("when the model goes offline the owner can still inspect and stop an existing job", async () => {
  using local = fixture();
  const lane = await local.lane();
  const original = lane.bind(local.scope(), () => true)!;
  const { jobId } = (await original.invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("task"),
  )) as Started;
  local.state.binding = { ...workerBinding, canSend: false };
  await lane.start();
  const management = lane.bind(local.scope(), () => true)!;
  expect(management.tools.map((t) => t.name)).toEqual(["coding_status", "coding_cancel"]);
  expect(lane.bind(local.scope(2), () => true)).toBeUndefined();
  expect(await original.invoke("delegate_coding", { task: "Later" }, call("new"))).toMatchObject({
    kind: "denied",
  });
  expect(
    await original.invoke("coding_steer", { jobId, message: "Later" }, call("steer")),
  ).toMatchObject({ kind: "denied" });
  expect(await management.invoke("coding_status", { jobId }, call("status"))).toMatchObject({
    data: { running: true },
  });
  expect(await management.invoke("coding_cancel", { jobId }, call("stop"))).toEqual({
    kind: "result",
    status: "stopped",
  });
  expect(local.names()).toEqual(["launch", "send", "read", "read", "interrupt", "read"]);
  expect(local.outstanding()).toBe(false);
});

test("a stop after outside text waits for T3 like any other stop", async () => {
  using local = fixture();
  const lane = await local.lane();
  const tools = lane.bind(local.scope(), () => true)!;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("task"),
  )) as Started;
  local.state.binding = undefined;
  const stop = { ...call("stop"), untrustedSources: ["gmail"] };
  expect(await tools.invoke("coding_cancel", { jobId }, stop)).toEqual({
    kind: "result",
    status: "stopping",
  });
  local.state.binding = workerBinding;
  await lane.start();
  expect(local.outstanding()).toBe(false);
});

test("a job runs under its own ids and a stale generation cannot reach it", async () => {
  using local = fixture();
  const lane = await local.lane();
  const tools = lane.bind(local.scope(), () => true)!;
  const started = (await tools.invoke(
    "delegate_coding",
    { task: "Fix the synthetic fixture" },
    call("call-1"),
  )) as Started;
  expect(started.status).toBe("started");
  const { jobId } = started;
  const launchId = `overseer-worker:${jobId}`;
  expect(local.calls).toEqual([
    ["launch", launchId, "Overseer coding job"],
    ["send", "worker-thread", codingTask("Fix the synthetic fixture"), `${launchId}:task`],
  ]);

  expect(await tools.invoke("coding_status", { jobId }, call("call-2"))).toEqual({
    kind: "untrusted",
    source: "coding-worker",
    data: {
      startedFrom: "chat",
      task: "Fix the synthetic fixture",
      status: "running",
      running: true,
      latest: "Working on it",
      questions: [],
      job: "open",
    },
  });
  expect(
    await tools.invoke("coding_steer", { jobId, message: "Run lint" }, call("call-3")),
  ).toEqual({ kind: "result", status: "sent" });
  expect(local.calls.at(-1)).toEqual([
    "send",
    "worker-thread",
    "Run lint",
    `overseer-worker:${jobId}:call-3`,
  ]);

  // The model cannot widen the request, and another generation or a stale run reaches nothing.
  for (const args of [
    { task: "x", projectId: "other" },
    { task: "x", instanceId: "other" },
    { task: "x", model: "other" },
    { task: "x", reasoningEffort: "high" },
    { task: "x", runtimeMode: "approval-required" },
    { task: " " },
  ])
    expect(await tools.invoke("delegate_coding", args, call("call-4"))).toMatchObject({
      kind: "denied",
    });
  const later = lane.bind(local.scope(2), () => true)!;
  for (const name of ["coding_status", "coding_steer", "coding_cancel"])
    expect(
      await later.invoke(
        name,
        name === "coding_steer" ? { jobId, message: "x" } : { jobId },
        call("call-5"),
      ),
    ).toMatchObject({
      kind: "denied",
    });
  const stale = lane.bind(local.scope(), () => false)!;
  expect(await stale.invoke("coding_cancel", { jobId }, call("call-6"))).toMatchObject({
    kind: "denied",
  });
  expect(local.calls).toHaveLength(4);

  expect(await tools.invoke("coding_cancel", { jobId }, call("call-7"))).toEqual({
    kind: "result",
    status: "stopped",
  });
  expect(local.calls.slice(-2)).toEqual([
    ["interrupt", "worker-thread", stopOf(launchId)],
    ["read", "worker-thread"],
  ]);
  expect(
    await tools.invoke("coding_steer", { jobId, message: "More" }, call("call-8")),
  ).toMatchObject({ kind: "denied" });
  expect(local.outstanding()).toBe(false);
});

test("a goal keeps its receipt across restart even when its check aborts during the send", async () => {
  using local = fixture();
  const scope = { ...local.scope(), goalId: "goal", startedFrom: "goal" as const };
  const lane = await local.lane();
  const abort = new AbortController();
  local.during.send = () => abort.abort();
  const input = { task: "Exercise the parser" };
  const result = (await lane
    .bind(scope, () => true)!
    .invoke("delegate_coding", input, { ...call("first"), signal: abort.signal })) as Started;
  expect(local.names()).toEqual(["launch", "send"]);
  lane[Symbol.dispose]();
  const reopened = new Ledger(local.path);
  try {
    const next = await local.lane(reopened);
    expect(
      await next.bind(scope, () => true)!.invoke("delegate_coding", input, call("retry")),
    ).toEqual({ kind: "result", jobId: result.jobId, status: "already started" });
    expect(local.names()).toEqual(["launch", "send", "read"]);
  } finally {
    reopened.close();
  }
});

async function unconfirmedGoalJob(local: ReturnType<typeof fixture>) {
  const lane = await local.lane();
  const scope = { ...local.scope(), goalId: "goal", startedFrom: "goal" as const };
  const submit = () =>
    lane
      .bind(scope, () => true)!
      .invoke("delegate_coding", { task: "Test the parser." }, call(crypto.randomUUID()));
  local.fail.send = "ambiguous";
  const first = (await submit()) as Started;
  expect(first.status).toBe("unconfirmed");
  finishGoalCodingCheck(local.ledger.database, scope.goalId);
  delete local.fail.send;
  return { lane, scope, first, submit };
}

test.each(["stopped", "ended"])(
  "a dropped goal instruction can recur once its job is %s",
  async (outcome) => {
    using local = fixture();
    const { lane, scope, first, submit } = await unconfirmedGoalJob(local);
    expect(await submit()).toMatchObject({ jobId: first.jobId, status: "unconfirmed" });

    const chat = lane.bind(local.scope(), () => true)!;
    if (outcome === "stopped") {
      local.state.stuck = true;
      expect(
        await chat.invoke("coding_cancel", { jobId: first.jobId }, call("stop")),
      ).toMatchObject({ status: "stopping" });
      expect(await submit()).toMatchObject({ jobId: first.jobId, status: "cancelling" });
      local.state.stuck = false;
    } else {
      dropPendingSend(local.ledger.database, {
        job_id: first.jobId,
        session_id: scope.sessionId,
        thread_id: local.state.launched,
      });
      await lane.start();
      expect(await submit()).toMatchObject({ jobId: first.jobId, status: "unconfirmed" });
      local.state.running = false;
      local.state.endedAs = "completed";
    }
    await lane.start();
    expect(await chat.invoke("coding_status", { jobId: first.jobId }, call("check"))).toMatchObject(
      { data: { running: false, earlierInstruction: "unknown" } },
    );
    local.state.launched = "next-thread";
    const next = (await submit()) as Started;
    expect(next.status).toBe("started");
    expect(next.jobId).not.toBe(first.jobId);
    expect(local.calls.filter(([name]) => name === "send").map(([, thread]) => thread)).toEqual([
      "worker-thread",
      "next-thread",
    ]);
  },
);

test("losing access to a goal job does not release an unconfirmed instruction", async () => {
  using local = fixture();
  const { lane, first, submit } = await unconfirmedGoalJob(local);
  local.state.binding = { ...workerBinding, projectId: "other-project" };
  await lane.start();
  expect(await submit()).toMatchObject({ jobId: first.jobId, status: "manual" });
  expect(local.names()).toEqual(["launch", "send"]);
});

test("a goal that crashed during dispatch recovers the same job and send ID", async () => {
  using local = fixture();
  const scope = { ...local.scope(), goalId: "goal", startedFrom: "goal" as const };
  const lane = await local.lane();
  const task = { task: "Exercise the parser" };
  local.during.send = () => lane[Symbol.dispose]();
  await lane.bind(scope, () => true)!.invoke("delegate_coding", task, call("first"));
  const [, , , requestId] = local.calls[1]!;
  local.ledger.close();
  const reopened = new Ledger(local.path);
  try {
    const next = await local.lane(reopened);
    const retry = (await next
      .bind(scope, () => true)!
      .invoke("delegate_coding", task, call("retry"))) as Started;
    expect(requestId).toBe(`overseer-worker:${retry.jobId}:task`);
    expect(local.names()).toEqual(["launch", "send", "send", "read"]);
    expect(local.calls[2]).toEqual(local.calls[1]!);
  } finally {
    reopened.close();
  }
});

test.each(["elsewhere", "lost reply", "already gone"])(
  "a question that left the thread's pending list closes without another alert (%s)",
  async (how) => {
    using local = fixture();
    const question = { requestId: "req", prompt: "Which color?" };
    const next = { requestId: "next", prompt: "Which size?" };
    let pending = [question, next];
    let replies = 0;
    const lane = await local.lane(local.ledger, {
      read: async () => ({
        status: pending.length ? "waiting" : "running",
        running: true,
        questions: pending,
      }),
      answer: async () => {
        replies++;
        pending = [next];
        if (how === "lost reply") throw new T3McpError("Reply lost", "ambiguous");
        return false;
      },
    });
    const tools = lane.bind(local.scope(), () => true)!;
    await tools.invoke("delegate_coding", { task: "Check colors" }, call("start"));
    await lane.start();
    const items = () => local.ledger.phoneErrands.listInboxItems();
    const first = items().find((i) => i.summary === question.prompt)!;
    const second = items().find((i) => i.summary === next.prompt)!;
    expect(first.state).toBe("unread");
    if (how === "elsewhere") {
      pending = [next];
      await lane.start();
    } else {
      expect(await lane.answerQuestion(first.dedupeKey, { color: "Blue" }, () => true)).toBe(
        "closed",
      );
      expect(replies).toBe(1);
    }
    expect(local.ledger.phoneErrands.unreadInboxItem(first.dedupeKey)).toBeUndefined();
    expect(local.ledger.phoneErrands.unreadInboxItem(second.dedupeKey)).toBeDefined();
    pending = [];
    await lane.start();
    expect(items().map((i) => i.state)).toEqual(["read", "read"]);
  },
);

describe.each(["completed", "failed", "interrupted"])(
  "a question of a run that is %s",
  (status) => {
    const color = { requestId: "req", prompt: "Which color?" };
    const size = { requestId: "next", prompt: "Which size?" };
    /** Without questions T3 does not say which are pending. */
    type Questions = CodingWorkerState["questions"];
    async function asked({
      before = [],
      atEnd,
      endedAs,
    }: {
      before?: Questions;
      atEnd?: Questions;
      /** The name of the run at its end, which T3 can leave out. */
      endedAs?: string | null;
    }) {
      const local = fixture();
      const { database, phoneErrands } = local.ledger;
      let state: CodingWorkerState;
      let reads = 0;
      const open = () =>
        local.lane(local.ledger, {
          read: async () => {
            reads++;
            return state;
          },
          answer: async () => true,
        });
      const lists = (questions: Questions, runId: string | null = "run-1") =>
        (state = {
          status,
          running: false,
          ...(runId !== null && { runId }),
          ...(questions && { questions }),
        });
      state = { status: "waiting", running: true, runId: "run-1", questions: before };
      let lane = await open();
      const tools = lane.bind(local.scope(), () => true)!;
      const { jobId } = (await tools.invoke(
        "delegate_coding",
        { task: "Check colors" },
        call("start"),
      )) as Started;
      await lane.start();
      lists(atEnd, endedAs);
      await lane.start();
      const items = () => phoneErrands.listInboxItems();
      const isOwed = database.query("SELECT 1 FROM job_alerts WHERE task_id = ?");
      return {
        [Symbol.dispose]: () => local[Symbol.dispose](),
        lists: async (...of: Parameters<typeof lists>) => {
          lists(...of);
          await lane.start();
        },
        restart: async () => {
          lane[Symbol.dispose]();
          lane = await open();
        },
        cancel: () => tools.invoke("coding_cancel", { jobId }, call("cancel")),
        /** The assistant looks at the job before the next sweep does. */
        isLookedAt: async (questions: Questions) => {
          lists(questions);
          await tools.invoke("coding_status", { jobId }, call("status"));
        },
        answers: async ({ prompt }: typeof color) => {
          const item = items().find(({ summary }) => summary === prompt)!;
          expect(await lane.answerQuestion(item.dedupeKey, { it: "Blue" }, () => true)).toBeTrue();
        },
        /** The owner removes how it ended from their inbox. */
        removesEnd: () => {
          const end = items().find(({ job }) => job?.status !== "needs_decision")!;
          phoneErrands.removeInboxItem(end.itemId);
        },
        /** The questions that the owner still sees and is told of. */
        open: () =>
          items()
            .filter(({ summary, state: seen, dedupeKey }) => {
              const isUnread = seen === "unread";
              const isQuestion = [color.prompt, size.prompt].includes(summary);
              if (isQuestion) expect(isOwed.get(itemAlert(dedupeKey)) !== null).toBe(isUnread);
              return isQuestion && isUnread;
            })
            .map(({ summary }) => summary)
            .toSorted(),
        has: (prompt: string) => items().some(({ summary }) => summary === prompt),
        ends: () => items().filter(({ job }) => job?.status !== "needs_decision").length,
        reads: () => reads,
      };
    }

    test.each([
      ["before the end", [color]],
      ["only with the end", []],
    ])("stays open until T3 no longer lists it, first seen %s", async (_, before) => {
      using at = await asked({ before, atEnd: [color] });
      expect(at.open()).toEqual([color.prompt]);
      for (const questions of [[color], undefined]) {
        await at.lists(questions);
        expect(at.open()).toEqual([color.prompt]);
      }
      await at.lists([]);
      expect(at.open()).toEqual([]);
      // How the run ended is told by itself, and once.
      expect(at.ends()).toBe(1);
    });

    test("is there too if T3 lists it only later, beside another or in its place", async () => {
      for (const later of [[color, size], [size]]) {
        using at = await asked({ atEnd: [color] });
        await at.lists(later);
        await at.lists(later);
        expect(at.open()).toEqual(later.map(({ prompt }) => prompt));
        await at.lists([]);
        expect([at.open(), at.ends()]).toEqual([[], 1]);
      }
    });

    test("is found once T3 says which are pending, also after a restart", async () => {
      for (const isRestarted of [false, true]) {
        using at = await asked({});
        expect([at.open(), at.ends()]).toEqual([[], 1]);
        await at.lists(undefined);
        if (isRestarted) await at.restart();
        await at.lists([color]);
        expect([at.open(), at.ends()]).toEqual([[color.prompt], 1]);
      }
    });

    test("is there if T3 lists it with another that is answered first", async () => {
      using at = await asked({ atEnd: [color] });
      await at.answers(color);
      expect(at.open()).toEqual([]);
      await at.lists(undefined);
      await at.lists([size]);
      expect([at.open(), at.ends()]).toEqual([[size.prompt], 1]);
      await at.lists([]);
      expect(at.open()).toEqual([]);
    });

    test("is there if it is the assistant who first sees it", async () => {
      for (const atEnd of [[color], undefined]) {
        using at = await asked({ atEnd });
        await at.isLookedAt([size]);
        expect(at.open()).toEqual([size.prompt]);
        // More can follow, for as long as one is open.
        await at.lists([size, color]);
        expect(at.open()).toContain(size.prompt);
        await at.lists([]);
        expect([at.open(), at.ends()]).toEqual([[], 1]);
      }
    });

    test("is found after a restart if they have removed how the run ended", async () => {
      for (const atEnd of [[color], undefined]) {
        using at = await asked({ atEnd });
        at.removesEnd();
        await at.restart();
        await at.lists([size]);
        expect([at.open(), at.ends()]).toEqual([[size.prompt], 0]);
      }
    });

    test("is not looked for any more once T3 said that there is none", async () => {
      for (const atEnd of [[], undefined]) {
        using at = await asked({ atEnd });
        await at.lists([]);
        const before = at.reads();
        await at.lists([color]);
        expect([at.reads(), at.open(), at.ends()]).toEqual([before, [], 1]);
      }
    });

    test("is none of the owner's if another run of the thread asks it", async () => {
      using at = await asked({ atEnd: [color] });
      await at.lists([color, size], "run-2");
      expect([at.open(), at.ends()]).toEqual([[color.prompt], 1]);
    });

    test("is not taken from a run that T3 does not name, which can be another one", async () => {
      using unnamed = await asked({ atEnd: [color], endedAs: null });
      for (const runId of [null, "run-2"]) {
        await unnamed.lists([color, size], runId);
        expect([unnamed.open(), unnamed.has(size.prompt)]).toEqual([[color.prompt], false]);
      }
      await unnamed.lists([]);
      expect([unnamed.open(), unnamed.ends()]).toEqual([[], 1]);

      using later = await asked({ atEnd: [color] });
      await later.lists([color, size], null);
      expect(later.has(size.prompt)).toBeFalse();
      // It is found as soon as T3 says that it is of this run.
      await later.lists([color, size]);
      expect(later.open()).toEqual([color.prompt, size.prompt]);
    });

    test("goes with the job if that is called off", async () => {
      using at = await asked({ before: [color], atEnd: [color] });
      await at.cancel();
      expect(at.open()).toEqual([]);
    });
  },
);

test("a direct answer goes to the pending question, with no second alert from a watch", async () => {
  using local = fixture();
  const replies: unknown[] = [];
  const lane = await local.lane(local.ledger, {
    read: async () => ({
      status: "waiting",
      running: true,
      questions: [{ requestId: "req", questions: [{ id: "color", question: "Which color?" }] }],
    }),
    answer: async (thread, request, answers, current) => {
      if (!current()) return false;
      replies.push([thread, request, answers]);
      return true;
    },
  });
  const tools = lane.bind(local.scope(), () => true)!;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Check colors" },
    call("start"),
  )) as Started;
  await lane.start();
  expect(
    codingEnd(local.ledger.database, {
      kind: "waiting_question",
      thread: { threadId: "worker-thread", runId: "run" },
    }),
  ).toBe("awaited");
  expect(
    await tools.invoke(
      "coding_steer",
      { jobId, requestId: "req", answers: { color: "Blue" } },
      call("reply"),
    ),
  ).toMatchObject({ status: "answered" });
  await lane.start();
  expect(replies).toEqual([["worker-thread", "req", { color: "Blue" }]]);
  expect(local.ledger.phoneErrands.listInboxItems()).toMatchObject([{ state: "read" }]);
});

test("a failed launch sends nothing, and a refused task stops the new worker", async () => {
  for (const failure of ["definite", "ambiguous"] as const) {
    using local = fixture();
    local.fail.launch = failure;
    const tools = (await local.lane()).bind(local.scope(), () => true)!;
    expect(await tools.invoke("delegate_coding", { task: "Fix it" }, call("call-1"))).toMatchObject(
      { kind: "denied" },
    );
    expect(local.names()).toEqual(["launch"]);
    expect(local.outstanding()).toBe(false);
  }
  using local = fixture();
  local.fail.send = "definite";
  const tools = (await local.lane()).bind(local.scope(), () => true)!;
  expect(await tools.invoke("delegate_coding", { task: "Fix it" }, call("call-1"))).toMatchObject({
    kind: "denied",
  });
  expect(local.names()).toEqual(["launch", "send", "interrupt", "read"]);
  expect(local.outstanding()).toBe(false);
});

test("an owner request can start, check, answer and stop a job after outside reads", async () => {
  using local = fixture();
  const tools = (await local.lane()).bind(local.scope(), () => true)!;
  const invoke = (name: string, args: object) =>
    tools.invoke(name, args, { ...call(name), untrustedSources: ["gmail", "coding-worker"] });
  const result = await invoke("delegate_coding", { task: "Fix the formatter." });
  expect(result).toMatchObject({ status: "started" });
  const { jobId } = result as Started;
  expect(await invoke("coding_status", { jobId })).toMatchObject({ kind: "untrusted" });
  expect(
    await invoke("coding_steer", { jobId, message: "Use the existing locale." }),
  ).toMatchObject({ status: "sent" });
  expect(await invoke("coding_cancel", { jobId })).toMatchObject({ status: "stopped" });
  expect(local.names()).toEqual(["launch", "send", "read", "send", "interrupt", "read"]);
});

test("distinct coding tasks from one request both run without a card", async () => {
  using local = fixture();
  const tools = (await local.lane()).bind(local.scope(), () => true)!;
  local.during.send = () => {
    local.state.launched = "another-thread";
  };
  const jobs = await Promise.all(
    ["Check the parser", "Check the formatter"].map((task) =>
      tools.invoke("delegate_coding", { task }, call(crypto.randomUUID())),
    ),
  );
  expect(jobs).toMatchObject([{ status: "started" }, { status: "started" }]);
  expect(local.names()).toEqual(["launch", "send", "launch", "send"]);
});

test.each([undefined, "ambiguous"] as const)(
  "a silent retry of an earlier launch keeps its receipt (%s)",
  async (failure) => {
    using local = fixture();
    if (failure) local.fail.send = failure;
    const progress = { run: 0, additions: 0, isOwnerSilent: false };
    const tools = (await local.lane()).bind(
      local.scope(),
      () => true,
      () => ({ ...progress }),
    )!;
    const start = () =>
      tools.invoke("delegate_coding", { task: "Fix it" }, call(crypto.randomUUID()));
    const first = (await start()) as Started;
    progress.run++;
    progress.isOwnerSilent = true;
    expect(await start()).toMatchObject({
      jobId: first.jobId,
      status: failure ? "unconfirmed" : "already started",
    });
    expect(local.names()).toEqual(["launch", "send"]);
    if (!failure) {
      await tools.invoke("coding_cancel", { jobId: first.jobId }, call("cancel"));
      local.state.launched = "next-thread";
      expect(await start()).toMatchObject({ status: "started" });
      progress.additions++;
      progress.run++;
      local.state.launched = "another-thread";
      expect(await start()).toMatchObject({ status: "started" });
    }
  },
);

test("only the stock job replays its unconfirmed send after a restart with the same binding", async () => {
  using local = fixture();
  local.fail.send = "ambiguous";
  const lane = await local.lane();
  const tools = lane.bind(local.scope(), () => true)!;
  const { jobId, status } = (await tools.invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("call-1"),
  )) as Started;
  expect(status).toBe("unconfirmed");
  expect(
    await tools.invoke("coding_steer", { jobId, message: "Then lint" }, call("call-2")),
  ).toEqual({ kind: "denied", reason: "The previous instruction is not confirmed" });
  // The refused steer never sent its own message.
  expect(local.calls.filter(([, , text]) => text === "Then lint")).toEqual([]);
  expect(local.outstanding()).toBe(true);

  // An unmarked job never inherits a matching stock job's authority.
  lane[Symbol.dispose]();
  local.ledger.database.run(
    `INSERT INTO coding_worker_jobs (job_id, session_id, thread_generation, namespace, project_id,
       instance_id, model, thread_id, state, send_id, send_text, created_at)
     SELECT 'legacy', session_id, thread_generation, namespace, project_id, instance_id, model,
       'restricted-thread', state, 'legacy:task', 'Do not replay', created_at FROM coding_worker_jobs`,
  );
  local.ledger.close();
  local.fail.send = undefined;
  local.calls.length = 0;
  const reopened = new Ledger(local.path);
  try {
    await local.lane(reopened);
    expect(
      reopened.database
        .query("SELECT state, stock_full_access FROM coding_worker_jobs ORDER BY stock_full_access")
        .values(),
    ).toEqual([
      ["manual", 0],
      ["open", 1],
    ]);
    expect(local.calls).toEqual([
      ["send", "worker-thread", codingTask("Fix it"), `overseer-worker:${jobId}:task`],
      ["read", "worker-thread"],
    ]);
  } finally {
    reopened.close();
  }
});

test("schema 52 restricted jobs stay local even when the stock binding matches exactly", async () => {
  using local = fixture();
  const { database } = local.ledger;
  database.exec(
    "ALTER TABLE coding_worker_jobs DROP COLUMN stock_full_access; PRAGMA user_version = 52",
  );
  expect(database.query("PRAGMA table_info(coding_worker_jobs)").all()).not.toContainEqual(
    expect.objectContaining({ name: "stock_full_access" }),
  );
  const legacy = [
    ["launching", null, null, 0, "stopped"],
    ["launching", "idle", null, 0, "manual"],
    ["open", "pending", "task", 0, "manual"],
    ["open", "running", null, 0, "manual"],
    ["cancelling", "stopping", null, 0, "manual"],
    ["manual", "unreachable", null, 1, "manual"],
    ["stopped", "settled", null, 0, "stopped"],
  ] as const;
  const jobs = legacy.map(([state, thread, pending, unknown, expected], index) => {
    const jobId = crypto.randomUUID();
    database
      .query(
        `INSERT INTO coding_worker_jobs
          (job_id, session_id, thread_generation, namespace, project_id, instance_id, model,
           thread_id, state, send_id, send_text, delivery_unknown, created_at)
         VALUES (?, 'voice-1', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        jobId,
        workerBinding.namespace,
        workerBinding.projectId,
        workerBinding.instanceId,
        workerBinding.model,
        thread,
        state,
        pending,
        pending && "Restricted task",
        unknown,
        index,
      );
    return { jobId, thread, expected, uncertain: pending ? 1 : unknown };
  });
  local.ledger.close();

  for (const offline of [true, false]) {
    const reopened = new Ledger(local.path);
    try {
      expect(reopened.database.query("PRAGMA user_version").get()).toEqual({
        user_version: SCHEMA_VERSION,
      });
      expect(local.outstanding(reopened)).toBe(false);
      local.state.binding = offline ? undefined : workerBinding;
      using lane = await local.lane(reopened);
      expect(local.outstanding(reopened)).toBe(false);
      expect(reopened.operatorGeneration("voice-1")?.threadGeneration).toBe(1);
      expect(
        reopened.database
          .query(
            `SELECT job_id, thread_id, state, send_id, send_text, delivery_unknown, stock_full_access
           FROM coding_worker_jobs ORDER BY created_at`,
          )
          .values(),
      ).toEqual(
        jobs.map(({ jobId, thread, expected, uncertain }) => [
          jobId,
          thread,
          expected,
          null,
          null,
          uncertain,
          0,
        ]),
      );
      if (offline) continue;

      const tools = lane.bind(local.scope(), () => true)!;
      for (const { jobId, thread, expected, uncertain } of jobs) {
        expect(await tools.invoke("coding_status", { jobId }, call("status"))).toEqual(
          thread
            ? {
                kind: "untrusted",
                source: "coding-worker",
                data: { job: expected, ...(uncertain ? { earlierInstruction: "unknown" } : {}) },
              }
            : { kind: "denied", reason: "No such coding job" },
        );
        expect(
          await tools.invoke("coding_steer", { jobId, message: "Continue" }, call("steer")),
        ).toMatchObject({ kind: "denied" });
        expect(await tools.invoke("coding_cancel", { jobId }, call("cancel"))).toEqual({
          kind: "result",
          status: expected,
        });
      }
      expect(local.calls).toEqual([]);
    } finally {
      reopened.close();
    }
  }
});

test("a changed worker binding never replays and leaves the job for the owner in T3", async () => {
  for (const changed of [
    { namespace: "namespace-b" },
    { model: "other-model" },
    { instanceId: "other-instance" },
    { projectId: "other-project" },
    { reasoningEffort: "high" as const },
  ]) {
    using local = fixture();
    local.fail.send = "ambiguous";
    const lane = await local.lane();
    const tools = lane.bind(local.scope(), () => true)!;
    const { jobId } = (await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      call("call-1"),
    )) as Started;
    local.fail.send = undefined;
    local.state.binding = { ...workerBinding, ...changed };
    await lane.start();
    expect(local.names()).toEqual(["launch", "send"]);
    expect(await tools.invoke("coding_status", { jobId }, call("call-2"))).toEqual({
      kind: "untrusted",
      source: "coding-worker",
      data: { startedFrom: "chat", task: "Fix it", job: "manual", earlierInstruction: "unknown" },
    });
    expect(await tools.invoke("coding_cancel", { jobId }, call("call-3"))).toEqual({
      kind: "result",
      status: "manual",
    });
    // A manual job's thread is not read either.
    expect(local.names()).toEqual(["launch", "send"]);
    expect(local.outstanding()).toBe(false);
  }
});

test("after restart an explicit effort job replays only with the same effort", async () => {
  for (const keepEffort of [true, false]) {
    using local = fixture();
    local.state.binding = { ...workerBinding, reasoningEffort: "high" };
    local.fail.send = "ambiguous";
    const lane = await local.lane();
    const tools = lane.bind(local.scope(), () => true)!;
    const { jobId } = (await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      call("task"),
    )) as Started;
    lane[Symbol.dispose]();
    local.ledger.close();
    local.calls.length = 0;
    local.fail.send = undefined;
    if (!keepEffort) local.state.binding = workerBinding;
    const reopened = new Ledger(local.path);
    try {
      await local.lane(reopened);
      expect(local.calls).toEqual(
        keepEffort
          ? [
              ["send", "worker-thread", codingTask("Fix it"), `overseer-worker:${jobId}:task`],
              ["read", "worker-thread"],
            ]
          : [],
      );
      expect(local.outstanding(reopened)).toBe(keepEffort);
    } finally {
      reopened.close();
    }
  }
});

test("status reads a job only under its own binding, even with nothing pending", async () => {
  using local = fixture();
  const lane = await local.lane();
  const tools = lane.bind(local.scope(), () => true)!;
  const started = async (id: string) =>
    ((await tools.invoke("delegate_coding", { task: "Fix it" }, call(id))) as Started).jobId;
  const open = await started("call-1");
  const settled = await started("call-2");
  await tools.invoke("coding_cancel", { jobId: settled }, call("call-3"));
  const reads = () => local.names().filter((name) => name === "read").length;
  const before = reads();

  // An outage is transient: no content and no state change.
  local.state.binding = undefined;
  expect(await tools.invoke("coding_status", { jobId: open }, call("call-4"))).toEqual({
    kind: "untrusted",
    source: "coding-worker",
    data: { startedFrom: "chat", task: "Fix it", job: "open" },
  });
  // A changed target: the open job is left to the owner in T3 and the settled one stays stopped,
  // and neither thread is read, stopped or sent to.
  local.state.binding = { ...workerBinding, projectId: "other-project" };
  const interrupts = local.names().filter((name) => name === "interrupt").length;
  expect(await tools.invoke("coding_status", { jobId: open }, call("call-5"))).toEqual({
    kind: "untrusted",
    source: "coding-worker",
    data: { startedFrom: "chat", task: "Fix it", job: "manual" },
  });
  expect(await tools.invoke("coding_status", { jobId: settled }, call("call-6"))).toEqual({
    kind: "untrusted",
    source: "coding-worker",
    data: { startedFrom: "chat", task: "Fix it", job: "stopped" },
  });
  expect(reads()).toBe(before);
  expect(local.names().filter((name) => name === "interrupt")).toHaveLength(interrupts);
  expect(local.names().filter((name) => name === "send")).toHaveLength(2);
});

test("status checks the request owner before reading and before returning a worker reply", async () => {
  for (const stage of ["binding", "read"] as const) {
    using local = fixture();
    let owner = true;
    const tools = (await local.lane()).bind(local.scope(), () => owner)!;
    const { jobId } = (await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      call("task"),
    )) as Started;
    local.during[stage] = () => {
      owner = false;
    };
    expect(await tools.invoke("coding_status", { jobId }, call("status"))).toMatchObject({
      kind: "denied",
    });
    expect(local.names()).toEqual(
      stage === "binding" ? ["launch", "send"] : ["launch", "send", "read"],
    );
  }
});

test("cancelling a deleted thread releases the history and stops retrying", async () => {
  using local = fixture();
  const checked: string[] = [];
  const { interrupt } = codingWorkerHost(
    {
      async call(name) {
        checked.push(name);
        throw new T3McpError("Thread not found", "definite", "thread_not_found");
      },
    },
    workerBinding,
    workerBinding.namespace,
  );
  const lane = await local.lane(local.ledger, { interrupt });
  const tools = lane.bind(local.scope(), () => true)!;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("task"),
  )) as Started;
  expect(await tools.invoke("coding_cancel", { jobId }, call("cancel"))).toEqual({
    kind: "result",
    status: "manual",
  });
  await lane.start();
  expect(checked).toEqual(["t3_thread_read"]);
  expect(local.outstanding()).toBe(false);
});

test("a thread changed in T3 passes to the owner without further sends or stops", async () => {
  for (const action of ["read", "preflight", "interrupt"] as const) {
    using local = fixture();
    const lane = await local.lane();
    const tools = lane.bind(local.scope(), () => true)!;
    const { jobId } = (await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      call("task"),
    )) as Started;
    local.during[action] = () => {
      throw new CodingThreadChanged();
    };
    if (action === "preflight")
      expect(
        await tools.invoke("coding_steer", { jobId, message: "Later" }, call("steer")),
      ).toMatchObject({ kind: "denied" });
    if (action === "interrupt")
      expect(await tools.invoke("coding_cancel", { jobId }, call("cancel"))).toEqual({
        kind: "result",
        status: "manual",
      });
    expect(await tools.invoke("coding_status", { jobId }, call("status"))).toEqual({
      kind: "untrusted",
      source: "coding-worker",
      data: { startedFrom: "chat", task: "Fix it", job: "manual" },
    });
    const before = local.calls.length;
    await lane.start();
    expect(local.calls).toHaveLength(before);
    expect(local.outstanding()).toBe(false);
  }
});

test("a lost cancellation response survives restart without replaying the pending instruction", async () => {
  for (const changed of [false, true]) {
    using local = fixture();
    const lane = await local.lane();
    const tools = lane.bind(local.scope(), () => true)!;
    local.fail.send = "ambiguous";
    const { jobId } = (await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      call("task"),
    )) as Started;
    local.fail.interrupt = "ambiguous";
    expect(await tools.invoke("coding_cancel", { jobId }, call("cancel"))).toEqual({
      kind: "result",
      status: "stopping",
    });
    const cancel = ["interrupt", "worker-thread", stopOf(`overseer-worker:${jobId}`)];
    expect(local.calls.at(-1)).toEqual(cancel);
    lane[Symbol.dispose]();
    local.ledger.close();
    local.calls.length = 0;
    local.fail.interrupt = undefined;
    if (changed) local.state.binding = { ...workerBinding, namespace: "namespace-b" };
    const reopened = new Ledger(local.path);
    try {
      await local.lane(reopened);
      expect(local.calls).toEqual(changed ? [] : [cancel, ["read", "worker-thread"]]);
      expect(
        reopened.database
          .query("SELECT state, send_id, send_text, delivery_unknown FROM coding_worker_jobs")
          .get(),
      ).toEqual({
        state: changed ? "manual" : "stopped",
        send_id: null,
        send_text: null,
        delivery_unknown: 1,
      });
    } finally {
      reopened.close();
    }
  }
});

function rejectCodingTarget() {
  throw new CodingTargetRejected("Overlapping workspaces");
}

test("a rejected coding target hands off cancellation but a temporary outage still retries", async () => {
  for (const rejection of ["cancel", "restart"]) {
    using local = fixture();
    const lane = await local.lane();
    const tools = lane.bind(local.scope(), () => true)!;
    local.fail.send = "ambiguous";
    const { jobId } = (await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      call("start"),
    )) as Started;
    if (rejection === "restart") {
      local.during.binding = () => {
        throw new T3McpError("Offline", "definite", "unreachable");
      };
      expect(await tools.invoke("coding_cancel", { jobId }, call("cancel"))).toMatchObject({
        status: "stopping",
      });
      expect(local.outstanding()).toBe(true);
      local.during.binding = rejectCodingTarget;
      await lane.start();
    } else {
      local.during.binding = rejectCodingTarget;
      expect(await tools.invoke("coding_cancel", { jobId }, call("cancel"))).toMatchObject({
        status: "manual",
      });
    }
    expect(local.outstanding()).toBe(false);
    await lane.start();
    expect(local.names()).toEqual(["launch", "send"]);
    expect(await tools.invoke("coding_status", { jobId }, call("check"))).toMatchObject({
      data: { job: "manual", earlierInstruction: "unknown" },
    });
  }
});

test("a stop waits for T3 and stays pending until it confirms", async () => {
  using local = fixture();
  const lane = await local.lane();
  const tools = lane.bind(local.scope(), () => true)!;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("call-1"),
  )) as Started;
  local.state.binding = undefined;
  expect(await tools.invoke("coding_cancel", { jobId }, call("call-2"))).toEqual({
    kind: "result",
    status: "stopping",
  });
  local.state.binding = workerBinding;
  local.fail.interrupt = "ambiguous";
  await lane.start();
  expect(await tools.invoke("coding_status", { jobId }, call("call-3"))).toMatchObject({
    data: { job: "stopping" },
  });
  expect(local.outstanding()).toBe(true);
  // T3 accepts the stop, but the run has not ended yet.
  local.fail.interrupt = undefined;
  local.state.stuck = true;
  await lane.start();
  expect(await tools.invoke("coding_status", { jobId }, call("call-4"))).toMatchObject({
    data: { job: "stopping", running: true },
  });
  expect(local.outstanding()).toBe(true);
  local.state.stuck = false;
  await lane.start();
  expect(await tools.invoke("coding_status", { jobId }, call("call-5"))).toMatchObject({
    data: { job: "stopped", running: false },
  });
  expect(local.outstanding()).toBe(false);
  // Each sweep and each status on a stopping job retries the stop.
  expect(local.names().filter((name) => name === "interrupt")).toHaveLength(5);
});

test("a refused read neither confirms a stop nor reaches the model", async () => {
  using local = fixture();
  const tools = (await local.lane()).bind(local.scope(), () => true)!;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("call-1"),
  )) as Started;
  local.fail.read = "definite";
  expect(await tools.invoke("coding_cancel", { jobId }, call("call-2"))).toEqual({
    kind: "result",
    status: "stopping",
  });
  expect(await tools.invoke("coding_status", { jobId }, call("call-3"))).toEqual({
    kind: "untrusted",
    source: "coding-worker",
    data: { startedFrom: "chat", task: "Fix it", job: "stopping" },
  });
  expect(local.outstanding()).toBe(true);
});

test("a sign-in during a replay or a stop leaves the worker unread and the job with T3", async () => {
  for (const during of ["send", "interrupt"] as const) {
    using local = fixture();
    local.fail.send = "ambiguous";
    const tools = (await local.lane()).bind(local.scope(), () => true)!;
    const { jobId } = (await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      call("call-1"),
    )) as Started;
    local.fail.send = undefined;
    local.during[during] = () => {
      local.state.binding = { ...workerBinding, namespace: "namespace-b" };
    };
    const tool = during === "send" ? "coding_status" : "coding_cancel";
    const result = await tools.invoke(tool, { jobId }, call("call-2"));
    expect(local.names()).not.toContain("read");
    expect(local.outstanding()).toBe(false);
    if (tool === "coding_status")
      expect(result).toEqual({
        kind: "untrusted",
        source: "coding-worker",
        data: { startedFrom: "chat", task: "Fix it", job: "manual" },
      });
    else expect(result).toEqual({ kind: "result", status: "manual" });
  }
});

test("a sign-in after a confirmed stop leaves the job stopped and unread", async () => {
  using local = fixture();
  const tools = (await local.lane()).bind(local.scope(), () => true)!;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("call-1"),
  )) as Started;
  expect(await tools.invoke("coding_cancel", { jobId }, call("call-2"))).toMatchObject({
    status: "stopped",
  });
  const reads = local.names().filter((name) => name === "read").length;
  // T3's binding changes before the read.
  local.during.binding = () => {
    local.state.binding = { ...workerBinding, namespace: "namespace-b" };
  };
  expect(await tools.invoke("coding_status", { jobId }, call("call-3"))).toEqual({
    kind: "untrusted",
    source: "coding-worker",
    data: { startedFrom: "chat", task: "Fix it", job: "stopped" },
  });
  expect(local.names().filter((name) => name === "read")).toHaveLength(reads);
});

test("without the opt-in, outstanding jobs are handed to T3 untouched", async () => {
  using local = fixture();
  const lane = await local.lane();
  local.fail.send = "ambiguous";
  const tools = lane.bind(local.scope(), () => true)!;
  await tools.invoke("delegate_coding", { task: "Fix it" }, call("call-1"));
  local.fail.send = undefined;
  await tools.invoke("delegate_coding", { task: "Fix that" }, call("call-2"));
  local.state.stuck = true;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Fix more" },
    call("call-3"),
  )) as Started;
  await tools.invoke("coding_cancel", { jobId }, call("call-4"));
  local.ledger.database.run(
    `INSERT INTO coding_worker_jobs (job_id, session_id, thread_generation, namespace, project_id,
       instance_id, model, state, created_at)
     SELECT 'lost', session_id, thread_generation, namespace, project_id, instance_id, model,
       'launching', created_at FROM coding_worker_jobs LIMIT 1`,
  );
  lane[Symbol.dispose]();
  const calls = local.calls.length;
  releaseCodingWorkers(local.ledger);
  expect(local.calls).toHaveLength(calls);
  expect(local.outstanding()).toBe(false);
  expect(
    local.ledger.database
      .query<[string, null, number], []>(
        "SELECT state, send_id, delivery_unknown FROM coding_worker_jobs ORDER BY state, delivery_unknown",
      )
      .values(),
  ).toEqual([
    ["manual", null, 0],
    ["manual", null, 0],
    ["manual", null, 1],
    ["stopped", null, 0],
  ]);
  expect(() =>
    local.ledger.createDeletionPreview("actor-1", {
      scope: { kind: "session", sessionId: "voice-1" },
    }),
  ).not.toThrow();
});

test("a reset stops the previous generation's jobs, retrying until T3 confirms", async () => {
  using local = fixture();
  const lane = await local.lane();
  const tools = lane.bind(local.scope(), () => true)!;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("call-1"),
  )) as Started;
  local.reset();
  local.fail.interrupt = "ambiguous";
  await lane.afterReset("different-session");
  expect(local.names()).toEqual(["launch", "send"]);
  await lane.afterReset("voice-1");
  expect(local.calls.at(-1)).toEqual([
    "interrupt",
    "worker-thread",
    stopOf(`overseer-worker:${jobId}`),
  ]);
  expect(local.outstanding()).toBe(true);
  local.fail.interrupt = undefined;
  await lane.start();
  expect(local.outstanding()).toBe(false);
});

test("a reset racing a launch or a steer sends nothing to the old generation's worker", async () => {
  {
    using local = fixture();
    let current = true;
    const tools = (await local.lane()).bind(local.scope(), () => current)!;
    local.during.launch = () => {
      local.reset();
      current = false;
    };
    expect(await tools.invoke("delegate_coding", { task: "Fix it" }, call("call-1"))).toMatchObject(
      { kind: "denied" },
    );
    // The worker never got its task, so it is left idle without a stop.
    expect(local.names()).toEqual(["launch"]);
    expect(local.outstanding()).toBe(false);
  }
  {
    using local = fixture();
    let current = true;
    const tools = (await local.lane()).bind(local.scope(), () => current)!;
    const { jobId } = (await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      call("call-1"),
    )) as Started;
    // Reset lands after the steer was admitted but before its message goes out.
    local.state.binding = new Proxy(workerBinding, {
      get(target, key, receiver) {
        if (key === "namespace" && current) {
          local.reset();
          current = false;
        }
        return Reflect.get(target, key, receiver);
      },
    });
    expect(
      await tools.invoke("coding_steer", { jobId, message: "Then lint" }, call("call-2")),
    ).toMatchObject({ kind: "denied" });
    expect(local.calls.filter(([, , text]) => text === "Then lint")).toEqual([]);
  }
});

test("Reset or owner loss during the stock thread check leaves no instruction to replay", async () => {
  for (const reset of [true, false]) {
    using local = fixture();
    let active = true;
    const lane = await local.lane();
    const tools = lane.bind(local.scope(), () => active)!;
    local.during.preflight = () => {
      if (reset) local.reset();
      else active = false;
    };
    const result = await tools.invoke("delegate_coding", { task: "Fix it" }, call("task"));
    expect(result).toMatchObject({ kind: "denied" });
    await lane.start();
    expect(local.names()).toEqual(["launch"]);
    expect(local.outstanding()).toBe(false);
    expect(
      local.ledger.database.query("SELECT send_text FROM coding_worker_jobs").values(),
    ).toEqual([[null]]);
  }
});

test("a launch lost before its receipt is closed with its task unsent after a restart", async () => {
  using local = fixture();
  (await local.lane())[Symbol.dispose]();
  local.ledger.database
    .query(
      `INSERT INTO coding_worker_jobs
        (job_id, session_id, thread_generation, namespace, project_id, instance_id, model,
         state, send_id, send_text, created_at, stock_full_access)
       VALUES ('00000000-0000-4000-8000-000000000001', 'voice-1', 1, 'namespace-a',
         'project-synthetic', 'claude', 'claude-model', 'launching', 'launch:task', 'Fix it', 0, 1)`,
    )
    .run();
  expect(local.outstanding()).toBe(true);
  local.ledger.close();
  const reopened = new Ledger(local.path);
  try {
    await local.lane(reopened);
    expect(local.calls).toEqual([]);
    expect(local.outstanding(reopened)).toBe(false);
    expect(
      reopened.database.query("SELECT state, send_id, send_text FROM coding_worker_jobs").all(),
    ).toEqual([{ state: "stopped", send_id: null, send_text: null }]);
  } finally {
    reopened.close();
  }
});

test("new work whose authority ends at the send boundary is dropped unsent", async () => {
  {
    using local = fixture();
    const lane = await local.lane();
    const aborted = new AbortController();
    const tools = lane.bind(local.scope(), () => true)!;
    // The task's own binding read is the last await before its send.
    local.during.launch = () => {
      local.during.binding = () => aborted.abort();
    };
    expect(
      await tools.invoke(
        "delegate_coding",
        { task: "Fix it" },
        { toolCallId: "call-1", signal: aborted.signal },
      ),
    ).toMatchObject({ kind: "denied" });
    expect(local.names()).toEqual(["launch"]);
    await lane.start();
    expect(local.names()).toEqual(["launch"]);
  }
  {
    using local = fixture();
    const lane = await local.lane();
    let owner = true;
    const tools = lane.bind(local.scope(), () => owner)!;
    const { jobId } = (await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      call("call-1"),
    )) as Started;
    local.during.binding = () => {
      owner = false;
    };
    expect(
      await tools.invoke("coding_steer", { jobId, message: "Then lint" }, call("call-2")),
    ).toMatchObject({ kind: "denied" });
    await lane.start();
    expect(local.calls.filter(([, , text]) => text === "Then lint")).toEqual([]);
  }
});

test("lost authority during the first send stops the job without exposing or replaying it", async () => {
  for (const loss of ["abort", "owner"]) {
    using local = fixture();
    const lane = await local.lane();
    const abort = new AbortController();
    let active = true;
    const tools = lane.bind(local.scope(), () => active)!;
    local.during.send = () => {
      if (loss === "abort") abort.abort();
      else active = false;
    };
    if (loss === "owner") local.fail.send = "ambiguous";
    const result = await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      {
        toolCallId: "start",
        signal: abort.signal,
      },
    );
    expect(local.names()).toEqual(["launch", "send", "interrupt", "read"]);
    expect(result).toMatchObject({ kind: "denied" });
    expect(result).not.toHaveProperty("jobId");
    await lane.start();
    expect(local.names()).toEqual(["launch", "send", "interrupt", "read"]);
    expect(local.outstanding()).toBe(false);
  }
});

test("a closed lane starts no host call and leaves an in-flight send recoverable", async () => {
  {
    using local = fixture();
    const lane = await local.lane();
    const tools = lane.bind(local.scope(), () => true)!;
    local.during.launch = () => {
      local.during.binding = () => lane[Symbol.dispose]();
    };
    expect(await tools.invoke("delegate_coding", { task: "Fix it" }, call("call-1"))).toMatchObject(
      { kind: "denied" },
    );
    expect(local.names()).toEqual(["launch"]);
    expect(await tools.invoke("delegate_coding", { task: "Again" }, call("call-2"))).toMatchObject({
      kind: "denied",
    });
    expect(local.names()).toEqual(["launch"]);
  }
  {
    // Shutdown closes the ledger while a sweep waits on T3; the sweep must not touch it.
    using local = fixture();
    const lane = await local.lane();
    local.during.binding = () => {
      lane[Symbol.dispose]();
      local.ledger.close();
    };
    await lane.start();
  }
  {
    using local = fixture();
    const lane = await local.lane();
    const tools = lane.bind(local.scope(), () => true)!;
    local.during.send = () => lane[Symbol.dispose]();
    expect(await tools.invoke("delegate_coding", { task: "Fix it" }, call("call-1"))).toMatchObject(
      { kind: "denied" },
    );
    const [, , , sendId] = local.calls.find(([name]) => name === "send")!;
    local.calls.length = 0;
    local.ledger.close();
    const reopened = new Ledger(local.path);
    try {
      const resumed = await local.lane(reopened);
      expect(local.calls).toEqual([
        ["send", "worker-thread", codingTask("Fix it"), sendId],
        ["read", "worker-thread"],
      ]);
      const owned = resumed.bind(local.scope(), () => true)!;
      const jobId = String(sendId).split(":")[1];
      expect(await owned.invoke("coding_status", {}, call("recover"))).toEqual({
        kind: "untrusted",
        source: "coding-worker",
        data: { jobs: [{ jobId, startedFrom: "chat", task: "Fix it", job: "open" }] },
      });
      for (const other of [local.scope(2), { ...local.scope(), sessionId: "elsewhere" }]) {
        expect(
          await resumed.bind(other, () => true)!.invoke("coding_status", {}, call("other")),
        ).toMatchObject({ data: { jobs: [] } });
      }
      expect(local.names()).toEqual(["send", "read"]);
      expect(await owned.invoke("coding_cancel", { jobId }, call("stop"))).toMatchObject({
        status: "stopped",
      });
      expect(await owned.invoke("coding_status", {}, call("again"))).toMatchObject({
        data: { jobs: [{ jobId, job: "stopped" }] },
      });
    } finally {
      reopened.close();
    }
  }
});

test("fresh work revoked while T3 is offline or the lane closes is never sent after reopen", async () => {
  for (const interrupt of ["offline", "dispose"] as const) {
    for (const work of ["task", "steer"] as const) {
      using local = fixture();
      const lane = await local.lane();
      let owner = true;
      const tools = lane.bind(local.scope(), () => owner)!;
      let jobId: string | undefined;
      if (work === "steer")
        ({ jobId } = (await tools.invoke(
          "delegate_coding",
          { task: "Fix it" },
          call("call-1"),
        )) as Started);
      // The last binding read before the send: T3 goes offline and the request is revoked, or
      // the daemon shuts the lane down.
      const revoke = () => {
        if (interrupt === "offline") {
          owner = false;
          local.state.binding = undefined;
        } else lane[Symbol.dispose]();
      };
      if (work === "task") local.during.launch = () => (local.during.binding = revoke);
      else local.during.binding = revoke;
      expect(
        await (work === "task"
          ? tools.invoke("delegate_coding", { task: "Fix it" }, call("call-2"))
          : tools.invoke("coding_steer", { jobId, message: "Then lint" }, call("call-2"))),
      ).toMatchObject({ kind: "denied" });
      const sends = () => local.calls.filter(([name]) => name === "send").length;
      const before = sends();
      local.state.binding = workerBinding;
      local.ledger.close();
      const reopened = new Ledger(local.path);
      try {
        await local.lane(reopened);
        expect(sends()).toBe(before);
        expect(local.outstanding(reopened)).toBe(work === "steer");
      } finally {
        reopened.close();
      }
    }
  }
});

test("an outstanding job blocks deleting its history but never Reset", async () => {
  using local = fixture();
  const tools = (await local.lane()).bind(local.scope(), () => true)!;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("call-1"),
  )) as Started;
  const preview = () =>
    local.ledger.createDeletionPreview("actor-1", {
      scope: { kind: "session", sessionId: "voice-1" },
    });
  expect(preview).toThrow("outstanding coding job");
  expect(local.ledger.sessionCatalogPage(undefined, { limit: 5 }).sessions[0]).toMatchObject({
    hasOutstandingWork: false,
  });
  await tools.invoke("coding_cancel", { jobId }, call("call-2"));
  expect(preview).not.toThrow();
});

test("an unreachable T3 during a replay keeps the earlier send pending", async () => {
  using local = fixture();
  local.fail.send = "ambiguous";
  const tools = (await local.lane()).bind(local.scope(), () => true)!;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("call-1"),
  )) as Started;
  local.fail.send = "unreachable";
  expect(
    await tools.invoke("coding_steer", { jobId, message: "Then lint" }, call("call-2")),
  ).toEqual({ kind: "denied", reason: "The previous instruction is not confirmed" });
  local.fail.send = undefined;
  expect(
    await tools.invoke("coding_steer", { jobId, message: "Then lint" }, call("call-3")),
  ).toEqual({ kind: "result", status: "sent" });
  expect(
    local.calls.filter(([name]) => name === "send").map(([, , text, id]) => [text, id]),
  ).toEqual([
    [codingTask("Fix it"), `overseer-worker:${jobId}:task`],
    [codingTask("Fix it"), `overseer-worker:${jobId}:task`],
    [codingTask("Fix it"), `overseer-worker:${jobId}:task`],
    ["Then lint", `overseer-worker:${jobId}:call-3`],
  ]);
});

test("a sweep hands an open job to T3 once its binding changes", async () => {
  using local = fixture();
  const lane = await local.lane();
  const tools = lane.bind(local.scope(), () => true)!;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("call-1"),
  )) as Started;
  local.state.binding = { ...workerBinding, namespace: "namespace-b" };
  await lane.start();
  expect(local.outstanding()).toBe(false);
  expect(local.names()).toEqual(["launch", "send"]);
  local.state.binding = { ...workerBinding };
  expect(await tools.invoke("coding_status", { jobId }, call("call-2"))).toMatchObject({
    data: { job: "manual" },
  });
});

test("status settles a stopping job and reads only under the binding it ends with", async () => {
  {
    using local = fixture();
    const tools = (await local.lane()).bind(local.scope(), () => true)!;
    const { jobId } = (await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      call("call-1"),
    )) as Started;
    local.state.stuck = true;
    expect(await tools.invoke("coding_cancel", { jobId }, call("call-2"))).toMatchObject({
      status: "stopping",
    });
    local.state.stuck = false;
    expect(await tools.invoke("coding_status", { jobId }, call("call-3"))).toMatchObject({
      data: { job: "stopped", running: false },
    });
    expect(local.outstanding()).toBe(false);
  }
  {
    using local = fixture();
    local.fail.send = "ambiguous";
    const tools = (await local.lane()).bind(local.scope(), () => true)!;
    const { jobId } = (await tools.invoke(
      "delegate_coding",
      { task: "Fix it" },
      call("call-1"),
    )) as Started;
    // T3 goes away after the replay and before the status read.
    local.during.send = () => {
      local.state.binding = undefined;
    };
    expect(await tools.invoke("coding_status", { jobId }, call("call-2"))).toEqual({
      kind: "untrusted",
      source: "coding-worker",
      data: { startedFrom: "chat", task: "Fix it", job: "open", lastInstruction: "unconfirmed" },
    });
    expect(local.names()).not.toContain("read");
  }
});

test("Control offers coding workers to owner requests on Brain", async () => {
  await using control = toolService(
    {
      codingWorkers: {
        async afterReset() {},
        async afterStop() {},
        bind: () => ({
          tools: [
            { name: "delegate_coding", description: "Fixture", inputSchema: z.strictObject({}) },
          ],
          invoke: async () => ({ kind: "result" }),
        }),
      },
      // A plugin cannot shadow a lane tool.
      portableRead: shadowingPlugin(() => ["coding_cancel"]).portableRead,
    },
    "Fix the synthetic fixture",
  );
  const { ledger, connect, offered } = control;
  const laneTools = (sessionId: string, trigger: "user" | "read-only" = "user") =>
    offered(sessionId, trigger)
      .tools.map(({ name }) => name)
      .filter((name) => name.startsWith("delegate_") || name.startsWith("coding_"));
  await connect("fixture-device", "android");
  expect(laneTools("fixture-device")).toEqual(["delegate_coding"]);
  control.finish("fixture-device");

  ledger.operatorDriver = "t3";
  await connect("fixture-t3", "desktop");
  expect(laneTools("fixture-t3")).toEqual([]);
  control.finish("fixture-t3");
  ledger.operatorDriver = "brain";

  await connect("fixture-admin", "desktop");
  expect(laneTools("fixture-admin", "read-only")).toEqual([]);
  expect(laneTools("fixture-admin")).toEqual(["delegate_coding"]);
  // A coding job never buys, so with nothing else to buy with there is nothing to ask about.
  expect(offered("fixture-admin", "user").tools.map(({ name }) => name)).not.toContain(
    PURCHASE_CARD_TOOL,
  );
  for (const admitted of [false, true]) {
    const admission = Promise.withResolvers<boolean>();
    let active = true;
    const tools = offered("fixture-admin", "user", {
      accepted: admission.promise,
      isCurrent: () => active,
    });
    const result = tools.invoke("delegate_coding", {}, call("start"));
    if (admitted) active = false;
    admission.resolve(admitted);
    expect(await result).toMatchObject({ kind: "denied" });
  }
});

test("schema 52 adds coding worker jobs to an existing ledger", () => {
  using local = fixture();
  local.ledger.database.exec(
    "DROP INDEX coding_worker_jobs_outstanding; DROP TABLE coding_worker_jobs; PRAGMA user_version = 51",
  );
  local.ledger.close();
  const upgraded = new Ledger(local.path);
  try {
    expect(upgraded.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(upgraded.sessionCatalogPage(undefined, { limit: 5 }).sessions[0]).toMatchObject({
      sessionId: "voice-1",
      hasOutstandingWork: false,
    });
  } finally {
    upgraded.close();
  }
});

test("an instruction that waited through the schema 84 upgrade is still sent", async () => {
  using local = fixture();
  local.fail.send = "ambiguous";
  const lane = await local.lane();
  await lane
    .bind(local.scope(), () => true)!
    .invoke("delegate_coding", { task: "Fix it" }, call("start"));
  lane[Symbol.dispose]();
  local.ledger.database.exec(
    "ALTER TABLE coding_worker_jobs DROP COLUMN send_task; PRAGMA user_version = 83",
  );
  local.ledger.close();
  delete local.fail.send;
  const upgraded = new Ledger(local.path);
  try {
    await local.lane(upgraded);
    expect(local.names()).toEqual(["launch", "send", "send", "read"]);
  } finally {
    upgraded.close();
  }
});

test("a stop that was under way through the schema 91 upgrade is still the same one", async () => {
  using local = fixture();
  const lane = await local.lane();
  const { invoke } = lane.bind(local.scope(), () => true)!;
  const { jobId } = (await invoke("delegate_coding", { task: "Fix it" }, call("start"))) as Started;
  local.fail.interrupt = "ambiguous";
  await invoke("coding_cancel", { jobId }, call("cancel"));
  lane[Symbol.dispose]();
  local.ledger.database.exec(
    "ALTER TABLE coding_worker_jobs DROP COLUMN stop_id; PRAGMA user_version = 90",
  );
  local.ledger.close();
  delete local.fail.interrupt;
  const upgraded = new Ledger(local.path);
  try {
    await local.lane(upgraded);
    expect(local.calls.findLast(([name]) => name === "interrupt")).toEqual([
      "interrupt",
      "worker-thread",
      `overseer-worker:${jobId}:cancel`,
    ]);
    expect(local.outstanding(upgraded)).toBe(false);
  } finally {
    upgraded.close();
  }
});

test("a coding thread is hidden from other sessions once any task that instructed it is private", async () => {
  using local = fixture();
  const { ledger } = local;
  startSession(ledger, "friday");
  const lane = await local.lane();
  const during = (taskId: string) => {
    append(ledger, "voice-1", { type: "TaskAccepted", payload: { title: taskId }, taskId });
    return lane.bind({ ...local.scope(), taskId }, () => true)!;
  };
  const isLent = () => {
    refreshScopedPointers(ledger, "voice-1");
    return ledger.contextPointers.listPointers("friday", { kinds: ["t3_thread"] }).length === 1;
  };
  const { jobId } = (await during("first").invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("task"),
  )) as Started;
  await Bun.sleep(2);
  const later = during("private");
  const onlyLooks = during("unrelated");
  await later.invoke("coding_steer", { jobId, message: "Read the diary" }, call("steer"));
  await onlyLooks.invoke("coding_status", { jobId }, call("status"));
  expect(isLent()).toBe(true);

  excludeTask(ledger, "voice-1", "unrelated");
  expect(isLent()).toBe(true);
  excludeTask(ledger, "voice-1", "private");
  expect(isLent()).toBe(false);
});

test("only a task that may have reached a coding thread is linked to it", async () => {
  using local = fixture();
  const { ledger } = local;
  startSession(ledger, "friday");
  const lane = await local.lane();
  const during = (taskId: string) => {
    append(ledger, "voice-1", { type: "TaskAccepted", payload: { title: taskId }, taskId });
    return lane.bind({ ...local.scope(), taskId }, () => true)!;
  };
  // The other sessions learn of the thread, and of its end, although nobody looks at this one.
  const states = () => ledger.contextPointers.listPointers("friday").map(({ state }) => state);
  const { jobId } = (await during("first").invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("task"),
  )) as Started;
  expect(states()).toEqual(["active"]);

  /** `happens` once the request may use the tool, and before T3 answers. */
  const steer = (taskId: string, happens: () => void) => {
    const tools = during(taskId);
    happens();
    return tools.invoke("coding_steer", { jobId, message: "Read the diary" }, call(taskId));
  };
  const refusals = {
    refused: () => (local.fail.send = "definite"),
    unreachable: () => (local.fail.send = "unreachable"),
    unsent: () => (local.state.binding = { ...workerBinding, canSend: false }),
  };
  for (const [taskId, refuse] of Object.entries(refusals)) {
    expect(await steer(taskId, refuse)).toEqual({
      kind: "denied",
      reason: "The coding worker did not receive it",
    });
    excludeTask(ledger, "voice-1", taskId);
    expect(states()).toEqual(["active"]);
    local.state.binding = workerBinding;
    delete local.fail.send;
    await lane.start();
  }

  const unclear = await steer("unclear", () => (local.fail.send = "ambiguous"));
  expect(unclear).toMatchObject({ status: "unconfirmed" });
  excludeTask(ledger, "voice-1", "unclear");
  expect(states()).toEqual([]);
});

/** A coding job whose thread another session has opened, and which gets one more instruction. */
async function readJob(local: ReturnType<typeof fixture>) {
  const { ledger } = local;
  startSession(ledger, "friday");
  startSession(ledger, "source");
  const lane = await local.lane();
  const during = (taskId: string, from = lane) => {
    append(ledger, "voice-1", { type: "TaskAccepted", payload: { title: taskId }, taskId });
    return from.bind({ ...local.scope(), taskId }, () => true)!;
  };
  const { jobId } = (await during("first").invoke(
    "delegate_coding",
    { task: "Fix it" },
    call("task"),
  )) as Started;
  const withdrawn: string[] = [];
  onLegReadsWithdrawn(ledger.database, ({ threadId }) => void withdrawn.push(threadId));
  const shown = () => ledger.contextPointers.listPointers("friday", { kinds: ["t3_thread"] });
  const read = (sessionId: string, pointers: ReturnType<typeof shown>) =>
    recordLegReads(ledger.database, { sessionId, threadId: `${sessionId}/1` }, pointers);
  const open = (sessionId = "friday") => read(sessionId, shown());
  open();

  return {
    lane,
    open,
    /** The threads that lost what they had read. */
    withdrawn,
    isShown: () => shown().length === 1,
    steer: (taskId: string) =>
      during(taskId).invoke("coding_steer", { jobId, message: "Go on" }, call(taskId)),
    status: (from: typeof lane) =>
      during("status", from).invoke("coding_status", { jobId }, call("status")),
    stop: () => during("stop").invoke("coding_cancel", { jobId }, call("stop")),
    /** The session of the job reads something that another session can take back. */
    readSource: (sessionId = "source") =>
      read("voice-1", [saveCall(ledger, sessionId, "a surprise")]),
    traces: () =>
      ledger.database
        .query(`
          SELECT source AS name FROM work_sources WHERE source <> 'first'
          UNION ALL SELECT source_session_id FROM leg_reads WHERE thread_id LIKE 't3_thread:%'
        `)
        .all(),
  };
}

test("an instruction that a coding thread refuses changes nothing that others read of it", async () => {
  using local = fixture();
  const job = await readJob(local);
  job.readSource();
  local.fail.send = "definite";
  // While it is on its way the thread may already know what the task is about.
  local.during.send = () => {
    excludeTask(local.ledger, "voice-1", "private");
    expect(job.isShown()).toBe(false);
    expect(job.withdrawn).toEqual([]);
  };
  await job.steer("private");
  expect(job.isShown()).toBe(true);
  expect(job.withdrawn).toEqual([]);
  expect(job.traces()).toEqual([]);

  clearSession(local.ledger, "source");
  expect(job.isShown()).toBe(true);
  expect(job.withdrawn).toEqual(["voice-1/1"]);
});

test("an instruction that may have arrived takes nothing back until that is known", async () => {
  for (const settled of ["arrived", "refused", "never known"] as const) {
    using local = fixture();
    const job = await readJob(local);
    local.fail.send = "ambiguous";
    await job.steer("private");
    excludeTask(local.ledger, "voice-1", "private");
    expect(job.isShown()).toBe(false);
    expect(job.withdrawn).toEqual([]);

    if (settled === "never known") {
      delete local.fail.send;
      await job.stop();
    } else {
      if (settled === "refused") local.fail.send = "definite";
      else delete local.fail.send;
      job.lane[Symbol.dispose]();
      await local.lane();
    }
    expect([settled, job.isShown()]).toEqual([settled, settled === "refused"]);
    expect([settled, job.withdrawn]).toEqual([settled, settled === "refused" ? [] : ["friday/1"]]);
  }
});

test("a coding thread that was told something of another session is withheld once that is gone", async () => {
  using local = fixture();
  const job = await readJob(local);
  job.readSource();
  await job.steer("second");
  expect(job.isShown()).toBe(true);
  // What it says from now on can repeat the source, for whoever opens it.
  job.open();
  clearSession(local.ledger, "source");
  expect(job.isShown()).toBe(false);
  expect(job.withdrawn.toSorted()).toEqual(["friday/1", "t3_thread:worker-thread", "voice-1/1"]);
  refreshScopedPointers(local.ledger, "voice-1");
  expect(job.isShown()).toBe(false);
});

test("an instruction that may have arrived is not sent again once its source is gone", async () => {
  using local = fixture();
  const job = await readJob(local);
  job.readSource();
  local.fail.send = "ambiguous";
  expect(await job.steer("second")).toMatchObject({ status: "unconfirmed" });
  const sent = () => local.names().filter((name) => name === "send").length;
  const before = sent();
  delete local.fail.send;

  clearSession(local.ledger, "source");
  expect(job.isShown()).toBe(false);
  const { database } = local.ledger;
  expect(JSON.stringify(database.query("SELECT * FROM coding_worker_jobs").all())).not.toContain(
    "Go on",
  );

  job.lane[Symbol.dispose]();
  const restarted = await local.lane();
  // Nobody will ever know whether it arrived, and the owner is told so. The job itself goes on.
  expect(await job.status(restarted)).toMatchObject({
    data: { job: "open", earlierInstruction: "unknown" },
  });
  expect(sent()).toBe(before);
});

test("whoever read a coding thread while its instruction was uncertain keeps that only if it arrived", async () => {
  for (const settled of ["arrived", "refused", "never known"] as const) {
    using local = fixture();
    const job = await readJob(local);
    startSession(local.ledger, "third");
    startSession(local.ledger, "saturday");
    job.readSource("third");
    await job.steer("certain");
    job.readSource();
    local.fail.send = "ambiguous";
    await job.steer("uncertain");
    job.open("saturday");
    job.open();

    if (settled === "refused") local.fail.send = "definite";
    else delete local.fail.send;
    if (settled === "never known") await job.stop();
    else {
      job.lane[Symbol.dispose]();
      await local.lane();
    }
    clearSession(local.ledger, "source");
    const cut = () => job.withdrawn.filter((thread) => /day/.test(thread)).toSorted();
    expect([settled, cut()]).toEqual([
      settled,
      settled === "refused" ? [] : ["friday/1", "saturday/1"],
    ]);

    // What the thread certainly was told of another session is not forgotten with it.
    job.withdrawn.length = 0;
    clearSession(local.ledger, "third");
    if (settled === "refused") expect(cut()).toEqual(["friday/1", "saturday/1"]);
  }
});

test("a reader stays uncertain while one of two coding threads may have the source", async () => {
  using local = fixture();
  const { database } = local.ledger;
  const job = await readJob(local);
  job.readSource();
  const uncertain = () =>
    database
      .query("SELECT thread_id FROM leg_reads WHERE uncertain = 1 ORDER BY thread_id")
      .all()
      .map((row) => (row as { thread_id: string }).thread_id);
  const thread = { sessionId: "voice-1", threadId: "voice-1/1" };
  const [first, second] = ["worker-thread", "other-thread"].map((refId) => ({
    kind: "t3_thread" as const,
    refId,
  })) as [InstructedWork, InstructedWork];
  lendLegReads(database, thread, first, true);
  lendLegReads(database, thread, second, true);
  job.open();
  expect(uncertain()).toEqual(["friday/1", "t3_thread:other-thread", "t3_thread:worker-thread"]);
  settleLentReads(database, first, false);
  expect(uncertain()).toEqual(["friday/1", "t3_thread:other-thread"]);
  settleLentReads(database, second, false);
  expect(uncertain()).toEqual([]);
  clearSession(local.ledger, "source");
  expect(job.withdrawn).toEqual(["voice-1/1"]);
});

test("cancelling the request that steered a job on another device stops replay of that steer", async () => {
  using local = fixture();
  const request = runningRequest(local);
  const connectionEpoch = startBoundSession(local.ledger, "other", "openai", "desktop", {
    ...operatorBinding(1),
    voiceSessionId: "other",
    opencodeSessionId: "other-thread",
  });
  const other = { ...otherRequest(local), sessionId: "other", connectionEpoch };
  const { tools, jobId, lane } = await startedFor(local, other);
  local.fail.send = "ambiguous";
  expect(
    await tools(local.scope()).invoke(
      "coding_steer",
      { jobId, message: "Include the lexer." },
      call("follow"),
    ),
  ).toMatchObject({ status: "unconfirmed" });
  request.cancel();
  delete local.fail.send;
  await lane.start();
  expect(local.names().filter((name) => name === "send")).toHaveLength(2);
});

test.each(["first instruction", "follow-up"])(
  "a waiting %s is never sent once its request is cancelled, wherever the daemon stops",
  async (which) => {
    using local = fixture();
    const request = runningRequest(local);
    let isCancelled = false;
    const lane = await local.lane();
    const tools = lane.bind(local.scope(), () => !isCancelled)!;
    const sends = () => local.names().filter((name) => name === "send").length;
    const commits = everyCommit(local.ledger.database);
    // T3 never answers, so the instruction waits to be sent again.
    let jobId: string | undefined;
    if (which === "follow-up")
      ({ jobId } = (await tools.invoke(
        "delegate_coding",
        { task: "Fix it" },
        call("start"),
      )) as Started);
    local.fail.send = "ambiguous";
    await (jobId
      ? tools.invoke("coding_steer", { jobId, message: "Then lint" }, call("steer"))
      : tools.invoke("delegate_coding", { task: "Fix it" }, call("start")));
    isCancelled = true;
    request.cancel();
    commits.stop();
    delete local.fail.send;

    // Without a restart the next sweep leaves it alone too.
    const before = sends();
    await lane.start();
    expect(sends()).toBe(before);

    const opened: Ledger[] = [];
    let stops = { waiting: 0, cancelled: 0 };
    for (const [index, copy] of commits.copies.entries()) {
      const path = `${local.path}-${index}`;
      await Bun.write(path, copy);
      const reopened = new Ledger(path);
      opened.push(reopened);
      const wasCancelled = reopened.taskCancelRequested("voice-1", "task-1");
      const isWaiting = !!reopened.database
        .query("SELECT 1 FROM coding_worker_jobs WHERE send_id IS NOT NULL")
        .get();
      if (!wasCancelled && !isWaiting) continue;
      // She cancels after the restart, while T3 is still away, unless she had done so before.
      if (!wasCancelled) {
        local.state.binding = undefined;
        await local.lane(reopened);
        request.cancel(reopened);
        local.state.binding = workerBinding;
      }
      stops[wasCancelled ? "cancelled" : "waiting"]++;
      const sent = sends();
      (await local.lane(reopened))[Symbol.dispose]();
      expect({ index, sends: sends() - sent }).toEqual({ index, sends: 0 });
      expect(
        reopened.database
          .query("SELECT send_id, send_text, delivery_unknown FROM coding_worker_jobs")
          .all(),
      ).toEqual([{ send_id: null, send_text: null, delivery_unknown: 1 }]);
      // She is told once.
      expect(
        reopened
          .replay("voice-1", 0)
          .events.flatMap((event) =>
            event.type === "TaskProgress" ? [event.payload.message] : [],
          ),
      ).toEqual([
        "A coding instruction that was still waiting will not be sent again. It may not have reached the coding thread.",
      ]);
    }
    expect(stops.waiting).toBeGreaterThan(0);
    expect(stops.cancelled).toBeGreaterThan(0);
    for (const reopened of opened) reopened.close();
  },
);

test("a coding job is listed with the request that started it, once it has its task", async () => {
  using local = fixture();
  runningRequest(local);
  const lane = await local.lane();
  const tools = lane.bind(local.scope(), () => true)!;
  const listed = () => local.ledger.requests.open().map(({ work }) => work.map(({ kind }) => kind));
  expect(listed()).toEqual([["task"]]);
  await tools.invoke("delegate_coding", { task: "Fix it" }, call("start"));
  expect(listed()).toEqual([["task", "coding"]]);
});

test.each([
  ["took", undefined, ["task-1", "task-2"]],
  ["may have taken", "ambiguous", ["task-1", "task-2"]],
  ["refused", "definite", ["task-1"]],
  ["never got", "unreachable", ["task-1"]],
] as const)(
  "a coding job is also for the request of a message that it %s",
  async (_, failure, tasks) => {
    using local = fixture();
    runningRequest(local);
    const { lane, tools, jobId } = await startedFor(local);
    answered(local);
    runningRequest(local, 2);
    if (failure) local.fail.send = failure;
    await tools(otherRequest(local)).invoke(
      "coding_steer",
      { jobId, message: "Then lint" },
      call("steer"),
    );
    const { requests, database } = local.ledger;
    const isFor = () =>
      requests.of({ kind: "coding", id: jobId }).map(({ work: [task] }) => task?.id);
    expect(isFor()).toEqual([...tasks]);
    listMissing(database);
    expect(isFor()).toEqual([...tasks]);
    delete local.fail.send;
    Object.assign(local.state, { running: false, endedAs: "completed" });
    await lane.start();
    // What came of it is no answer to a request that it never heard of.
    const [other] = requests.of({ kind: "task", id: "task-2", sessionId: "voice-1" });
    expect(requests.results(other!.id)).toHaveLength(tasks.length - 1);
  },
);

const entryOf = ({ ledger }: ReturnType<typeof fixture>) =>
  ledger.requests.of({ kind: "coding", id: jobOf(ledger) })[0]!;
const jobOf = ({ database }: Ledger) =>
  database.query<{ id: string }, []>("SELECT job_id AS id FROM coding_worker_jobs").get()!.id;
/** The request says that it handed the job over, and is answered with that. */
const answered = ({ ledger }: ReturnType<typeof fixture>) =>
  ledger.appendTaskEvent(
    "dispatch-1",
    {
      eventId: "answered",
      source: "operator",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      payload: { summary: "I handed it over" },
    },
    "completed",
  );
const resultsOf = (local: ReturnType<typeof fixture>) =>
  local.ledger.requests.results(entryOf(local).id).map(({ text }) => text);

describe("how a coding job ended is on the list of requests", () => {
  test.each([
    ["completed", "done"],
    ["failed", "failed"],
    ["cancelled", "stopped"],
  ] as const)("when its thread says %s", async (endedAs, state) => {
    using local = fixture();
    runningRequest(local);
    const { lane } = await startedFor(local);
    answered(local);
    expect(entryOf(local).state).toBe("working");
    Object.assign(local.state, { running: false, endedAs });
    await lane.start();
    expect(entryOf(local).state).toBe(state);
    expect(resultsOf(local)).toEqual([
      "I handed it over",
      expect.stringMatching(/^The coding job .+\n\nWorking on it$/su),
    ]);
  });

  test.each(["stopped", "failed"] as const)(
    "when it can no longer go on here (%s)",
    async (state) => {
      using local = fixture();
      runningRequest(local);
      const { lane, tools, jobId } = await startedFor(local);
      answered(local);
      // Somebody works on it in T3 Code, so it is left to them.
      if (state === "failed")
        local.during.interrupt = () => {
          throw new CodingThreadChanged();
        };
      await tools(local.scope()).invoke("coding_cancel", { jobId }, call("stop"));
      await lane.start();
      expect(entryOf(local).state).toBe(state);
    },
  );

  test.each([
    ["cancelled", undefined],
    ["left to T3 Code", new CodingThreadChanged()],
  ])("when its work was finished before it was %s", async (_, refusal) => {
    using local = fixture();
    runningRequest(local);
    const { lane, tools, jobId } = await startedFor(local);
    answered(local);
    Object.assign(local.state, { running: false, endedAs: "completed" });
    await lane.start();
    const before = [entryOf(local).state, resultsOf(local)];
    expect(before[0]).toBe("done");
    if (refusal)
      local.during.interrupt = () => {
        throw refusal;
      };
    await tools(local.scope()).invoke("coding_cancel", { jobId }, call("stop"));
    await lane.start();
    expect(local.ledger.database.query("SELECT state FROM coding_worker_jobs").get()).toEqual({
      state: refusal ? "manual" : "stopped",
    });
    expect([entryOf(local).state, resultsOf(local)]).toEqual(before);
  });

  test("when it was stopped and another one did the work", async () => {
    using local = fixture();
    runningRequest(local);
    const { lane, tools, jobId } = await startedFor(local);
    answered(local);
    await tools(local.scope()).invoke("coding_cancel", { jobId }, call("stop"));
    await lane.start();
    Object.assign(local.state, { launched: "second-thread", running: true });
    await tools(local.scope()).invoke("delegate_coding", { task: "Fix it" }, call("again"));
    expect(entryOf(local).state).toBe("working");
    Object.assign(local.state, { running: false, endedAs: "completed" });
    await lane.start();
    expect(entryOf(local)).toMatchObject({ state: "done", work: [{}, {}, {}] });
  });

  test("when it could not be noted, which neither loses the end nor the job", async () => {
    using local = fixture();
    runningRequest(local);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    local.ledger.database.run(`CREATE TRIGGER refuses BEFORE INSERT ON request_events
      BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`);
    const { lane } = await startedFor(local);
    answered(local);
    Object.assign(local.state, { running: false, endedAs: "completed" });
    await lane.start();
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
    expect(local.names()).toEqual(["launch", "send", "read"]);
    expect(savedEnds(local.ledger)).toHaveLength(1);
    expect(local.ledger.requests.of({ kind: "coding", id: jobOf(local.ledger) })).toEqual([]);
    local.ledger.database.run("DROP TRIGGER refuses");
    listMissing(local.ledger.database);
    expect(entryOf(local)).toMatchObject({ work: [{ kind: "task" }, { kind: "coding" }] });
  });
});

test("a Cancel leaves an instruction of another request to be sent again", async () => {
  using local = fixture();
  local.fail.send = "ambiguous";
  const lane = await local.lane();
  const tools = lane.bind({ ...local.scope(), dispatchId: "earlier" }, () => true)!;
  await tools.invoke("delegate_coding", { task: "Fix it" }, call("start"));
  delete local.fail.send;
  runningRequest(local).cancel();
  await lane.start();
  expect(local.names()).toEqual(["launch", "send", "send", "read"]);
});

test.each([
  { failure: undefined, unknown: 0 },
  { failure: "definite", unknown: 0 },
  { failure: "ambiguous", unknown: 1 },
] as const)(
  "a Cancel during a send leaves it unknown only without an answer (%o)",
  async ({ failure, unknown }) => {
    using local = fixture();
    const request = runningRequest(local);
    const lane = await local.lane();
    if (failure) local.fail.send = failure;
    local.during.send = () => request.cancel();
    await lane
      .bind(local.scope(), () => true)!
      .invoke("delegate_coding", { task: "Fix it" }, call("start"));
    expect(
      local.ledger.database
        .query("SELECT send_id, send_text, delivery_unknown FROM coding_worker_jobs")
        .all(),
    ).toEqual([{ send_id: null, send_text: null, delivery_unknown: unknown }]);
    expect(waitingEnds(local.ledger)).toHaveLength(failure === "definite" ? 0 : 1);
  },
);

/** A job that has its task, and whose worker is at it. */
async function startedJob(local: ReturnType<typeof fixture>, read: () => CodingWorkerState) {
  const ended: string[] = [];
  const lane = await local.lane(local.ledger, { read: async () => read() }, (sessionId) =>
    ended.push(sessionId),
  );
  const tools = lane.bind(local.scope(), () => true)!;
  const job = await tools.invoke("delegate_coding", { task: "Fix it" }, call("start"));
  const { jobId } = job as Started;
  await lane.start();
  return { lane, tools, jobId, ended };
}
const savedEnds = ({ phoneErrands }: Ledger) => phoneErrands.listInboxItems({ kind: "job_result" });
const waitingEnds = ({ database }: Ledger) =>
  database.query<{ task_id: string }, []>("SELECT task_id FROM job_alerts").all();

/** T3 Code names a run by its thread, which a delegated one has a long name for. */
const RUN = `run:thread:delegated-task:${"x".repeat(230)}:ordinal:1`;

const startedFor = async (local: ReturnType<typeof fixture>, from = local.scope()) => {
  local.state.run = 1;
  const ended: string[] = [];
  const lane = await local.lane(local.ledger, {}, (sessionId) => ended.push(sessionId));
  const tools = (scope: DaemonToolScope) => lane.bind(scope, () => true)!;
  const job = await tools(from).invoke("delegate_coding", { task: "Fix it" }, call("start"));
  return { lane, tools, ended, jobId: (job as Started).jobId };
};
const stopsSent = ({ names }: ReturnType<typeof fixture>) =>
  names().filter((name) => name === "interrupt").length;
const otherRequest = (local: ReturnType<typeof fixture>) => ({
  ...local.scope(),
  taskId: "task-2",
  dispatchId: "dispatch-2",
});

describe("a stop of the request that started a job", () => {
  test("interrupts it, and the owner is told once that it can be taken up again", async () => {
    using local = fixture();
    const request = runningRequest(local);
    const { lane, ended } = await startedFor(local);
    await lane.afterStop();
    expect(stopsSent(local)).toBe(0);
    request.stop();
    await lane.afterStop();
    await lane.start();
    expect(stopsSent(local)).toBe(1);
    expect(local.outstanding()).toBe(false);
    expect(ended).toEqual(["voice-1"]);
    expect(savedEnds(local.ledger)).toMatchObject([
      {
        summary: expect.stringMatching(
          /stopped along with .+ taken up again.+\n\nWorking on it$/su,
        ),
      },
    ]);
    expect(waitingEnds(local.ledger)).toHaveLength(1);
  });

  test("is made up for once T3 answers again, also after a restart", async () => {
    using local = fixture();
    const request = runningRequest(local);
    const { lane } = await startedFor(local);
    local.state.binding = undefined;
    request.stop();
    await lane.afterStop();
    expect(stopsSent(local)).toBe(0);
    lane[Symbol.dispose]();
    local.state.binding = workerBinding;
    // It accepts the stop, but the run has not ended yet.
    local.state.stuck = true;
    const reopened = await local.lane();
    expect([stopsSent(local), savedEnds(local.ledger)]).toEqual([1, []]);
    local.state.stuck = false;
    await reopened.start();
    expect(savedEnds(local.ledger)).toHaveLength(1);
  });

  test("leaves one alone that has already ended, and its end is told as such", async () => {
    using local = fixture();
    const request = runningRequest(local);
    const { lane } = await startedFor(local);
    local.state.running = false;
    request.stop();
    await lane.afterStop();
    expect(stopsSent(local)).toBe(0);
    expect(savedEnds(local.ledger)).toMatchObject([
      { summary: expect.stringContaining("The coding job was interrupted.") },
    ]);
  });

  test("leaves one alone that the owner has written to themselves", async () => {
    using local = fixture();
    const request = runningRequest(local);
    const { lane } = await startedFor(local);
    local.state.ownerWrote = true;
    request.stop();
    await lane.afterStop();
    expect(stopsSent(local)).toBe(0);
    expect(local.outstanding()).toBe(true);
  });

  test.each(["had started", "has written to since"])(
    "leaves one alone that another request %s",
    async (what) => {
      using local = fixture();
      const request = runningRequest(local);
      const [first, second] = [local.scope(), otherRequest(local)];
      const isOlder = what === "had started";
      const { lane, tools, jobId } = await startedFor(local, isOlder ? second : first);
      const message = { jobId, message: "Add a test" };
      await tools(isOlder ? first : second).invoke("coding_steer", message, call("steer"));
      request.stop();
      await lane.afterStop();
      expect(stopsSent(local)).toBe(0);
      expect(local.outstanding()).toBe(true);
    },
  );

  test.each(["wrote to it", "wrote as the stop went out", "began another run"])(
    "is not tried again once the owner %s",
    async (what) => {
      using local = fixture();
      const request = runningRequest(local);
      const { lane } = await startedFor(local);
      const isFirst = what === "wrote as the stop went out";
      if (!isFirst) {
        local.fail.interrupt = "unreachable";
        request.stop();
        await lane.afterStop();
        delete local.fail.interrupt;
        expect(stopsSent(local)).toBe(1);
        if (what === "wrote to it") local.state.ownerWrote = true;
        else local.state.run = 2;
      } else {
        local.during.preflight = () => void (local.state.ownerWrote = true);
        request.stop();
        await lane.afterStop();
      }
      await lane.start();
      expect(stopsSent(local)).toBe(isFirst ? 0 : 1);
      expect(local.outstanding()).toBe(true);
    },
  );

  test("leaves the result to one that ends just before the stop", async () => {
    using local = fixture();
    const request = runningRequest(local);
    const { lane } = await startedFor(local);
    local.during.preflight = () =>
      void Object.assign(local.state, { running: false, endedAs: "completed" });
    request.stop();
    await lane.afterStop();
    expect(stopsSent(local)).toBe(0);
    expect(savedEnds(local.ledger)).toMatchObject([
      { summary: expect.stringContaining("The coding job is done.") },
    ]);
  });

  test("is told even if T3 never confirmed that the job had its task", async () => {
    using local = fixture();
    const request = runningRequest(local);
    local.fail.send = "ambiguous";
    const { lane } = await startedFor(local);
    request.stop();
    await lane.afterStop();
    await lane.start();
    expect(stopsSent(local)).toBe(1);
    expect(savedEnds(local.ledger)).toMatchObject([
      { summary: expect.stringContaining("stopped along with") },
    ]);
  });

  test.each(["before the stop", "just before the stop goes out"])(
    "tells the result of one that T3 never confirmed and that ends %s",
    async (when) => {
      using local = fixture();
      const request = runningRequest(local);
      local.fail.send = "ambiguous";
      const { lane, ended } = await startedFor(local);
      const end = () => void Object.assign(local.state, { running: false, endedAs: "completed" });
      if (when === "before the stop") end();
      else local.during.preflight = end;
      request.stop();
      await lane.afterStop();
      await lane.start();
      expect([stopsSent(local), local.outstanding()]).toEqual([0, false]);
      expect(ended).toEqual(["voice-1"]);
      expect(savedEnds(local.ledger)).toMatchObject([
        { summary: expect.stringContaining("The coding job is done.") },
      ]);
      expect(waitingEnds(local.ledger)).toHaveLength(1);
    },
  );

  test.each([
    { name: "completed", tells: 1 },
    { name: "completed, and has left the inbox since", tells: 1 },
    { name: "was cancelled", tells: 0 },
  ])(
    "tells nothing more of a run that $name, if a follow-up never arrived",
    async ({ name, tells }) => {
      using local = fixture();
      const request = runningRequest(local);
      const { lane, tools, jobId, ended } = await startedFor(local);
      const { invoke } = tools(local.scope());
      if (name === "was cancelled") await invoke("coding_cancel", { jobId }, call("cancel"));
      else {
        Object.assign(local.state, { running: false, endedAs: "completed" });
        await lane.start();
      }
      if (name.includes("inbox")) local.ledger.database.run("DELETE FROM phone_inbox_items");
      local.fail.send = "ambiguous";
      await invoke("coding_steer", goOn(jobId), call("go-on"));
      request.stop();
      await lane.afterStop();
      expect(local.outstanding()).toBe(false);
      expect(ended).toHaveLength(tells);
    },
  );

  test("is told of a run that began without an instruction, too", async () => {
    using local = fixture();
    const request = runningRequest(local);
    const { lane, ended } = await startedFor(local);
    Object.assign(local.state, { running: false, endedAs: "completed" });
    await lane.start();
    Object.assign(local.state, { run: 2, running: true });
    request.stop();
    await lane.afterStop();
    await lane.start();
    expect(ended).toEqual(["voice-1", "voice-1"]);
    expect(savedEnds(local.ledger)).toContainEqual(
      expect.objectContaining({ summary: expect.stringContaining("stopped along with") }),
    );
  });

  test("is told later if that could not be saved at once", async () => {
    using local = fixture();
    const { database } = local.ledger;
    const request = runningRequest(local);
    const { lane } = await startedFor(local);
    request.stop();
    database.run(`CREATE TRIGGER full BEFORE INSERT ON phone_inbox_items
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await lane.afterStop();
    expect([local.outstanding(), savedEnds(local.ledger)]).toEqual([true, []]);
    database.run("DROP TRIGGER full");
    await lane.start();
    expect(local.outstanding()).toBe(false);
    expect(savedEnds(local.ledger)).toHaveLength(1);
  });

  test("leaves the end to be told if that stop was refused and T3 never confirmed the task", async () => {
    using local = fixture();
    const request = runningRequest(local);
    local.fail.send = "ambiguous";
    const { lane, ended } = await startedFor(local);
    request.cancel();
    local.ledger.database.run("UPDATE operator_actions SET state = 'failed'");
    await lane.afterStop();
    expect([stopsSent(local), local.outstanding(), ended]).toEqual([0, true, []]);
    Object.assign(local.state, { running: false, endedAs: "completed" });
    await lane.start();
    await lane.start();
    expect(ended).toEqual(["voice-1"]);
    expect(savedEnds(local.ledger)).toMatchObject([
      { summary: expect.stringContaining("The coding job is done.") },
    ]);
  });

  test("leaves nothing to tell of a follow-up that never arrived, if that stop was refused", async () => {
    using local = fixture();
    const request = runningRequest(local);
    const { lane, tools, jobId, ended } = await startedFor(local);
    Object.assign(local.state, { running: false, endedAs: "completed" });
    await lane.start();
    local.fail.send = "ambiguous";
    await tools(local.scope()).invoke("coding_steer", goOn(jobId), call("go-on"));
    request.cancel();
    local.ledger.database.run("UPDATE operator_actions SET state = 'failed'");
    await lane.start();
    const reads = local.names().filter((name) => name === "read").length;
    await lane.start();
    // Nobody waits for an end any more, so it is not looked at again.
    expect(local.names().filter((name) => name === "read")).toHaveLength(reads);
    expect(ended).toEqual(["voice-1"]);
  });

  test("stops nothing if that stop was refused", async () => {
    using local = fixture();
    const request = runningRequest(local);
    const { lane } = await startedFor(local);
    request.cancel();
    await lane.afterStop();
    local.ledger.database.run("UPDATE operator_actions SET state = 'failed'");
    await lane.afterStop();
    // It ended later, and not because of that stop.
    local.ledger.transitionTaskDispatch("dispatch-1", "active", "cancelled");
    await lane.afterStop();
    expect(stopsSent(local)).toBe(0);
  });
});

const goOn = (jobId: string) => ({ jobId, message: "Go on after all" });

describe("a job that was stopped", () => {
  test("takes up its work again with its request, and can be stopped with the next one", async () => {
    using local = fixture();
    const first = runningRequest(local);
    const { lane, tools, jobId } = await startedFor(local);
    first.stop();
    await lane.afterStop();
    const second = runningRequest(local, 2);
    const later = tools(otherRequest(local));
    expect(await later.invoke("coding_status", {}, call("list"))).toMatchObject({
      data: { jobs: [{ jobId, job: "stopped" }] },
    });
    expect(await later.invoke("coding_steer", goOn(jobId), call("go-on"))).toEqual({
      kind: "result",
      status: "sent",
    });
    Object.assign(local.state, { run: 2, running: true });
    await lane.start();
    expect([stopsSent(local), local.outstanding()]).toEqual([1, true]);
    second.stop();
    await lane.afterStop();
    expect([local.state.running, local.outstanding()]).toEqual([false, false]);
    expect(savedEnds(local.ledger)).toHaveLength(2);
  });

  test("takes up its work again after a Cancel of the job, and can be cancelled again", async () => {
    using local = fixture();
    const { lane, tools, jobId } = await startedFor(local);
    const { invoke } = tools(local.scope());
    await invoke("coding_cancel", { jobId }, call("cancel"));
    await invoke("coding_steer", goOn(jobId), call("go-on"));
    Object.assign(local.state, { run: 2, running: true });
    expect(await invoke("coding_cancel", { jobId }, call("again"))).toMatchObject({
      status: "stopped",
    });
    await lane.start();
    expect([local.state.running, stopsSent(local)]).toEqual([false, 2]);
    expect(savedEnds(local.ledger)).toEqual([]);
  });

  test.each(["its request", "a Cancel of the job"])(
    "takes nothing on while the stop with %s is still under way",
    async (what) => {
      using local = fixture();
      const request = runningRequest(local);
      const { lane, tools, jobId } = await startedFor(local);
      const { invoke } = tools(otherRequest(local));
      local.state.stuck = true;
      if (what === "its request") {
        request.stop();
        await lane.afterStop();
      } else await invoke("coding_cancel", { jobId }, call("cancel"));
      expect(await invoke("coding_status", { jobId }, call("status"))).toMatchObject({
        data: { job: "stopping" },
      });
      expect(await invoke("coding_steer", goOn(jobId), call("early"))).toMatchObject({
        kind: "denied",
        reason: expect.stringContaining("still being stopped"),
      });
      local.state.stuck = false;
      expect(await invoke("coding_steer", goOn(jobId), call("go-on"))).toMatchObject({
        status: "sent",
      });
      const stops = local.calls.filter(([name]) => name === "interrupt");
      expect(new Set(stops.map(([, , id]) => id)).size).toBe(1);
    },
  );

  test("stays stopped if that does not reach it", async () => {
    using local = fixture();
    const { tools, jobId } = await startedFor(local);
    const { invoke } = tools(local.scope());
    await invoke("coding_cancel", { jobId }, call("cancel"));
    for (const failure of ["definite", "unreachable"] as const) {
      local.fail.send = failure;
      expect(await invoke("coding_steer", goOn(jobId), call(failure))).toMatchObject({
        kind: "denied",
      });
      expect(local.outstanding()).toBe(false);
    }
  });

  test("is not taken up again if its task may not have arrived and never began", async () => {
    using local = fixture();
    const request = runningRequest(local);
    local.fail.send = "ambiguous";
    const { lane, tools, jobId } = await startedFor(local);
    delete local.fail.send;
    Object.assign(local.state, { run: 0, running: false, endedAs: "idle" });
    request.stop();
    await lane.afterStop();
    const sent = local.names().filter((name) => name === "send").length;
    const { invoke } = tools(otherRequest(local));
    expect(await invoke("coding_steer", goOn(jobId), call("go-on"))).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("never got its task"),
    });
    expect(local.names().filter((name) => name === "send")).toHaveLength(sent);
  });

  test("is not taken up again if it never had a task", async () => {
    using local = fixture();
    local.fail.send = "definite";
    const { tools, jobId } = await startedFor(local);
    expect(jobId).toBeUndefined();
    delete local.fail.send;
    local.state.run = 0;
    const { invoke } = tools(local.scope());
    const { data } = (await invoke("coding_status", {}, call("list"))) as {
      data: { jobs: { jobId: string }[] };
    };
    const sent = local.names().length;
    expect(await invoke("coding_steer", goOn(data.jobs[0]!.jobId), call("go-on"))).toMatchObject({
      kind: "denied",
    });
    expect(local.names().slice(sent)).toEqual(["read"]);
  });
});

const isSent = (local: ReturnType<typeof fixture>) =>
  local.calls.some(([name, , , id]) => name === "send" && String(id).endsWith(":waiting"));

describe("an instruction waiting for the worker", () => {
  const dropped = { kind: "denied", reason: expect.stringContaining("was stopped after") };

  test("a stop overtakes a queued instruction without reviving the job", async () => {
    using local = fixture();
    const { tools, jobId } = await startedFor(local);
    const { invoke } = tools(otherRequest(local));
    const steer = invoke("coding_steer", goOn(jobId), call("waiting"));
    const stop = invoke("coding_cancel", { jobId }, call("stop"));
    expect(await steer).toMatchObject(dropped);
    expect(await stop).toMatchObject({ status: "stopped" });
    expect(isSent(local)).toBe(false);
  });

  test.each([undefined, "ambiguous"] as const)(
    "takes the job up again if it was written after a stop that came during an earlier send (%s)",
    async (failure) => {
      using local = fixture();
      const first = runningRequest(local);
      const { lane, tools, jobId } = await startedFor(local);
      let stopped: Promise<void> | undefined;
      let resumed: Promise<unknown> | undefined;
      if (failure) local.fail.send = failure;
      local.during.send = () => {
        first.stop();
        stopped = lane.afterStop();
        runningRequest(local, 2);
        resumed = tools(otherRequest(local)).invoke("coding_steer", goOn(jobId), call("waiting"));
      };
      await tools(local.scope()).invoke("coding_steer", goOn(jobId), call("earlier"));
      delete local.fail.send;
      await stopped;
      expect(await resumed).toMatchObject({ status: "sent" });
      expect(isSent(local)).toBe(true);
    },
  );

  test("still takes the job up again after another stopped job has gone on", async () => {
    using local = fixture();
    const request = runningRequest(local);
    const { lane, tools, jobId } = await startedFor(local);
    const { invoke } = tools(local.scope());
    local.state.launched = "other-thread";
    const other = await invoke("delegate_coding", { task: "Lint it" }, call("other"));
    request.stop();
    await lane.afterStop();
    const later = otherRequest(local);
    const resumeOther = tools(later).invoke(
      "coding_steer",
      goOn((other as Started).jobId),
      call("other-goes-on"),
    );
    const steer = tools(later).invoke("coding_steer", goOn(jobId), call("waiting"));
    await resumeOther;
    expect(await steer).toMatchObject({ status: "sent" });
  });

  test("is not sent if the stop comes while it is on its way out", async () => {
    using local = fixture();
    const request = runningRequest(local);
    const { tools, jobId } = await startedFor(local);
    local.during.preflight = () => {
      delete local.during.preflight;
      request.stop();
    };
    const { invoke } = tools(otherRequest(local));
    expect(await invoke("coding_steer", goOn(jobId), call("waiting"))).toMatchObject(dropped);
    expect(isSent(local)).toBe(false);
  });

  test("is written after a stop that T3 has not carried out yet", async () => {
    using local = fixture();
    const request = runningRequest(local);
    const { lane, jobId } = await startedFor(local);
    local.fail.interrupt = "unreachable";
    request.stop();
    await lane.afterStop();
    expect(local.outstanding()).toBe(true);
    delete local.fail.interrupt;
    const sweep = lane.start();
    const steer = lane
      .bind(otherRequest(local), () => true)!
      .invoke("coding_steer", goOn(jobId), call("waiting"));
    await sweep;
    expect(await steer).toMatchObject({ status: "sent" });
  });
});

/** The jobs whose end the owner still has to hear of. */
const awaitedEnds = ({ ledger }: ReturnType<typeof fixture>) =>
  waitingEnds(ledger).filter(({ task_id: id }) => id.startsWith("coding:"));

describe("an instruction that T3 never confirmed", () => {
  const finish = { running: false, endedAs: "completed" };
  /** A job whose run has ended and been told. A follow-up of its request comes next. */
  const told = async (local: ReturnType<typeof fixture>) => {
    const request = runningRequest(local);
    const started = await startedFor(local);
    Object.assign(local.state, finish);
    await started.lane.start();
    expect(started.ended).toHaveLength(1);
    return {
      ...started,
      refuseStop() {
        request.cancel();
        local.ledger.database.run("UPDATE operator_actions SET state = 'failed'");
      },
      followUp: (id: string) =>
        started.tools(local.scope()).invoke("coding_steer", goOn(started.jobId), call(id)),
    };
  };
  test("does not have an earlier end told again after a restart", async () => {
    using local = fixture();
    const { lane, ended, refuseStop, followUp } = await told(local);
    local.fail.send = "ambiguous";
    await followUp("go-on");
    refuseStop();
    lane[Symbol.dispose]();
    await local.lane(local.ledger, {}, (sessionId) => ended.push(sessionId));
    expect([ended.length, awaitedEnds(local)]).toEqual([1, []]);
  });

  test("leaves nothing to wait for if T3 refused it after all", async () => {
    using local = fixture();
    const { refuseStop, followUp } = await told(local);
    local.fail.send = "definite";
    local.during.send = refuseStop;
    expect(await followUp("go-on")).toMatchObject({ kind: "denied" });
    expect(awaitedEnds(local)).toEqual([]);
  });

  test("does not hide the end of a run that takes the next one along", async () => {
    using local = fixture();
    const { lane, ended, refuseStop, followUp } = await told(local);
    local.fail.send = "ambiguous";
    await followUp("go-on");
    refuseStop();
    await lane.start();
    delete local.fail.send;
    // It works again by itself.
    Object.assign(local.state, { run: 2, running: true });
    expect(await followUp("next")).toMatchObject({ status: "sent" });
    Object.assign(local.state, finish);
    await lane.start();
    expect(ended).toHaveLength(2);
  });

  test("does not hide the end of a run that is over just as the next one is refused", async () => {
    using local = fixture();
    const request = runningRequest(local);
    local.fail.send = "ambiguous";
    const { lane, tools, jobId, ended } = await startedFor(local);
    request.cancel();
    local.ledger.database.run("UPDATE operator_actions SET state = 'failed'");
    local.fail.send = "definite";
    // The first look finds it running, and the second one over.
    local.during.read = () => {
      local.during.read = () => void Object.assign(local.state, finish);
    };
    const { invoke } = tools(local.scope());
    expect(await invoke("coding_steer", goOn(jobId), call("next"))).toMatchObject({
      kind: "denied",
    });
    expect(ended).toEqual([]);
    await lane.start();
    expect(ended).toHaveLength(1);
  });
});

describe("the end of a job is saved once for the owner", () => {
  test.each([
    { status: "completed", as: "finished" },
    { status: "failed", as: "failed" },
    { status: "interrupted", as: "failed" },
  ] as const)("with what the worker said, when its run is $status", async ({ status, as }) => {
    using local = fixture();
    let state: CodingWorkerState = { status: "running", running: true, latest: "On it" };
    const { lane, tools, jobId, ended } = await startedJob(local, () => state);
    expect([savedEnds(local.ledger), ended]).toEqual([[], []]);
    const ending = new RegExp(`^coding:${jobId}:\\w+$`, "u");

    state = { status, running: false, latest: "The bug was in the parser.", runId: RUN };
    await lane.start();
    await lane.start();
    expect(ended).toEqual(["voice-1"]);
    expect(savedEnds(local.ledger)).toMatchObject([
      {
        dedupeKey: expect.stringMatching(ending),
        // Nothing alerts them before she could write to them.
        priority: "normal",
        state: "unread",
        summary: expect.stringMatching(/^The coding job .+\n\nThe bug was in the parser\.$/u),
        job: { status: as },
      },
    ]);
    const first = savedEnds(local.ledger)[0]!.dedupeKey;
    expect(waitingEnds(local.ledger)).toEqual([{ task_id: `item:${first}` }]);
    expect(codingThreadOf(local.ledger.database, first)).toBe("worker-thread");

    // A follow-up has an end of its own.
    state = { status: "running", running: true };
    await tools.invoke("coding_steer", { jobId, message: "Add a test" }, call("steer"));
    await lane.start();
    state = { status: "completed", running: false, runId: "run-2" };
    await lane.start();
    const keys = savedEnds(local.ledger).map(({ dedupeKey }) => dedupeKey);
    expect(keys).toEqual([expect.stringMatching(ending), expect.stringMatching(ending)]);
    expect(new Set(keys).size).toBe(2);
  });

  test("unless they stop it or clear the conversation", async () => {
    for (const stop of ["cancel", "reset"] as const) {
      using local = fixture();
      let state: CodingWorkerState = { status: "running", running: true };
      const { lane, tools, jobId, ended } = await startedJob(local, () => state);
      if (stop === "reset") local.reset();
      state = { status: "interrupted", running: false, runId: "run-1" };
      if (stop === "cancel") await tools.invoke("coding_cancel", { jobId }, call("stop"));
      else await lane.afterReset("voice-1");
      await lane.start();
      expect([savedEnds(local.ledger), waitingEnds(local.ledger), ended]).toEqual([[], [], []]);
    }
  });

  test("also if it ended while the daemon was down", async () => {
    using local = fixture();
    await startedJob(local, () => ({ status: "running", running: true }));
    const reopened = new Ledger(local.path);
    const ended: string[] = [];
    await local.lane(
      reopened,
      { read: async () => ({ status: "completed", running: false, runId: "run-1" }) },
      (sessionId) => ended.push(sessionId),
    );
    expect(ended).toEqual(["voice-1"]);
    expect(savedEnds(reopened)).toHaveLength(1);
    reopened.close();
  });

  test("a manual handoff after Reset cannot revive an earlier job", async () => {
    using local = fixture();
    await startedJob(local, () => ({ status: "running", running: true }));
    local.reset();
    releaseCodingWorkers(local.ledger);
    expect([savedEnds(local.ledger), waitingEnds(local.ledger)]).toEqual([[], []]);
  });

  test("and says so if nothing can follow it any more", async () => {
    using local = fixture();
    await startedJob(local, () => ({ status: "running", running: true }));
    releaseCodingWorkers(local.ledger);
    releaseCodingWorkers(local.ledger);
    expect(savedEnds(local.ledger)).toMatchObject([
      { summary: expect.stringContaining("T3 Code"), job: { status: "needs_decision" } },
    ]);
    expect(waitingEnds(local.ledger)).toHaveLength(1);
  });
});
