import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { DaemonApprovalCommand, DaemonToolScope } from "./daemon-tool-approvals.ts";
import { DaemonReminderMoves, DaemonReminderPauses } from "./daemon-reminder-pauses.ts";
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
/** 08:00 UTC is 09:00 in Madrid, the reminders' daily slot. */
const DUE = Date.parse("2026-12-11T08:00:00.000Z");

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
    createdAt: "2026-12-11T00:00:00.000Z",
    type: "ApprovalRespond",
    payload: { approvalId, decision },
  };
}

function open(path = ":memory:") {
  const clock = { now: DUE - MINUTE };
  const ledger = new Ledger(path);
  if (!ledger.operatorGeneration(scope.sessionId))
    ledger.startSessionConnection(scope.sessionId, "openai", "desktop");
  const pauses = new DaemonReminderPauses(ledger, () => clock.now);
  const daily = (title = "Water the plants") =>
    ledger.reminders.create({ title, cron: "0 9 * * *", timezone: "Europe/Madrid" }, clock.now)
      .reminder.id;
  const row = (id: string) =>
    ledger.database.query("SELECT * FROM routines WHERE routine_id = ?").get(id) as {
      revision: number;
      next_due_at: number | null;
      paused_at: number | null;
    };
  const items = () => ledger.database.query("SELECT * FROM reminder_items ORDER BY run_id").all();
  const proposed = (id: string) => {
    const pause = pauses.propose(scope, id);
    if (typeof pause === "string") throw new Error(`Expected a proposal, got ${pause}`);
    return pause;
  };
  return { ledger, pauses, clock, daily, row, items, proposed };
}

test("the owner's approval pauses exactly the reminder the card showed, once", async () => {
  const { ledger, pauses, clock, daily, row, items, proposed } = open();
  try {
    const id = daily();
    const before = row(id);
    expect(before.next_due_at).toBe(DUE);
    // An earlier slot was delivered; pausing never touches what was already delivered.
    ledger.reminders.runNow(id, "manual-1", clock.now);
    const history = items();
    expect(history).toHaveLength(1);

    const pause = proposed(id);
    // The same reminder, unchanged, keeps the same card.
    expect(proposed(id)).toEqual(pause);
    expect(pauses.currentCard(scope, scope)).toEqual({
      state: "pending",
      approvalId: pause.approvalId,
      taskId: scope.taskId,
      reminderId: id,
      title: "Water the plants",
      kind: "recurring",
      timezone: "Europe/Madrid",
      cron: "0 9 * * *",
      nextDueAt: "2026-12-11T08:00:00.000Z",
      createdAt: new Date(DUE - MINUTE).toISOString(),
      sameTitleCount: 0,
      expiresAt: pause.expiresAt,
    });

    const answered = pauses.awaitDecision(pause.approvalId, { isCurrent: () => true });
    expect(pauses.respond(respond(pause.approvalId, "approve-1"), current)).toEqual({
      duplicate: false,
      outcome: { status: "succeeded", eventRefs: [] },
    });
    expect(await answered).toEqual({
      kind: "approval",
      approvalId: pause.approvalId,
      outcome: "paused",
    });
    expect(row(id)).toMatchObject({
      revision: before.revision + 1,
      next_due_at: null,
      paused_at: clock.now,
    });
    expect(items()).toEqual(history);
    expect(pauses.currentCard(scope, scope)).toEqual({
      state: "resolved",
      approvalId: pause.approvalId,
      outcome: "paused",
    });

    // The same answer again is its receipt; another answer is refused. Neither changes anything.
    expect(pauses.respond(respond(pause.approvalId, "approve-1"), current).duplicate).toBe(true);
    expect(() => pauses.respond(respond(pause.approvalId, "approve-2"), current)).toThrow(
      "Reminder pause was already consumed",
    );
    expect(pauses.lookup(respond(pause.approvalId, "approve-1"), scope)).toEqual({
      duplicate: true,
      outcome: { status: "succeeded", eventRefs: [] },
    });

    // Its slot passes with nothing delivered.
    clock.now = DUE + 2 * 24 * 60 * MINUTE;
    ledger.reminders.fireDue(clock.now, DUE - MINUTE);
    expect(items()).toEqual(history);
    expect(row(id).next_due_at).toBeNull();
  } finally {
    ledger.close();
  }
});

test("a reminder that changed after the card was shown is not paused", () => {
  const cases: Array<[string, (context: ReturnType<typeof open>, id: string) => void]> = [
    [
      "edited",
      ({ ledger, clock, row }, id) =>
        ledger.reminders.update(id, { revision: row(id).revision, title: "Renamed" }, clock.now),
    ],
    [
      // Delivering a slot moves the next one without a new revision.
      "delivered a slot",
      ({ ledger, clock }) => {
        clock.now = DUE + 1_000;
        ledger.reminders.fireDue(clock.now, DUE - MINUTE);
        clock.now = DUE + 2_000;
      },
    ],
    [
      // Due but not yet delivered: approving now would swallow that slot.
      "came due",
      ({ clock }) => {
        clock.now = DUE + 1_000;
      },
    ],
  ];
  for (const [label, change] of cases) {
    const context = open();
    const { ledger, pauses, daily, row, items, proposed } = context;
    try {
      const id = daily();
      const pause = proposed(id);
      change(context, id);
      const changed = row(id);
      const history = items();
      expect(pauses.respond(respond(pause.approvalId, `approve-${label}`), current)).toEqual({
        duplicate: false,
        outcome: { status: "failed", eventRefs: [] },
      });
      expect(ledger.database.query("SELECT status FROM daemon_reminder_pauses").get()).toEqual({
        status: "stale",
      });
      expect(row(id)).toEqual(changed);
      expect(items()).toEqual(history);
    } finally {
      ledger.close();
    }
  }
});

test("a reminder cancelled while the card was open is reported absent", () => {
  const { ledger, pauses, clock, daily, row, proposed } = open();
  try {
    const id = daily();
    const pause = proposed(id);
    ledger.reminders.cancel(id, clock.now);
    const cancelled = row(id);
    expect(pauses.respond(respond(pause.approvalId, "approve"), current).outcome.status).toBe(
      "failed",
    );
    expect(ledger.database.query("SELECT status FROM daemon_reminder_pauses").get()).toEqual({
      status: "absent",
    });
    expect(row(id)).toEqual(cancelled);
  } finally {
    ledger.close();
  }
});

test("only an active owner reminder whose slot is still ahead can be proposed", () => {
  const { ledger, pauses, clock, daily, row } = open();
  try {
    const paused = daily("Paused");
    ledger.reminders.update(paused, { revision: row(paused).revision, enabled: false }, clock.now);
    const cancelled = daily("Cancelled");
    ledger.reminders.cancel(cancelled, clock.now);
    const routine = ledger.reminders.createRoutine(
      {
        title: "Learning review",
        cron: "0 9 * * *",
        timezone: "Europe/Madrid",
        action: { executor: "learning", input: null },
      },
      clock.now,
    );
    const due = daily("Due");
    for (const id of [paused, cancelled, routine, crypto.randomUUID()])
      expect(pauses.propose(scope, id)).toBe("unavailable");
    clock.now = DUE;
    expect(pauses.propose(scope, due)).toBe("unavailable");
    expect(ledger.database.query("SELECT count(*) AS n FROM daemon_reminder_pauses").get()).toEqual(
      {
        n: 0,
      },
    );
  } finally {
    ledger.close();
  }
});

test("a card names how many other reminders share its title", () => {
  const { pauses, daily, ledger, proposed } = open();
  try {
    const id = daily();
    daily();
    daily("Something else");
    proposed(id);
    expect(pauses.currentCard(scope, scope)).toMatchObject({ reminderId: id, sameTitleCount: 1 });
  } finally {
    ledger.close();
  }
});

test("deny, expiry and a lost owner leave the reminder as it was", async () => {
  const { ledger, pauses, clock, daily, row, proposed } = open();
  try {
    const denied = daily("Denied");
    const deniedBefore = row(denied);
    const deny = proposed(denied);
    expect(pauses.respond(respond(deny.approvalId, "deny", "deny"), current).outcome.status).toBe(
      "succeeded",
    );
    expect(row(denied)).toEqual(deniedBefore);

    const moved = { ...scope, dispatchId: "dispatch-2" };
    const other = daily("Other owner");
    const otherBefore = row(other);
    const lost = pauses.propose(moved, other);
    if (typeof lost === "string") throw new Error("Expected a proposal");
    // A newer connection epoch is not the owner that saw the card.
    expect(pauses.currentCard(scope, { ...moved, connectionEpoch: 2 })).toBeNull();
    expect(() =>
      pauses.respond(respond(lost.approvalId, "stale-epoch"), () => ({
        ...moved,
        connectionEpoch: 2,
      })),
    ).toThrow("Reminder pause is outside the current task or owner");
    expect(() => pauses.respond(respond(lost.approvalId, "no-owner"), () => undefined)).toThrow(
      "Reminder pause is outside the current task or owner",
    );

    clock.now += 2 * MINUTE;
    expect(await pauses.awaitDecision(lost.approvalId, { isCurrent: () => true })).toEqual({
      kind: "approval",
      approvalId: lost.approvalId,
      outcome: "expired",
    });
    expect(() =>
      pauses.respond(respond(lost.approvalId, "late"), () => ({ ...moved, taskId: "task" })),
    ).toThrow("Reminder pause expired");
    expect(row(other)).toEqual(otherBefore);
  } finally {
    ledger.close();
  }
});

test("a cancelled call withdraws its pause or move, but an earlier answer keeps its receipt", async () => {
  const { ledger, pauses, clock, daily, row } = open();
  try {
    const moves = new DaemonReminderMoves(ledger, () => clock.now);
    const recurring = daily();
    const once = ledger.reminders.create(
      { title: "One-off", dueAt: new Date(DUE).toISOString(), timezone: "Europe/Madrid" },
      clock.now,
    ).reminder.id;
    const cancelled = AbortSignal.abort();
    for (const { changes, id, propose } of [
      { changes: pauses, id: recurring, propose: () => pauses.propose(scope, recurring) },
      { changes: moves, id: once, propose: () => moves.propose(scope, once, DUE + MINUTE) },
    ]) {
      const offered = () => {
        const proposal = propose();
        if (typeof proposal === "string") throw new Error(`Expected a proposal, got ${proposal}`);
        return proposal.approvalId;
      };
      const before = row(id);
      const withdrawn = offered();
      const controller = new AbortController();
      const waiting = changes.awaitDecision(withdrawn, {
        signal: controller.signal,
        isCurrent: () => true,
      });
      controller.abort();
      expect(await waiting).toMatchObject({ kind: "denied" });
      expect(changes.currentCard(scope, scope)).toBeNull();
      expect(() => changes.respond(respond(withdrawn, `late-${id}`), current)).toThrow(/stale/);
      expect(row(id)).toEqual(before);

      const answered = offered();
      const confirm = respond(answered, `in-time-${id}`);
      changes.respond(confirm, current);
      await changes.awaitDecision(answered, { signal: cancelled, isCurrent: () => true });
      expect(changes.respond(confirm, current)).toMatchObject({
        duplicate: true,
        outcome: { status: "succeeded" },
      });
      expect(row(id).revision).toBe(before.revision + 1);
    }
  } finally {
    ledger.close();
  }
});

test("schema 46 adds the pause table to an existing ledger and keeps its reminders", () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-reminder-pause-"));
  const path = join(directory, "ledger.sqlite");
  const first = open(path);
  const id = first.daily();
  first.ledger.database.exec("DROP TABLE daemon_reminder_pauses; PRAGMA user_version = 45");
  first.ledger.close();

  const upgraded = open(path);
  try {
    expect(upgraded.ledger.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(upgraded.row(id).next_due_at).toBe(DUE);
    const pause = upgraded.proposed(id);
    expect(
      upgraded.pauses.respond(respond(pause.approvalId, "approve"), current).outcome.status,
    ).toBe("succeeded");
  } finally {
    upgraded.ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("after reconnect the owner sees only a settled outcome, never the old pending card", () => {
  const { ledger, pauses, daily, proposed } = open();
  try {
    const settled = proposed(daily("Settled"));
    pauses.respond(respond(settled.approvalId, "approve"), current);
    const pending = pauses.propose({ ...scope, dispatchId: "dispatch-2" }, daily("Pending"));
    if (typeof pending === "string") throw new Error("Expected a proposal");

    const reconnected = {
      ...scope,
      connectionEpoch: ledger.resumeSessionConnection(scope.sessionId, "openai", "desktop"),
    };
    // The newest row is still pending from the earlier connection, so nothing is shown.
    expect(
      pauses.currentCard(reconnected, { ...reconnected, dispatchId: "dispatch-2" }),
    ).toBeNull();
    expect(() =>
      pauses.respond(respond(pending.approvalId, "late"), () => ({
        ...reconnected,
        dispatchId: "dispatch-2",
      })),
    ).toThrow("Reminder pause is outside the current task or owner");
    // The settled answer is still recoverable by its exact command.
    expect(pauses.lookup(respond(settled.approvalId, "approve"), reconnected).duplicate).toBe(true);
  } finally {
    ledger.close();
  }
});

test("Control offers pause_reminder only to a typed admin desktop brain run that shows the card", async () => {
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
    authenticate: (request) =>
      request.headers.has("x-fixture-device") ? { kind: "device", deviceId } : { kind: "admin" },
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
                name: "pause_reminder",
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
    const ready = Promise.withResolvers<number>();
    const committed = Promise.withResolvers<void>();
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner,
          ...(capable ? { reminderPauseCards: 1 } : {}),
        }),
      ),
    );
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type === "session") ready.resolve(message.connectionEpoch);
      if (message.type === "command") committed.resolve();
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
        payload: { instruction: "Pause the synthetic reminder" },
      }),
    );
    await committed.promise;
  }
  const offered = (sessionId: string, trigger: "user" | "read-only" = "user") =>
    service.bindOperatorTools(scopes.get(sessionId)!, trigger, Promise.resolve(true), () => true)!;
  const pauseTools = (sessionId: string, trigger?: "user" | "read-only") =>
    offered(sessionId, trigger)
      .tools.filter(({ name }) => name === "pause_reminder")
      .map(({ description }) => description);
  try {
    await connect("pause-android", "android");
    expect(pauseTools("pause-android")).toEqual([]);
    ledger.transitionTaskDispatch("command-pause-android", "pending", "completed");

    ledger.operatorDriver = "t3";
    await connect("pause-t3", "desktop");
    expect(pauseTools("pause-t3")).toEqual([]);
    ledger.transitionTaskDispatch("command-pause-t3", "pending", "completed");
    ledger.operatorDriver = "brain";

    await connect("pause-legacy", "desktop", false);
    expect(pauseTools("pause-legacy")).toEqual([]);
    ledger.transitionTaskDispatch("command-pause-legacy", "pending", "completed");

    await connect("pause-admin", "desktop");
    // Voice delegations and attachment tasks bind as read-only.
    expect(pauseTools("pause-admin", "read-only")).toEqual([]);
    expect(pauseTools("pause-admin")).toHaveLength(1);
    // A portable tool can't take the name: the whole portable set is dropped instead.
    collision = true;
    expect(pauseTools("pause-admin")).toHaveLength(1);
    expect(pauseTools("pause-admin")[0]).not.toBe("Fixture collision");
    expect(
      await offered("pause-admin").invoke(
        "pause_reminder",
        { reminderId: crypto.randomUUID() },
        { toolCallId: "pause-fixture" },
      ),
    ).toMatchObject({ kind: "denied" });
  } finally {
    for (const socket of sockets) socket.close();
    await service.close();
    ledger.close();
  }
});
