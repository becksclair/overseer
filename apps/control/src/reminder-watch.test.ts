import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { Ledger } from "./ledger.ts";
import { enrollPhone, revokePhone } from "./main-conversation-fixture.ts";
import { createControlService } from "./service.ts";

test("the reminder watch retries lost hints and only a matching phone read settles one", async () => {
  using clock = stoppedClock();
  const ledger = new Ledger(":memory:");
  enrollPhone(ledger, "phone");
  enrollPhone(ledger, "other");
  const service = createControlService({
    port: 0,
    ledger,
    authenticate: (request) => ({
      kind: "device",
      deviceId: request.headers.get("device") ?? "phone",
    }),
    prepareSession: async () => ({ commit() {}, async rollback() {} }),
  });
  const sockets: WebSocket[] = [];
  const hints: unknown[] = [];
  async function connect(sessionId: string, advertised: boolean) {
    const ws = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`);
    sockets.push(ws);
    const ready = Promise.withResolvers<string | undefined>();
    ws.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.type === "session") ready.resolve(message.reminderWatch);
      if (message.type === "reminders.changed") hints.push(message);
      if (message.type === "error") ready.reject(new Error(message.error));
    });
    ws.addEventListener("open", () =>
      ws.send(
        JSON.stringify({
          type: "start",
          owner: "android",
          provider: "openai",
          sessionId,
          ...(advertised && { reminderWatch: 1 }),
        }),
      ),
    );
    return { ws, watch: await ready.promise };
  }
  try {
    expect((await connect("legacy", false)).watch).toBeUndefined();
    service.phoneLineControl.setAuthorizedDeviceId("phone");
    expect((await connect("dedicated", true)).watch).toBeUndefined();
    service.phoneLineControl.setAuthorizedDeviceId(null);
    const { ws, watch } = await connect("owner", true);
    expect(watch).toBeString();
    const read = async (device = "phone") => {
      const response = await fetch(`http://127.0.0.1:${service.port}/v1/reminders?watch=${watch}`, {
        headers: { device },
      });
      expect(response.status).toBe(200);
      return (await response.json()) as {
        watch?: string;
        items: { id: string }[];
        pausedReminders: unknown[];
      };
    };
    expect((await read()).watch).toBe(watch);
    await clock.pass(60_000, ws);
    expect(hints).toEqual([]);

    // Clearing chat history can remove this session without closing the device socket.
    ledger.database.run("DELETE FROM sessions WHERE session_id = ?", ["owner"]);
    const now = Date.now();
    const { reminder } = ledger.reminders.create(
      { title: "Test", dueAt: new Date(now + 60_000).toISOString() },
      now,
    );
    ledger.reminders.update(reminder.id, { revision: reminder.revision, enabled: false }, now);
    await clock.pass(5000, ws);
    const hint = { type: "reminders.changed", watch, read: 1 };
    expect(hints).toEqual([hint]);
    expect((await read("other")).watch).toBeUndefined();
    await clock.pass(5000, ws);
    expect(hints).toEqual([hint, hint]);
    expect((await read()).pausedReminders).toHaveLength(1);
    await clock.pass(5000, ws);
    expect(hints).toHaveLength(2);

    ledger.reminders.create(
      { title: "Due", dueAt: new Date(Date.now() + 1000).toISOString() },
      Date.now(),
    );
    ledger.reminders.fireDue(Date.now() + 2000, now);
    await clock.pass(5000, ws);
    expect(hints).toHaveLength(3);
    // A locked phone on a live call defers this watch until the next foreground read.
    ws.send(JSON.stringify({ type: "reminders.hidden", watch, read: 2 }));
    await clock.pass(60_000, ws);
    expect(hints).toHaveLength(3);
    const [item] = (await read()).items;
    // A delayed deferral cannot silence the replacement read.
    ws.send(JSON.stringify({ type: "reminders.hidden", watch, read: 2 }));
    await clock.pass(0, ws);
    const ack = await fetch(`http://127.0.0.1:${service.port}/v1/reminder-items/${item!.id}/ack`, {
      method: "POST",
      headers: { device: "other" },
    });
    expect(ack.status).toBe(204);
    await clock.pass(0, ws);
    expect(hints).toHaveLength(4);
    service.phoneLineControl.setAuthorizedDeviceId("phone");
    await clock.pass(5000, ws);
    expect(hints).toHaveLength(4);
    service.phoneLineControl.setAuthorizedDeviceId(null);
    await clock.pass(5000, ws);
    expect(hints).toHaveLength(5);
    revokePhone(ledger, "phone");
    await clock.pass(5000, ws);
    expect(hints).toHaveLength(5);
  } finally {
    for (const ws of sockets) ws.close();
    await service.close();
    ledger.close();
  }
});
