import { describe, expect, test, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoogleAuth } from "google-auth-library";
import { AndroidHandoffs, HANDOFF_TTL_MS } from "./android-handoffs.ts";
import { fcmHandoffPush, fcmPhoneLineWakePush } from "./handoff-push.ts";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";

const walk = { kind: "walk_to", label: "Test Bakery", latitude: 1, longitude: 2 } as const;
function enroll(ledger: Ledger, displayName: string) {
  const deviceId = crypto.randomUUID();
  const { payload } = ledger.createAndroidEnrollmentTicket({
    displayName,
    origin: "https://example.test",
  });
  ledger.enrollAndroidDevice({
    deviceId,
    displayName,
    credential: crypto.randomUUID(),
    ticket: JSON.parse(payload).ticket,
  });
  return deviceId;
}

describe("Android walking directions handoff", () => {
  test("persists one capable recipient's destination across a restart and expires it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "overseer-handoffs-"));
    const file = join(dir, "test.sqlite");
    let ledger = new Ledger(file);
    try {
      const first = enroll(ledger, "First phone");
      const second = enroll(ledger, "Second phone");
      let handoffs = new AndroidHandoffs(ledger.database);
      expect((await handoffs.send(walk)).status).toBe("unavailable");
      handoffs.register(first, "token-a");
      handoffs.register(second, "token-b");
      expect((await handoffs.send(walk)).status).toBe("unavailable");
      handoffs.register(second, null);
      expect((await handoffs.send(walk)).status).toBe("queued");
      const [id] = handoffs.pending(first);
      expect(id).toBeString();
      expect(handoffs.pending(second)).toEqual([]);
      ledger.close();
      ledger = new Ledger(file);
      handoffs = new AndroidHandoffs(ledger.database);
      expect(handoffs.pending(first)).toEqual([id!]);
      expect(handoffs.get(first, id!)?.action).toEqual(walk);
      expect(handoffs.get(second, id!)).toBeNull();
      ledger.database.query("UPDATE android_handoffs SET expires_at = ?").run(Date.now());
      expect(handoffs.get(first, id!)).toBeNull();
      expect(handoffs.acknowledge(first, id!)).toBe(false);
      expect(handoffs.pending(first)).toEqual([]);
    } finally {
      ledger.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a phone that cannot show directions keeps its token without receiving them", async () => {
    const ledger = new Ledger(":memory:");
    const [walker, other] = [enroll(ledger, "Walker"), enroll(ledger, "Other")];
    const service = createControlService({
      ledger,
      authenticate: (request) => ({
        kind: "device",
        deviceId: request.headers.get("authorization") ?? "",
      }),
    });
    const register = async (deviceId: string, body: object) =>
      (
        await fetch(`http://127.0.0.1:${service.port}/v1/android/devices/self/handoff-token`, {
          method: "PUT",
          headers: { authorization: deviceId, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).status;
    try {
      const handoffs = new AndroidHandoffs(ledger.database);
      expect(await register(other, { token: "other", walkingDirections: false })).toBe(204);
      expect(handoffs.tokenForDevice(other)).toBe("other");
      expect((await handoffs.send(walk)).status).toBe("unavailable");

      // An app from before this field registers only when it can show directions.
      expect(await register(walker, { token: "walker" })).toBe(204);
      expect((await handoffs.send(walk)).status).toBe("queued");
      expect(handoffs.pending(walker)).toHaveLength(1);
      expect(handoffs.pending(other)).toEqual([]);

      expect(await register(other, { token: "other", walkingDirections: "no" })).toBe(400);
      expect(await register(other, { token: "other", walkingDirections: true })).toBe(204);
      expect((await handoffs.send(walk)).status).toBe("unavailable");
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("tokens registered before the upgrade keep receiving directions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "overseer-handoffs-"));
    const file = join(dir, "test.sqlite");
    let ledger = new Ledger(file);
    try {
      const phone = enroll(ledger, "Phone");
      new AndroidHandoffs(ledger.database).register(phone, "token");
      ledger.database.exec(
        "ALTER TABLE android_handoff_tokens DROP COLUMN walking_directions; PRAGMA user_version = 76",
      );
      ledger.close();
      ledger = new Ledger(file);
      const handoffs = new AndroidHandoffs(ledger.database);
      expect(handoffs.tokenForDevice(phone)).toBe("token");
      expect((await handoffs.send(walk)).status).toBe("queued");
    } finally {
      ledger.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports a posted notification only after a matching device acknowledges it", async () => {
    const ledger = new Ledger(":memory:");
    try {
      const first = enroll(ledger, "First phone");
      const second = enroll(ledger, "Second phone");
      const submitted = Promise.withResolvers<string>();
      const handoffs = new AndroidHandoffs(ledger.database, async (token, id) => {
        expect(token).toBe("refreshed-token");
        submitted.resolve(id);
      });
      handoffs.register(first, "old-token");
      handoffs.register(first, "refreshed-token");
      const result = handoffs.send(walk);
      const id = await submitted.promise;
      expect(handoffs.acknowledge(second, id)).toBe(false);
      expect(handoffs.get(first, id)?.action).toEqual(walk);
      expect(handoffs.acknowledge(first, id)).toBe(true);
      expect((await result).status).toBe("awaiting_tap");
      expect(handoffs.acknowledge(first, id)).toBe(true);
      expect(handoffs.get(first, id)).toBeNull();
      expect(handoffs.pending(first)).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  test("push failure leaves the handoff pending for its enrolled device's next launch", async () => {
    const ledger = new Ledger(":memory:");
    try {
      const phone = enroll(ledger, "Offline phone");
      const handoffs = new AndroidHandoffs(ledger.database, async () => {
        throw new Error("FCM offline");
      });
      handoffs.register(phone, "phone-token");
      expect((await handoffs.send(walk)).status).toBe("queued");
      const [id] = handoffs.pending(phone);
      expect(handoffs.get(phone, id!)?.action).toEqual(walk);
      ledger.revokeAndroidDevice(phone);
      expect(handoffs.pending(phone)).toEqual([]);
      expect((await handoffs.send(walk)).status).toBe("unavailable");
    } finally {
      ledger.close();
    }
  });

  test("only the addressed, actively enrolled device may fetch and acknowledge through HTTP", async () => {
    const ledger = new Ledger(":memory:");
    const phone = enroll(ledger, "Phone");
    const other = enroll(ledger, "Other");
    const service = createControlService({
      ledger,
      authenticate(request) {
        const identity = request.headers.get("authorization");
        if (identity === "admin") return true;
        if (identity === phone || identity === other) return { kind: "device", deviceId: identity };
        return false;
      },
    });
    const call = (identity: string, path: string, method = "GET", body?: object) =>
      fetch(`http://127.0.0.1:${service.port}/v1/android/devices/self/${path}`, {
        method,
        headers: { authorization: identity, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      });
    try {
      expect((await call("unknown", "handoffs")).status).toBe(401);
      expect((await call("admin", "handoff-token", "PUT", { token: "phone-token" })).status).toBe(
        403,
      );
      expect((await call(phone, "handoff-token", "PUT", { token: "" })).status).toBe(400);
      expect((await call(phone, "handoff-token", "PUT", { token: "phone-token" })).status).toBe(
        204,
      );
      const queue = new AndroidHandoffs(ledger.database);
      expect((await queue.send(walk)).status).toBe("queued");
      const {
        ids: [id],
      } = await (await call(phone, "handoffs")).json();
      expect(id).toBeString();
      expect(await (await call(other, "handoffs")).json()).toEqual({ ids: [] });
      expect((await call("admin", `handoffs/${id}`)).status).toBe(403);
      expect((await call(other, `handoffs/${id}`)).status).toBe(404);
      expect((await call(other, `handoffs/${id}/ack`, "POST")).status).toBe(404);
      const fetched = await (await call(phone, `handoffs/${id}`)).json();
      expect(fetched.action).toEqual(walk);
      expect(fetched.expiresAt).toBeGreaterThan(Date.now());
      expect((await call(phone, `handoffs/${id}/ack`, "POST")).status).toBe(204);
      expect((await call(phone, `handoffs/${id}/ack`, "POST")).status).toBe(204);
      expect((await call(phone, `handoffs/${id}`)).status).toBe(404);
      expect((await call(phone, "handoff-token", "PUT", { token: null })).status).toBe(204);
      expect((await queue.send(walk)).status).toBe("unavailable");
      ledger.revokeAndroidDevice(phone);
      expect((await call(phone, "handoff-token", "PUT", { token: "new" })).status).toBe(403);
      expect((await call(phone, "handoffs")).status).toBe(403);
    } finally {
      await service.close();
      ledger.close();
    }
  });

  test("posts only the opaque handoff ID to FCM at high priority with a bounded TTL", async () => {
    const auth = spyOn(GoogleAuth.prototype, "getAccessToken").mockResolvedValue(
      "test-access-token",
    );
    const transport = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ name: "sent" }));
    try {
      await fcmHandoffPush("test-project")("test-token", "opaque-id", Date.now() + HANDOFF_TTL_MS);
      const [url, init] = transport.mock.calls[0]!;
      expect(url).toBe("https://fcm.googleapis.com/v1/projects/test-project/messages:send");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-access-token");
      const { message } = JSON.parse(String(init?.body));
      expect(message).toEqual({
        token: "test-token",
        data: { handoffId: "opaque-id" },
        android: { priority: "HIGH", ttl: expect.stringMatching(/^(599|600)s$/) },
      });
    } finally {
      transport.mockRestore();
      auth.mockRestore();
    }
  });

  test("sendPhoneLineWake posts strictly zero-PII { phoneLineWake: uuid } at high priority", async () => {
    const auth = spyOn(GoogleAuth.prototype, "getAccessToken").mockResolvedValue(
      "test-access-token",
    );
    const transport = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ name: "sent" }));
    const ledger = new Ledger(":memory:");
    try {
      const phone = enroll(ledger, "Galaxy S26 Ultra");
      const queue = new AndroidHandoffs(
        ledger.database,
        undefined,
        fcmPhoneLineWakePush("test-project"),
      );
      expect(await queue.sendPhoneLineWake(phone)).toBe(false);
      expect(queue.register(phone, "fcm-s26-token")).toBe(true);
      expect(await queue.sendPhoneLineWake(phone)).toBe(true);

      const [url, init] = transport.mock.calls[0]!;
      expect(url).toBe("https://fcm.googleapis.com/v1/projects/test-project/messages:send");
      const { message } = JSON.parse(String(init?.body));
      expect(Object.keys(message.data)).toEqual(["phoneLineWake"]);
      expect(message.data.phoneLineWake).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(message.token).toBe("fcm-s26-token");
      expect(message.android).toEqual({ priority: "HIGH", ttl: "60s" });
    } finally {
      ledger.close();
      transport.mockRestore();
      auth.mockRestore();
    }
  });
});
