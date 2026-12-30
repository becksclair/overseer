import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { Ledger } from "./ledger.ts";
import { enrollPhone, revokePhone, exchange, startSession } from "./main-conversation-fixture.ts";
import { createControlService } from "./service.ts";

test("the objectives watch ignores stale reads and retries a missed change on the same socket", async () => {
  using clock = stoppedClock();
  const ledger = new Ledger(":memory:");
  enrollPhone(ledger, "phone");
  enrollPhone(ledger, "other");
  const service = createControlService({
    port: 0,
    objectiveRunner: {
      offers: () => [],
      run: async () => {
        throw new Error("Unexpected run");
      },
    },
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
      if (message.type === "session") ready.resolve(message.objectiveWatch);
      if (message.type === "objectives.changed") hints.push(message);
      if (message.type === "error") ready.reject(new Error(message.error));
    });
    ws.addEventListener("open", () =>
      ws.send(
        JSON.stringify({
          type: "start",
          owner: "android",
          provider: "openai",
          sessionId,
          ...(advertised && { objectiveWatch: 1 }),
        }),
      ),
    );
    return { ws, watch: await ready.promise };
  }
  try {
    expect((await connect("legacy", false)).watch).toBeUndefined();
    service.phoneLineControl.setAuthorizedDeviceId("phone");
    expect((await connect("dedicated", true)).watch).toBeString();
    service.phoneLineControl.setAuthorizedDeviceId(null);
    const { ws, watch } = await connect("owner", true);
    expect(watch).toBeString();
    async function read(sequence: number, device = "phone") {
      const response = await fetch(
        `http://127.0.0.1:${service.port}/v1/objectives?watch=${watch}&read=${sequence}`,
        { headers: { device } },
      );
      expect(response.status).toBe(200);
      return (await response.json()) as { watch?: string; objectives: unknown[] };
    }
    expect((await read(1)).watch).toBe(watch);
    await clock.pass(60_000, ws);
    expect(hints).toEqual([]);

    startSession(ledger, "today");
    const turn = {
      sessionId: "today",
      id: exchange(ledger, "today", "Follow my parcel", "I will."),
    };
    const created = ledger.objectives.create(
      {
        title: "Follow the parcel",
        goal: "The parcel is here",
        next: { kind: "waiting", for: "event", text: "The parcel arrives" },
        seenOpen: [],
        evidence: [
          { id: "left", text: "It left", sources: [{ kind: "mail", ref: "mail-7", name: "Post" }] },
        ],
        steps: [{ op: "add", id: "ask", text: "Ask the shop", evidence: ["left"] }],
      },
      { by: "kate", turn, sources: [{ kind: "mail", ref: "mail-7" }] },
    );
    if (!created.ok) throw new Error(created.reason);
    await clock.pass(0, ws);
    const hint = { type: "objectives.changed", watch, read: 1 };
    expect(hints).toEqual([hint]);
    expect((await read(2, "other")).watch).toBeUndefined();
    await clock.pass(30_000, ws);
    expect(hints).toEqual([hint, hint]);
    ws.send(JSON.stringify({ type: "objectives.hidden", watch, read: 1 }));
    await clock.pass(60_000, ws);
    expect(hints).toHaveLength(2);
    expect(await read(3)).toMatchObject({ watch, objectives: [{ id: created.objective.id }] });
    ws.send(JSON.stringify({ type: "objectives.hidden", watch, read: 1 }));
    await clock.pass(0, ws);
    // The full line keeps access to objectives even though it cannot read reminders.
    service.phoneLineControl.setAuthorizedDeviceId("phone");
    expect(
      ledger.objectives.pause(created.objective.id, { expectedRevision: 1 }, { by: "user" }).ok,
    ).toBe(true);
    await clock.pass(0, ws);
    expect(hints.at(-1)).toEqual({ ...hint, read: 3 });
    // A superseded request cannot silently settle a later change.
    expect((await read(2)).watch).toBeUndefined();
    await clock.pass(30_000, ws);
    expect(hints).toHaveLength(4);
    expect((await read(4)).watch).toBe(watch);
    await clock.pass(60_000, ws);
    expect(hints).toHaveLength(4);
    revokePhone(ledger, "phone");
    ledger.database.run("DELETE FROM objectives");
    await clock.pass(30_000, ws);
    expect(hints).toHaveLength(4);
  } finally {
    for (const ws of sockets) ws.close();
    await service.close();
    ledger.close();
  }
});
