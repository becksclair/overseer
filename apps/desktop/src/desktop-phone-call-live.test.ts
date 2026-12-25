import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "bun:test";
import type { ActivePhoneCallSnapshot } from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import {
  createDesktopPhoneCallLiveApi,
  holdsUpdate,
  startPhoneCallLivePolling,
} from "./desktop-phone-call-live.ts";

ownClock();

describe("createDesktopPhoneCallLiveApi", () => {
  it("unwraps active call snapshots and falls back to idle when unavailable", async () => {
    const api = createDesktopPhoneCallLiveApi({
      getActiveCall: async () => ({
        available: true,
        body: {
          active: true,
          sessionId: "s-call-1",
          phase: "active",
          callerNumber: "+34600111222",
          callDirection: "inbound",
          personaId: "marta-public",
          personaDisplayName: "Marta Serrano",
          authState: "external_public",
          startedAt: "2026-12-18T07:00:00.000Z",
          transcript: [],
          vocalis: { status: "connected", usingCachedIp: true },
          recordCalls: false,
        },
      }),
      whisper: async () => ({
        available: true,
        body: { ok: true, sessionId: "s-call-1", delivered: true },
      }),
      hangup: async () => ({
        available: true,
        body: { ok: true, sessionId: "s-call-1", ended: true },
      }),
    });

    const snap = await api.getActiveCall();
    expect(snap.active).toBe(true);
    expect(snap.personaDisplayName).toBe("Marta Serrano");
    expect(snap.recordCalls).toBe(false);

    const whisperRes = await api.whisper({ instruction: "Ask for a callback number" });
    expect(whisperRes).toEqual({ ok: true, sessionId: "s-call-1", delivered: true });

    const hangupRes = await api.hangup({ reason: "User tapped hang up" });
    expect(hangupRes).toEqual({ ok: true, sessionId: "s-call-1", ended: true });

    const offlineApi = createDesktopPhoneCallLiveApi({
      getActiveCall: async () => ({ available: false, reason: "Offline" }),
      whisper: async () => ({
        available: false,
        reason: "control HTTP 409",
        body: { ok: false, delivered: false, reason: "No active phone call to steer." },
      }),
      hangup: async () => ({ available: false, reason: "Offline" }),
    });
    await expect(offlineApi.getActiveCall()).rejects.toThrow("Offline");
    expect(await offlineApi.whisper({ instruction: "hi" })).toEqual({
      ok: false,
      delivered: false,
      reason: "No active phone call to steer.",
    });
    expect(await offlineApi.hangup()).toEqual({
      ok: false,
      ended: false,
      reason: "Offline",
    });
  });

  it("polls only while enabled and stops cleanly", async () => {
    let calls = 0;
    let enabled = true;
    const stop = startPhoneCallLivePolling({
      refresh: async () => {
        calls += 1;
      },
      isEnabled: () => enabled,
      intervalMs: 25,
    });
    expect(calls).toBe(1);
    enabled = false;
    await Bun.sleep(60);
    expect(calls).toBe(1);
    stop();
  });
});

describe("holdsUpdate", () => {
  const start = Date.UTC(2026, 11, 26, 8);
  const at = (minutes: number) => new Date(start + minutes * 60_000);
  const call: ActivePhoneCallSnapshot = {
    active: true,
    sessionId: "phone-line-1",
    phase: "active",
    callerNumber: null,
    callDirection: "inbound",
    personaId: null,
    personaDisplayName: null,
    authState: null,
    startedAt: at(0).toISOString(),
    transcript: [],
    vocalis: { status: "disconnected" },
    recordCalls: false,
  };

  it("lets a phone call hold the update until nobody has spoken for an hour", () => {
    expect(holdsUpdate(call, at(54).getTime())).toBe(true);
    expect(holdsUpdate(call, at(66).getTime())).toBe(false);
    const spoken = {
      id: "1",
      role: "caller",
      text: "Hello",
      createdAt: at(90).toISOString(),
    } as const;
    expect(holdsUpdate({ ...call, transcript: [spoken] }, at(120).getTime())).toBe(true);
    expect(holdsUpdate({ ...call, transcript: [spoken] }, at(156).getTime())).toBe(false);
    expect(holdsUpdate({ ...call, active: false }, at(1).getTime())).toBe(false);
  });
});

describe("Desktop live phone-call UI wiring", () => {
  const desktopRoot = resolve(import.meta.dir, "..");

  it("mounts #phone-call-panel-root in renderer.html and IPC channels in main-runtime/preload", () => {
    const html = readFileSync(resolve(desktopRoot, "renderer.html"), "utf8");
    const preload = readFileSync(resolve(desktopRoot, "src/preload.ts"), "utf8");
    const main = readFileSync(resolve(desktopRoot, "src/main-runtime.ts"), "utf8");
    const app = readFileSync(resolve(desktopRoot, "src/desktop-app.ts"), "utf8");

    expect(html).toContain('id="phone-call-panel-root"');
    expect(preload).toContain('ipcRenderer.invoke("phone-line-active-call-get")');
    expect(preload).toContain('ipcRenderer.invoke("phone-line-active-call-whisper", body)');
    expect(preload).toContain('ipcRenderer.invoke("phone-line-active-call-hangup", body)');
    expect(preload).toContain('ipcRenderer.invoke("phone-line-active-call-take-over", body)');
    expect(main).toContain('"/v1/phone-line/active-call"');
    expect(main).toContain('"/v1/phone-line/active-call/whisper"');
    expect(main).toContain('"/v1/phone-line/active-call/hangup"');
    expect(main).toContain('"/v1/phone-line/active-call/take-over"');
    expect(app).toContain("mountPhoneCallPanel");
  });

  it("anchors the live phone-call card below the topbar and compacts the stage to prevent outer scrolling", () => {
    const css = readFileSync(resolve(desktopRoot, "src/call-shell.css"), "utf8");
    const ambientCss = readFileSync(resolve(desktopRoot, "src/ambient-app.css"), "utf8");

    expect(ambientCss).toContain("#phone-call-panel-root:empty");
    expect(css).toMatch(
      /\.voice-stage\s*\{[^}]*overflow:\s*hidden auto;[^}]*scrollbar-width:\s*none;/s,
    );
    expect(css).toMatch(
      /\.voice-stage:has\(#phone-call-panel-root:not\(:empty\)\)\s*\{[^}]*--orb-size:\s*clamp\(72px,/s,
    );
    expect(css).toContain(
      ".voice-stage:has(#phone-call-panel-root:not(:empty)) .phone-call-panel__transcript",
    );
  });
});
