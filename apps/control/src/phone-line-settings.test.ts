import { startSession } from "./main-conversation-fixture.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIVE_UP_MS } from "@overseer/test-support";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";
import { sanitize } from "./diagnostic-sanitize.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import { migratePhoneLineSettings, readPhoneLineSettings } from "./phone-line-settings.ts";
import { createControlService } from "./service.ts";

const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  // Newest first, so a service stops before its folder is removed.
  for (const close of closers.splice(0).toReversed()) await close();
});

function makeTempState() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-phone-line-settings-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, ledgerPath: join(dir, "ledger.sqlite") };
}

const baseUpdateFields = {
  inboundPersonaId: "marta-public",
  inboundVoice: null,
  outboundPersonaId: "marta-public",
  outboundVoice: null,
  martaSurname: "Serrano",
  kateSurname: "Vance",
  ownerPhoneNumbers: ["+34669910242"],
  ownerNumberTestBypass: false,
  paCalendarName: "PA Calendar",
  paCalendarId: null,
  answerRingDelay: 2,
};

function updateBody(overrides: Record<string, unknown> = {}) {
  return {
    expectedRevision: 1,
    inboundPersonaId: baseUpdateFields.inboundPersonaId,
    inboundVoice: baseUpdateFields.inboundVoice,
    outboundPersonaId: baseUpdateFields.outboundPersonaId,
    outboundVoice: baseUpdateFields.outboundVoice,
    martaSurname: baseUpdateFields.martaSurname,
    kateSurname: "Vance",
    ownerPhoneNumbers: baseUpdateFields.ownerPhoneNumbers,
    ownerNumberTestBypass: baseUpdateFields.ownerNumberTestBypass,
    paCalendarName: baseUpdateFields.paCalendarName,
    paCalendarId: baseUpdateFields.paCalendarId,
    answerRingDelay: baseUpdateFields.answerRingDelay,
    ...overrides,
  };
}

function makeService(recordingUnavailable = false) {
  const { dir, ledgerPath } = makeTempState();
  const store = new PhoneLinePassphraseStore(dir);
  const service = createControlService({
    port: 0,
    ledgerPath,
    recordingUnavailable,
    phoneLinePassphrase: store,
    authenticate: (request) => {
      const value = request.headers.get("authorization");
      if (value === "Bearer admin") return { kind: "admin" };
      return value === "Bearer device" ? { kind: "device", deviceId: "phone-1" } : false;
    },
  });
  closers.push(() => service.close());
  const base = `http://127.0.0.1:${service.port}/v1`;
  const adminHeaders = { Authorization: "Bearer admin", "Content-Type": "application/json" };
  const deviceHeaders = {
    Authorization: "Bearer device",
    "Content-Type": "application/json",
  };
  const get = (headers: Record<string, string> = adminHeaders) =>
    fetch(`${base}/settings/phone-line`, { headers });
  const put = (body: unknown, headers: Record<string, string> = adminHeaders) =>
    fetch(`${base}/settings/phone-line`, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });
  return { dir, ledgerPath, service, store, base, adminHeaders, deviceHeaders, get, put };
}

describe("phone line settings migration and storage", () => {
  test("migrates schema 61 to 62 with defaults and no passphrase column", () => {
    const { ledgerPath } = makeTempState();
    const first = new Ledger(ledgerPath);
    first.database.exec("DROP TABLE phone_line_settings; PRAGMA user_version = 61");
    first.close();

    const upgraded = new Ledger(ledgerPath);
    closers.push(() => upgraded.close());
    expect(upgraded.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(62);
    expect(upgraded.phoneLineSettings()).toEqual({
      revision: 1,
      inboundPersonaId: "marta-public",
      inboundVoice: null,
      outboundPersonaId: "marta-public",
      outboundVoice: null,
      martaSurname: "Serrano",
      kateSurname: "Vance",
      ownerPhoneNumbers: ["+34669910242"],
      ownerNumberTestBypass: false,
      askOwnerPassphrase: false,
      paCalendarName: "PA Calendar",
      paCalendarId: null,
      answerRingDelay: 2,
      audioBackend: "auto",
      fullLineDeviceId: null,
      outboundCompanionDeviceId: null,
      defaultOutboundDeviceRole: "auto",
      recordPhoneCalls: false,
      allowBluetoothListenIn: false,
    });

    const columns = upgraded.database
      .query<{ name: string }, []>("PRAGMA table_info(phone_line_settings)")
      .all();
    const names = columns.map((column) => column.name);
    expect(names).not.toContain("owner_passphrase");
    expect(names.some((name) => /passphrase/i.test(name))).toBe(false);
  });

  test("migrates an existing schema 63 database lacking audio_backend and multi-device columns to 64", () => {
    const { ledgerPath } = makeTempState();
    const first = new Ledger(ledgerPath);
    first.database.exec(`
      DROP TABLE phone_line_settings;
      CREATE TABLE phone_line_settings (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        inbound_persona_id TEXT NOT NULL,
        inbound_voice TEXT,
        outbound_persona_id TEXT NOT NULL,
        outbound_voice TEXT,
        marta_surname TEXT NOT NULL,
        kate_surname TEXT NOT NULL,
        owner_phone_numbers_json TEXT NOT NULL CHECK (json_valid(owner_phone_numbers_json)),
        owner_number_test_bypass INTEGER NOT NULL CHECK (owner_number_test_bypass IN (0, 1)),
        pa_calendar_name TEXT NOT NULL,
        pa_calendar_id TEXT,
        answer_ring_delay INTEGER NOT NULL CHECK (answer_ring_delay BETWEEN 0 AND 10),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO phone_line_settings VALUES (
        1, 'marta-public', NULL, 'marta-public', NULL, 'Serrano', 'Vance',
        '["+34669910242"]', 1, 'PA Calendar', NULL, 2, 7, '2026-12-19T00:00:00.000Z'
      );
      PRAGMA user_version = 63;
    `);
    first.close();

    const upgraded = new Ledger(ledgerPath);
    closers.push(() => upgraded.close());
    expect(upgraded.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(64);
    expect(upgraded.phoneLineSettings()).toMatchObject({
      revision: 7,
      ownerNumberTestBypass: true,
      audioBackend: "auto",
      fullLineDeviceId: null,
      outboundCompanionDeviceId: null,
      defaultOutboundDeviceRole: "auto",
      allowBluetoothListenIn: false,
    });
  });
});

describe("phone line settings HTTP routes", () => {
  test("private phone inbox does not accept an ordinary phone device credential", async () => {
    const { base, adminHeaders, deviceHeaders } = makeService();
    const url = `${base}/phone-inbox`;
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: deviceHeaders })).status).toBe(403);
    expect((await fetch(url, { headers: adminHeaders })).status).toBe(200);
  });
  test("requires authentication and allows admin and enrolled device on GET and PUT", async () => {
    const { base, adminHeaders, deviceHeaders, get, put } = makeService();

    expect((await fetch(`${base}/settings/phone-line`)).status).toBe(401);
    expect(
      (
        await fetch(`${base}/settings/phone-line`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(updateBody()),
        })
      ).status,
    ).toBe(401);

    expect((await get(adminHeaders)).status).toBe(200);
    expect((await get(deviceHeaders)).status).toBe(200);

    const adminSave = await put(updateBody({ expectedRevision: 1, martaSurname: "Admin" }));
    expect(adminSave.status).toBe(200);
    expect(await adminSave.json()).toMatchObject({ revision: 2, martaSurname: "Admin" });

    const deviceSave = await put(
      updateBody({ expectedRevision: 2, martaSurname: "Device" }),
      deviceHeaders,
    );
    expect(deviceSave.status).toBe(200);
    expect(await deviceSave.json()).toMatchObject({ revision: 3, martaSurname: "Device" });
  });

  test("initial GET returns defaults with hasOwnerPassphrase false", async () => {
    const { get } = makeService();
    const response = await get();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      revision: 1,
      inboundPersonaId: "marta-public",
      inboundVoice: null,
      outboundPersonaId: "marta-public",
      outboundVoice: null,
      martaSurname: "Serrano",
      kateSurname: "Vance",
      ownerPhoneNumbers: ["+34669910242"],
      ownerNumberTestBypass: false,
      paCalendarName: "PA Calendar",
      paCalendarId: null,
      answerRingDelay: 2,
      audioBackend: "auto",
      fullLineDeviceId: null,
      outboundCompanionDeviceId: null,
      defaultOutboundDeviceRole: "auto",
      recordPhoneCalls: false,
      allowBluetoothListenIn: false,
      hasOwnerPassphrase: false,
    });
  });

  test("persists audioBackend updates and migrates legacy phone_line_settings tables", async () => {
    const { get, put } = makeService();
    const updated = await put(
      updateBody({
        expectedRevision: 1,
        audioBackend: "native",
      }),
    );
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ revision: 2, audioBackend: "native" });

    const switched = await put(
      updateBody({
        expectedRevision: 2,
        audioBackend: "vocalis",
      }),
    );
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({ revision: 3, audioBackend: "vocalis" });
    expect(await (await get()).json()).toMatchObject({ revision: 3, audioBackend: "vocalis" });

    // Omitting audioBackend in a subsequent PUT must preserve stored "vocalis" (never reset to "auto").
    const preservedVocalis = await put(
      updateBody({
        expectedRevision: 3,
        martaSurname: "Preserved",
      }),
    );
    expect(preservedVocalis.status).toBe(200);
    expect(await preservedVocalis.json()).toMatchObject({
      revision: 4,
      martaSurname: "Preserved",
      audioBackend: "vocalis",
    });
    expect(await (await get()).json()).toMatchObject({ revision: 4, audioBackend: "vocalis" });

    const switchedNative = await put(
      updateBody({
        expectedRevision: 4,
        audioBackend: "native",
      }),
    );
    expect(switchedNative.status).toBe(200);
    const preservedNative = await put(
      updateBody({
        expectedRevision: 5,
        kateSurname: "Kept",
      }),
    );
    expect(preservedNative.status).toBe(200);
    expect(await preservedNative.json()).toMatchObject({
      revision: 6,
      kateSurname: "Kept",
      audioBackend: "native",
    });

    // Simulate an existing Vesper database created before audio_backend existed.
    const dir = mkdtempSync(join(tmpdir(), "overseer-phone-line-legacy-col-"));
    const legacyPath = join(dir, "ledger.sqlite");
    const raw = new Database(legacyPath);
    raw.exec(`
      CREATE TABLE phone_line_settings (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        inbound_persona_id TEXT NOT NULL,
        inbound_voice TEXT,
        outbound_persona_id TEXT NOT NULL,
        outbound_voice TEXT,
        marta_surname TEXT NOT NULL,
        kate_surname TEXT NOT NULL,
        owner_phone_numbers_json TEXT NOT NULL CHECK (json_valid(owner_phone_numbers_json)),
        owner_number_test_bypass INTEGER NOT NULL CHECK (owner_number_test_bypass IN (0, 1)),
        pa_calendar_name TEXT NOT NULL,
        pa_calendar_id TEXT,
        answer_ring_delay INTEGER NOT NULL CHECK (answer_ring_delay BETWEEN 0 AND 10),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO phone_line_settings VALUES (
        1, 'marta-public', NULL, 'marta-public', NULL, 'Serrano', 'Vance',
        '["+34669910242"]', 0, 'PA Calendar', NULL, 2, 4, '2026-12-19T00:00:00.000Z'
      );
    `);
    migratePhoneLineSettings(raw);
    expect(readPhoneLineSettings(raw)).toMatchObject({
      revision: 4,
      audioBackend: "auto",
    });
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a ledger that is up to date otherwise gets the column of the switch, which is off", () => {
    const { ledgerPath } = makeTempState();
    const before = new Ledger(ledgerPath);
    before.database.exec("ALTER TABLE phone_line_settings DROP COLUMN verify_owner_number");
    before.close();

    const opened = new Ledger(ledgerPath);
    closers.push(() => opened.close());
    expect(opened.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(opened.phoneLineSettings()).toMatchObject({ revision: 1, askOwnerPassphrase: false });
  });

  test("a service from before the switch reads and saves the settings, and leaves it as it is", async () => {
    const { ledgerPath, put } = makeService();
    expect((await put(updateBody({ askOwnerPassphrase: true }))).status).toBe(200);

    const earlier = new Database(ledgerPath);
    closers.push(() => earlier.close());
    // The statements of version 19.20.0, which name every column that they use.
    const columns =
      "inbound_persona_id, inbound_voice, outbound_persona_id, outbound_voice, marta_surname, kate_surname, owner_phone_numbers_json, owner_number_test_bypass, pa_calendar_name, pa_calendar_id, answer_ring_delay, audio_backend, full_line_device_id, outbound_companion_device_id, default_outbound_device_role, allow_bluetooth_listen_in";
    const row = earlier
      .query<Record<string, string | number | null>, []>(
        `SELECT ${columns}, revision FROM phone_line_settings WHERE singleton = 1`,
      )
      .get()!;
    const { revision, ...values } = Object.assign(row, { answer_ring_delay: 5 });
    expect(revision).toBe(2);
    const saved = earlier
      .query(
        `UPDATE phone_line_settings SET ${columns.replaceAll(/\w+/g, "$& = ?")}, revision = revision + 1, updated_at = ? WHERE singleton = 1 AND revision = ?`,
      )
      .run(...Object.values(values), new Date().toISOString(), revision!);
    expect(saved.changes).toBe(1);
    earlier
      .query(
        `INSERT OR IGNORE INTO phone_line_settings (singleton, ${columns}, revision, updated_at) VALUES (1, ${columns.replaceAll(/\w+/g, "?")}, 1, ?)`,
      )
      .run(...Object.values(values), new Date().toISOString());

    const after = new Ledger(ledgerPath);
    closers.push(() => after.close());
    expect(after.phoneLineSettings()).toMatchObject({
      revision: 3,
      answerRingDelay: 5,
      askOwnerPassphrase: true,
    });
  });

  test("the switch is the same for every device, and an app that does not know it leaves it alone", async () => {
    const { get, put, deviceHeaders } = makeService();
    // An app from before this setting refuses an answer that has it, and it is off for most.
    const off = await (await get(deviceHeaders)).json();
    expect(off).not.toHaveProperty("askOwnerPassphrase");
    expect((await put(updateBody({ askOwnerPassphrase: true }), deviceHeaders)).status).toBe(200);
    expect(await (await get()).json()).toMatchObject({ askOwnerPassphrase: true });
    expect((await put(updateBody({ expectedRevision: 2, answerRingDelay: 4 }))).status).toBe(200);
    expect(await (await get(deviceHeaders)).json()).toMatchObject({
      askOwnerPassphrase: true,
      answerRingDelay: 4,
    });
  });

  test("PUT stores settings and encrypted passphrase without leaking plaintext", async () => {
    const { ledgerPath, store, get, put } = makeService();
    const secret = "saffron velvet";

    const response = await put(
      updateBody({
        expectedRevision: 1,
        martaSurname: "Navarro",
        ownerPhoneNumbers: ["+34669910242", "+15551234567"],
        ownerNumberTestBypass: true,
        paCalendarName: "PA Work",
        answerRingDelay: 6,
        ownerPassphrase: secret,
      }),
    );
    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(raw).not.toContain("ownerPassphrase");
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain("saffron");
    const body = JSON.parse(raw) as Record<string, unknown>;
    expect(body).toMatchObject({
      revision: 2,
      martaSurname: "Navarro",
      ownerPhoneNumbers: ["+34669910242", "+15551234567"],
      ownerNumberTestBypass: true,
      paCalendarName: "PA Work",
      answerRingDelay: 6,
      hasOwnerPassphrase: true,
    });

    // What was saved last is only in the log.
    for (const path of [ledgerPath, `${ledgerPath}-wal`])
      expect(readFileSync(path).includes(Buffer.from(secret, "utf8"))).toBe(false);
    const encrypted = readFileSync(store.encryptedPath);
    expect(encrypted.includes(Buffer.from(secret, "utf8"))).toBe(false);
    expect(encrypted.includes(Buffer.from("saffron", "utf8"))).toBe(false);
    expect(await store.hasPassphrase()).toBe(true);
    expect(await store.verifySpokenUtterance(secret)).toBe(true);

    const fetched = await (await get()).json();
    expect(fetched).toEqual(body);
  });

  test("omitting ownerPassphrase keeps it, and null clears it", async () => {
    const { store, get, put } = makeService();
    const secret = "saffron velvet";

    const configured = await put(
      updateBody({ expectedRevision: 1, martaSurname: "Navarro", ownerPassphrase: secret }),
    );
    expect(configured.status).toBe(200);
    expect((await configured.json()).hasOwnerPassphrase).toBe(true);

    const kept = await put(
      updateBody({ expectedRevision: 2, martaSurname: "Mercer", paCalendarName: "Kitchen" }),
    );
    expect(kept.status).toBe(200);
    const keptBody = await kept.json();
    expect(keptBody).toMatchObject({
      revision: 3,
      martaSurname: "Mercer",
      paCalendarName: "Kitchen",
      hasOwnerPassphrase: true,
    });
    expect(await store.hasPassphrase()).toBe(true);
    expect(await store.verifySpokenUtterance(secret)).toBe(true);

    const cleared = await put(updateBody({ expectedRevision: 3, ownerPassphrase: null }));
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).hasOwnerPassphrase).toBe(false);
    expect(await store.hasPassphrase()).toBe(false);
    expect(await store.verifySpokenUtterance(secret)).toBe(false);
    expect((await (await get()).json()).hasOwnerPassphrase).toBe(false);
  });

  test("stale expectedRevision returns 409 with sanitized current and preserves the passphrase", async () => {
    const { store, get, put } = makeService();
    const oldSecret = "old secret phrase";
    const replacement = "replacement secret";

    const configured = await put(
      updateBody({ expectedRevision: 1, martaSurname: "Navarro", ownerPassphrase: oldSecret }),
    );
    expect(configured.status).toBe(200);

    const stale = await put(
      updateBody({
        expectedRevision: 1,
        martaSurname: "Other",
        ownerPassphrase: replacement,
      }),
    );
    expect(stale.status).toBe(409);
    const staleRaw = await stale.text();
    expect(staleRaw).not.toContain("ownerPassphrase");
    expect(staleRaw).not.toContain(replacement);
    expect(staleRaw).not.toContain(oldSecret);
    const staleBody = JSON.parse(staleRaw) as {
      error: { code: string; message: string };
      current: Record<string, unknown>;
    };
    expect(staleBody.error.code).toBe("revision_conflict");
    expect(staleBody.current).toMatchObject({
      revision: 2,
      martaSurname: "Navarro",
      hasOwnerPassphrase: true,
    });
    expect(await store.hasPassphrase()).toBe(true);
    expect(await store.verifySpokenUtterance(oldSecret)).toBe(true);
    expect(await store.verifySpokenUtterance(replacement)).toBe(false);

    const staleClear = await put(
      updateBody({ expectedRevision: 1, martaSurname: "Third", ownerPassphrase: null }),
    );
    expect(staleClear.status).toBe(409);
    expect((await staleClear.json()).error.code).toBe("revision_conflict");
    expect(await store.hasPassphrase()).toBe(true);
    expect(await store.verifySpokenUtterance(oldSecret)).toBe(true);

    expect(await (await get()).json()).toMatchObject({
      revision: 2,
      martaSurname: "Navarro",
      hasOwnerPassphrase: true,
    });
  });

  test("invalid persona, voice, phone number, and passphrase return 400 without mutating state", async () => {
    const { store, get, put } = makeService();
    const oldSecret = "old secret phrase";
    const configured = await put(updateBody({ expectedRevision: 1, ownerPassphrase: oldSecret }));
    expect(configured.status).toBe(200);

    const invalidUpdates: Array<{ name: string; overrides: Record<string, unknown> }> = [
      { name: "unknown persona", overrides: { inboundPersonaId: "unknown-persona" } },
      { name: "malformed persona", overrides: { outboundPersonaId: "Bad ID" } },
      { name: "disallowed inbound voice", overrides: { inboundVoice: "marin" } },
      { name: "disallowed outbound voice", overrides: { outboundVoice: "marin" } },
      {
        name: "invalid E.164 number",
        overrides: { ownerPhoneNumbers: ["34669910242"] },
      },
      {
        name: "too-short passphrase",
        overrides: { ownerPassphrase: "abc" },
      },
      {
        name: "punctuation-only passphrase",
        overrides: { ownerPassphrase: "!!!!" },
      },
      {
        name: "NUL passphrase",
        overrides: { ownerPassphrase: "good\0pass" },
      },
    ];

    for (const { name, overrides } of invalidUpdates) {
      const response = await put(
        updateBody({
          expectedRevision: 2,
          martaSurname: "Should Not Save",
          ownerPassphrase: "should not save",
          ...overrides,
        }),
      );
      expect(response.status, name).toBe(400);
      const body = (await response.json()) as { error?: { code?: string } };
      expect(body.error?.code, name).toBe("invalid_request");
    }

    expect(await (await get()).json()).toMatchObject({
      revision: 2,
      martaSurname: "Serrano",
      ownerPhoneNumbers: ["+34669910242"],
      answerRingDelay: 2,
      hasOwnerPassphrase: true,
    });
    expect(await store.verifySpokenUtterance(oldSecret)).toBe(true);
    expect(await store.verifySpokenUtterance("should not save")).toBe(false);
  });

  test("rolls back SQLite with a strictly monotonic revision and returns 503 without leaking paths when passphrase persistence fails", async () => {
    const { store, get, put } = makeService();
    const originalSet = store.setPassphrase.bind(store);
    store.setPassphrase = async () => {
      throw new Error(
        "EACCES: permission denied, open '/secret/daemon/path/phone-line-passphrase.enc'",
      );
    };
    const failed = await put(
      updateBody({
        expectedRevision: 1,
        martaSurname: "ShouldRollback",
        ownerPassphrase: "saffron velvet",
      }),
    );
    store.setPassphrase = originalSet;

    expect(failed.status).toBe(503);
    const bodyText = await failed.text();
    expect(bodyText).not.toContain("/secret/daemon/path");
    expect(JSON.parse(bodyText)).toMatchObject({
      error: { code: "unavailable" },
    });
    // Compensating rollback restores previous fields while keeping revision strictly monotonic
    // (1 -> 2 -> 3), so neither revision 1 nor transient revision 2 can ever be reused.
    expect(await (await get()).json()).toMatchObject({
      revision: 3,
      martaSurname: "Serrano",
      hasOwnerPassphrase: false,
    });

    for (const staleRevision of [1, 2]) {
      const conflict = await put(
        updateBody({
          expectedRevision: staleRevision,
          martaSurname: "StaleRetry",
        }),
      );
      expect(conflict.status, `stale revision ${staleRevision}`).toBe(409);
      expect(await conflict.json()).toMatchObject({
        error: { code: "revision_conflict" },
        current: { revision: 3, martaSurname: "Serrano", hasOwnerPassphrase: false },
      });
    }

    const retry = await put(
      updateBody({
        expectedRevision: 3,
        martaSurname: "Recovered",
        ownerPassphrase: "saffron velvet",
      }),
    );
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({
      revision: 4,
      martaSurname: "Recovered",
      hasOwnerPassphrase: true,
    });
    expect(await store.verifySpokenUtterance("saffron velvet")).toBe(true);
  });
});

describe("diagnostic sanitization", () => {
  test("redacts ownerPassphrase values", () => {
    expect(sanitize({ ownerPassphrase: "saffron velvet" })).toEqual({
      ownerPassphrase: "[redacted]",
    });
  });
});

function readNextSseEvent(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder();
  let buffer = "";
  return async (): Promise<{ event: string; data: Record<string, unknown> } | null> => {
    for (;;) {
      const sep = buffer.indexOf("\n\n");
      if (sep !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let event = "";
        let data: Record<string, unknown> = {};
        for (const line of frame.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice("event: ".length);
          else if (line.startsWith("data: ")) data = JSON.parse(line.slice("data: ".length));
        }
        return { event, data };
      }
      const chunk = await reader.read();
      if (chunk.done) return null;
      if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
}

async function openControlWsAndSendStart(
  port: number | undefined,
  token: string,
  startMessage: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!port) throw new Error("Control service port unavailable");
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/control`, {
      headers: { Authorization: `Bearer ${token}` },
    } as unknown as string[]);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("Timed out waiting for control WS response"));
    }, GIVE_UP_MS);
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify(startMessage));
    });
    ws.addEventListener("message", (event) => {
      clearTimeout(timer);
      const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      ws.close();
      resolve(parsed);
    });
    ws.addEventListener("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function makePinnedPhoneLineAuthService(authorizedDeviceId?: string) {
  const { dir, ledgerPath } = makeTempState();
  const store = new PhoneLinePassphraseStore(dir);
  const bridge = new PhoneLineControlBridge({
    keepaliveIntervalMs: 0,
    ...(authorizedDeviceId ? { authorizedDeviceId } : {}),
  });
  let createdCalls = 0;
  const service = createControlService({
    port: 0,
    ledgerPath,
    phoneLinePassphrase: store,
    phoneLineControl: bridge,
    authenticate: (request) => {
      const auth = request.headers.get("authorization");
      if (auth === "Bearer admin") return { kind: "admin" };
      if (auth === "Bearer redmi") return { kind: "device", deviceId: "redmi-1" };
      if (auth === "Bearer other") return { kind: "device", deviceId: "pixel-2" };
      return false;
    },
    prepareSession: async () => ({
      commit: async () => undefined,
      rollback: () => undefined,
    }),
    createOpenAiCall: async () => {
      createdCalls += 1;
      return { answerSdp: "v=0\r\n" };
    },
  });
  closers.push(() => {
    bridge.close();
    return service.close();
  });
  return { service, getCreatedCalls: () => createdCalls };
}

describe("phone-line fail-closed device authorization and live settings SSE", () => {
  test("fails closed on /v1/control and POST /v1/openai/calls for devices unless authorizedDeviceId is explicitly pinned", async () => {
    // 1. Unpinned daemon (OVERSEER_PHONE_LINE_DEVICE_ID unset): enrolled device MUST be rejected.
    const unpinned = makePinnedPhoneLineAuthService(undefined);
    const unpinnedWsSessionChannel = await openControlWsAndSendStart(
      unpinned.service.port,
      "redmi",
      {
        type: "start",
        sessionId: "sess-unpinned-1",
        provider: "openai",
        owner: "android",
        sessionChannel: "phone_call",
      },
    );
    expect(unpinnedWsSessionChannel.type).toBe("error");

    const unpinnedWsCallerField = await openControlWsAndSendStart(unpinned.service.port, "redmi", {
      type: "start",
      sessionId: "sess-unpinned-2",
      provider: "openai",
      owner: "android",
      callerNumber: "+34669910242",
    });
    expect(unpinnedWsCallerField.type).toBe("error");

    // Start a normal (non-phone-call) session so ledger authorizes the sessionId, then try phone-call fields on POST /v1/openai/calls.
    const standardWs = await openControlWsAndSendStart(unpinned.service.port, "redmi", {
      type: "start",
      sessionId: "sess-std-unpinned",
      provider: "openai",
      owner: "android",
    });
    expect(standardWs.type).toBe("session");

    for (const extra of [
      { sessionChannel: "phone_call" },
      { callerNumber: "+34669910242" },
      { callDirection: "inbound" },
      { outboundBrief: "Ask about hours" },
    ]) {
      const res = await fetch(`http://127.0.0.1:${unpinned.service.port}/v1/openai/calls`, {
        method: "POST",
        headers: { Authorization: "Bearer redmi", "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-std-unpinned",
          connectionEpoch: 1,
          sdp: "v=0\r\n",
          ...extra,
        }),
      });
      expect(res.status, JSON.stringify(extra)).toBe(403);
    }
    expect(unpinned.getCreatedCalls()).toBe(0);

    // 2. Pinned daemon (OVERSEER_PHONE_LINE_DEVICE_ID=redmi-1): other device rejected, pinned device accepted.
    const pinned = makePinnedPhoneLineAuthService("redmi-1");
    const wrongDeviceWs = await openControlWsAndSendStart(pinned.service.port, "other", {
      type: "start",
      sessionId: "sess-wrong-dev",
      provider: "openai",
      owner: "android",
      sessionChannel: "phone_call",
    });
    expect(wrongDeviceWs.type).toBe("error");

    const pinnedDeviceWs = await openControlWsAndSendStart(pinned.service.port, "redmi", {
      type: "start",
      sessionId: "sess-pinned-ok",
      provider: "openai",
      owner: "android",
      sessionChannel: "phone_call",
      callerNumber: "+34669910242",
      callDirection: "inbound",
    });
    expect(pinnedDeviceWs.type).toBe("session");

    const otherStandardWs = await openControlWsAndSendStart(pinned.service.port, "other", {
      type: "start",
      sessionId: "sess-other-std",
      provider: "openai",
      owner: "android",
    });
    expect(otherStandardWs.type).toBe("session");

    const wrongDeviceCall = await fetch(`http://127.0.0.1:${pinned.service.port}/v1/openai/calls`, {
      method: "POST",
      headers: { Authorization: "Bearer other", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "sess-other-std",
        connectionEpoch: 1,
        sdp: "v=0\r\n",
        sessionChannel: "phone_call",
      }),
    });
    expect(wrongDeviceCall.status).toBe(403);

    const pinnedDeviceCall = await fetch(
      `http://127.0.0.1:${pinned.service.port}/v1/openai/calls`,
      {
        method: "POST",
        headers: { Authorization: "Bearer redmi", "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-pinned-ok",
          connectionEpoch: 1,
          sdp: "v=0\r\n",
          sessionChannel: "phone_call",
          callerNumber: "+34669910242",
          callDirection: "inbound",
        }),
      },
    );
    expect(pinnedDeviceCall.status).toBe(200);
    expect(pinned.getCreatedCalls()).toBe(1);
  });

  test("pushes settings_updated SSE event on connect and on PUT /v1/settings/phone-line", async () => {
    const { dir, ledgerPath } = makeTempState();
    const store = new PhoneLinePassphraseStore(dir);
    const bridge = new PhoneLineControlBridge({
      keepaliveIntervalMs: 0,
      authorizedDeviceId: "redmi-1",
    });
    const service = createControlService({
      port: 0,
      ledgerPath,
      phoneLinePassphrase: store,
      phoneLineControl: bridge,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin") return { kind: "admin" };
        if (auth === "Bearer redmi") return { kind: "device", deviceId: "redmi-1" };
        return false;
      },
    });
    closers.push(() => {
      bridge.close();
      return service.close();
    });

    const abort = new AbortController();
    const streamRes = await fetch(
      `http://127.0.0.1:${service.port}/v1/phone-line/commands/stream`,
      {
        headers: { Authorization: "Bearer redmi" },
        signal: abort.signal,
      },
    );
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const nextEvent = readNextSseEvent(reader);

    const first = await nextEvent();
    expect(first?.event).toBe("connected");

    const initialSettings = await nextEvent();
    expect(initialSettings?.event).toBe("settings_updated");
    expect(initialSettings?.data).toMatchObject({
      revision: 1,
      answerRingDelay: 2,
      audioBackend: "auto",
    });

    const putRes = await fetch(`http://127.0.0.1:${service.port}/v1/settings/phone-line`, {
      method: "PUT",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify(
        updateBody({
          expectedRevision: 1,
          answerRingDelay: 4,
          audioBackend: "native",
        }),
      ),
    });
    expect(putRes.status).toBe(200);

    const pushed = await nextEvent();
    expect(pushed?.event).toBe("settings_updated");
    expect(pushed?.data).toMatchObject({
      revision: 2,
      answerRingDelay: 4,
      audioBackend: "native",
    });

    abort.abort();
    await reader.cancel().catch(() => undefined);
  });

  test("persists multi-device & Bluetooth listen-in settings and preserves omitted fields on legacy PUT", async () => {
    const { get, put } = makeService();
    const firstPut = await put(
      updateBody({
        expectedRevision: 1,
        fullLineDeviceId: "redmi-full",
        outboundCompanionDeviceId: "s26-companion",
        defaultOutboundDeviceRole: "outbound_companion",
        allowBluetoothListenIn: true,
      }),
    );
    expect(firstPut.status).toBe(200);
    expect(await firstPut.json()).toMatchObject({
      revision: 2,
      fullLineDeviceId: "redmi-full",
      outboundCompanionDeviceId: "s26-companion",
      defaultOutboundDeviceRole: "outbound_companion",
      allowBluetoothListenIn: true,
    });

    // Legacy client PUT omitting the 4 new optional fields MUST preserve stored values.
    const legacyPut = await put(
      updateBody({
        expectedRevision: 2,
        answerRingDelay: 3,
      }),
    );
    expect(legacyPut.status).toBe(200);
    expect(await legacyPut.json()).toMatchObject({
      revision: 3,
      answerRingDelay: 3,
      fullLineDeviceId: "redmi-full",
      outboundCompanionDeviceId: "s26-companion",
      defaultOutboundDeviceRole: "outbound_companion",
      allowBluetoothListenIn: true,
    });
    expect(await (await get()).json()).toMatchObject({
      revision: 3,
      fullLineDeviceId: "redmi-full",
      outboundCompanionDeviceId: "s26-companion",
      defaultOutboundDeviceRole: "outbound_companion",
      allowBluetoothListenIn: true,
    });
  });

  test("enforces outbound-only role boundary for outbound_companion devices on /v1/control and /v1/openai/calls", async () => {
    const { dir, ledgerPath } = makeTempState();
    const store = new PhoneLinePassphraseStore(dir);
    const bridge = new PhoneLineControlBridge({
      keepaliveIntervalMs: 0,
      outboundCompanionDeviceId: "s26-companion",
    });
    const createdCalls: Array<Record<string, unknown>> = [];
    const service = createControlService({
      port: 0,
      ledgerPath,
      phoneLinePassphrase: store,
      phoneLineControl: bridge,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer companion") return { kind: "device", deviceId: "s26-companion" };
        if (auth === "Bearer other") return { kind: "device", deviceId: "other-phone" };
        return false;
      },
      prepareSession: async () => ({
        commit: () => undefined,
        rollback: () => undefined,
      }),
      createOpenAiCall: async (input) => {
        createdCalls.push(input as unknown as Record<string, unknown>);
        return { answerSdp: "v=0\r\n" };
      },
    });
    closers.push(() => {
      bridge.close();
      return service.close();
    });

    const openWs = (token: string, startFrame: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
          headers: { Authorization: `Bearer ${token}` },
        } as never);
        ws.addEventListener("open", () => ws.send(JSON.stringify(startFrame)), { once: true });
        ws.addEventListener(
          "message",
          ({ data }) => {
            ws.close();
            resolve(JSON.parse(String(data)) as Record<string, unknown>);
          },
          { once: true },
        );
        ws.addEventListener("error", (err) => reject(err), { once: true });
      });

    // Inbound phone_call on outbound_companion -> REJECTED on /v1/control!
    const inboundWs = await openWs("companion", {
      type: "start",
      sessionId: "sess-comp-inbound",
      provider: "openai",
      owner: "android",
      sessionChannel: "phone_call",
      callDirection: "inbound",
      callerNumber: "+34669910242",
    });
    expect(inboundWs.type).toBe("error");

    // Outbound phone_call on outbound_companion -> ALLOWED on /v1/control!
    const outboundWs = await openWs("companion", {
      type: "start",
      sessionId: "sess-comp-outbound",
      provider: "openai",
      owner: "android",
      sessionChannel: "phone_call",
      callDirection: "outbound",
      callerNumber: "+34912345678",
    });
    expect(outboundWs.type).toBe("session");

    // Inbound POST /v1/openai/calls on outbound_companion -> 403!
    const inboundCall = await fetch(`http://127.0.0.1:${service.port}/v1/openai/calls`, {
      method: "POST",
      headers: { Authorization: "Bearer companion", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "sess-comp-outbound",
        connectionEpoch: 1,
        sdp: "v=0\r\n",
        sessionChannel: "phone_call",
        callDirection: "inbound",
      }),
    });
    expect(inboundCall.status).toBe(403);

    // Outbound POST /v1/openai/calls on outbound_companion -> 200 with recordCalls: false enforced!
    const outboundCall = await fetch(`http://127.0.0.1:${service.port}/v1/openai/calls`, {
      method: "POST",
      headers: { Authorization: "Bearer companion", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "sess-comp-outbound",
        connectionEpoch: 1,
        sdp: "v=0\r\n",
        sessionChannel: "phone_call",
        callDirection: "outbound",
        callerNumber: "+34912345678",
        recordCalls: true,
      }),
    });
    expect(outboundCall.status).toBe(200);
    expect(createdCalls).toHaveLength(1);
    expect(createdCalls[0]?.recordCalls).toBe(false);
  });

  test("rejects device principals modifying device pinning on PUT /v1/settings/phone-line while allowing non-pinning updates", async () => {
    const { dir, ledgerPath } = makeTempState();
    const store = new PhoneLinePassphraseStore(dir);
    const bridge = new PhoneLineControlBridge({
      keepaliveIntervalMs: 0,
      authorizedDeviceId: "redmi-full",
    });
    const service = createControlService({
      port: 0,
      ledgerPath,
      phoneLinePassphrase: store,
      phoneLineControl: bridge,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin") return { kind: "admin" };
        if (auth === "Bearer redmi") return { kind: "device", deviceId: "redmi-full" };
        if (auth === "Bearer s26") return { kind: "device", deviceId: "s26-companion" };
        if (auth === "Bearer rogue") return { kind: "device", deviceId: "rogue-phone" };
        return false;
      },
    });
    closers.push(() => {
      bridge.close();
      return service.close();
    });

    const putAs = (token: string, body: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${service.port}/v1/settings/phone-line`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    // Admin sets initial device pinning.
    const adminPin = await putAs(
      "admin",
      updateBody({
        expectedRevision: 1,
        fullLineDeviceId: "redmi-full",
        outboundCompanionDeviceId: "s26-companion",
        defaultOutboundDeviceRole: "outbound_companion",
      }),
    );
    expect(adminPin.status).toBe(200);

    // Device attempting to change fullLineDeviceId -> 403 forbidden.
    const hijackFullLine = await putAs(
      "rogue",
      updateBody({
        expectedRevision: 2,
        fullLineDeviceId: "rogue-phone",
      }),
    );
    expect(hijackFullLine.status).toBe(403);
    expect(await hijackFullLine.json()).toMatchObject({ error: { code: "forbidden" } });

    // Device attempting to change outboundCompanionDeviceId -> 403 forbidden.
    const hijackCompanion = await putAs(
      "rogue",
      updateBody({
        expectedRevision: 2,
        outboundCompanionDeviceId: "rogue-phone",
      }),
    );
    expect(hijackCompanion.status).toBe(403);
    expect(await hijackCompanion.json()).toMatchObject({ error: { code: "forbidden" } });

    // Device attempting to change defaultOutboundDeviceRole -> 403 forbidden.
    const hijackDefaultRole = await putAs(
      "redmi",
      updateBody({
        expectedRevision: 2,
        defaultOutboundDeviceRole: "full_line",
      }),
    );
    expect(hijackDefaultRole.status).toBe(403);
    expect(await hijackDefaultRole.json()).toMatchObject({ error: { code: "forbidden" } });

    // Unassigned enrolled device attempting to change allowBluetoothListenIn -> 403 forbidden.
    const hijackBluetooth = await putAs(
      "rogue",
      updateBody({
        expectedRevision: 2,
        allowBluetoothListenIn: true,
      }),
    );
    expect(hijackBluetooth.status).toBe(403);
    expect(await hijackBluetooth.json()).toMatchObject({ error: { code: "forbidden" } });

    // Unassigned enrolled device echoing unchanged allowBluetoothListenIn succeeds on non-restricted fields.
    const unchangedBluetooth = await putAs(
      "rogue",
      updateBody({
        expectedRevision: 2,
        answerRingDelay: 3,
        allowBluetoothListenIn: false,
      }),
    );
    expect(unchangedBluetooth.status).toBe(200);
    expect(await unchangedBluetooth.json()).toMatchObject({
      revision: 3,
      answerRingDelay: 3,
      allowBluetoothListenIn: false,
    });

    // Assigned full_line device omitting pinning fields can update answerRingDelay and allowBluetoothListenIn.
    const omittedPinning = await putAs(
      "redmi",
      updateBody({
        expectedRevision: 3,
        answerRingDelay: 4,
        allowBluetoothListenIn: true,
      }),
    );
    expect(omittedPinning.status).toBe(200);
    expect(await omittedPinning.json()).toMatchObject({
      revision: 4,
      answerRingDelay: 4,
      allowBluetoothListenIn: true,
      fullLineDeviceId: "redmi-full",
      outboundCompanionDeviceId: "s26-companion",
      defaultOutboundDeviceRole: "outbound_companion",
    });

    // Assigned outbound_companion device can also toggle allowBluetoothListenIn.
    const companionToggle = await putAs(
      "s26",
      updateBody({
        expectedRevision: 4,
        allowBluetoothListenIn: false,
      }),
    );
    expect(companionToggle.status).toBe(200);
    expect(await companionToggle.json()).toMatchObject({
      revision: 5,
      allowBluetoothListenIn: false,
    });

    // Assigned device echoing identical pinning fields can also update other settings.
    const identicalPinning = await putAs(
      "redmi",
      updateBody({
        expectedRevision: 5,
        answerRingDelay: 5,
        fullLineDeviceId: "redmi-full",
        outboundCompanionDeviceId: "s26-companion",
        defaultOutboundDeviceRole: "outbound_companion",
      }),
    );
    expect(identicalPinning.status).toBe(200);
    expect(await identicalPinning.json()).toMatchObject({
      revision: 6,
      answerRingDelay: 5,
      fullLineDeviceId: "redmi-full",
      outboundCompanionDeviceId: "s26-companion",
      defaultOutboundDeviceRole: "outbound_companion",
    });
  });
});

test("upgrades an already-current ledger and keeps recording off until explicitly enabled", () => {
  const { ledgerPath } = makeTempState();
  const old = new Ledger(ledgerPath);
  old.database.exec("ALTER TABLE phone_line_settings DROP COLUMN record_phone_calls");
  expect(old.database.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  old.close();
  const ledger = new Ledger(ledgerPath);
  const settings = ledger.phoneLineSettings();
  expect(settings.recordPhoneCalls).toBe(false);
  ledger.setPhoneLineSettings(settings.revision, { ...settings, recordPhoneCalls: true });
  ledger.close();
  const reopened = new Ledger(ledgerPath);
  expect(reopened.phoneLineSettings().recordPhoneCalls).toBe(true);
  reopened.close();
});

test("Zero Data Retention reports recording as unavailable", async () => {
  const { get } = makeService(true);
  expect(await (await get()).json()).toMatchObject({
    recordingUnavailable: true,
    recordPhoneCalls: false,
  });
});

test.each([true, false])(
  "restart retains the first recording choice (%s) for this phone session",
  (enabled) => {
    const { ledgerPath } = makeTempState();
    const first = new Ledger(ledgerPath);
    startSession(first, "current", { phoneCall: true });
    const settings = first.phoneLineSettings();
    const changed = first.setPhoneLineSettings(settings.revision, {
      ...settings,
      recordPhoneCalls: enabled,
    });
    expect(first.phoneRecordingChoice("current", false)).toBe(enabled);
    first.setPhoneLineSettings(changed.revision, { ...changed, recordPhoneCalls: !enabled });
    first.close();
    const reopened = new Ledger(ledgerPath);
    try {
      expect(reopened.phoneRecordingChoice("current", false)).toBe(enabled);
      expect(reopened.phoneRecordingChoice("current", true)).toBe(false);
      startSession(reopened, "next", { phoneCall: true });
      expect(reopened.phoneRecordingChoice("next", false)).toBe(!enabled);
    } finally {
      reopened.close();
    }
  },
);
