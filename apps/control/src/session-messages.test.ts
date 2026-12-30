import { expect, test } from "bun:test";
import { sessionChatMessagesPageSchema } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";

const ADMIN_TOKEN = "session-messages-admin-token";

test("GET /v1/sessions/:id/messages projects user and assistant turns with exact pagination and device auth", async () => {
  const ledger = new Ledger(":memory:");
  const deviceA = "11111111-1111-4111-8111-111111111111";
  const deviceB = "22222222-2222-4222-8222-222222222222";
  const tokenA = "device-a-token";
  const service = createControlService({
    ledger,
    port: 0,
    authenticate: (request) => {
      const auth = request.headers.get("authorization");
      if (auth === `Bearer ${ADMIN_TOKEN}`) return { kind: "admin" };
      if (auth === `Bearer ${tokenA}`) return { kind: "device", deviceId: deviceA };
      return false;
    },
  });
  const baseUrl = `http://127.0.0.1:${service.port}`;
  const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}` };
  const deviceAHeaders = { Authorization: `Bearer ${tokenA}` };

  try {
    ledger.startSessionConnection("desktop-sess", "openai", "desktop");
    const connectionEpoch = ledger.startSessionConnection(
      "device-a-sess",
      "openai",
      "android",
      undefined,
      deviceA,
    );
    ledger.startSessionConnection("device-b-sess", "openai", "android", undefined, deviceB);

    ledger.appendEvent("device-a-sess", connectionEpoch, {
      eventId: "ev-1",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      source: "openai",
      payload: { turnId: "turn-1", text: "Hey Kate, check my calendar." },
    });
    ledger.appendEvent("device-a-sess", connectionEpoch, {
      eventId: "ev-2",
      ingestionPolicy: "eligible",
      type: "AssistantTurnFinal",
      source: "openai",
      payload: { turnId: "turn-1-reply", text: "Checking it now." },
    });
    ledger.appendEvent("device-a-sess", connectionEpoch, {
      eventId: "ev-3",
      ingestionPolicy: "eligible",
      type: "AssistantTurnFinal",
      source: "operator",
      taskId: "task-1",
      payload: { turnId: "turn-2-reply", text: "Already displayed", displayed: true },
    });
    ledger.appendEvent("device-a-sess", connectionEpoch, {
      eventId: "ev-4",
      ingestionPolicy: "eligible",
      type: "TaskAccepted",
      source: "operator",
      taskId: "task-1",
      payload: {
        title: "Calendar lookup",
        submission: {
          text: "What is on tomorrow morning?",
          attachments: [],
        },
      },
    });
    ledger.appendEvent("device-a-sess", connectionEpoch, {
      eventId: "ev-5",
      ingestionPolicy: "eligible",
      type: "TaskDisplay",
      source: "operator",
      taskId: "task-1",
      payload: {
        text: "You have design review at 10:00.",
        assets: [],
      },
    });
    ledger.appendEvent("device-a-sess", connectionEpoch, {
      eventId: "ev-6",
      ingestionPolicy: "eligible",
      type: "AssistantTurnFinal",
      source: "operator",
      taskId: "task-1",
      payload: { turnId: "turn-3-reply", text: "You have design review at 10:00." },
    });
    ledger.appendEvent("device-a-sess", connectionEpoch, {
      eventId: "ev-7",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      source: "operator",
      taskId: "task-1",
      payload: { summary: "You have design review at 10:00." },
    });
    ledger.appendEvent("device-a-sess", connectionEpoch, {
      eventId: "ev-8",
      ingestionPolicy: "eligible",
      type: "TaskCompleted",
      source: "operator",
      taskId: "task-2",
      payload: { summary: "Reminder saved for 09:45." },
    });

    const page1Res = await fetch(`${baseUrl}/v1/sessions/device-a-sess/messages?limit=3`, {
      headers: deviceAHeaders,
    });
    expect(page1Res.status).toBe(200);
    const page1 = sessionChatMessagesPageSchema.parse(await page1Res.json());
    expect(page1.sessionId).toBe("device-a-sess");
    expect(page1.assistantName.length).toBeGreaterThan(0);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextBeforeSequence).toBe(page1.messages[0]!.sequence);
    expect(page1.messages.map((m) => [m.role, m.text])).toEqual([
      ["assistant", "You have design review at 10:00."],
      ["assistant", "You have design review at 10:00."],
      ["assistant", "Reminder saved for 09:45."],
    ]);

    const page2Res = await fetch(
      `${baseUrl}/v1/sessions/device-a-sess/messages?limit=3&beforeSequence=${page1.nextBeforeSequence}`,
      { headers: deviceAHeaders },
    );
    expect(page2Res.status).toBe(200);
    const page2 = sessionChatMessagesPageSchema.parse(await page2Res.json());
    expect(page2.hasMore).toBe(false);
    expect(page2.nextBeforeSequence).toBeNull();
    expect(page2.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Hey Kate, check my calendar."],
      ["assistant", "Checking it now."],
      ["user", "What is on tomorrow morning?"],
    ]);

    expect(
      (await fetch(`${baseUrl}/v1/sessions/desktop-sess/messages`, { headers: deviceAHeaders }))
        .status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/v1/sessions/device-b-sess/messages`, { headers: deviceAHeaders }))
        .status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/v1/sessions/missing-sess/messages`, { headers: deviceAHeaders }))
        .status,
    ).toBe(403);

    expect(
      (await fetch(`${baseUrl}/v1/sessions/missing-sess/messages`, { headers: adminHeaders }))
        .status,
    ).toBe(404);
    ledger.database
      .query(
        "INSERT INTO deletion_tombstones (tombstone_id, scope, target_session_id, history_generation, deleted_through_sequence, command_id, deleted_at) VALUES (?, 'session', ?, 1, 5, ?, ?)",
      )
      .run("tomb-1", "deleted-sess", "cmd-del-1", "2026-12-18T07:00:00.000Z");
    expect(
      (await fetch(`${baseUrl}/v1/sessions/deleted-sess/messages`, { headers: adminHeaders }))
        .status,
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/v1/sessions/device-a-sess/messages?limit=0`, {
          headers: deviceAHeaders,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${baseUrl}/v1/sessions/device-a-sess/messages?beforeSequence=abc`, {
          headers: deviceAHeaders,
        })
      ).status,
    ).toBe(400);
  } finally {
    await service.close();
    ledger.close();
  }
});

test("a reply that was all for the voice adds no message and repeats no result", () => {
  const ledger = new Ledger(":memory:");
  try {
    const epoch = ledger.startSessionConnection("desk", "openai", "desktop");
    const operator = { ingestionPolicy: "eligible", source: "operator", taskId: "task" } as const;
    ledger.appendEvent("desk", epoch, {
      ...operator,
      eventId: "accepted",
      type: "TaskAccepted",
      payload: { title: "Investigate" },
    });
    for (const [eventId, reply] of [
      ["first", { text: "First" }],
      ["voice", { text: "", forVoice: "Give the pickup time from your calendar." }],
      ["second", { text: "Second" }],
    ] as const)
      ledger.appendEvent("desk", epoch, {
        ...operator,
        eventId,
        type: "AssistantTurnFinal",
        payload: { ...reply, turnId: eventId },
      });
    ledger.appendEvent("desk", epoch, {
      ...operator,
      eventId: "completed",
      type: "TaskCompleted",
      payload: { summary: "First\n\nSecond" },
    });
    expect(ledger.sessionChatMessages("desk").messages.map((message) => message.text)).toEqual([
      "First",
      "Second",
    ]);
  } finally {
    ledger.close();
  }
});

test("history without a snapshot keeps the messages and uses the chosen name without inventing a snapshot", () => {
  const ledger = new Ledger(":memory:");
  try {
    const epoch = ledger.startSessionConnection("desk", "openai", "desktop");
    ledger.appendEvent("desk", epoch, {
      eventId: "hello",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      source: "openai",
      payload: { turnId: "hello", text: "Buongiorno" },
    });
    const { revision, settings } = ledger.defaultSettings();
    ledger.updateDefaultSettings(revision, { ...settings, persona_id: "renata" });
    ledger.database.run("DELETE FROM session_persona_snapshots WHERE session_id = 'desk'");

    const history = ledger.sessionChatMessages("desk");
    expect(history.assistantName).toBe("Renata");
    expect(history.messages.map(({ text }) => text)).toEqual(["Buongiorno"]);
    expect(() => ledger.personaSnapshot("desk")).toThrow("has no persona snapshot");
  } finally {
    ledger.close();
  }
});
