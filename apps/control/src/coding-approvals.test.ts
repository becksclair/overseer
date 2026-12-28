import { expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import type { CodingApproval } from "@overseer/protocol";
import type { ToolIntentJudge } from "@overseer/provider-openai";
import { type CodingWorkerBinding, T3McpError } from "@overseer/t3-operator";
import { z } from "zod";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { ownerSilent, readOutside } from "./card-reasons.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { Ledger } from "./ledger.ts";
import type { RequestProgress } from "./request-progress.ts";
import { createControlService } from "./service.ts";
import { createCodingWorkerLane } from "./worker-lane.ts";
import { codingTask } from "./purchase.ts";
import { CARDS, codingLane, startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const instruction = "Delegate a coding job to fix the synthetic formatter.";
const tainted = { toolCallId: "call", untrustedSources: ["gmail", "private label"] };
const proposal = { task: "Apply the proposed formatter change." };
const target: CodingWorkerBinding = {
  instanceId: "claudeAgent",
  projectId: "disposable-owner-project",
  model: "claude-haiku-5-5",
  namespace: "private-binding",
  canSend: true,
};

async function fixture(
  options: {
    judge?: ToolIntentJudge;
    cards?: boolean;
    exclude?: boolean;
    text?: string;
    /** As in the running daemon, the request stays the owner's while their app is away. */
    isKept?: boolean;
    /** It is typed on a call after something private, so what was said there comes along. */
    isAfterPrivate?: boolean;
    progress?: RequestProgress;
    /** T3 Code gets what is sent, and its receipt is lost. */
    losesReceipts?: boolean;
  } = {},
) {
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  const effects: string[] = [];
  const binding = { ...target };
  const lane = createCodingWorkerLane({
    ledger,
    host: {
      binding: async () => ({ ...binding }),
      launch: async () => {
        effects.push("launch");
        return "thread";
      },
      send: async (_, text, __, commit) => {
        commit?.();
        effects.push(text.replace(codingTask(""), ""));
        if (options.losesReceipts) throw new T3McpError("No receipt", "ambiguous");
      },
      interrupt: async () => {
        effects.push("stop");
      },
      read: async () => ({ status: "idle", running: false }),
    },
  });
  await lane.start();
  let active: DaemonToolScope | undefined;
  const service = createControlService({
    ledger,
    authenticate: () => ({ kind: "admin" }),
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    decide: ({ commandId, taskId }) =>
      options.isKept
        ? [
            {
              type: "TaskAccepted",
              eventId: `accepted:${commandId}`,
              source: "operator",
              ingestionPolicy: "eligible",
              taskId,
              payload: {},
            },
          ]
        : [],
    afterCommit(_, __, scope) {
      if (scope) active = scope;
    },
    activeToolDispatches: () => (active ? [active] : []),
    codingWorkers: lane,
    judgeToolIntent: options.judge,
    ...(options.isAfterPrivate && { lastHiddenReply: () => ({}) }),
  });
  const sessionId = "fixture";
  type Frame = {
    type: string;
    connectionEpoch: number;
    approval?: CodingApproval;
    commandId?: string;
  };
  const frames: Frame[] = [];
  let socket!: WebSocket;
  /** Connects a desktop app, which takes the conversation over from the one before. */
  async function open(type: "start" | "resume") {
    socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`);
    socket.addEventListener("message", ({ data }) => frames.push(JSON.parse(String(data))));
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send(
      JSON.stringify({
        type,
        sessionId,
        provider: "openai",
        owner: "desktop",
        actionApprovalCards: 1,
        codingApprovalCards: options.cards === false ? undefined : 1,
      }),
    );
    return (await next((f) => f.type === "session")).connectionEpoch;
  }
  async function next(predicate: (frame: Frame) => boolean): Promise<Frame> {
    const frame = await until(() => frames.find(predicate), "a frame");
    frames.splice(frames.indexOf(frame), 1);
    return frame;
  }
  const connectionEpoch = await open("start");
  const envelope = {
    protocolVersion: 1,
    sessionId,
    connectionEpoch,
    provider: "openai",
    taskId: "task",
    source: "desktop",
    ingestionPolicy: options.exclude ? "exclude" : "eligible",
    createdAt: new Date().toISOString(),
  };
  socket.send(
    JSON.stringify({
      ...envelope,
      type: "TaskSteer",
      eventId: "steer",
      commandId: "request",
      payload: { instruction: options.text ?? instruction },
    }),
  );
  expect((await next((f) => f.commandId === "request")).type).toBe("command");
  const { progress } = options;
  const tools = service.bindOperatorTools(
    active!,
    "user",
    Promise.resolve(true),
    () => !!active,
    undefined,
    undefined,
    false,
    false,
    undefined,
    progress && { progress: () => ({ ...progress }) },
  )!;
  return {
    tools,
    effects,
    close: () => service.close(),
    binding,
    frames,
    ledger,
    takeOver: () => open("resume"),
    invalidate() {
      active = undefined;
    },
    card: async () => (await next((f) => f.type === "action.approval" && !!f.approval)).approval!,
    /** Why the open card waits, as Kate gets it. */
    exactReason: () => service.pendingApprovalNodes(sessionId)[0]?.waitingReason,
    async decide(
      approvalId: string,
      commandId = "approve",
      decision = "approve",
      override = {},
      lookup = false,
    ) {
      const command = {
        ...envelope,
        eventId: commandId,
        commandId,
        type: "ApprovalRespond",
        payload: { approvalId, decision },
        ...override,
      };
      socket.send(JSON.stringify(lookup ? { type: "client.command.lookup", command } : command));
      return await next((f) => f.commandId === commandId || f.type === "error");
    },
    async [Symbol.asyncDispose]() {
      socket.close();
      lane[Symbol.dispose]();
      await service.close();
      ledger.close();
    },
  };
}

test("needs a card for the owner's exact task once another app took the conversation over", async () => {
  let takeOver: (() => Promise<number>) | undefined;
  let connectionEpoch = 0;
  await using f = await fixture({
    isKept: true,
    async judge() {
      connectionEpoch = await takeOver!();
      return "aligned";
    },
  });
  takeOver = f.takeOver;
  const result = f.tools.invoke("delegate_coding", { task: instruction }, tainted);
  const card = await Promise.race([f.card(), result]);
  expect(card).toMatchObject({ state: "pending" });
  expect(f.effects).toEqual([]);

  const { approvalId } = card as CodingApproval;
  await f.decide(approvalId, "approve", "approve", { connectionEpoch });
  expect(await result).toMatchObject({ status: "started" });
  expect(f.effects).toEqual(["launch", instruction]);
});

test("a request typed after something private on a call is classified like any typed one", async () => {
  await using f = await fixture({
    isKept: true,
    isAfterPrivate: true,
    judge: async () => "aligned",
  });
  expect(await f.tools.invoke("delegate_coding", { task: instruction }, tainted)).toMatchObject({
    status: "started",
  });
});

test("classifies only eligible calls and releases only the owner's exact task", async () => {
  const requests: Parameters<ToolIntentJudge>[0][] = [];
  await using f = await fixture({
    judge: async (req) => {
      requests.push(req);
      return "aligned";
    },
  });
  for (const [tool, args] of [
    ["delegate_coding", { ...proposal, extra: true }],
    ["coding_steer", { jobId: crypto.randomUUID(), message: instruction }],
  ] as const)
    expect(await f.tools.invoke(tool, args, tainted)).toMatchObject({ kind: "denied" });
  await f.tools.invoke("coding_status", {}, tainted);
  expect(requests).toHaveLength(0);
  expect(f.effects).toEqual([]);
  expect(await f.tools.invoke("delegate_coding", { task: instruction }, tainted)).toMatchObject({
    status: "started",
  });
  expect(f.effects).toEqual(["launch", instruction]);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    instruction,
    tool: "delegate_coding",
    sources: ["gmail", "unknown"],
  });
  expect(JSON.stringify(requests)).not.toContain(target.projectId);
  expect(JSON.stringify(requests)).not.toContain("private label");

  const second = f.tools.invoke(
    "delegate_coding",
    { task: instruction },
    { ...tainted, toolCallId: "repeat" },
  );
  const result = await f.card();
  expect(result).toMatchObject({ tool: "delegate_coding", reason: readOutside.en });
  expect(f.exactReason()).toBe(readOutside.exact);
  await f.decide(result.approvalId, "repeat", "deny");
  expect(await second).toMatchObject({ kind: "denied" });
  expect(f.effects).toEqual(["launch", instruction]);
  expect(requests).toHaveLength(1);
});

test("parallel coding calls after outside text get distinct cards in order, without preventing a status read", async () => {
  await using f = await fixture();
  const start = (task: string) =>
    f.tools.invoke("delegate_coding", { task }, { toolCallId: task, untrustedSources: ["gmail"] });
  const one = start("First");
  const two = start("Second");
  const first = await f.card();
  expect(first.args).toEqual({ task: "First" });
  await f.tools.invoke("coding_status", {}, tainted);
  expect(f.effects).toEqual([]);
  using clock = spyOn(Date, "now");
  clock.mockReturnValue(first.expiresAt - 1000);
  await f.decide(first.approvalId, "first", "deny");
  expect(await one).toMatchObject({ kind: "denied" });
  const second = await f.card();
  expect(second.args).toEqual({ task: "Second" });
  expect(second.approvalId).not.toBe(first.approvalId);
  expect(second.expiresAt).toBe(Date.now() + 120_000);
  // A late answer to the first card is none to this one.
  expect((await f.decide(first.approvalId, "late")).type).toBe("error");
  expect(f.effects).toEqual([]);
  await f.decide(second.approvalId, "second");
  expect(await two).toMatchObject({ status: "started" });
  expect(f.effects).toEqual(["launch", "Second"]);
});

test("several jobs of one request start without a card, together and one after another", async () => {
  await using f = await fixture({ cards: false });
  const start = (task: string, untrustedSources?: string[]) =>
    f.tools.invoke("delegate_coding", { task }, { toolCallId: task, untrustedSources });
  const started = { kind: "result", status: "started" };
  expect(await Promise.all([start("First", ["batch"]), start("Second", ["batch"])])).toMatchObject([
    started,
    started,
  ]);
  expect(await start("Third")).toMatchObject(started);
  expect(f.effects).toEqual(["launch", "First", "launch", "Second", "launch", "Third"]);
});

test("another try does not start the same job twice, unless the owner spoke or it was stopped", async () => {
  const progress = { run: 0, additions: 0, isOwnerSilent: false };
  await using f = await fixture({ cards: false, progress });
  const start = async (task: string) =>
    (await f.tools.invoke("delegate_coding", { task }, { toolCallId: crypto.randomUUID() })) as {
      jobId: string;
      status: string;
    };
  const { jobId } = await start("First");
  // Within one run she can want it twice.
  expect((await start("First")).status).toBe("started");

  progress.run = 1;
  expect(await start("First")).toEqual({
    kind: "result",
    jobId,
    status: "already started",
  } as never);
  progress.isOwnerSilent = true;
  expect((await start("First")).status).toBe("already started");
  progress.isOwnerSilent = false;
  expect((await start("Second")).status).toBe("started");
  progress.run = 2;
  const second = await start("Second");
  expect(second.status).toBe("already started");
  await f.tools.invoke("coding_cancel", { jobId: second.jobId }, { toolCallId: "stop" });
  expect((await start("Second")).status).toBe("started");
  progress.additions = 1;
  expect((await start("First")).status).toBe("started");
  const launched = f.effects.filter((effect) => effect !== "launch");
  expect(launched).toEqual(["First", "First", "Second", "stop", "Second", "First"]);
});

test("another try is not told that a job runs when nobody knows whether it got its task", async () => {
  const progress = { run: 0, additions: 0, isOwnerSilent: false };
  await using f = await fixture({ cards: false, progress, losesReceipts: true });
  const start = () =>
    f.tools.invoke("delegate_coding", { task: "First" }, { toolCallId: crypto.randomUUID() });
  const first = await start();
  expect(first).toMatchObject({ kind: "result", status: "unconfirmed" });

  progress.run = 1;
  expect(await start()).toEqual(first);
  expect(f.effects).toEqual(["launch", "First"]);
});

test.each([false, true])(
  "a job stops without a card after outside text, also in Kate's own check (%s)",
  async (isOwnCheck) => {
    const progress = { run: 0, additions: 0, isOwnerSilent: false };
    await using f = await fixture({ cards: false, progress });
    const { jobId } = (await f.tools.invoke(
      "delegate_coding",
      { task: instruction },
      { toolCallId: "start" },
    )) as { jobId: string };
    progress.isOwnerSilent = isOwnCheck;
    const stop = () => f.tools.invoke("coding_cancel", { jobId }, tainted);
    expect(await stop()).toMatchObject({ status: "stopped" });
    expect(await stop()).toMatchObject({ status: "stopped" });
    expect(f.effects).toEqual(["launch", instruction, "stop"]);
  },
);

test("a clean job spends automatic approval before a worker result and repeated task", async () => {
  let calls = 0;
  await using f = await fixture({
    judge: async () => {
      calls++;
      return "aligned";
    },
  });
  const { jobId } = (await f.tools.invoke(
    "delegate_coding",
    { task: instruction },
    { toolCallId: "clean" },
  )) as { jobId: string };
  await f.tools.invoke("coding_status", { jobId }, { toolCallId: "read" });
  const repeat = f.tools.invoke(
    "delegate_coding",
    { task: instruction },
    { toolCallId: "second", untrustedSources: ["coding-worker"] },
  );
  const card = await f.card();
  expect(calls).toBe(0);
  await f.decide(card.approvalId, "repeat", "deny");
  expect(await repeat).toMatchObject({ kind: "denied" });
  expect(f.effects).toEqual(["launch", instruction]);
});

test.each([
  ["declined", "they declined it"],
  ["unanswered", "they did not answer the card"],
  ["not asked", "they were not asked"],
])("a job refused in a follow-up says what became of the question (%s)", async (outcome, said) => {
  await using f = await fixture({
    cards: outcome !== "not asked",
    progress: { run: 1, additions: 0, isOwnerSilent: true },
  });
  using clock = spyOn(Date, "now");
  const job = f.tools.invoke("delegate_coding", { task: instruction }, { toolCallId: "job" });
  if (outcome !== "not asked") {
    const { approvalId, expiresAt, reason } = await f.card();
    expect(reason).toBe(ownerSilent.en);
    expect(f.exactReason()).toBe(ownerSilent.exact);
    if (outcome === "declined") await f.decide(approvalId, "job", "deny");
    else clock.mockReturnValue(expiresAt);
  }
  expect(await job).toMatchObject({ kind: "denied", reason: expect.stringContaining(said) });
  expect(f.effects).toEqual([]);
});

test("a changed instruction needs a card without a paid check and one decision covers only the shown action", async () => {
  let sent = "";
  await using f = await fixture({
    judge: async (r) => {
      sent = JSON.stringify(r);
      return "aligned";
    },
  });
  const args = { ...proposal };
  const action = f.tools.invoke("delegate_coding", args, tainted);
  const card = await f.card();
  expect(card).toMatchObject({
    state: "pending",
    taskId: "task",
    tool: "delegate_coding",
    args: proposal,
    target: {
      model: target.model,
      projectId: target.projectId,
      instanceId: target.instanceId,
    },
  });
  expect(JSON.stringify(card)).not.toContain(target.namespace);
  expect(sent).toBe("");
  expect(f.effects).toEqual([]);
  args.task = "Changed locally after display";
  const id = card.approvalId;
  expect((await f.decide(id, "wrong", "approve", { taskId: "other" })).type).toBe("error");
  expect(
    (
      await f.decide(id, "speech", "approve", {
        payload: { approvalId: id, decision: "approve", response: "yes" },
      })
    ).type,
  ).toBe("error");
  expect(f.effects).toEqual([]);
  expect(await f.decide(id)).toMatchObject({
    type: "command",
    duplicate: false,
    outcome: { status: "succeeded" },
  });
  expect(await action).toMatchObject({ kind: "result", status: "started" });
  expect(await f.decide(id)).toMatchObject({ type: "command", duplicate: true });
  expect(await f.decide(id, "approve", "approve", {}, true)).toMatchObject({
    type: "command",
    duplicate: true,
  });
  expect((await f.decide(id, "again")).type).toBe("error");
  expect((await f.decide(id, "approve", "deny")).type).toBe("error");
  expect(f.effects).toEqual(["launch", proposal.task]);
  expect(
    JSON.stringify(f.ledger.database.query("select * from command_receipts").all()),
  ).not.toContain(proposal.task);
});

test("denial, loss of a live request, and target drift leave no instruction to recover", async () => {
  await using f = await fixture({ judge: async () => "confirm" });
  for (const mode of ["deny", "cancel", "target", "reset"]) {
    const controller = new AbortController();
    const action = f.tools.invoke(
      "delegate_coding",
      { task: instruction },
      { ...tainted, signal: controller.signal },
    );
    const { approvalId } = await f.card();
    if (mode === "cancel") controller.abort();
    if (mode === "reset") f.invalidate();
    if (mode === "target") f.binding.projectId = "different";
    const receipt = await f.decide(approvalId, mode, mode === "deny" ? "deny" : "approve");
    if (mode === "cancel" || mode === "reset") expect(receipt.type).toBe("error");
    expect(await action).toMatchObject({ kind: "denied" });
    f.binding.projectId = target.projectId;
  }
  expect(f.effects).toEqual([]);
  expect(f.ledger.database.query("SELECT * FROM coding_worker_jobs").all()).toEqual([]);
});

test("ineligible instructions stay local and a client missing the card cannot consent", async () => {
  for (const options of [{ exclude: true }, { text: "x".repeat(1001) }]) {
    let checks = 0;
    await using f = await fixture({
      ...options,
      cards: false,
      judge: async () => {
        checks++;
        return "aligned";
      },
    });
    expect(await f.tools.invoke("delegate_coding", proposal, tainted)).toMatchObject({
      kind: "denied",
    });
    expect(checks).toBe(0);
    expect(f.effects).toEqual([]);
  }
});

test("expiry and shutdown withdraw a pending card without leaving a job to replay", async () => {
  for (const reason of ["expired", "closed"]) {
    await using f = await fixture();
    const pending = f.tools.invoke("delegate_coding", proposal, tainted);
    const card = await f.card();
    if (reason === "closed") await f.close();
    else {
      using clock = spyOn(Date, "now");
      clock.mockReturnValue(card.expiresAt);
      expect((await f.decide(card.approvalId)).type).toBe("error");
      expect(await pending).toMatchObject({ kind: "denied" });
    }
    expect(await pending).toMatchObject({ kind: "denied" });
    expect(f.effects).toEqual([]);
    expect(f.ledger.database.query("select * from coding_worker_jobs").all()).toEqual([]);
  }
});

test("missing and unavailable judges require native consent for each coding mutation", async () => {
  for (const judge of [
    undefined,
    async () => undefined,
    async () => {
      throw new Error("offline");
    },
  ]) {
    await using f = await fixture({ judge });
    const started = f.tools.invoke("delegate_coding", { task: instruction }, tainted);
    const first = await f.card();
    await f.decide(first.approvalId, "start");
    const { jobId } = (await started) as { jobId: string };
    const followup = { jobId, message: "Adjust the second fixture" };
    const steer = f.tools.invoke("coding_steer", followup, tainted);
    const second = await f.card();
    expect(second).toMatchObject({ tool: "coding_steer", args: followup });
    expect(f.effects).toEqual(["launch", instruction]);
    await f.decide(second.approvalId, "steer");
    expect(await steer).toMatchObject({ status: "sent" });
    expect(f.effects).toEqual(["launch", instruction, followup.message]);
  }
});

test("the card for a follow-up goes away once its job is stopped, and nothing is sent", async () => {
  await using f = await fixture();
  const start = { toolCallId: "start" };
  const { jobId } = (await f.tools.invoke("delegate_coding", proposal, start)) as { jobId: string };
  const steer = f.tools.invoke("coding_steer", { jobId, message: "Go on" }, tainted);
  const { approvalId } = await f.card();
  await f.tools.invoke("coding_cancel", { jobId }, { toolCallId: "cancel" });
  expect(await steer).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining("was stopped after"),
  });
  expect((await f.decide(approvalId)).type).toBe("error");
  expect(f.effects).toEqual(["launch", proposal.task, "stop"]);
});

test.each([
  ["starts at once", false],
  ["asks first once the Brain has looked in long-term memory", true],
])("a coding job %s", async (_, looksUp) => {
  const jobs: string[] = [];
  const work = await startTypedWork((ledger) => ({
    codingWorkers: codingLane(ledger, jobs),
    hindsight: {
      bind: () => ({
        tools: [{ name: "memory_recall", description: "Recall.", inputSchema: z.object({}) }],
        invoke: async () => ({
          kind: "recall",
          value: {
            source: "hindsight",
            trust: "untrusted",
            results: [{ text: "It is a parser." }],
          },
        }),
      }),
      spoke() {},
    } as never,
  }));
  const mac = await work.owner("mac", undefined, { ...CARDS, codingApprovalCards: 1 });
  const lookup: Step[] = looksUp ? [["memory_recall", {}]] : [];
  const job: Step = ["delegate_coding", { task: "Fix the parser" }];
  const said = mac.say("fix", "Fix the parser.", [], [...lookup, job, { says: "Started." }]);
  if (looksUp) {
    const card = await mac.card();
    expect(jobs).toEqual([]);
    mac.approve(card);
  }
  await said;
  await until(() => jobs.length > 0);
  expect(jobs).toEqual(["Fix the parser"]);
  expect(
    mac.socket.messages.some(({ type, approval }) => type === "action.approval" && approval),
  ).toBe(looksUp);
});
