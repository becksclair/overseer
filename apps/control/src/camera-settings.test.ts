import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cameraSettingsSchema } from "@overseer/protocol";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";
import { createControlService } from "./service.ts";

const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
});

function makeTempLedgerPath() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-camera-settings-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "ledger.sqlite");
}

describe("camera settings persistence and HTTP routes", () => {
  test("migrates from schema 56 with camera enabled by default", () => {
    const dbPath = makeTempLedgerPath();
    const first = new Ledger(dbPath);
    first.database.exec("DROP TABLE camera_settings; PRAGMA user_version = 56");
    first.close();

    const upgraded = new Ledger(dbPath);
    closers.push(() => upgraded.close());
    expect(upgraded.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(upgraded.cameraSettings()).toEqual({
      revision: 1,
      cameraEnabled: true,
    });
  });

  test("reads, initializes, and updates a legacy SQLite camera_settings table with affect_enabled NOT NULL", () => {
    const dbPath = makeTempLedgerPath();
    const first = new Ledger(dbPath);
    first.database.exec(`
      DROP TABLE camera_settings;
      CREATE TABLE camera_settings (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        camera_enabled INTEGER NOT NULL CHECK (camera_enabled IN (0, 1)),
        affect_enabled INTEGER NOT NULL CHECK (affect_enabled IN (0, 1)),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        updated_at TEXT NOT NULL
      ) STRICT;
      PRAGMA user_version = 56;
    `);
    first.close();

    // Empty legacy table with affect_enabled NOT NULL initializes cleanly during migration.
    const emptyOpened = new Ledger(dbPath);
    expect(emptyOpened.cameraSettings()).toEqual({
      revision: 1,
      cameraEnabled: true,
    });
    // Existing row with affect_enabled = 1 reads and updates without violating NOT NULL.
    emptyOpened.database
      .query("UPDATE camera_settings SET affect_enabled = 1, revision = 3 WHERE singleton = 1")
      .run();
    emptyOpened.close();

    const reopened = new Ledger(dbPath);
    closers.push(() => reopened.close());
    expect(reopened.cameraSettings()).toEqual({
      revision: 3,
      cameraEnabled: true,
    });
    expect(reopened.setCameraSettings(3, { cameraEnabled: false })).toEqual({
      revision: 4,
      cameraEnabled: false,
    });
    expect(reopened.cameraSettings()).toEqual({
      revision: 4,
      cameraEnabled: false,
    });
  });

  test("toggles camera live via /v1/settings/camera and closes active sessions when turned off", async () => {
    let cameraClosed = 0;
    const ledger = new Ledger(makeTempLedgerPath());
    closers.push(() => ledger.close());
    const service = createControlService({
      port: 0,
      ledger,
      authenticate: (request) => {
        const value = request.headers.get("authorization");
        if (value === "Bearer admin") return { kind: "admin" };
        return value === "Bearer device" ? { kind: "device", deviceId: "phone-1" } : false;
      },
      camera: {
        frame: () => true,
        isOn: () => true,
        stop: () => {},
        closeConnection: () => {},
        closeAll: () => {
          cameraClosed += 1;
        },
      },
      canStartCamera: () => true,
    });
    closers.push(() => service.close());

    const base = `http://127.0.0.1:${service.port}/v1`;
    const adminHeaders = { Authorization: "Bearer admin", "Content-Type": "application/json" };
    const deviceHeaders = { Authorization: "Bearer device" };

    // No plugin manager here, so nobody has allowed moving the camera.
    const control = await fetch(`${base}/camera/control`, { headers: adminHeaders });
    expect(await control.json()).toEqual({ allowed: false });

    expect((await fetch(`${base}/settings/camera`)).status).toBe(401);
    expect((await fetch(`${base}/settings/camera`, { headers: deviceHeaders })).status).toBe(200);

    const initial = await (
      await fetch(`${base}/settings/camera`, { headers: adminHeaders })
    ).json();
    expect(initial).toEqual({
      revision: 1,
      camera_enabled: true,
      camera_capable: true,
    });
    expect(await (await fetch(`${base}/camera`, { headers: adminHeaders })).json()).toEqual({
      available: true,
    });

    // Turn camera off -> closes active camera sessions and hides /v1/camera.
    const cameraOff = await fetch(`${base}/settings/camera`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ expectedRevision: 1, camera_enabled: false }),
    });
    expect(cameraOff.status).toBe(200);
    expect(await cameraOff.json()).toEqual({
      revision: 2,
      camera_enabled: false,
      camera_capable: true,
    });
    expect(cameraClosed).toBe(1);
    expect(await (await fetch(`${base}/camera`, { headers: adminHeaders })).json()).toEqual({
      available: false,
    });

    // Stale revision fails cleanly with 409 and current state.
    const conflict = await fetch(`${base}/settings/camera`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ expectedRevision: 1, camera_enabled: true }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: { code: "revision_conflict" },
      current: { revision: 2, camera_enabled: false },
    });

    // Re-enable -> available again immediately with no daemon restart.
    const reenabled = await fetch(`${base}/settings/camera`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ expectedRevision: 2, camera_enabled: true }),
    });
    expect(reenabled.status).toBe(200);
    expect(await (await fetch(`${base}/camera`, { headers: adminHeaders })).json()).toEqual({
      available: true,
    });

    // Mixed-version rollout safety: legacy `affect_enabled` on PUT is accepted and stripped; response stays clean.
    const legacyPut = await fetch(`${base}/settings/camera`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ expectedRevision: 3, camera_enabled: false, affect_enabled: true }),
    });
    expect(legacyPut.status).toBe(200);
    expect(await legacyPut.json()).toEqual({
      revision: 4,
      camera_enabled: false,
      camera_capable: true,
    });

    // Unknown fields still fail strictly with 400.
    const unknownPut = await fetch(`${base}/settings/camera`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ expectedRevision: 4, camera_enabled: true, unknown_flag: true }),
    });
    expect(unknownPut.status).toBe(400);

    // Client schema strips legacy affect_* fields if an older daemon returns them.
    expect(
      cameraSettingsSchema.parse({
        revision: 4,
        camera_enabled: false,
        camera_capable: true,
        affect_enabled: true,
        affect_capable: false,
      }),
    ).toEqual({
      revision: 4,
      camera_enabled: false,
      camera_capable: true,
    });
  });

  test("/v1/camera/control tells only the owner's desktop, and only while the camera is on", async () => {
    const ledger = new Ledger(makeTempLedgerPath());
    closers.push(() => ledger.close());
    const service = createControlService({
      port: 0,
      ledger,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin"
          ? { kind: "admin" }
          : { kind: "device", deviceId: "phone-1" },
      cameraCapable: true,
      plugins: { cameraControlAllowed: async () => true, onChange: () => () => {} } as never,
    });
    closers.push(() => service.close());
    const ask = async (who: string) =>
      (
        await fetch(`http://127.0.0.1:${service.port}/v1/camera/control`, {
          headers: { Authorization: `Bearer ${who}` },
        })
      ).json();
    expect(await ask("admin")).toEqual({ allowed: true });
    expect(await ask("device")).toEqual({ allowed: false });
    ledger.setCameraSettings(ledger.cameraSettings().revision, { cameraEnabled: false });
    expect(await ask("admin")).toEqual({ allowed: false });
  });
});
