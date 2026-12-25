/** Reminder cards that end in a delivery, which has to wait for the daemon's own clock. */
import { describe, expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import { command, task } from "./brain-driver-fixture.ts";
import { daemonParts, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";

useBrainDaemon();

/** How often the daemon looks for the owner's answer to a card. */
const DECISION_POLL_MS = 100;

describe("brain driver", () => {
  test("a desktop Brain task creates one reminder only after the owner allows its card, and it fires once", async () => {
    using timers = stoppedClock();
    const authorization = "Bearer synthetic-create-fixture";
    const { fixture, openLedger, start } = await daemonParts(
      (request) => request.headers.get("authorization") === authorization,
    );
    const ledger = openLedger("brain");
    const store = ledger.reminders;
    const { runtime, t3 } = await start(ledger);
    const connectOwner = async (sessionId: string, capable: boolean) => {
      const socket = new (WebSocket as unknown as {
        new (url: string, options: { headers: Record<string, string> }): WebSocket;
      })(`ws://127.0.0.1:${runtime.port!}/v1/control`, { headers: { authorization } });
      const messages: Array<Record<string, any>> = [];
      socket.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
      await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner: "desktop",
          ...(capable ? { reminderCreateCards: 1 } : {}),
        }),
      );
      await until(() => messages.some((message) => message.type === "session"));
      const { connectionEpoch } = messages.find((message) => message.type === "session")!;
      return { socket, messages, connectionEpoch };
    };
    const items = () => ledger.database.query("SELECT run_id FROM reminder_items").all();
    try {
      // A client that doesn't show create cards is never offered the tool or sent a card.
      const legacy = await connectOwner("create-legacy", false);
      legacy.socket.send(
        JSON.stringify(
          task("create-legacy", legacy.connectionEpoch, "legacy", "call:list_reminders {}"),
        ),
      );
      await until(() => outcomes(ledger, "create-legacy").length === 1);
      expect(fixture.requests[0]!.tools).toContain("list_reminders");
      expect(fixture.requests[0]!.tools).not.toContain("create_reminder");
      expect(legacy.messages.some((message) => message.type === "reminder.create")).toBe(false);
      legacy.socket.close();

      const owner = await connectOwner("create-owner", true);
      const sessionId = "create-owner";
      const cards = () =>
        owner.messages.filter((m) => m.type === "reminder.create").map((m) => m.create);
      const before = fixture.requests.length;
      const dueAt = new Date(Math.ceil((Date.now() + 3_000) / 1000) * 1000).toISOString();
      const effect = task(
        sessionId,
        owner.connectionEpoch,
        "create",
        `call:create_reminder ${JSON.stringify({ title: "Synthetic call back", dueAt, timezone: "UTC" })}`,
      );
      owner.socket.send(JSON.stringify(effect));
      await until(() => cards().some((card) => card?.state === "pending"));
      expect(fixture.requests[before]!.tools).toContain("create_reminder");
      const card = cards().findLast((create) => create?.state === "pending")!;
      expect(card).toMatchObject({
        taskId: effect.taskId,
        title: "Synthetic call back",
        dueAt,
        timezone: "UTC",
      });
      expect(card.expiresAt).toBeLessThanOrEqual(Date.parse(dueAt));
      // Nothing exists until the owner answers the card.
      expect(store.scheduled()).toEqual([]);
      owner.socket.send(
        JSON.stringify({
          ...command(sessionId, owner.connectionEpoch, "allow-create"),
          taskId: effect.taskId,
          type: "ApprovalRespond",
          payload: { approvalId: card.approvalId, decision: "approve" },
        }),
      );
      await timers.pass(DECISION_POLL_MS, owner.socket);
      await until(() => outcomes(ledger, sessionId).length === 1);
      expect(store.scheduled()).toMatchObject([
        { title: "Synthetic call back", kind: "once", dueAt, timezone: "UTC" },
      ]);
      const created = { kind: "approval", approvalId: card.approvalId, outcome: "created" };
      expect(fixture.requests.at(-1)!.toolOutputs.at(-1)).toContain(JSON.stringify(created));
      expect(cards().at(-1)).toEqual({
        state: "resolved",
        approvalId: card.approvalId,
        outcome: "created",
      });

      // The re-armed clock delivers it once at its instant, and only once.
      expect(items()).toEqual([]);
      await timers.pass(Date.parse(dueAt) - Date.now());
      await until(() => items().length === 1);
      await timers.pass(1_500);
      expect(items()).toHaveLength(1);
      expect(store.scheduled()).toEqual([]);
      expect(t3.created).toEqual([]);
      expect(t3.actions).toEqual([]);
      owner.socket.close();
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("a desktop Brain task moves a one-off reminder only after the owner allows its card, re-arming the clock", async () => {
    using timers = stoppedClock();
    const authorization = "Bearer synthetic-move-fixture";
    const { fixture, openLedger, start } = await daemonParts(
      (request) => request.headers.get("authorization") === authorization,
    );
    const ledger = openLedger("brain");
    const store = ledger.reminders;
    const now = Date.now();
    const second = (offset: number) => new Date(Math.ceil((now + offset) / 1000) * 1000);
    // Postponed past the test: the clock is armed for its old instant when the move lands.
    const postponedFrom = second(12_000).toISOString();
    const { reminder: postponed } = store.create(
      { title: "Synthetic postponed", dueAt: postponedFrom, timezone: "UTC" },
      now,
    );
    // Brought forward: the clock would otherwise sleep for a minute.
    const { reminder: advanced } = store.create(
      { title: "Synthetic advanced", dueAt: second(60_000).toISOString(), timezone: "UTC" },
      now,
    );
    const { runtime, t3 } = await start(ledger);
    const connectOwner = async (sessionId: string, cards: Record<string, 1>) => {
      const socket = new (WebSocket as unknown as {
        new (url: string, options: { headers: Record<string, string> }): WebSocket;
      })(`ws://127.0.0.1:${runtime.port!}/v1/control`, { headers: { authorization } });
      const messages: Array<Record<string, any>> = [];
      socket.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
      await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner: "desktop",
          ...cards,
        }),
      );
      await until(() => messages.some((message) => message.type === "session"));
      const { connectionEpoch } = messages.find((message) => message.type === "session")!;
      return { socket, messages, connectionEpoch };
    };
    const fired = () =>
      ledger.database
        .query<{ title: string }, []>("SELECT title FROM reminder_items")
        .all()
        .map(({ title }) => title);
    try {
      // A client that shows create cards but not move cards is never offered the tool.
      const legacy = await connectOwner("move-legacy", { reminderCreateCards: 1 });
      legacy.socket.send(
        JSON.stringify(
          task("move-legacy", legacy.connectionEpoch, "legacy", "call:list_reminders {}"),
        ),
      );
      await until(() => outcomes(ledger, "move-legacy").length === 1);
      expect(fixture.requests[0]!.tools).toContain("create_reminder");
      expect(fixture.requests[0]!.tools).not.toContain("move_reminder");
      expect(legacy.messages.some((message) => message.type === "reminder.move")).toBe(false);
      legacy.socket.close();

      const sessionId = "move-owner";
      const owner = await connectOwner(sessionId, { reminderCreateCards: 1, reminderMoveCards: 1 });
      const cards = () =>
        owner.messages.filter((m) => m.type === "reminder.move").map((m) => m.move);
      const move = async (label: string, reminderId: string, dueAt: string, settled: number) => {
        const before = fixture.requests.length;
        const effect = task(
          sessionId,
          owner.connectionEpoch,
          label,
          `call:move_reminder ${JSON.stringify({ reminderId, dueAt })}`,
        );
        owner.socket.send(JSON.stringify(effect));
        await until(() =>
          cards().some((card) => card?.state === "pending" && card.taskId === effect.taskId),
        );
        expect(fixture.requests[before]!.tools).toContain("move_reminder");
        const card = cards().findLast((pending) => pending?.taskId === effect.taskId)!;
        expect(card).toMatchObject({ reminderId, toDueAt: dueAt, timezone: "UTC" });
        owner.socket.send(
          JSON.stringify({
            ...command(sessionId, owner.connectionEpoch, `allow-${label}`),
            taskId: effect.taskId,
            type: "ApprovalRespond",
            payload: { approvalId: card.approvalId, decision: "approve" },
          }),
        );
        await timers.pass(DECISION_POLL_MS, owner.socket);
        await until(() => outcomes(ledger, sessionId).length === settled);
        const moved = { kind: "approval", approvalId: card.approvalId, outcome: "moved" };
        expect(fixture.requests.at(-1)!.toolOutputs.at(-1)).toContain(JSON.stringify(moved));
      };

      const postponedTo = second(120_000).toISOString();
      await move("postpone", postponed.id, postponedTo, 1);
      const advancedTo = new Date(Math.ceil((Date.now() + 4_000) / 1000) * 1000).toISOString();
      await move("advance", advanced.id, advancedTo, 2);
      expect(store.scheduled()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: postponed.id, dueAt: postponedTo }),
          expect.objectContaining({ id: advanced.id, dueAt: advancedTo }),
        ]),
      );

      // The re-armed clock delivers the earlier move at its new instant, not a minute later.
      expect(fired()).toEqual([]);
      await timers.pass(Date.parse(advancedTo) - Date.now());
      await until(() => fired().length === 1);
      // Without a re-arm the clock would first wake at the postponed reminder's old instant.
      expect(Date.now()).toBeLessThan(Date.parse(postponedFrom));
      expect(fired()).toEqual(["Synthetic advanced"]);
      // The postponed one stays silent through its old instant.
      await timers.pass(Date.parse(postponedFrom) + 1_500 - Date.now());
      expect(fired()).toEqual(["Synthetic advanced"]);
      expect(store.scheduled()).toMatchObject([{ id: postponed.id, dueAt: postponedTo }]);
      expect(t3.created).toEqual([]);
      expect(t3.actions).toEqual([]);
      owner.socket.close();
    } finally {
      await runtime.close();
      ledger.close();
    }
  });
});
