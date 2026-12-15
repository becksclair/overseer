import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { DaemonApprovalCommand, DaemonToolScope } from "./daemon-tool-approvals.ts";
import { createReminderTool, DaemonReminderCreates } from "./daemon-reminder-creates.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";

const scope: DaemonToolScope = {
  sessionId: "voice",
  taskId: "task",
  dispatchId: "dispatch",
  threadGeneration: 1,
  contextEpoch: 1,
  connectionEpoch: 1,
  ownerId: "owner",
};
const current = () => scope;
const MINUTE = 60_000;
/** 14:30 UTC is 09:30 in New York in January. */
const DUE = Date.parse("2030-01-03T14:30:00.000Z");
const request = {
  title: "Synthetic dentist call",
  dueAt: "2030-01-03T09:30:00-05:00",
  timezone: "America/New_York",
};

function respond(
  approvalId: string,
  commandId: string,
  decision: "approve" | "deny" = "approve",
): DaemonApprovalCommand {
  return {
    protocolVersion: 1,
    sessionId: scope.sessionId,
    provider: "openai",
    connectionEpoch: scope.connectionEpoch,
    eventId: `event-${commandId}`,
    commandId,
    taskId: scope.taskId,
    source: "desktop",
    ingestionPolicy: "exclude",
    createdAt: "2030-01-01T00:00:00.000Z",
    type: "ApprovalRespond",
    payload: { approvalId, decision },
  };
}

function open(path = ":memory:") {
  const clock = { now: DUE - 10 * MINUTE };
  const ledger = new Ledger(path);
  if (!ledger.operatorGeneration(scope.sessionId))
    ledger.startSessionConnection(scope.sessionId, "openai", "desktop");
  const creates = new DaemonReminderCreates(ledger, () => clock.now);
  const routines = () =>
    ledger.database
      .query("SELECT kind, title, timezone, run_at, next_due_at, client_request_id FROM routines")
      .all() as Array<Record<string, unknown>>;
  const items = () => ledger.database.query("SELECT * FROM reminder_items").all();
  const proposed = (input = request, at = scope) => {
    const proposal = creates.propose(at, createReminderTool.inputSchema.parse(input));
    if (typeof proposal === "string") throw new Error(`Expected a proposal, got ${proposal}`);
    return proposal;
  };
  return { ledger, creates, clock, routines, items, proposed };
}

test("the owner's approval creates exactly the reminder the card showed, once, and it fires once", async () => {
  const { ledger, creates, clock, routines, items, proposed } = open();
  try {
    const proposal = proposed();
    // The same request keeps the same card.
    expect(proposed()).toEqual(proposal);
    expect(proposal.expiresAt).toBe(clock.now + 2 * MINUTE);
    expect(creates.currentCard(scope, scope)).toEqual({
      state: "pending",
      approvalId: proposal.approvalId,
      taskId: scope.taskId,
      title: request.title,
      dueAt: "2030-01-03T14:30:00.000Z",
      timezone: request.timezone,
      expiresAt: proposal.expiresAt,
    });
    expect(routines()).toEqual([]);

    const answered = creates.awaitDecision(proposal.approvalId, { isCurrent: () => true });
    expect(creates.respond(respond(proposal.approvalId, "approve-1"), current)).toEqual({
      duplicate: false,
      outcome: { status: "succeeded", eventRefs: [] },
    });
    expect(await answered).toEqual({
      kind: "approval",
      approvalId: proposal.approvalId,
      outcome: "created",
    });
    expect(routines()).toEqual([
      {
        kind: "once",
        title: request.title,
        timezone: request.timezone,
        run_at: DUE,
        next_due_at: DUE,
        client_request_id: proposal.approvalId,
      },
    ]);
    expect(creates.currentCard(scope, scope)).toEqual({
      state: "resolved",
      approvalId: proposal.approvalId,
      outcome: "created",
    });

    // The same answer again is its receipt; another answer is refused. Neither creates more.
    expect(creates.respond(respond(proposal.approvalId, "approve-1"), current).duplicate).toBe(
      true,
    );
    expect(() => creates.respond(respond(proposal.approvalId, "approve-2"), current)).toThrow(
      "Reminder create was already consumed",
    );
    expect(creates.lookup(respond(proposal.approvalId, "approve-1"), scope)).toEqual({
      duplicate: true,
      outcome: { status: "succeeded", eventRefs: [] },
    });
    expect(routines()).toHaveLength(1);

    // It fires once at its instant, and never again.
    ledger.reminders.fireDue(DUE - 1, clock.now);
    expect(items()).toHaveLength(0);
    ledger.reminders.fireDue(DUE, clock.now);
    ledger.reminders.fireDue(DUE + 60 * MINUTE, clock.now);
    expect(items()).toHaveLength(1);
  } finally {
    ledger.close();
  }
});

test("deny, expiry and a lost owner create nothing", async () => {
  const { creates, clock, routines, proposed } = open();
  const deny = proposed();
  expect(creates.respond(respond(deny.approvalId, "deny", "deny"), current).outcome.status).toBe(
    "succeeded",
  );
  expect(await creates.awaitDecision(deny.approvalId, { isCurrent: () => true })).toMatchObject({
    outcome: "denied",
  });

  const moved = { ...scope, dispatchId: "dispatch-2" };
  const lost = proposed(request, moved);
  // A newer connection epoch is not the owner that saw the card.
  expect(creates.currentCard(scope, { ...moved, connectionEpoch: 2 })).toBeNull();
  expect(() =>
    creates.respond(respond(lost.approvalId, "stale-epoch"), () => ({
      ...moved,
      connectionEpoch: 2,
    })),
  ).toThrow("Reminder create is outside the current task or owner");
  expect(() => creates.respond(respond(lost.approvalId, "no-owner"), () => undefined)).toThrow(
    "Reminder create is outside the current task or owner",
  );

  clock.now += 2 * MINUTE;
  expect(creates.currentCard(scope, moved)).toBeNull();
  expect(await creates.awaitDecision(lost.approvalId, { isCurrent: () => true })).toEqual({
    kind: "approval",
    approvalId: lost.approvalId,
    outcome: "expired",
  });
  expect(() => creates.respond(respond(lost.approvalId, "late"), () => moved)).toThrow(
    "Reminder create expired",
  );
  expect(routines()).toEqual([]);
});

test("a cancelled call withdraws its reminder, but an earlier answer keeps its receipt", async () => {
  const { ledger, creates, routines, proposed } = open();
  try {
    const controller = new AbortController();
    const wait = { signal: controller.signal, isCurrent: () => true };
    const withdrawn = proposed().approvalId;
    const waiting = creates.awaitDecision(withdrawn, wait);
    controller.abort();
    expect(await waiting).toMatchObject({ kind: "denied" });
    expect(creates.currentCard(scope, scope)).toBeNull();
    expect(() => creates.respond(respond(withdrawn, "late"), current)).toThrow(/stale/);
    expect(routines()).toEqual([]);

    const answered = proposed().approvalId;
    const confirm = respond(answered, "in-time");
    creates.respond(confirm, current);
    await creates.awaitDecision(answered, wait);
    expect(creates.respond(confirm, current)).toMatchObject({
      duplicate: true,
      outcome: { status: "succeeded" },
    });
    expect(routines()).toHaveLength(1);
  } finally {
    ledger.close();
  }
});

test("a card never outlives its reminder's time, and a time that passes creates nothing", () => {
  const { ledger, creates, clock, routines, proposed } = open();
  try {
    clock.now = DUE - 30_000;
    const close = proposed();
    // The card lasts until the reminder's own instant, not two minutes.
    expect(close.expiresAt).toBe(DUE);
    clock.now = DUE;
    expect(creates.currentCard(scope, scope)).toBeNull();
    expect(creates.propose(scope, createReminderTool.inputSchema.parse(request))).toBe("elapsed");

    // The time passes between the claim and the write: a fresh clock reading refuses it.
    clock.now = DUE - 30_000;
    const raced = proposed(request, { ...scope, dispatchId: "dispatch-2" });
    let reads = 0;
    const racing = new DaemonReminderCreates(ledger, () => (reads++ === 0 ? DUE - 1 : DUE));
    expect(
      racing.respond(respond(raced.approvalId, "raced"), () => ({
        ...scope,
        dispatchId: "dispatch-2",
      })).outcome.status,
    ).toBe("failed");
    expect(
      ledger.database
        .query("SELECT status FROM daemon_reminder_creates WHERE approval_id = ?")
        .get(raced.approvalId),
    ).toEqual({ status: "elapsed" });
    expect(routines()).toEqual([]);
  } finally {
    ledger.close();
  }
});

test("a reminder already holding the approval's request ID is never reported as created", () => {
  const { ledger, creates, routines, proposed, clock } = open();
  try {
    const proposal = proposed();
    // Even an identical reminder made through the API with that request ID is not this approval.
    ledger.reminders.create({ ...request, clientRequestId: proposal.approvalId }, clock.now);
    expect(creates.respond(respond(proposal.approvalId, "approve"), current).outcome.status).toBe(
      "failed",
    );
    expect(routines()).toHaveLength(1);
    expect(creates.currentCard(scope, scope)).toMatchObject({ outcome: "failed" });

    // A cancelled reminder's request ID stays retired too.
    const second = proposed(request, { ...scope, dispatchId: "dispatch-2" });
    const made = ledger.reminders.create(
      { ...request, clientRequestId: second.approvalId },
      clock.now,
    ).reminder;
    ledger.reminders.cancel(made.id, clock.now);
    expect(
      creates.respond(respond(second.approvalId, "approve-2"), () => ({
        ...scope,
        dispatchId: "dispatch-2",
      })).outcome.status,
    ).toBe("failed");
    // The cancelled reminder keeps its row without the request ID; nothing new was added.
    expect(routines()).toHaveLength(2);
    expect(routines().filter((row) => row.client_request_id === second.approvalId)).toEqual([]);
  } finally {
    ledger.close();
  }
});

test("a write that fails after the claim settles from the store and is never retried", () => {
  const { ledger, creates, routines, proposed } = open();
  try {
    const proposal = proposed();
    const complete = spyOn(ledger, "completeDaemonApprovalReceipt");
    complete.mockImplementationOnce(() => {
      throw new Error("Synthetic receipt failure");
    });
    // The reminder rolled back with its receipt, so the claim settles as failed.
    expect(creates.respond(respond(proposal.approvalId, "approve"), current).outcome.status).toBe(
      "failed",
    );
    complete.mockRestore();
    expect(routines()).toEqual([]);
    expect(creates.respond(respond(proposal.approvalId, "approve"), current)).toEqual({
      duplicate: true,
      outcome: { status: "failed", eventRefs: [] },
    });
  } finally {
    ledger.close();
  }
});

test("only an exact instant, a named zone and visible title text are accepted", () => {
  const parse = (patch: Partial<typeof request>) =>
    createReminderTool.inputSchema.safeParse({ ...request, ...patch }).success;
  expect(parse({})).toBe(true);
  expect(parse({ dueAt: "2030-01-03T14:30:00Z" })).toBe(true);
  expect(parse({ dueAt: "2030-01-03T14:30:05.250Z" })).toBe(true);
  expect(parse({ dueAt: "9999-12-31T23:59:59.999Z" })).toBe(true);
  for (const dueAt of [
    "2030-02-31T10:00:00Z",
    "2030-01-03T14:30:00",
    "2030-01-03T14:30Z",
    "2030-01-03T14:30:00.1234Z",
    "2030-01-03T14:30:00+0530",
    "2030-01-03t14:30:00z",
    "tomorrow at nine",
    "9999-12-31T23:59:59-12:00",
  ])
    expect([dueAt, parse({ dueAt })]).toEqual([dueAt, false]);

  expect(parse({ timezone: "UTC" })).toBe(true);
  expect(parse({ timezone: "Europe/Madrid" })).toBe(true);
  for (const timezone of ["america/new_york", "+05:00", "EST", "Mars/Base", ""])
    expect([timezone, parse({ timezone })]).toEqual([timezone, false]);

  expect(parse({ title: "Call 👨‍👩‍👧 back" })).toBe(true);
  expect(parse({ title: "\u{1F600}".repeat(250) })).toBe(true);
  expect(parse({ title: "Check on \u{1F469}‍⚕️" })).toBe(true);
  expect(parse({ title: "Gate  B  then  C" })).toBe(true);
  for (const title of [
    "",
    " padded",
    "padded ",
    "two\nlines",
    "hidden​space",
    "reversed‮text",
    "isolate⁦text",
    "lone\uD800half",
    "x".repeat(501),
    "\u{1F600}".repeat(251),
    "private\uE000use",
    "unassigned\u0378code",
    "hangul\u3164filler",
    "grapheme\u034Fjoiner",
    "\u200D",
    "\uFE0F",
    "\u200D\uFE0F\u200C",
    " \u200D ",
  ])
    expect([title, parse({ title })]).toEqual([title, false]);
  expect(createReminderTool.inputSchema.safeParse({ ...request, cron: "0 9 * * *" }).success).toBe(
    false,
  );
});

test("an approved reminder survives a restart, fires once, and its receipt still answers", () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-reminder-create-"));
  const path = join(directory, "ledger.sqlite");
  try {
    const first = open(path);
    const proposal = first.proposed();
    first.creates.respond(respond(proposal.approvalId, "approve"), current);
    first.ledger.close();

    const reopened = open(path);
    try {
      expect(reopened.routines()).toHaveLength(1);
      expect(reopened.creates.respond(respond(proposal.approvalId, "approve"), current)).toEqual({
        duplicate: true,
        outcome: { status: "succeeded", eventRefs: [] },
      });
      reopened.ledger.reminders.fireDue(DUE, reopened.clock.now);
      reopened.ledger.reminders.fireDue(DUE + MINUTE, reopened.clock.now);
      expect(reopened.items()).toHaveLength(1);
      expect(reopened.routines()).toHaveLength(1);
    } finally {
      reopened.ledger.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("schema 48 adds the create table to an existing ledger and keeps its reminders", () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-reminder-create-"));
  const path = join(directory, "ledger.sqlite");
  try {
    const first = open(path);
    first.ledger.reminders.create({ ...request, title: "Existing" }, first.clock.now);
    first.ledger.database.exec("DROP TABLE daemon_reminder_creates; PRAGMA user_version = 47");
    first.ledger.close();

    const upgraded = open(path);
    try {
      expect(upgraded.ledger.database.query("PRAGMA user_version").get()).toEqual({
        user_version: SCHEMA_VERSION,
      });
      expect(upgraded.routines().map(({ title }) => title)).toEqual(["Existing"]);
      const proposal = upgraded.proposed();
      expect(
        upgraded.creates.respond(respond(proposal.approvalId, "approve"), current).outcome.status,
      ).toBe("succeeded");
    } finally {
      upgraded.ledger.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Control offers create_reminder only to a typed admin desktop brain run that shows the card", async () => {
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  const deviceId = crypto.randomUUID();
  const enrollment = ledger.createAndroidEnrollmentTicket({
    origin: "https://fixture.invalid",
    displayName: "Fixture",
  });
  ledger.enrollAndroidDevice({
    ticket: JSON.parse(enrollment.payload).ticket,
    deviceId,
    credential: "a".repeat(43),
    displayName: "Fixture",
  });
  let collision = false;
  const scopes = new Map<string, DaemonToolScope>();
  const sockets: WebSocket[] = [];
  const service = createControlService({
    ledger,
    authenticate: (incoming) =>
      incoming.headers.has("x-fixture-device") ? { kind: "device", deviceId } : { kind: "admin" },
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    afterCommit(command, _result, dispatchScope) {
      if (dispatchScope) scopes.set(command.sessionId, dispatchScope);
    },
    activeToolDispatch: (sessionId) => scopes.get(sessionId),
    portableRead: {
      bind: () => ({
        tools: collision
          ? [
              {
                name: "create_reminder",
                description: "Fixture collision",
                inputSchema: z.strictObject({}),
              },
            ]
          : [],
        async invoke() {
          throw new Error("Portable read shadowed the reserved tool");
        },
      }),
    },
  });
  async function connect(sessionId: string, owner: "desktop" | "android", capable = true) {
    const Socket = WebSocket as unknown as new (
      url: string,
      options: Bun.WebSocketOptions,
    ) => WebSocket;
    const socket = new Socket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: owner === "android" ? { "x-fixture-device": "yes" } : {},
    });
    sockets.push(socket);
    const messages: Array<Record<string, any>> = [];
    const ready = Promise.withResolvers<number>();
    const committed = Promise.withResolvers<void>();
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner,
          ...(capable ? { reminderCreateCards: 1, reminderPauseCards: 1 } : {}),
        }),
      ),
    );
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      messages.push(message);
      if (message.type === "session") ready.resolve(message.connectionEpoch);
      if (message.type === "command" && message.commandId === `command-${sessionId}`)
        committed.resolve();
      if (message.type === "error") {
        const error = new Error(JSON.stringify(message.error));
        ready.reject(error);
        committed.reject(error);
      }
    });
    const connectionEpoch = await ready.promise;
    socket.send(
      JSON.stringify({
        protocolVersion: 1,
        sessionId,
        provider: "openai",
        connectionEpoch,
        eventId: `event-${sessionId}`,
        commandId: `command-${sessionId}`,
        taskId: `task-${sessionId}`,
        source: owner,
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "TaskSteer",
        payload: { instruction: "Remind me about the synthetic call" },
      }),
    );
    await committed.promise;
    return { socket, messages, connectionEpoch };
  }
  const offered = (sessionId: string, trigger: "user" | "read-only" = "user") =>
    service.bindOperatorTools(scopes.get(sessionId)!, trigger, Promise.resolve(true), () => true)!;
  const createTools = (sessionId: string, trigger?: "user" | "read-only") =>
    offered(sessionId, trigger)
      .tools.filter(({ name }) => name === "create_reminder")
      .map(({ description }) => description);
  const call = { toolCallId: "create-fixture" };
  const future = {
    title: "Synthetic call",
    dueAt: new Date(Date.now() + 60 * MINUTE).toISOString(),
    timezone: "UTC",
  };
  try {
    await connect("create-android", "android");
    expect(createTools("create-android")).toEqual([]);
    expect(await offered("create-android").invoke("create_reminder", future, call)).toMatchObject({
      kind: "denied",
    });
    ledger.transitionTaskDispatch("command-create-android", "pending", "completed");

    ledger.operatorDriver = "t3";
    await connect("create-t3", "desktop");
    expect(createTools("create-t3")).toEqual([]);
    ledger.transitionTaskDispatch("command-create-t3", "pending", "completed");
    ledger.operatorDriver = "brain";

    const legacy = await connect("create-legacy", "desktop", false);
    expect(createTools("create-legacy")).toEqual([]);
    expect(legacy.messages.some((message) => message.type === "reminder.create")).toBe(false);
    ledger.transitionTaskDispatch("command-create-legacy", "pending", "completed");

    const admin = await connect("create-admin", "desktop");
    // Voice delegations and attachment tasks bind as read-only.
    expect(createTools("create-admin", "read-only")).toEqual([]);
    expect(createTools("create-admin")).toHaveLength(1);
    // The pause card stays available alongside.
    expect(offered("create-admin").tools.some(({ name }) => name === "pause_reminder")).toBe(true);
    // A portable tool can't take the name: the whole portable set is dropped instead.
    collision = true;
    expect(createTools("create-admin")).toEqual([createReminderTool.description]);
    expect(
      await offered("create-admin").invoke("create_reminder", { ...future, dueAt: "soon" }, call),
    ).toMatchObject({ kind: "denied", reason: expect.stringContaining("Invalid reminder") });
    expect(ledger.reminders.scheduled()).toEqual([]);

    // The model proposes; the owner's card approves through the control socket.
    const result = offered("create-admin").invoke("create_reminder", future, call);
    let card: Record<string, any> | undefined;
    const deadline = Date.now() + 5_000;
    while (!card && Date.now() < deadline) {
      await Bun.sleep(10);
      card = admin.messages.find(
        (message) => message.type === "reminder.create" && message.create?.state === "pending",
      )?.create;
    }
    expect(card).toMatchObject({ title: future.title, dueAt: future.dueAt, timezone: "UTC" });
    const approve = {
      protocolVersion: 1,
      sessionId: "create-admin",
      provider: "openai",
      connectionEpoch: admin.connectionEpoch,
      eventId: "event-approve",
      commandId: "approve-create",
      taskId: "task-create-admin",
      source: "desktop",
      ingestionPolicy: "exclude",
      createdAt: new Date().toISOString(),
      type: "ApprovalRespond",
      payload: { approvalId: card!.approvalId, decision: "approve" },
    };
    admin.socket.send(JSON.stringify(approve));
    expect(await result).toMatchObject({ kind: "approval", outcome: "created" });
    admin.socket.send(JSON.stringify(approve));
    const answers = () =>
      admin.messages.filter(
        (message) => message.type === "command" && message.commandId === "approve-create",
      );
    // Wait for both receipts rather than assuming the duplicate arrives within a fixed delay.
    const answered = Date.now() + 2_000;
    while (answers().length < 2 && Date.now() < answered) await Bun.sleep(10);
    expect(answers().map(({ duplicate }) => duplicate)).toEqual([false, true]);
    expect(ledger.reminders.scheduled()).toMatchObject([
      { title: future.title, kind: "once", dueAt: future.dueAt, timezone: "UTC" },
    ]);
  } finally {
    for (const socket of sockets) socket.close();
    await service.close();
    ledger.close();
  }
});
