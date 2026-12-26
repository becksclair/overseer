/** Reminder cards that end in a delivery, which has to wait for the daemon's own clock. */
import { describe, expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import { task } from "./brain-driver-fixture.ts";
import { daemonParts, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";

useBrainDaemon();

const read = ({ id, revision }: { id: string; revision: number }) => ({
  reminderId: id,
  revision,
});

/** Connects a desktop of the owner. */
async function connectOwner(port: number, authorization: string, sessionId: string) {
  const socket = new (WebSocket as unknown as {
    new (url: string, options: { headers: Record<string, string> }): WebSocket;
  })(`ws://127.0.0.1:${port}/v1/control`, { headers: { authorization } });
  const messages: Array<Record<string, any>> = [];
  socket.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
  await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
  socket.send(
    JSON.stringify({
      type: "start",
      sessionId,
      provider: "openai",
      owner: "desktop",
    }),
  );
  await until(() => messages.some((message) => message.type === "session"));
  const { connectionEpoch } = messages.find((message) => message.type === "session")!;
  return { socket, messages, connectionEpoch };
}

describe("brain driver", () => {
  test("a typed request saves a reminder without a card, and it fires once", async () => {
    using timers = stoppedClock();
    const authorization = "Bearer synthetic-create-fixture";
    const { fixture, openLedger, start } = await daemonParts(
      (request) => request.headers.get("authorization") === authorization,
    );
    const ledger = openLedger("brain");
    const store = ledger.reminders;
    const { runtime, t3 } = await start(ledger);
    const items = () => ledger.database.query("SELECT run_id FROM reminder_items").all();
    try {
      const sessionId = "save-owner";
      const owner = await connectOwner(runtime.port!, authorization, sessionId);
      const dueAt = new Date(Math.ceil((Date.now() + 3_000) / 1000) * 1000).toISOString();
      const reminder = {
        title: "Synthetic call back",
        dueAt,
        timezone: "UTC",
        settledBy: "in three seconds",
        asksFor: "new",
      };
      const words = `call:save_reminder ${JSON.stringify(reminder)}`;
      owner.socket.send(JSON.stringify(task(sessionId, owner.connectionEpoch, "save", words)));
      await until(() => outcomes(ledger, sessionId).length === 1);
      expect(fixture.requests.at(-1)!.toolOutputs.at(-1)).toContain('"saved":true');
      expect(store.scheduled()).toMatchObject([
        { title: "Synthetic call back", kind: "once", dueAt, timezone: "UTC" },
      ]);
      expect(owner.messages.filter(({ type }) => type.startsWith("reminder."))).toEqual([]);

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

  test("a typed request moves and deletes reminders without a card, re-arming the clock", async () => {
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
    const { reminder: dropped } = store.create(
      { title: "Synthetic dropped", dueAt: second(6_000).toISOString(), timezone: "UTC" },
      now,
    );
    const { runtime, t3 } = await start(ledger);
    const fired = () =>
      ledger.database
        .query<{ title: string }, []>("SELECT title FROM reminder_items")
        .all()
        .map(({ title }) => title);
    try {
      const sessionId = "move-owner";
      const owner = await connectOwner(runtime.port!, authorization, sessionId);
      let settled = 0;
      const ask = async (name: string, args: object) => {
        const words = `call:${name} ${JSON.stringify(args)}`;
        const asked = task(sessionId, owner.connectionEpoch, `ask-${settled}`, words);
        owner.socket.send(JSON.stringify(asked));
        settled++;
        await until(() => outcomes(ledger, sessionId).length === settled);
        return fixture.requests.at(-1)!.toolOutputs.at(-1);
      };

      const postponedTo = second(120_000).toISOString();
      expect(await ask("change_reminder", { ...read(postponed), dueAt: postponedTo })).toContain(
        '"changed":true',
      );
      const advancedTo = new Date(Math.ceil((Date.now() + 4_000) / 1000) * 1000).toISOString();
      expect(await ask("change_reminder", { ...read(advanced), dueAt: advancedTo })).toContain(
        '"changed":true',
      );
      expect(await ask("delete_reminder", read(dropped))).toContain('"deleted":true');
      expect(owner.messages.filter(({ type }) => type.startsWith("reminder."))).toEqual([]);
      expect(store.scheduled()).toHaveLength(2);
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
