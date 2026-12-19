import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";
import { sanitize } from "./diagnostic-sanitize.ts";
import { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import { migratePhoneLineSettings, readPhoneLineSettings } from "./phone-line-settings.ts";
import { createControlService } from "./service.ts";

const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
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

function makeService() {
  const { dir, ledgerPath } = makeTempState();
  const store = new PhoneLinePassphraseStore(dir);
  const service = createControlService({
    port: 0,
    ledgerPath,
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
      paCalendarName: "PA Calendar",
      paCalendarId: null,
      answerRingDelay: 2,
      audioBackend: "auto",
    });

    const columns = upgraded.database
      .query<{ name: string }, []>("PRAGMA table_info(phone_line_settings)")
      .all();
    const names = columns.map((column) => column.name);
    expect(names).not.toContain("owner_passphrase");
    expect(names.some((name) => /passphrase/i.test(name))).toBe(false);
  });
});

describe("phone line settings HTTP routes", () => {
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

    expect(readFileSync(ledgerPath).includes(Buffer.from(secret, "utf8"))).toBe(false);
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
