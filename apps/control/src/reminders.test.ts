import { afterEach, describe, expect, test } from "bun:test";
import { androidEnrollmentQrSchema } from "@overseer/protocol";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { ReminderClock, type ReminderItem } from "./reminders.ts";
import { createControlService } from "./service.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function ledgerPath() {
  const directory = await mkdtemp(join(tmpdir(), "overseer-reminders-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "ledger.sqlite");
}

const HOUR = 60 * 60_000;
const DESKTOP = "desktop-token";
const PHONE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function call(base: string, token: string, route: string, init: RequestInit = {}) {
  return fetch(`${base}${route}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
}
const T0 = Date.parse("2026-12-11T09:00:00.000Z");

describe("one-shot reminders", () => {
  test("a reminder due while the daemon was stopped is delivered once on restart as overdue", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const { reminder } = ledger.reminders.create(
      { title: "Call the vet", dueAt: new Date(T0 + HOUR).toISOString(), timezone: "Europe/Oslo" },
      T0,
    );
    ledger.close();

    ledger = new Ledger(path);
    const fired: ReminderItem[] = [];
    const clock = new ReminderClock(ledger.reminders, {
      now: () => T0 + 3 * HOUR,
      onFired: (items) => fired.push(...items),
    });
    clock.start();
    clock.stop();
    expect(fired).toEqual([
      {
        id: expect.any(String),
        reminderId: reminder.id,
        title: "Call the vet",
        dueAt: "2026-12-11T10:00:00.000Z",
        timezone: "Europe/Oslo",
        firedAt: "2026-12-11T12:00:00.000Z",
        overdue: true,
      },
    ]);
    expect(clock.list()).toEqual({ reminders: [], items: fired });
    ledger.close();

    // A later restart finds the same item and does not fire the occurrence again.
    ledger = new Ledger(path);
    const again = new ReminderClock(ledger.reminders, { now: () => T0 + 4 * HOUR });
    again.start();
    again.stop();
    expect(again.list().items).toEqual(fired);
    expect(again.acknowledge(fired[0]!.id)).toBe(true);
    expect(again.list().items).toEqual([]);
    ledger.close();
  });

  test("two daemons on one database claim an occurrence once", async () => {
    const path = await ledgerPath();
    const first = new Ledger(path);
    const second = new Ledger(path);
    cleanups.push(() => {
      first.close();
      second.close();
    });
    first.reminders.create({ title: "Stretch", dueAt: new Date(T0 + 3000).toISOString() }, T0);
    const fired = first.reminders.fireDue(T0 + 3000, T0);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.overdue).toBe(false);
    expect(second.reminders.fireDue(T0 + 4000, T0)).toEqual([]);
    expect(second.reminders.unacknowledged()).toEqual(fired);
    expect(() =>
      second.database
        .query(
          `INSERT INTO routine_runs (run_id, routine_id, occurrence_key, due_at, state, claimed_at)
           SELECT 'duplicate', routine_id, occurrence_key, due_at, 'claimed', 0 FROM routine_runs`,
        )
        .run(),
    ).toThrow("UNIQUE");
  });

  test("creation rejects past times and deduplicates retries", () => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    expect(() =>
      ledger.reminders.create({ title: "Late", dueAt: new Date(T0).toISOString() }, T0),
    ).toThrow("dueAt must be in the future");
    expect(() =>
      ledger.reminders.create(
        { title: "Zone", dueAt: new Date(T0 + 1).toISOString(), timezone: "Mars/Olympus" },
        T0,
      ),
    ).toThrow("IANA");
    expect(() =>
      ledger.reminders.create(
        { title: "Floating", dueAt: "2026-12-12T09:00:00", timezone: "America/New_York" },
        T0,
      ),
    ).toThrow("UTC offset");
    // Due one second before the daemon started: it was stopped at the due time.
    ledger.reminders.create({ title: "Missed", dueAt: new Date(T0 + 1).toISOString() }, T0);
    expect(ledger.reminders.fireDue(T0 + 1000, T0 + 2)[0]).toMatchObject({ overdue: true });
    const input = {
      title: "Water plants",
      dueAt: new Date(T0 + HOUR).toISOString(),
      clientRequestId: "voice-1",
    };
    const created = ledger.reminders.create(input, T0);
    const retried = ledger.reminders.create(input, T0 + 2 * HOUR);
    expect(created.created).toBe(true);
    expect(retried).toEqual({ reminder: created.reminder, created: false });
    expect(ledger.reminders.scheduled()).toHaveLength(1);
  });

  test("an old schema upgrades to the reminder tables", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    ledger.database.exec(`
      DROP TABLE reminder_items; DROP TABLE routine_runs; DROP TABLE routines;
      PRAGMA user_version = 33;
    `);
    ledger.close();
    ledger = new Ledger(path);
    cleanups.push(() => ledger.close());
    expect(
      ledger.database.query<{ user_version: number }, []>("PRAGMA user_version").get(),
    ).toEqual({ user_version: 35 });
    ledger.reminders.create({ title: "Upgraded", dueAt: new Date(T0 + 1).toISOString() }, T0);
    expect(ledger.reminders.fireDue(T0 + 1, T0)).toHaveLength(1);
  });

  test("the running clock fires a reminder at its due time", async () => {
    const ledger = new Ledger(":memory:");
    const fired = Promise.withResolvers<ReminderItem[]>();
    const clock = new ReminderClock(ledger.reminders, { onFired: fired.resolve });
    cleanups.push(() => {
      clock.stop();
      ledger.close();
    });
    clock.start();
    clock.create({ title: "Tea", dueAt: new Date(Date.now() + 100).toISOString() });
    const [item] = await fired.promise;
    expect(item).toMatchObject({ title: "Tea", overdue: false });
    expect(clock.list()).toEqual({ reminders: [], items: [item!] });
  });

  test("the daemon API shares one item across clients and a restart, and ack clears it", async () => {
    const path = await ledgerPath();
    let ledger = new Ledger(path);
    const qr = androidEnrollmentQrSchema.parse(
      JSON.parse(
        ledger.createAndroidEnrollmentTicket({
          origin: "https://overseer.example.ts/",
          displayName: "Test phone",
        }).payload,
      ),
    );
    ledger.enrollAndroidDevice({
      ticket: qr.ticket,
      deviceId: "8aacdf44-29aa-4a1f-bd7d-45f5d62c9c4e",
      displayName: qr.displayName,
      credential: PHONE,
    });
    const start = () => {
      const current = ledger;
      const service = createControlService({
        ledger: current,
        authenticate: (request) => {
          const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
          if (token === DESKTOP) return { kind: "admin" };
          const device = current.authenticateAndroidDevice(token);
          return device ? { kind: "device", deviceId: device.deviceId } : false;
        },
      });
      return { service, base: `http://127.0.0.1:${service.server.port}` };
    };

    let { service, base } = start();
    expect((await fetch(`${base}/v1/reminders`)).status).toBe(401);
    const past = await call(base, DESKTOP, "/v1/reminders", {
      method: "POST",
      body: JSON.stringify({ title: "Past", dueAt: "2020-01-01T00:00:00Z" }),
    });
    expect(past.status).toBe(400);
    const dueAt = new Date(Date.now() + 2_000).toISOString();
    const body = JSON.stringify({
      title: "Take the bread out",
      dueAt,
      timezone: "America/New_York",
      clientRequestId: "retry-1",
    });
    const created = await call(base, PHONE, "/v1/reminders", { method: "POST", body });
    expect(created.status).toBe(201);
    const { reminder } = (await created.json()) as { reminder: { id: string; dueAt: string } };
    expect(reminder.dueAt).toBe(dueAt);
    const retried = await call(base, PHONE, "/v1/reminders", { method: "POST", body });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ reminder });
    const listed = (await (await call(base, DESKTOP, "/v1/reminders")).json()) as {
      reminders: Array<{ id: string }>;
    };
    expect(listed.reminders.map(({ id }) => id)).toEqual([reminder.id]);
    const unwanted = (await (
      await call(base, DESKTOP, "/v1/reminders", {
        method: "POST",
        body: JSON.stringify({
          title: "Never mind",
          dueAt: new Date(Date.now() + HOUR).toISOString(),
        }),
      })
    ).json()) as { reminder: { id: string } };
    const cancel = await call(base, PHONE, `/v1/reminders/${unwanted.reminder.id}`, {
      method: "DELETE",
    });
    expect(cancel.status).toBe(204);
    await service.close();
    ledger.close();

    // Stopped across the due time.
    await Bun.sleep(Date.parse(dueAt) - Date.now() + 200);
    ledger = new Ledger(path);
    ({ service, base } = start());
    cleanups.push(async () => {
      await service.close();
      ledger.close();
    });
    const desktop = (await (await call(base, DESKTOP, "/v1/reminders")).json()) as {
      reminders: unknown[];
      items: Array<{ id: string; reminderId: string; dueAt: string }>;
    };
    const phone = await (await call(base, PHONE, "/v1/reminders")).json();
    expect(desktop.reminders).toEqual([]);
    expect(desktop.items).toHaveLength(1);
    expect(desktop.items[0]).toMatchObject({ reminderId: reminder.id, dueAt, overdue: true });
    expect(phone).toEqual(desktop);

    const ack = `/v1/reminder-items/${desktop.items[0]!.id}/ack`;
    expect((await call(base, PHONE, ack, { method: "POST" })).status).toBe(204);
    const cleared = { reminders: [], items: [] };
    expect(await (await call(base, DESKTOP, "/v1/reminders")).json()).toEqual(cleared);
    expect(await (await call(base, PHONE, "/v1/reminders")).json()).toEqual(cleared);
    expect((await call(base, DESKTOP, ack, { method: "POST" })).status).toBe(204);
    const unknown = `/v1/reminder-items/${crypto.randomUUID()}/ack`;
    expect((await call(base, DESKTOP, unknown, { method: "POST" })).status).toBe(404);
  });
});
