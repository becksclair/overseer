import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { Ledger } from "./ledger.ts";
import { enrollPhone, revokePhone } from "./main-conversation-fixture.ts";
import { createIdleActivePhoneCallSnapshot } from "./phone-line-live-routes.ts";
import { createControlService } from "./service.ts";

test("only enrolled phones that negotiated alerts hear that a call started", async () => {
  using clock = stoppedClock();
  const ledger = new Ledger(":memory:");
  enrollPhone(ledger, "phone");
  const service = createControlService({
    port: 0,
    ledger,
    authenticate: () => ({ kind: "device", deviceId: "phone" }),
    prepareSession: async () => ({ commit() {}, async rollback() {} }),
    phoneLineLive: {
      getActiveCall: () => createIdleActivePhoneCallSnapshot(),
      whisper: () => ({ ok: false, delivered: false }),
      hangup: async () => ({ ok: false, ended: false }),
    },
  });
  const sockets: WebSocket[] = [];
  try {
    for (const alerts of [false, true]) {
      const sessionId = alerts ? "current" : "legacy";
      const ws = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
        headers: { "x-client-id": "android:phone" },
      } as never);
      sockets.push(ws);
      const ready = Promise.withResolvers<number | undefined>();
      let barrier = Promise.withResolvers<void>();
      let replies = 0;
      const events: unknown[] = [];
      ws.addEventListener("message", ({ data }) => {
        const message = JSON.parse(String(data));
        if (message.type === "control.alive") replies++;
        if (message.type === "session") ready.resolve(message.phoneCallAlerts);
        if (message.type === "phone_line.active_call.started") events.push(message);
        if (message.type === "phone_line.active_call.response") barrier.resolve();
        if (message.type === "error") ready.reject(new Error(message.error));
      });
      ws.addEventListener("open", () =>
        ws.send(
          JSON.stringify({
            type: "start",
            owner: "android",
            provider: "openai",
            sessionId,
            ...(alerts && { phoneCallAlerts: 1 }),
          }),
        ),
      );
      expect(await ready.promise).toBe(alerts ? 1 : undefined);
      const readPanel = () => {
        ws.send(JSON.stringify({ type: "phone_line.active_call.get", requestId: "barrier" }));
        return barrier.promise;
      };
      let active = true;
      service.phoneCallStarted(() => active);
      if (alerts) ws.send(JSON.stringify({ type: "control.check" }));
      // A hint can be lost between the native socket and the page. Ignore the first one.
      await clock.pass(1001, ws);
      expect(replies).toBe(alerts ? 1 : 0);
      const hint = { type: "phone_line.active_call.started" };
      expect(events).toEqual(alerts ? [hint, hint] : []);
      await readPanel();
      await clock.pass(5000, ws);
      expect(events).toHaveLength(alerts ? 2 : 0);
      if (alerts) {
        service.phoneCallStarted(() => active);
        active = false;
        await clock.pass(3000, ws);
        expect(events).toHaveLength(3);
        revokePhone(ledger, "phone");
        barrier = Promise.withResolvers<void>();
        service.phoneCallStarted(() => true);
        await readPanel();
        expect(events).toHaveLength(3);
      }
    }
  } finally {
    for (const socket of sockets) socket.close();
    await service.close();
    ledger.close();
  }
});
