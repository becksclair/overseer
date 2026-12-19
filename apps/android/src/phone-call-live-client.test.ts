import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "bun:test";
import type { PhoneLineLiveWsCommand } from "@overseer/protocol";
import { createAndroidPhoneCallLiveClient } from "./phone-call-live-client.ts";

describe("createAndroidPhoneCallLiveClient", () => {
  it("handles active-call snapshot, whisper-steer, and one-tap hangup over control WS", async () => {
    const sent: PhoneLineLiveWsCommand[] = [];
    let nextId = 1;
    const client = createAndroidPhoneCallLiveClient({
      createId: () => `req-${nextId++}`,
      send: async (message) => {
        sent.push(message);
        queueMicrotask(() => {
          if (message.type === "phone_line.active_call.get") {
            client.handleMessage({
              type: "phone_line.active_call.response",
              requestId: message.requestId,
              action: "get",
              ok: true,
              snapshot: {
                active: true,
                sessionId: "s-phone-1",
                phase: "active",
                callerNumber: "+34669910242",
                callDirection: "inbound",
                personaId: "kate-public",
                personaDisplayName: "Kate Vance",
                authState: "owner_locked",
                startedAt: "2026-12-18T07:10:00.000Z",
                transcript: [],
                vocalis: { status: "connected", usingCachedIp: true },
                recordCalls: false,
              },
            });
          } else if (message.type === "phone_line.active_call.whisper") {
            client.handleMessage({
              type: "phone_line.active_call.response",
              requestId: message.requestId,
              action: "whisper",
              ok: true,
              whisper: { ok: true, sessionId: "s-phone-1", delivered: true },
            });
          } else if (message.type === "phone_line.active_call.hangup") {
            client.handleMessage({
              type: "phone_line.active_call.response",
              requestId: message.requestId,
              action: "hangup",
              ok: true,
              hangup: { ok: true, sessionId: "s-phone-1", ended: true },
            });
          }
        });
        return { sent: true };
      },
    });

    const snap = await client.getActiveCall();
    expect(snap.active).toBe(true);
    expect(snap.personaDisplayName).toBe("Kate Vance");
    expect(snap.authState).toBe("owner_locked");
    expect(snap.recordCalls).toBe(false);

    const whisperRes = await client.whisper({
      instruction: "Wrap up politely",
      sessionId: "s-phone-1",
    });
    expect(whisperRes).toEqual({ ok: true, sessionId: "s-phone-1", delivered: true });

    const hangupRes = await client.hangup({
      reason: "Owner tapped hangup",
      sessionId: "s-phone-1",
    });
    expect(hangupRes).toEqual({ ok: true, sessionId: "s-phone-1", ended: true });

    expect(sent.map((m) => m.type)).toEqual([
      "phone_line.active_call.get",
      "phone_line.active_call.whisper",
      "phone_line.active_call.hangup",
    ]);
    expect(client.pendingCount()).toBe(0);
  });

  it("rejects empty whisper and resolves pending requests cleanly on disconnect", async () => {
    const client = createAndroidPhoneCallLiveClient({
      send: async () => ({ sent: true }),
      timeoutMs: 5_000,
    });
    expect(await client.whisper({ instruction: "   " })).toEqual({
      ok: false,
      delivered: false,
      reason: "Whisper instruction cannot be empty.",
    });

    const pendingHangup = client.hangup();
    await Bun.sleep(5);
    expect(client.pendingCount()).toBe(1);
    client.rejectPending("Control socket dropped");
    expect(await pendingHangup).toEqual({
      ok: false,
      ended: false,
      reason: "Control socket dropped",
    });
    expect(client.pendingCount()).toBe(0);
  });

  it("uses localTakeOver directly on the phone handset without sending a WS RPC", async () => {
    const sent: PhoneLineLiveWsCommand[] = [];
    const localCalls: Array<{ reason?: string; sessionId?: string } | undefined> = [];
    const client = createAndroidPhoneCallLiveClient({
      send: async (message) => {
        sent.push(message);
        return { sent: true };
      },
      localTakeOver: async (input) => {
        localCalls.push(input);
        return { ok: true, takenOver: true, sessionId: input?.sessionId };
      },
    });

    const result = await client.takeOver!({ reason: "Owner tapped Take Over", sessionId: "s-1" });
    expect(result).toEqual({ ok: true, takenOver: true, sessionId: "s-1" });
    expect(localCalls).toEqual([{ reason: "Owner tapped Take Over", sessionId: "s-1" }]);
    expect(sent).toEqual([]);
  });
});

describe("Android live phone-call UI wiring", () => {
  const androidRoot = resolve(import.meta.dir, "..");

  it("mounts #phone-call-panel-root in index.html and routes WS frames in main.ts", () => {
    const html = readFileSync(resolve(androidRoot, "index.html"), "utf8");
    const main = readFileSync(resolve(androidRoot, "src/main.ts"), "utf8");

    expect(html).toContain('id="phone-call-panel-root"');
    expect(main).toContain("createAndroidPhoneCallLiveClient");
    expect(main).toContain("mountPhoneCallPanel");
    expect(main).toContain("phoneCallLiveClient.handleMessage");
    expect(main).toContain("phoneCallLiveClient.rejectPending");
  });

  it("anchors the live phone-call card below the header bar with top clearance", () => {
    const css = readFileSync(resolve(androidRoot, "src/ambient-app.css"), "utf8");

    expect(css).toContain("#phone-call-panel-root:empty");
    expect(css).toMatch(
      /\.voice-stage:has\(#phone-call-panel-root:not\(:empty\)\)\s*\{[^}]*justify-content:\s*flex-start;[^}]*padding-top:\s*1rem;/s,
    );
    expect(css).toMatch(
      /\.voice-stage:has\(#phone-call-panel-root:not\(:empty\)\)\s*\{[^}]*align-content:\s*flex-start;[^}]*justify-content:\s*center;[^}]*padding-top:\s*1rem;/s,
    );
    expect(css).toMatch(/\.voice-stage\s*\{[^}]*justify-content:\s*safe center;/s);
  });
});
