import { afterEach, expect, test } from "bun:test";
import type { PhoneLineSettings } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { createControlService } from "./service.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function fixture(environmentId?: string) {
  const ledger = new Ledger(":memory:");
  const bridge = new PhoneLineControlBridge({ authorizedDeviceId: environmentId });
  const revoked: string[] = [];
  const service = createControlService({
    ledger,
    port: 0,
    phoneLineControl: bridge,
    authenticate(request) {
      const credential = request.headers.get("authorization") ?? "";
      if (credential === "admin") return { kind: "admin" };
      const device = ledger.authenticateAndroidDevice(credential);
      return device ? { kind: "device", deviceId: device.deviceId } : false;
    },
    exchangeAndroidEnrollment: (request, env) =>
      ledger.enrollAndroidDevice(request, Date.now(), env),
    onAndroidDeviceRevoked: (id) => {
      revoked.push(id);
    },
  });
  cleanup.push(async () => {
    await service.close();
    bridge.close();
    ledger.close();
  });
  const base = `http://127.0.0.1:${service.port}/v1`;
  const line = `${base}/settings/phone-line?pairing=1`;
  const send = (authorization: string, body?: unknown, method = "POST") =>
    fetch(line, {
      headers: { authorization },
      method: body ? method : "GET",
      body: JSON.stringify(body),
    });
  const settings = async (credential = "admin"): Promise<PhoneLineSettings> =>
    (await send(credential)).json();
  const enroll = async (
    displayName: string,
    extras: { canCall?: boolean; phoneKey?: string; deviceId?: string } = {},
  ) => {
    const { payload } = ledger.createAndroidEnrollmentTicket({
      displayName,
      origin: "https://fixture.invalid",
    });
    const credential = crypto.randomUUID() + crypto.randomUUID();
    const deviceId = extras.deviceId ?? crypto.randomUUID();
    const response = await fetch(`${base}/android/enroll`, {
      method: "POST",
      body: JSON.stringify({
        ticket: JSON.parse(payload).ticket,
        deviceId,
        displayName,
        credential,
        ...extras,
      }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      deviceId,
      displayName,
      status: "active",
      createdAt: expect.any(String),
    });
    return { deviceId, credential };
  };
  return { ledger, bridge, send, settings, enroll, revoked };
}

test("only a calling phone can set up outbound calls automatically", async () => {
  const { ledger, bridge, settings, enroll } = fixture();
  await enroll("Tablet", { canCall: false });
  expect(ledger.phoneLineSettings().revision).toBe(1);
  const phone = await enroll("Phone", { canCall: true });
  expect(await settings(phone.credential)).toMatchObject({
    revision: 2,
    fullLineDeviceId: null,
    outboundCompanionDeviceId: phone.deviceId,
    defaultOutboundDeviceRole: "outbound_companion",
  });
  expect(bridge.deviceRole(phone.deviceId)).toBe("outbound_companion");
  expect(bridge.defaultOutboundDeviceRole()).toBe("outbound_companion");
  expect((await settings()).routing).toBeUndefined();
});

test("the pending phone can choose once, without granting general pinning authority", async () => {
  const { bridge, send, settings, enroll, ledger } = fixture();
  const first = await enroll("Phone", { canCall: true });
  const tablet = await enroll("Tablet", { canCall: false });
  const second = await enroll("Phone", { canCall: true });
  const before = await settings(second.credential);
  expect(before.routing?.choices.map((p) => p.deviceId).toSorted()).toEqual(
    [first.deviceId, second.deviceId].toSorted(),
  );
  expect(before.outboundCompanionDeviceId).toBe(first.deviceId);
  expect((await settings(first.credential)).routing).toBeUndefined();
  const choice = { deviceId: second.deviceId, expectedRevision: before.revision };
  expect((await send(first.credential, choice)).status).toBe(403);
  expect(
    (await send(second.credential, { ...choice, fullLineDeviceId: second.deviceId })).status,
  ).toBe(400);
  expect((await send(second.credential, { ...choice, deviceId: tablet.deviceId })).status).toBe(
    403,
  );
  expect((await send(second.credential, { ...choice, expectedRevision: 1 })).status).toBe(409);
  expect((await send(second.credential, choice)).status).toBe(200);
  expect(bridge.outboundCompanionDeviceId()).toBe(second.deviceId);
  expect(ledger.androidDevices().filter((d) => d.status === "active")).toHaveLength(3);
  expect(
    (await send(second.credential, { ...choice, expectedRevision: before.revision + 1 })).status,
  ).toBe(403);
});

test("an older app stays unassigned and a matching display name never retires it", async () => {
  const { ledger, settings, enroll, send } = fixture();
  const old = await enroll("Mobile");
  expect(ledger.phoneLineSettings().revision).toBe(1);
  const next = await enroll("Mobile", { canCall: true, phoneKey: "a".repeat(64) });
  const current = await settings(next.credential);
  expect(current.routing?.choices).toContainEqual({
    deviceId: old.deviceId,
    displayName: "Mobile",
    verified: false,
  });
  expect(current.outboundCompanionDeviceId).toBeNull();
  expect(
    (await send("admin", { expectedRevision: current.revision, deviceId: next.deviceId })).status,
  ).toBe(200);
  expect(ledger.authenticateAndroidDevice(old.credential)).toBeDefined();
  expect((await settings(next.credential)).routing).toBeUndefined();
});

test("a recognized phone keeps its roles and sessions and retires the old push destination", async () => {
  const { ledger, bridge, enroll, revoked, settings, send } = fixture();
  const key = { canCall: true, phoneKey: "b".repeat(64) };
  const first = await enroll("Mobile", key);
  ledger.startSessionConnection("chat", "openai", "android", undefined, first.deviceId);
  ledger.database
    .query("INSERT INTO android_handoff_tokens(device_id,token) VALUES (?,?)")
    .run(first.deviceId, "old");
  const saved = ledger.phoneLineSettings();
  expect(
    (
      await send(
        "admin",
        {
          ...saved,
          revision: undefined,
          expectedRevision: saved.revision,
          fullLineDeviceId: first.deviceId,
          answerRingDelay: 6,
          defaultOutboundDeviceRole: "full_line",
        },
        "PUT",
      )
    ).status,
  ).toBe(200);
  const next = await enroll("Renamed", key);
  expect(ledger.authenticateAndroidDevice(first.credential)).toBeUndefined();
  expect(ledger.database.query("SELECT * FROM android_handoff_tokens").all()).toEqual([]);
  expect(ledger.sessionDeviceId("chat")).toBe(next.deviceId);
  expect(revoked).toEqual([first.deviceId]);
  expect(await settings()).toMatchObject({
    answerRingDelay: 6,
    fullLineDeviceId: next.deviceId,
    outboundCompanionDeviceId: next.deviceId,
    defaultOutboundDeviceRole: "full_line",
  });
  expect(bridge.fullLineDeviceId()).toBe(next.deviceId);
  expect(bridge.deviceRole(first.deviceId)).toBe("disabled");
});

test("environment full line stays separate from a new outgoing phone and stale pins are visible", async () => {
  const id = crypto.randomUUID();
  const { ledger, bridge, settings, enroll, send } = fixture(id);
  expect((await settings()).routing?.unavailable).toEqual([id]);
  await enroll("Line", { canCall: true, deviceId: id, phoneKey: "c".repeat(64) });
  const other = await enroll("Daily", { canCall: true, phoneKey: "d".repeat(64) });
  const before = await settings(other.credential);
  expect(before.routing?.environmentFullLineDeviceId).toBe(id);
  expect(
    (await send(other.credential, { expectedRevision: before.revision, deviceId: other.deviceId }))
      .status,
  ).toBe(200);
  expect(bridge.fullLineDeviceId()).toBe(id);
  expect(bridge.outboundCompanionDeviceId()).toBe(other.deviceId);
  const again = await enroll("Dedicated", { canCall: true, phoneKey: "c".repeat(64) });
  expect(bridge.fullLineDeviceId()).toBe(again.deviceId);
  expect(bridge.outboundCompanionDeviceId()).toBe(other.deviceId);
  expect((await settings()).routing?.unavailable).toContain(id);
  ledger.revokeAndroidDevice(other.deviceId);
  expect((await settings()).routing?.unavailable).toContain(other.deviceId);
});

test("choosing the full line only changes the outgoing default and leaves the companion intact", async () => {
  const { bridge, enroll, settings, send } = fixture();
  const first = await enroll("Daily", { canCall: true });
  const line = await enroll("Office", { canCall: true });
  const { revision, hasOwnerPassphrase, routing, ...record } = await settings();
  expect(hasOwnerPassphrase).toBe(false);
  expect(routing?.choices).toHaveLength(2);
  expect(
    (
      await send(
        "admin",
        { ...record, expectedRevision: revision, fullLineDeviceId: line.deviceId },
        "PUT",
      )
    ).status,
  ).toBe(200);
  expect(
    (await send(line.credential, { expectedRevision: revision + 1, deviceId: line.deviceId }))
      .status,
  ).toBe(403);
  const next = await enroll("Travel", { canCall: true });
  expect(
    (await send(next.credential, { expectedRevision: revision + 1, deviceId: line.deviceId }))
      .status,
  ).toBe(200);
  expect(bridge.fullLineDeviceId()).toBe(line.deviceId);
  expect(bridge.defaultOutboundDeviceRole()).toBe("full_line");
  expect(bridge.outboundCompanionDeviceId()).toBe(first.deviceId);
});

test("a stale environment pin remains visible without blocking an obvious outgoing phone", async () => {
  const id = crypto.randomUUID();
  const { bridge, settings, enroll } = fixture(id);
  const phone = await enroll("Mobile", { canCall: true });
  expect(bridge.fullLineDeviceId()).toBe(id);
  expect(bridge.outboundCompanionDeviceId()).toBe(phone.deviceId);
  expect((await settings(phone.credential)).routing).toMatchObject({
    unavailable: [id],
    choices: [],
  });
});
