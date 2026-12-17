import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";
import { createControlService } from "./service.ts";

const closers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function makeTempLedgerPath() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-camera-settings-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "ledger.sqlite");
}

describe("camera settings persistence and HTTP routes", () => {
  test("migrates from schema 56 with camera and affect enabled by default", () => {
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
      affectEnabled: true,
    });
  });

  test("toggles camera and affect live via /v1/settings/camera and closes active sessions when turned off", async () => {
    let cameraClosed = 0;
    let affectClosed = 0;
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
      cameraAffect: {
        handleTrigger: async () => ({ accepted: true }),
        closeSession: () => {},
        closeAll: () => {
          affectClosed += 1;
        },
      },
      canStartCamera: () => true,
    });
    closers.push(() => service.close());

    const base = `http://127.0.0.1:${service.port}/v1`;
    const adminHeaders = { Authorization: "Bearer admin", "Content-Type": "application/json" };
    const deviceHeaders = { Authorization: "Bearer device" };

    expect((await fetch(`${base}/settings/camera`)).status).toBe(401);
    expect((await fetch(`${base}/settings/camera`, { headers: deviceHeaders })).status).toBe(200);

    const initial = await (
      await fetch(`${base}/settings/camera`, { headers: adminHeaders })
    ).json();
    expect(initial).toEqual({
      revision: 1,
      camera_enabled: true,
      affect_enabled: true,
      camera_capable: true,
      affect_capable: true,
    });
    expect(await (await fetch(`${base}/camera`, { headers: adminHeaders })).json()).toEqual({
      available: true,
      affectAvailable: true,
    });

    // Turn affect off while keeping camera on -> closes affect sessions only.
    const affectOff = await fetch(`${base}/settings/camera`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ expectedRevision: 1, camera_enabled: true, affect_enabled: false }),
    });
    expect(affectOff.status).toBe(200);
    expect(await affectOff.json()).toEqual({
      revision: 2,
      camera_enabled: true,
      affect_enabled: false,
      camera_capable: true,
      affect_capable: true,
    });
    expect(cameraClosed).toBe(0);
    expect(affectClosed).toBe(1);
    expect(await (await fetch(`${base}/camera`, { headers: adminHeaders })).json()).toEqual({
      available: true,
    });

    // Stale revision fails cleanly with 409 and current state.
    const conflict = await fetch(`${base}/settings/camera`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ expectedRevision: 1, camera_enabled: false, affect_enabled: false }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: { code: "revision_conflict" },
      current: { revision: 2, camera_enabled: true, affect_enabled: false },
    });

    // Turn camera off -> closes both camera and affect sessions and hides /v1/camera.
    const cameraOff = await fetch(`${base}/settings/camera`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ expectedRevision: 2, camera_enabled: false, affect_enabled: false }),
    });
    expect(cameraOff.status).toBe(200);
    expect(cameraClosed).toBe(1);
    expect(affectClosed).toBe(2);
    expect(await (await fetch(`${base}/camera`, { headers: adminHeaders })).json()).toEqual({
      available: false,
    });

    // Re-enable both -> available again immediately with no daemon restart.
    const reenabled = await fetch(`${base}/settings/camera`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ expectedRevision: 3, camera_enabled: true, affect_enabled: true }),
    });
    expect(reenabled.status).toBe(200);
    expect(await (await fetch(`${base}/camera`, { headers: adminHeaders })).json()).toEqual({
      available: true,
      affectAvailable: true,
    });
  });
});
