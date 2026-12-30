import { afterEach, expect, test } from "bun:test";
import type { PhoneLineSettings, PhonesForCalls, PhonesForCallsUpdate } from "@overseer/protocol";
import { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import { Ledger } from "./ledger.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { createControlService } from "./service.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function fixture(environmentId?: string, phoneLinePassphrase?: PhoneLinePassphraseStore) {
  const ledger = new Ledger(":memory:");
  const bridge = new PhoneLineControlBridge({ authorizedDeviceId: environmentId });
  const revoked: string[] = [];
  const service = createControlService({
    ledger,
    port: 0,
    phoneLineControl: bridge,
    phoneLinePassphrase,
    authenticate(request) {
      const credential = request.headers.get("authorization") ?? "";
      if (credential === "admin") return { kind: "admin" };
      const device = ledger.authenticateAndroidDevice(credential);
      return device ? { kind: "device", deviceId: device.deviceId } : false;
    },
    exchangeAndroidEnrollment: (request, env) =>
      ledger.enrollAndroidDevice(request, Date.now(), env),
    revokeAndroidDevice: (id) => ledger.revokeAndroidDevice(id),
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
  const report = (authorization: string, body: unknown) =>
    fetch(`${base}/android/devices/self`, {
      method: "PUT",
      headers: { authorization },
      body: JSON.stringify(body),
    });
  const forCalls = async (authorization: string, update?: Partial<PhonesForCallsUpdate>) => {
    const response = await fetch(`${base}/phone-line/phones`, {
      method: update ? "POST" : "GET",
      headers: { authorization },
      body:
        update &&
        JSON.stringify({ expectedRevision: ledger.phoneLineSettings().revision, ...update }),
    });
    return { status: response.status, body: (await response.json()) as PhonesForCalls };
  };
  const remove = (deviceId: string) =>
    fetch(`${base}/android/devices/${deviceId}`, {
      method: "DELETE",
      headers: { authorization: "admin" },
    });
  return { ledger, bridge, send, settings, enroll, revoked, report, remove, forCalls };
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

test("revoked roles follow a matching phone only while they are still assigned to it", async () => {
  const { ledger, enroll, settings } = fixture();
  const key = { canCall: true, phoneKey: "a".repeat(64) };
  const original = await enroll("Original", key);
  const pinned = ledger.phoneLineSettings();
  ledger.setPhoneLineSettings(pinned.revision, { ...pinned, fullLineDeviceId: original.deviceId });
  ledger.revokeAndroidDevice(original.deviceId);
  const same = await enroll("Same", key);
  expect(await settings()).toMatchObject({
    outboundCompanionDeviceId: same.deviceId,
    fullLineDeviceId: same.deviceId,
  });
  const restored = ledger.phoneLineSettings();
  ledger.setPhoneLineSettings(restored.revision, { ...restored, fullLineDeviceId: null });
  ledger.revokeAndroidDevice(same.deviceId);
  const other = await enroll("Other", { canCall: true });
  expect((await settings()).outboundCompanionDeviceId).toBe(other.deviceId);
  expect((await settings()).routing).toBeUndefined();
  await enroll("Back", key);
  expect((await settings()).outboundCompanionDeviceId).toBe(other.deviceId);
  expect((await settings()).routing?.choices).toHaveLength(2);
});

test("in-place upgrades report only their own capability and cannot take an active identity", async () => {
  const { ledger, enroll, report, settings, revoked } = fixture();
  const tablet = await enroll("Tablet");
  const original = await enroll("Original");
  const key = { canCall: true, phoneKey: "b".repeat(64) };
  expect((await report("admin", key)).status).toBe(403);
  expect((await report(tablet.credential, { ...key, deviceId: original.deviceId })).status).toBe(
    400,
  );
  expect((await report(original.credential, key)).status).toBe(200);
  expect((await report(tablet.credential, key)).status).toBe(409);
  expect((await report(original.credential, { ...key, phoneKey: "c".repeat(64) })).status).toBe(
    409,
  );
  expect((await report(tablet.credential, { canCall: false })).status).toBe(200);
  expect(ledger.phoneLineSettings().revision).toBe(1);
  expect(revoked).toEqual([]);
  const before = ledger.phoneLineSettings();
  ledger.setPhoneLineSettings(before.revision, {
    ...before,
    fullLineDeviceId: original.deviceId,
    defaultOutboundDeviceRole: "full_line",
  });
  const next = await enroll("Again", key);
  expect((await settings()).fullLineDeviceId).toBe(next.deviceId);
  expect(revoked).toEqual([original.deviceId]);
  expect((await settings()).routing).toBeUndefined();
  await enroll("Another", { canCall: true });
  expect((await settings()).routing?.choices.map((p) => p.displayName).toSorted()).toEqual([
    "Again",
    "Another",
  ]);
});

test("explicit replacement retires just the offered legacy entry and keeps its conversation", async () => {
  const { ledger, enroll, settings, send, revoked } = fixture();
  const old = await enroll("Mobile");
  const saved = ledger.phoneLineSettings();
  ledger.setPhoneLineSettings(saved.revision, {
    ...saved,
    outboundCompanionDeviceId: old.deviceId,
  });
  ledger.startSessionConnection("chat", "openai", "android", undefined, old.deviceId);
  ledger.database
    .query("INSERT INTO android_handoff_tokens(device_id,token) VALUES (?,?)")
    .run(old.deviceId, "old");
  const next = await enroll("Next", { canCall: true });
  const current = await settings(next.credential);
  expect(current.routing?.replaceableDeviceId).toBe(old.deviceId);
  const choice = {
    expectedRevision: current.revision,
    deviceId: next.deviceId,
    replaceDeviceId: old.deviceId,
  };
  expect((await send(old.credential, choice)).status).toBe(403);
  expect((await send(next.credential, { ...choice, replaceDeviceId: next.deviceId })).status).toBe(
    403,
  );
  expect((await send(next.credential, choice)).status).toBe(200);
  expect(ledger.database.query("SELECT * FROM android_handoff_tokens").all()).toEqual([]);
  expect(ledger.sessionDeviceId("chat")).toBe(next.deviceId);
  expect(revoked).toEqual([old.deviceId]);
  expect((await send(next.credential, choice)).status).toBe(403);
  const third = await enroll("Third", { canCall: true });
  const later = await settings(third.credential);
  expect(later.routing?.replaceableDeviceId).toBeUndefined();
  expect(later.routing?.choices).toHaveLength(2);
  expect(
    (
      await send(third.credential, {
        deviceId: third.deviceId,
        expectedRevision: later.revision,
        replaceDeviceId: next.deviceId,
      })
    ).status,
  ).toBe(403);
});

test("a failed admin save keeps the pending question and the old routing", async () => {
  const store = new PhoneLinePassphraseStore(":memory:");
  let fail = false;
  store.hasPassphrase = async () => {
    if (fail) throw new Error("offline");
    return false;
  };
  const { ledger, enroll, settings, send } = fixture(undefined, store);
  const first = await enroll("Mobile", { canCall: true });
  const next = await enroll("Other", { canCall: true });
  const { revision, ...record } = ledger.phoneLineSettings();
  fail = true;
  const response = await send(
    "admin",
    { ...record, expectedRevision: revision, outboundCompanionDeviceId: next.deviceId },
    "PUT",
  );
  expect(response.status).toBe(503);
  fail = false;
  expect((await settings()).outboundCompanionDeviceId).toBe(first.deviceId);
  expect((await settings(next.credential)).routing?.choices).toHaveLength(2);
});

test("only desktop can explicitly move and retire a legacy full line", async () => {
  const { ledger, enroll, settings, send, revoked } = fixture();
  const old = await enroll("Original");
  const current = ledger.phoneLineSettings();
  ledger.setPhoneLineSettings(current.revision, {
    ...current,
    fullLineDeviceId: old.deviceId,
    outboundCompanionDeviceId: old.deviceId,
    defaultOutboundDeviceRole: "full_line",
  });
  const next = await enroll("Updated", { canCall: true });
  const question = await settings();
  expect(question.routing?.replaceableDeviceId).toBe(old.deviceId);
  const choice = {
    expectedRevision: question.revision,
    deviceId: next.deviceId,
    replaceDeviceId: old.deviceId,
  };
  expect((await send(next.credential, choice)).status).toBe(403);
  expect((await send("admin", choice)).status).toBe(200);
  expect(await settings()).toMatchObject({
    fullLineDeviceId: next.deviceId,
    outboundCompanionDeviceId: next.deviceId,
    defaultOutboundDeviceRole: "full_line",
  });
  expect(revoked).toEqual([old.deviceId]);
});

function delayedSnapshot() {
  const store = new PhoneLinePassphraseStore(":memory:");
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<boolean>();
  store.hasPassphrase = () => {
    reading.resolve();
    return resume.promise;
  };
  return {
    ...fixture(undefined, store),
    reading: reading.promise,
    resume: () => resume.resolve(false),
  };
}

test("an admin save cannot dismiss a question that arrives during its snapshot", async () => {
  const { ledger, enroll, settings, send, reading, resume } = delayedSnapshot();
  await enroll("First", { canCall: true });
  const second = await enroll("Second", { canCall: true });
  const { revision, ...record } = ledger.phoneLineSettings();
  const saving = send(
    "admin",
    { ...record, expectedRevision: revision, outboundCompanionDeviceId: second.deviceId },
    "PUT",
  );
  await reading;
  const third = await enroll("Third", { canCall: true });
  resume();
  expect((await saving).status).toBe(200);
  expect((await settings(third.credential)).routing?.pendingDeviceId).toBe(third.deviceId);
});

test("removing the other candidate resolves a pending phone and updates live routing", async () => {
  const { bridge, enroll, settings, remove } = fixture();
  const old = await enroll("Old", { canCall: true });
  const next = await enroll("New", { canCall: true });
  expect((await settings(next.credential)).routing?.choices).toHaveLength(2);
  expect((await remove(old.deviceId)).status).toBe(200);
  const resolved = await settings(next.credential);
  expect(resolved.routing).toBeUndefined();
  expect(resolved.outboundCompanionDeviceId).toBe(next.deviceId);
  expect(bridge.outboundCompanionDeviceId()).toBe(next.deviceId);
});

test("removing the chosen phone does not switch calls to a phone the owner declined", async () => {
  const { enroll, settings, send, remove } = fixture();
  const chosen = await enroll("Chosen", { canCall: true });
  const other = await enroll("Other", { canCall: true });
  const { revision } = await settings(other.credential);
  expect(
    (await send("admin", { expectedRevision: revision, deviceId: chosen.deviceId })).status,
  ).toBe(200);
  const before = await settings();
  expect((await remove(chosen.deviceId)).status).toBe(200);
  expect(await settings()).toMatchObject({
    revision: before.revision,
    outboundCompanionDeviceId: chosen.deviceId,
  });
});

test("an unassigned legacy tablet cannot be retired and reporting it resolves the sole phone", async () => {
  const { bridge, enroll, report, settings, send, revoked } = fixture();
  const tablet = await enroll("Tablet");
  const phone = await enroll("Phone", { canCall: true });
  const question = await settings(phone.credential);
  expect(question.routing?.choices).toHaveLength(2);
  expect(question.routing?.replaceableDeviceId).toBeUndefined();
  expect((await settings()).routing?.replaceableDeviceId).toBeUndefined();
  expect(
    (
      await send(phone.credential, {
        deviceId: phone.deviceId,
        expectedRevision: question.revision,
        replaceDeviceId: tablet.deviceId,
      })
    ).status,
  ).toBe(403);
  expect((await report(tablet.credential, { canCall: false })).status).toBe(200);
  const resolved = await settings(phone.credential);
  expect(resolved.routing).toBeUndefined();
  expect(resolved.outboundCompanionDeviceId).toBe(phone.deviceId);
  expect(bridge.outboundCompanionDeviceId()).toBe(phone.deviceId);
  expect(revoked).toEqual([]);
});

test("a settings save publishes the current phone after a re-pair during its snapshot", async () => {
  const { ledger, bridge, enroll, send, reading, resume } = delayedSnapshot();
  const key = { phoneKey: "d".repeat(64), canCall: true };
  await enroll("First", key);
  const { revision, ...record } = ledger.phoneLineSettings();
  const saving = send(
    "admin",
    { ...record, expectedRevision: revision, answerRingDelay: 6 },
    "PUT",
  );
  await reading;
  const next = await enroll("Again", key);
  resume();
  const response = await saving;
  expect(response.status).toBe(200);
  expect(bridge.outboundCompanionDeviceId()).toBe(next.deviceId);
  expect(await response.json()).toMatchObject({
    outboundCompanionDeviceId: next.deviceId,
    answerRingDelay: 6,
  });
});

test("a phone offers and withdraws only itself for outgoing calls", async () => {
  const atHome = crypto.randomUUID();
  const { bridge, enroll, forCalls, ledger } = fixture(atHome);
  await enroll("Phone at home", { canCall: true, deviceId: atHome });
  const own = await enroll("Travel phone", { canCall: true });
  const other = await enroll("Old phone", { canCall: true });
  const tablet = await enroll("Tablet", { canCall: false });

  expect((await forCalls(own.credential, { callsFromHere: true })).body).toMatchObject({
    usual: "outbound_companion",
    phones: [
      { role: "full_line", isThisPhone: false },
      { role: "outbound_companion", name: "Travel phone", isThisPhone: true },
    ],
  });
  expect(bridge.outboundCompanionDeviceId()).toBe(own.deviceId);

  // Another phone cannot take it out, and one that cannot call cannot come in.
  await forCalls(other.credential, { callsFromHere: false });
  expect(bridge.outboundCompanionDeviceId()).toBe(own.deviceId);
  expect((await forCalls(tablet.credential, { callsFromHere: true })).status).toBe(403);
  expect((await forCalls("admin", { callsFromHere: true })).status).toBe(403);
  expect((await forCalls(own.credential, { expectedRevision: 1, usual: "auto" })).status).toBe(409);

  expect((await forCalls(own.credential, { callsFromHere: false })).body.usual).toBe("full_line");
  expect(bridge.outboundCompanionDeviceId()).toBeNull();
  expect(bridge.fullLineDeviceId()).toBe(atHome);
  expect(ledger.phoneLineSettings().fullLineDeviceId).toBeNull();
});

test("any phone picks the usual one among those that have a role", async () => {
  const atHome = crypto.randomUUID();
  const { bridge, enroll, forCalls } = fixture(atHome);
  const line = await enroll("Phone at home", { canCall: true, deviceId: atHome });
  const own = await enroll("Travel phone", { canCall: true });
  expect((await forCalls(line.credential, { usual: "outbound_companion" })).status).toBe(403);

  await forCalls(own.credential, { callsFromHere: true });
  expect((await forCalls(own.credential, { usual: "full_line" })).body.usual).toBe("full_line");
  expect((await forCalls(line.credential, { usual: "outbound_companion" })).status).toBe(200);
  expect(bridge.defaultOutboundDeviceRole()).toBe("outbound_companion");

  // The phone at home is picked there, and keeps the line.
  expect((await forCalls(line.credential, { callsFromHere: true })).body.usual).toBe("full_line");
  expect(bridge.fullLineDeviceId()).toBe(atHome);
  expect(bridge.outboundCompanionDeviceId()).toBe(own.deviceId);
});

test("a phone that was removed is no longer offered, chosen or fallen back on", async () => {
  const atHome = crypto.randomUUID();
  const { enroll, forCalls, remove } = fixture(atHome);
  await enroll("Phone at home", { canCall: true, deviceId: atHome });
  const own = await enroll("Travel phone", { canCall: true });
  const tablet = await enroll("Tablet", { canCall: false });
  await forCalls(own.credential, { callsFromHere: true });

  await remove(atHome);
  expect((await forCalls(own.credential)).body).toMatchObject({
    canCall: true,
    phones: [{ role: "outbound_companion", isThisPhone: true }],
  });
  expect((await forCalls(own.credential, { usual: "full_line" })).status).toBe(403);
  // Nothing is left that calls could go out from, and no phone is named for it.
  expect((await forCalls(own.credential, { callsFromHere: false })).body).toMatchObject({
    usual: "auto",
    phones: [],
  });
  expect((await forCalls(tablet.credential)).body.canCall).toBe(false);

  await forCalls(own.credential, { callsFromHere: true });
  await remove(own.deviceId);
  expect((await forCalls(tablet.credential)).body).toMatchObject({
    usual: "outbound_companion",
    phones: [],
  });
});
