import { afterEach, describe, expect, test } from "bun:test";
import type { OperatorContract, OperatorManagerContract } from "@overseer/operator-contract";
import {
  InstantConnectManager,
  type InstantConnectClientLike,
  type ManagedInstantConnectTicket,
} from "./instant-connect-manager.ts";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function fakeOperators(): OperatorManagerContract {
  const operator = {
    target: { driver: "t3", instanceId: "default", threadId: "thread-1" },
    events: async function* () {},
    prompt: async () => ({ status: "completed", text: "done" }),
    control: async () => {},
  } as unknown as OperatorContract;
  return {
    create: async () => operator,
    resume: async () => operator,
    discard: async () => {},
    deleteTarget: async () => ({ kind: "verified-absent", target: operator.target }),
    catalog: async () => ({ providers: [] }),
    threadModel: async () => ({
      provider: "openai",
      model: "gpt-5",
      options: [],
    }),
  } as unknown as OperatorManagerContract;
}

function fakeInstantConnectClient() {
  let seq = 0;
  const created: Array<{ sdp: string; dcid?: number; session?: Record<string, unknown> }> = [];
  const revoked: string[] = [];
  const client: InstantConnectClientLike = {
    async createTicket(input) {
      seq += 1;
      created.push({ sdp: input.sdp, dcid: input.dcid, session: input.session });
      const now = Date.now();
      const ticket: ManagedInstantConnectTicket = {
        id: `conn_ticket_${seq}`,
        expiresAtSeconds: Math.floor((now + 18_000_000) / 1000),
        expiresAtMs: now + 18_000_000,
        createdAtMs: now,
        refreshedAtMs: now,
        answerSdp: `v=0\r\no=- ${seq} 1 IN IP4 127.0.0.1\r\ns=-\r\n`,
        transportType: "webrtc",
        ...(input.dcid !== undefined ? { dcid: input.dcid } : {}),
        startupMode: "auto",
      };
      return ticket;
    },
    async refreshTicket(input) {
      const now = Date.now();
      return {
        outcome: "extended",
        status: 200,
        ticket: {
          id: input.ticketId,
          expiresAtSeconds: Math.floor((now + 18_000_000) / 1000),
          expiresAtMs: now + 18_000_000,
          createdAtMs: input.existingTicket?.createdAtMs ?? now,
          refreshedAtMs: now,
          answerSdp: input.existingTicket?.answerSdp ?? "v=0\r\n",
          transportType: "webrtc",
          ...(input.dcid !== undefined ? { dcid: input.dcid } : {}),
          startupMode: "auto",
        },
      };
    },
    async revokeTicket(ticketId) {
      revoked.push(ticketId);
      return { ticketId, revoked: true, alreadyGone: false, status: 204 };
    },
  };
  return { client, created, revoked };
}

async function connectSession(
  port: number,
  options: {
    token: string;
    sessionId: string;
    owner: "desktop" | "android";
    clientId?: string;
    voiceCallId?: string;
  },
) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/control`, {
    headers: {
      Authorization: `Bearer ${options.token}`,
      ...(options.clientId ? { "x-client-id": options.clientId } : {}),
    },
  } as never);
  const ready = Promise.withResolvers<number>();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type: string;
      connectionEpoch?: number;
      message?: string;
    };
    if (message.type === "session" && typeof message.connectionEpoch === "number") {
      ready.resolve(message.connectionEpoch);
    }
    if (message.type === "error") {
      ready.reject(new Error(message.message ?? String(data)));
    }
  });
  await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
  socket.send(
    JSON.stringify({
      type: "start",
      sessionId: options.sessionId,
      provider: "openai",
      owner: options.owner,
      ...(options.voiceCallId ? { voiceCallId: options.voiceCallId } : {}),
    }),
  );
  const epoch = await ready.promise;
  closers.push(async () => {
    socket.close();
  });
  return { socket, epoch };
}

describe("Control daemon Instant Connect wiring", () => {
  test("supports WearPhoneService warm + revoke wire shape, enforces ticket ownership, and activates sideband", async () => {
    const ledger = new Ledger(":memory:");
    const fakeClient = fakeInstantConnectClient();
    const instantConnect = new InstantConnectManager({ client: fakeClient.client });
    const attachedCalls: Array<{
      voiceSessionId: string;
      providerSessionId: string;
      warmedBriefing?: unknown;
    }> = [];
    const activatedCameraLegs: Array<{ sessionId: string; providerSessionId: string }> = [];

    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      camera: {
        frame: () => true,
        isOn: () => false,
        stop: () => {},
        closeConnection: () => {},
        closeSession: () => {},
        closeAll: () => {},
        activateProviderLeg(sessionId: string, providerSessionId: string) {
          activatedCameraLegs.push({ sessionId, providerSessionId });
        },
      } as never,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin") return { kind: "admin" };
        if (auth === "Bearer watch-phone") return { kind: "device", deviceId: "phone-a" };
        if (auth === "Bearer other-phone") return { kind: "device", deviceId: "phone-b" };
        return false;
      },
      openAiRealtime: {
        createCall: async () => ({
          answerSdp: "v=0\r\ndirect",
          providerSessionId: "sess_direct_1",
        }),
        attachInstantConnectCall: async (input) => {
          attachedCalls.push({
            voiceSessionId: input.voiceSessionId,
            providerSessionId: input.providerSessionId,
            warmedBriefing: input.warmedBriefing,
          });
          return {
            providerSessionId: input.providerSessionId,
            sidebandUrl: `wss://api.openai.com/v1/live/sessions/${input.providerSessionId}/attach`,
            briefingDeltaSent: 0,
            briefingDeltaTruncated: false,
          };
        },
        closeCall() {},
        closeAll() {},
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {},
      },
    });
    closers.push(() => runtime.close());

    // Create a desktop session and an android session via control WS.
    const desktop = await connectSession(runtime.port!, {
      token: "admin",
      sessionId: "desktop-ic-1",
      owner: "desktop",
      clientId: "desktop-main",
    });
    const watchCallId = "11111111-1111-4111-8111-111111111111";
    await connectSession(runtime.port!, {
      token: "watch-phone",
      sessionId: "watch-ic-1",
      owner: "android",
      voiceCallId: watchCallId,
    });

    // 1. Exact WearPhoneService.java payload shape (no connectionEpoch!).
    const warmWatchRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: {
        Authorization: "Bearer watch-phone",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "watch-ic-1",
        voiceCallId: watchCallId,
        sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "watch",
        audioOnly: true,
      }),
    });
    expect(warmWatchRes.status).toBe(201);
    const warmWatchBody = (await warmWatchRes.json()) as {
      ticketId: string;
      answerSdp: string;
      expiresAtMs: number;
      surface: string;
      dcid: number;
    };
    expect(warmWatchBody.ticketId).toBe("conn_ticket_1");
    expect(warmWatchBody.answerSdp.startsWith("v=0")).toBe(true);
    expect(warmWatchBody.expiresAtMs).toBeGreaterThan(Date.now());
    expect(warmWatchBody.surface).toBe("watch");
    expect(warmWatchBody.dcid).toBe(4);
    expect(fakeClient.created[0]?.session?.model).toBe("gpt-live-1.2");

    // 2. Another device cannot revoke phone-a's ticket (404 to avoid leaking ticket existence).
    const hiddenDelete = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/${warmWatchBody.ticketId}`,
      {
        method: "DELETE",
        headers: { Authorization: "Bearer other-phone" },
      },
    );
    expect(hiddenDelete.status).toBe(404);
    expect(fakeClient.revoked).not.toContain(warmWatchBody.ticketId);
    expect(instantConnect.peek("watch-ic-1")?.ticketId).toBe(warmWatchBody.ticketId);

    // 3. Owning device revokes cleanly (200) and repeat DELETE is idempotent 404.
    const okDelete = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/${warmWatchBody.ticketId}`,
      {
        method: "DELETE",
        headers: { Authorization: "Bearer watch-phone" },
      },
    );
    expect(okDelete.status).toBe(200);
    expect(fakeClient.revoked).toContain("conn_ticket_1");

    const repeatDelete = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/${warmWatchBody.ticketId}`,
      {
        method: "DELETE",
        headers: { Authorization: "Bearer watch-phone" },
      },
    );
    expect(repeatDelete.status).toBe(404);

    // 4. Desktop warm -> activate -> sideband attached + camera leg activated.
    const warmDesktopRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: {
        Authorization: "Bearer admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "desktop-ic-1",
        sdp: "v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\ns=-\r\n",
        dcid: 4,
        surface: "desktop",
        videoEnabled: true,
      }),
    });
    expect(warmDesktopRes.status).toBe(201);
    const warmDesktopBody = (await warmDesktopRes.json()) as { ticketId: string };

    const activateRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-main",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "desktop-ic-1",
          connectionEpoch: desktop.epoch,
          ticketId: warmDesktopBody.ticketId,
          providerSessionId: "sess_live_activated_1",
          surface: "desktop",
          supportsAnalysisSwap: true,
        }),
      },
    );
    expect(activateRes.status).toBe(200);
    const activated = (await activateRes.json()) as {
      ok: boolean;
      providerSessionId: string;
      connectMode: string;
      ticketAgeMs: number;
      refreshedCount: number;
    };
    expect(activated.ok).toBe(true);
    expect(activated.providerSessionId).toBe("sess_live_activated_1");
    expect(activated.connectMode).toBe("instant_connect");
    expect(activated.ticketAgeMs).toBeGreaterThanOrEqual(0);
    expect(activated.refreshedCount).toBe(0);
    expect(attachedCalls).toHaveLength(1);
    expect(attachedCalls[0]?.providerSessionId).toBe("sess_live_activated_1");
    expect(activatedCameraLegs).toEqual([
      { sessionId: "desktop-ic-1", providerSessionId: "sess_live_activated_1" },
    ]);
  });

  test("invalidates tickets on settings change and rejects external phone_call sessions", async () => {
    const ledger = new Ledger(":memory:");
    const fakeClient = fakeInstantConnectClient();
    const instantConnect = new InstantConnectManager({ client: fakeClient.client });
    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      isPhoneCallSession: (sessionId) => sessionId === "phone-ext-1",
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
      openAiRealtime: {
        createCall: async () => ({ answerSdp: "v=0\r\n", providerSessionId: "sess_1" }),
        attachInstantConnectCall: async (input) => ({
          providerSessionId: input.providerSessionId,
          sidebandUrl: `wss://api.openai.com/v1/live/sessions/${input.providerSessionId}/attach`,
          briefingDeltaSent: 0,
          briefingDeltaTruncated: false,
        }),
        closeCall() {},
        closeAll() {},
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {},
      },
    });
    closers.push(() => runtime.close());

    const desktop = await connectSession(runtime.port!, {
      token: "admin",
      sessionId: "desktop-settings-1",
      owner: "desktop",
      clientId: "desktop-main",
    });

    // External phone_call session is strictly rejected from Instant Connect warmup.
    const phoneWarm = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "phone-ext-1",
        sdp: "v=0\r\n",
        surface: "android",
      }),
    });
    expect(phoneWarm.status).toBe(403);

    // Warm owner session, then change settings -> ticket invalidated -> activate falls back cleanly.
    const warmRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-settings-1",
        sdp: "v=0\r\n",
        dcid: 4,
        surface: "desktop",
      }),
    });
    expect(warmRes.status).toBe(201);
    const { ticketId } = (await warmRes.json()) as { ticketId: string };

    const defaults = ledger.defaultSettings();
    const patchRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/settings/defaults`, {
      method: "PATCH",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        expectedRevision: defaults.revision,
        settings: defaults.settings,
      }),
    });
    expect(patchRes.status).toBe(200);
    // Allow async invalidation microtask to complete.
    await Bun.sleep(20);
    expect(fakeClient.revoked).toContain(ticketId);

    const activateAfterSettings = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-main",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "desktop-settings-1",
          connectionEpoch: desktop.epoch,
          ticketId,
          providerSessionId: "sess_after_settings",
          surface: "desktop",
        }),
      },
    );
    expect(activateAfterSettings.status).toBe(200);
    const fallback = (await activateAfterSettings.json()) as {
      ok: boolean;
      connectMode: string;
      fallbackReason: string;
    };
    expect(fallback.ok).toBe(false);
    expect(fallback.connectMode).toBe("instant_connect_fallback");
    expect(fallback.fallbackReason).toBe("settings_changed");
  });

  test("records and compares call-connect latency telemetry with strict schema validation", async () => {
    const ledger = new Ledger(":memory:");
    const fakeClient = fakeInstantConnectClient();
    const instantConnect = new InstantConnectManager({ client: fakeClient.client });
    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
    });
    closers.push(() => runtime.close());

    // Strict schema rejects unknown fields.
    const badRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        surface: "desktop",
        connectMode: "direct",
        recordedAt: new Date().toISOString(),
        unexpectedField: 123,
      }),
    });
    expect(badRes.status).toBe(400);

    // Record direct vs instant_connect samples.
    const directRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        surface: "desktop",
        connectMode: "direct",
        recordedAt: new Date().toISOString(),
        tapToSessionStartedMs: 900,
        tapToFirstAudioMs: 1200,
      }),
    });
    expect(directRes.status).toBe(201);

    const instantRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        surface: "desktop",
        connectMode: "instant_connect",
        recordedAt: new Date().toISOString(),
        ticketAgeMs: 4200,
        tapToSessionStartedMs: 300,
        tapToFirstAudioMs: 450,
      }),
    });
    expect(instantRes.status).toBe(201);

    const summaryRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency?surface=desktop`,
      { headers: { Authorization: "Bearer admin" } },
    );
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as {
      sampleCount: number;
      bySurface: Record<string, { sampleCount: number }>;
      comparison: {
        direct: { sampleCount: number };
        instantConnect: { sampleCount: number };
        comparison: {
          deltas: { tapToSessionStartedMs: { p50DeltaMs: number; p50ReductionPct: number } };
        };
      };
    };
    expect(summary.sampleCount).toBe(2);
    expect(summary.bySurface.desktop?.sampleCount).toBe(2);
    expect(summary.comparison.direct.sampleCount).toBe(1);
    expect(summary.comparison.instantConnect.sampleCount).toBe(1);
    expect(summary.comparison.comparison.deltas.tapToSessionStartedMs.p50DeltaMs).toBe(-600);
    expect(summary.comparison.comparison.deltas.tapToSessionStartedMs.p50ReductionPct).toBeCloseTo(
      66.67,
      1,
    );
  });

  test("disposes InstantConnectManager and revokes active tickets on runtime close", async () => {
    const ledger = new Ledger(":memory:");
    const fakeClient = fakeInstantConnectClient();
    const instantConnect = new InstantConnectManager({ client: fakeClient.client });
    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
      openAiRealtime: {
        createCall: async () => ({ answerSdp: "v=0\r\n", providerSessionId: "sess_1" }),
        attachInstantConnectCall: async (input) => ({
          providerSessionId: input.providerSessionId,
          sidebandUrl: `wss://api.openai.com/v1/live/sessions/${input.providerSessionId}/attach`,
          briefingDeltaSent: 0,
          briefingDeltaTruncated: false,
        }),
        closeCall() {},
        closeAll() {},
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {},
      },
    });
    await connectSession(runtime.port!, {
      token: "admin",
      sessionId: "desktop-dispose-1",
      owner: "desktop",
      clientId: "desktop-main",
    });

    const warmRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-dispose-1",
        sdp: "v=0\r\n",
        dcid: 4,
        surface: "desktop",
      }),
    });
    expect(warmRes.status).toBe(201);
    const { ticketId } = (await warmRes.json()) as { ticketId: string };

    await runtime.close();
    expect(instantConnect.disposed).toBe(true);
    expect(fakeClient.revoked).toContain(ticketId);
  });

  test("revokes pre-warmed Instant Connect tickets immediately on paired device revocation (P0 #1)", async () => {
    const ledger = new Ledger(":memory:");
    const fakeClient = fakeInstantConnectClient();
    const instantConnect = new InstantConnectManager({ client: fakeClient.client });
    const revokedDevices: string[] = [];
    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      revokeInstantConnectTicket: (ticketId) => fakeClient.client.revokeTicket(ticketId),
      revokeAndroidDevice: (deviceId) => {
        revokedDevices.push(deviceId);
        return { deviceId, revoked: true };
      },
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin") return { kind: "admin" };
        if (auth === "Bearer phone-a") return { kind: "device", deviceId: "phone-a" };
        if (auth === "Bearer phone-b") return { kind: "device", deviceId: "phone-b" };
        return false;
      },
      openAiRealtime: {
        createCall: async () => ({ answerSdp: "v=0\r\n", providerSessionId: "sess_1" }),
        attachInstantConnectCall: async (input) => ({
          providerSessionId: input.providerSessionId,
          sidebandUrl: `wss://api.openai.com/v1/live/sessions/${input.providerSessionId}/attach`,
          briefingDeltaSent: 0,
          briefingDeltaTruncated: false,
        }),
        closeCall() {},
        closeAll() {},
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {},
      },
    });
    closers.push(() => runtime.close());

    await connectSession(runtime.port!, {
      token: "phone-a",
      sessionId: "phone-a-sess",
      owner: "android",
    });
    await connectSession(runtime.port!, {
      token: "phone-b",
      sessionId: "phone-b-sess",
      owner: "android",
    });

    const warmA = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer phone-a", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "phone-a-sess",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "android",
        audioOnly: true,
      }),
    });
    expect(warmA.status).toBe(201);
    const { ticketId: ticketA } = (await warmA.json()) as { ticketId: string };

    const warmB = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer phone-b", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "phone-b-sess",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "watch",
        audioOnly: true,
      }),
    });
    expect(warmB.status).toBe(201);
    const { ticketId: ticketB } = (await warmB.json()) as { ticketId: string };

    // Admin revokes phone-a via DELETE /v1/android/devices/:deviceId.
    const revokeAdminRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/android/devices/phone-a`,
      {
        method: "DELETE",
        headers: { Authorization: "Bearer admin" },
      },
    );
    expect(revokeAdminRes.status).toBe(200);
    expect(revokedDevices).toContain("phone-a");
    expect(fakeClient.revoked).toContain(ticketA);
    expect(instantConnect.peek("phone-a-sess")).toBeNull();
    // phone-b's ticket is unaffected.
    expect(instantConnect.peek("phone-b-sess")?.ticketId).toBe(ticketB);

    // Self-revocation via DELETE /v1/android/devices/self revokes phone-b's ticket too.
    const revokeSelfRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/android/devices/self`, {
      method: "DELETE",
      headers: { Authorization: "Bearer phone-b" },
    });
    expect(revokeSelfRes.status).toBe(200);
    expect(fakeClient.revoked).toContain(ticketB);
    expect(instantConnect.peek("phone-b-sess")).toBeNull();
  });

  test("enforces audioOnly SDP, recordCall/tasks parity, sequence drift, provider/deletion checks, and abandons orphaned sessions (P1 #7, #8, #9)", async () => {
    const ledger = new Ledger(":memory:");
    const fakeClient = fakeInstantConnectClient();
    const abandonedProviderSessions: string[] = [];
    let handleInvalidated:
      | ((event: { sessionId: string; ticketId: string; reason: string }) => void)
      | undefined;
    let handleReplaced:
      | ((event: { sessionId: string; previousTicketId: string; ticket: { id: string } }) => void)
      | undefined;
    const instantConnect = new InstantConnectManager({
      client: fakeClient.client,
      onTicketInvalidated: (event) => handleInvalidated?.(event),
      onTicketReplaced: (event) => handleReplaced?.(event),
    });
    let failAttach = false;
    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      revokeInstantConnectTicket: (ticketId) => fakeClient.client.revokeTicket(ticketId),
      geminiEnabled: true,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin") return { kind: "admin" };
        if (auth === "Bearer phone-a") return { kind: "device", deviceId: "phone-a" };
        return false;
      },
      openAiRealtime: {
        recordCallsEnabled: true,
        abandonProviderSession: async (providerSessionId) => {
          abandonedProviderSessions.push(providerSessionId);
        },
        createCall: async () => ({ answerSdp: "v=0\r\n", providerSessionId: "sess_1" }),
        attachInstantConnectCall: async (input) => {
          if (failAttach) throw new Error("sideband_attach_boom");
          return {
            providerSessionId: input.providerSessionId,
            sidebandUrl: `wss://api.openai.com/v1/live/sessions/${input.providerSessionId}/attach`,
            briefingDeltaSent: 0,
            briefingDeltaTruncated: false,
          };
        },
        closeCall() {},
        closeAll() {},
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {},
      },
    });
    handleInvalidated = (e) => runtime.handleInstantConnectTicketInvalidated(e);
    handleReplaced = (e) => {
      void runtime.handleInstantConnectTicketReplaced(e);
    };
    closers.push(() => runtime.close());

    // 1. Unknown session returns 404.
    const unknownWarm = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "does-not-exist",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        surface: "desktop",
      }),
    });
    expect(unknownWarm.status).toBe(404);

    // 2. Gemini session is rejected with 409.
    const geminiSocket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      headers: { Authorization: "Bearer admin", "x-client-id": "desktop-gemini" },
    } as never);
    const geminiReady = Promise.withResolvers<void>();
    geminiSocket.addEventListener("message", ({ data }) => {
      const msg = JSON.parse(String(data)) as { type: string };
      if (msg.type === "session") geminiReady.resolve();
    });
    await new Promise((r) => geminiSocket.addEventListener("open", r, { once: true }));
    geminiSocket.send(
      JSON.stringify({
        type: "start",
        sessionId: "gemini-sess-1",
        provider: "gemini",
        owner: "desktop",
      }),
    );
    await geminiReady.promise;
    closers.push(async () => geminiSocket.close());

    const geminiWarm = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "gemini-sess-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        surface: "desktop",
      }),
    });
    expect(geminiWarm.status).toBe(409);

    // 3. OpenAI desktop session with active task & audioOnly SDP validation.
    const desktop = await connectSession(runtime.port!, {
      token: "admin",
      sessionId: "desktop-parity-1",
      owner: "desktop",
      clientId: "desktop-main",
    });

    // m=video rejected on audioOnly=true AND on surface="watch".
    const badVideoAudioOnly = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections`,
      {
        method: "POST",
        headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "desktop-parity-1",
          sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n",
          surface: "desktop",
          audioOnly: true,
        }),
      },
    );
    expect(badVideoAudioOnly.status).toBe(400);

    const badVideoWatch = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-parity-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n",
        surface: "watch",
      }),
    });
    expect(badVideoWatch.status).toBe(400);

    // Record a user turn and a task event: warm config must keep store=true while omitting
    // ALL private dialogue and task payloads (pushed fresh over sideband at activation instead).
    ledger.appendEvent("desktop-parity-1", desktop.epoch, {
      eventId: crypto.randomUUID(),
      source: "openai",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "turn-1", text: "Deploy the release" },
    });
    ledger.appendEvent("desktop-parity-1", desktop.epoch, {
      eventId: crypto.randomUUID(),
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-deploy-1",
      type: "TaskAccepted",
      payload: { title: "Deploy v11 release" },
    });

    const warmParity = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-parity-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "desktop",
        videoEnabled: false,
      }),
    });
    expect(warmParity.status).toBe(201);
    const { ticketId: parityTicket } = (await warmParity.json()) as { ticketId: string };
    const createdSession = fakeClient.created.at(-1)?.session;
    expect(createdSession?.store).toBe(true);
    expect(JSON.stringify(createdSession)).not.toContain("Deploy v11 release");
    expect(JSON.stringify(createdSession)).not.toContain("Deploy the release");

    // 4. Verified-owner post-verification config_mismatch (videoEnabled changed) falls back AND abandons providerSessionId.
    const driftedActivate = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-main",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "desktop-parity-1",
          connectionEpoch: desktop.epoch,
          ticketId: parityTicket,
          providerSessionId: "sess_drifted_1",
          surface: "desktop",
          videoEnabled: true,
        }),
      },
    );
    expect(driftedActivate.status).toBe(200);
    const driftedBody = (await driftedActivate.json()) as {
      ok: boolean;
      fallbackReason: string;
    };
    expect(driftedBody.ok).toBe(false);
    expect(driftedBody.fallbackReason).toBe("config_mismatch");
    expect(abandonedProviderSessions).toContain("sess_drifted_1");

    // 5. Sideband attach failure returns fallback AND abandons providerSessionId.
    const warmRetry = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-parity-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "desktop",
        videoEnabled: false,
      }),
    });
    expect(warmRetry.status).toBe(201);
    const { ticketId: retryTicket } = (await warmRetry.json()) as { ticketId: string };
    failAttach = true;
    const attachFailRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-main",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "desktop-parity-1",
          connectionEpoch: desktop.epoch,
          ticketId: retryTicket,
          providerSessionId: "sess_attach_fail_1",
          surface: "desktop",
        }),
      },
    );
    expect(attachFailRes.status).toBe(200);
    expect(((await attachFailRes.json()) as { fallbackReason: string }).fallbackReason).toBe(
      "sideband_attach_failed",
    );
    expect(abandonedProviderSessions).toContain("sess_attach_fail_1");
    failAttach = false;

    // 6. Deletion preview invalidates warm tickets for the targeted session.
    const warmBeforeDelete = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-parity-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "desktop",
      }),
    });
    expect(warmBeforeDelete.status).toBe(201);
    const { ticketId: preDeleteTicket } = (await warmBeforeDelete.json()) as { ticketId: string };

    const previewRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/history/deletion-previews`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-main",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ scope: { kind: "session", sessionId: "desktop-parity-1" } }),
      },
    );
    expect(previewRes.status).toBe(200);
    expect(fakeClient.revoked).toContain(preDeleteTicket);
    expect(instantConnect.peek("desktop-parity-1")).toBeNull();

    // 7. Replaced 201 ticket is immediately revoked as unreachable.
    const warmReplaced = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-parity-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "desktop",
      }),
    });
    expect(warmReplaced.status).toBe(201);
    const { ticketId: origTicket } = (await warmReplaced.json()) as { ticketId: string };
    await runtime.handleInstantConnectTicketReplaced({
      sessionId: "desktop-parity-1",
      previousTicketId: origTicket,
      ticket: { id: "conn_replaced_unreachable_1" },
    });
    expect(fakeClient.revoked).toContain("conn_replaced_unreachable_1");

    // 8. voiceCallId mismatch on activate falls back cleanly WITHOUT abandoning unverified providerSessionId.
    const phoneCallA = "22222222-2222-4222-8222-222222222222";
    const phoneCallB = "33333333-3333-4333-8333-333333333333";
    const phone = await connectSession(runtime.port!, {
      token: "phone-a",
      sessionId: "phone-callid-1",
      owner: "android",
      voiceCallId: phoneCallB,
    });
    const warmPhone = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer phone-a", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "phone-callid-1",
        voiceCallId: phoneCallA,
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "android",
      }),
    });
    expect(warmPhone.status).toBe(201);
    const { ticketId: phoneTicket } = (await warmPhone.json()) as { ticketId: string };
    const mismatchCallIdRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: { Authorization: "Bearer phone-a", "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "phone-callid-1",
          connectionEpoch: phone.epoch,
          ticketId: phoneTicket,
          providerSessionId: "sess_callid_mismatch",
          surface: "android",
          voiceCallId: phoneCallB,
        }),
      },
    );
    expect(mismatchCallIdRes.status).toBe(200);
    expect(((await mismatchCallIdRes.json()) as { fallbackReason: string }).fallbackReason).toBe(
      "config_mismatch",
    );
    expect(abandonedProviderSessions).not.toContain("sess_callid_mismatch");
  });

  test("scopes call-latency telemetry routes by principal and surface (P2 #15)", async () => {
    const ledger = new Ledger(":memory:");
    const fakeClient = fakeInstantConnectClient();
    const instantConnect = new InstantConnectManager({ client: fakeClient.client });
    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin") return { kind: "admin" };
        if (auth === "Bearer phone-a") return { kind: "device", deviceId: "phone-a" };
        return false;
      },
    });
    closers.push(() => runtime.close());

    await connectSession(runtime.port!, {
      token: "phone-a",
      sessionId: "phone-telemetry-1",
      owner: "android",
    });

    // Paired device cannot submit desktop surface telemetry (403).
    const desktopFromDevice = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency`,
      {
        method: "POST",
        headers: { Authorization: "Bearer phone-a", "Content-Type": "application/json" },
        body: JSON.stringify({
          surface: "desktop",
          connectMode: "direct",
          recordedAt: new Date().toISOString(),
          tapToSessionStartedMs: 500,
        }),
      },
    );
    expect(desktopFromDevice.status).toBe(403);

    // Paired device can submit android telemetry for its own session (201).
    const androidFromDevice = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency`,
      {
        method: "POST",
        headers: { Authorization: "Bearer phone-a", "Content-Type": "application/json" },
        body: JSON.stringify({
          voiceSessionId: "phone-telemetry-1",
          surface: "android",
          connectMode: "instant_connect",
          recordedAt: new Date().toISOString(),
          tapToSessionStartedMs: 250,
        }),
      },
    );
    expect(androidFromDevice.status).toBe(201);

    // Paired device cannot read GET /v1/telemetry/call-latency (403).
    const getFromDevice = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency`,
      { headers: { Authorization: "Bearer phone-a" } },
    );
    expect(getFromDevice.status).toBe(403);

    // Admin can read GET /v1/telemetry/call-latency (200).
    const getFromAdmin = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency?surface=android`,
      { headers: { Authorization: "Bearer admin" } },
    );
    expect(getFromAdmin.status).toBe(200);
    expect(((await getFromAdmin.json()) as { sampleCount: number }).sampleCount).toBe(1);
  });

  test("keeps ZERO private briefing/dialogue/tasks in pre-warmed tickets, pushes fresh private context only after authenticated activate, and reports honest 404 revocations (Item #2)", async () => {
    const ledger = new Ledger(":memory:");
    const baseFake = fakeInstantConnectClient();
    const client404: InstantConnectClientLike = {
      ...baseFake.client,
      async revokeTicket(ticketId) {
        baseFake.revoked.push(ticketId);
        return {
          ticketId,
          revoked: false,
          confirmedAtProvider: false,
          unsupportedByProvider: true,
          alreadyGone: false,
          status: 404,
        };
      },
    };
    const instantConnect = new InstantConnectManager({ client: client404 });
    const attachInputs: Array<{
      providerSessionId: string;
      warmedBriefing?: unknown;
      currentBriefing?: unknown;
    }> = [];

    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      liveContextFixture: {
        personalReferenceText: "SECRET_PERSONAL_NOTE: Private medical appointment Tuesday 15:00",
        learnedProcedures: [],
        hindsightStartupMemories: [
          {
            text: "SECRET_MEMORY_FACT: Bex prefers oat cortados at Café Sol",
            domain: "private:kate",
          },
        ],
        hindsightRecallEntries: [],
        calendarEvents: [],
        t3Threads: [],
        reminders: [],
        seededEpisodes: [],
      },
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
      openAiRealtime: {
        createCall: async () => ({ answerSdp: "v=0\r\n", providerSessionId: "sess_direct" }),
        attachInstantConnectCall: async (input) => {
          attachInputs.push({
            providerSessionId: input.providerSessionId,
            warmedBriefing: input.warmedBriefing,
            currentBriefing: input.currentBriefing,
          });
          return {
            providerSessionId: input.providerSessionId,
            sidebandUrl: `wss://api.openai.com/v1/live/sessions/${input.providerSessionId}/attach`,
            briefingDeltaSent: 1,
            briefingDeltaTruncated: false,
          };
        },
        closeCall() {},
        closeAll() {},
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {},
      },
    });
    closers.push(() => runtime.close());

    const desktop = await connectSession(runtime.port!, {
      token: "admin",
      sessionId: "desktop-private-1",
      owner: "desktop",
      clientId: "desktop-main",
    });

    // Seed private dialogue and private task before warming.
    ledger.appendEvent("desktop-private-1", desktop.epoch, {
      eventId: crypto.randomUUID(),
      source: "openai",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "t-priv-1", text: "SECRET_DIALOGUE: Wire $42k to escrow tomorrow" },
    });
    ledger.appendEvent("desktop-private-1", desktop.epoch, {
      eventId: crypto.randomUUID(),
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-priv-1",
      type: "TaskAccepted",
      payload: { title: "SECRET_TASK_TITLE: Prepare tax filing packet" },
    });
    ledger.appendEvent("desktop-private-1", desktop.epoch, {
      eventId: crypto.randomUUID(),
      source: "operator",
      ingestionPolicy: "eligible",
      taskId: "task-priv-1",
      type: "TaskCompleted",
      payload: { summary: "SECRET_TASK_SUMMARY: CPA PDF ready for review" },
    });

    // 1. Pre-warm ticket: payload sent to OpenAI POST /v1/live/connections MUST contain ZERO private context!
    const warmRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-private-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "desktop",
        videoEnabled: true,
      }),
    });
    expect(warmRes.status).toBe(201);
    const { ticketId } = (await warmRes.json()) as { ticketId: string };
    const serializedWarmPayload = JSON.stringify(baseFake.created.at(-1)?.session ?? {});
    expect(serializedWarmPayload).not.toContain("SECRET_PERSONAL_NOTE");
    expect(serializedWarmPayload).not.toContain("SECRET_MEMORY_FACT");
    expect(serializedWarmPayload).not.toContain("SECRET_DIALOGUE");
    expect(serializedWarmPayload).not.toContain("SECRET_TASK_TITLE");
    expect(serializedWarmPayload).not.toContain("SECRET_TASK_SUMMARY");

    // 2. Add another dialogue turn AFTER warmup; activate must still succeed and push ALL fresh private context!
    ledger.appendEvent("desktop-private-1", desktop.epoch, {
      eventId: crypto.randomUUID(),
      source: "openai",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: "t-priv-2", text: "SECRET_DIALOGUE_LATER: Also check passport renewal" },
    });

    const activateRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-main",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "desktop-private-1",
          connectionEpoch: desktop.epoch,
          ticketId,
          providerSessionId: "sess_private_live_1",
          surface: "desktop",
        }),
      },
    );
    expect(activateRes.status).toBe(200);
    const activated = (await activateRes.json()) as { ok: boolean; briefingDeltaSent: number };
    expect(activated.ok).toBe(true);
    expect(activated.briefingDeltaSent).toBe(1);
    expect(attachInputs).toHaveLength(1);
    expect(attachInputs[0]?.warmedBriefing).toBe("");
    const deliveredContext = JSON.stringify(attachInputs[0]?.currentBriefing ?? {});
    expect(deliveredContext).toContain("SECRET_PERSONAL_NOTE");
    expect(deliveredContext).toContain("SECRET_MEMORY_FACT");
    expect(deliveredContext).toContain("SECRET_DIALOGUE");
    expect(deliveredContext).toContain("SECRET_DIALOGUE_LATER");
    expect(deliveredContext).toContain("SECRET_TASK_TITLE");
    expect(deliveredContext).toContain("SECRET_TASK_SUMMARY");

    // 3. Honest 404 revocation on a separate session: DELETE returns HTTP 200 with
    // invalidatedLocally=true, revokedAtProvider=false, unsupportedByProvider=true, revoked=false!
    await connectSession(runtime.port!, {
      token: "admin",
      sessionId: "desktop-404-rev",
      owner: "desktop",
      clientId: "desktop-404",
    });
    const warm404 = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-404-rev",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        surface: "desktop",
      }),
    });
    expect(warm404.status).toBe(201);
    const { ticketId: ticket404 } = (await warm404.json()) as { ticketId: string };
    const del404 = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/${ticket404}`,
      {
        method: "DELETE",
        headers: { Authorization: "Bearer admin" },
      },
    );
    expect(del404.status).toBe(200);
    expect(await del404.json()).toEqual({
      ticketId: ticket404,
      revoked: false,
      invalidatedLocally: true,
      revokedAtProvider: false,
      unsupportedByProvider: true,
      alreadyGone: false,
      status: 404,
    });
    expect(instantConnect.peekTicket(ticket404)).toBeNull();
    expect(instantConnect.listUnconfirmedRevocations()).toMatchObject([
      {
        ticketId: ticket404,
        sessionId: "desktop-404-rev",
        unsupportedByProvider: true,
        retryable: false,
        status: 404,
      },
    ]);
  });

  test("never calls abandonProviderSession for foreign or unknown ticketId during activate (Item #2)", async () => {
    const ledger = new Ledger(":memory:");
    const fakeClient = fakeInstantConnectClient();
    const instantConnect = new InstantConnectManager({ client: fakeClient.client });
    const abandonedProviderSessions: string[] = [];

    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin") return { kind: "admin" };
        if (auth === "Bearer phone-a") return { kind: "device", deviceId: "phone-a" };
        if (auth === "Bearer phone-b") return { kind: "device", deviceId: "phone-b" };
        return false;
      },
      openAiRealtime: {
        abandonProviderSession: async (providerSessionId) => {
          abandonedProviderSessions.push(providerSessionId);
        },
        createCall: async () => ({ answerSdp: "v=0\r\n", providerSessionId: "sess_1" }),
        attachInstantConnectCall: async (input) => ({
          providerSessionId: input.providerSessionId,
          sidebandUrl: `wss://api.openai.com/v1/live/sessions/${input.providerSessionId}/attach`,
          briefingDeltaSent: 0,
          briefingDeltaTruncated: false,
        }),
        closeCall() {},
        closeAll() {},
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {},
      },
    });
    closers.push(() => runtime.close());

    const desktop = await connectSession(runtime.port!, {
      token: "admin",
      sessionId: "desktop-guard-1",
      owner: "desktop",
      clientId: "desktop-main",
    });
    const phoneA = await connectSession(runtime.port!, {
      token: "phone-a",
      sessionId: "phone-a-guard",
      owner: "android",
    });
    const phoneB = await connectSession(runtime.port!, {
      token: "phone-b",
      sessionId: "phone-b-guard",
      owner: "android",
    });

    // Warm Desktop ticket on desktop-guard-1 and phone-a ticket on phone-a-guard.
    const warmDesktop = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-guard-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        surface: "desktop",
      }),
    });
    const { ticketId: desktopTicket } = (await warmDesktop.json()) as { ticketId: string };

    const warmPhoneA = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer phone-a", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "phone-a-guard",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        surface: "android",
      }),
    });
    const { ticketId: phoneATicket } = (await warmPhoneA.json()) as { ticketId: string };

    // 1. Foreign ticketId (phone-b supplies phone-a's ticketId + arbitrary victim providerSessionId) -> 403, ZERO abandon calls!
    const foreignRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: { Authorization: "Bearer phone-b", "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "phone-b-guard",
          connectionEpoch: phoneB.epoch,
          ticketId: phoneATicket,
          providerSessionId: "sess_victim_live_foreign",
          surface: "android",
        }),
      },
    );
    expect(foreignRes.status).toBe(403);
    expect(abandonedProviderSessions).toEqual([]);
    // phone-a's ticket must remain warm and untouched!
    expect(instantConnect.peekTicket(phoneATicket)?.ticketId).toBe(phoneATicket);

    // 2. Admin passing a foreign session's ticketId -> 403, ZERO abandon calls!
    const crossSessionRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-main",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "desktop-guard-1",
          connectionEpoch: desktop.epoch,
          ticketId: phoneATicket,
          providerSessionId: "sess_victim_live_cross",
          surface: "desktop",
        }),
      },
    );
    expect(crossSessionRes.status).toBe(403);
    expect(abandonedProviderSessions).toEqual([]);

    // 3. Unknown ticketId + arbitrary victim providerSessionId -> fallback, ZERO abandon calls!
    const unknownRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: { Authorization: "Bearer phone-a", "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "phone-a-guard",
          connectionEpoch: phoneA.epoch,
          ticketId: "conn_ticket_fabricated_999",
          providerSessionId: "sess_victim_live_unknown",
          surface: "android",
        }),
      },
    );
    expect(unknownRes.status).toBe(200);
    expect(((await unknownRes.json()) as { ok: boolean }).ok).toBe(false);
    expect(abandonedProviderSessions).toEqual([]);
    // Both real warm tickets are still intact!
    expect(instantConnect.peekTicket(desktopTicket)?.ticketId).toBe(desktopTicket);
    expect(instantConnect.peekTicket(phoneATicket)?.ticketId).toBe(phoneATicket);
  });

  test("keeps Desktop, Android, iPad, and Watch simultaneously warm on one session and scopes device revocation vs session invalidation (Item #8)", async () => {
    const ledger = new Ledger(":memory:");
    const fakeClient = fakeInstantConnectClient();
    const instantConnect = new InstantConnectManager({ client: fakeClient.client });

    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      revokeInstantConnectTicket: (ticketId) => fakeClient.client.revokeTicket(ticketId),
      revokeAndroidDevice: (deviceId) => ({ deviceId, revoked: true }),
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin") return { kind: "admin" };
        if (auth === "Bearer phone-1") return { kind: "device", deviceId: "phone-1" };
        return false;
      },
      openAiRealtime: {
        createCall: async () => ({ answerSdp: "v=0\r\n", providerSessionId: "sess_1" }),
        attachInstantConnectCall: async (input) => ({
          providerSessionId: input.providerSessionId,
          sidebandUrl: `wss://api.openai.com/v1/live/sessions/${input.providerSessionId}/attach`,
          briefingDeltaSent: 0,
          briefingDeltaTruncated: false,
        }),
        closeCall() {},
        closeAll() {},
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {},
      },
    });
    closers.push(() => runtime.close());

    // Create a session accessible to phone-1 (and admin for Desktop/iPad surfaces).
    await connectSession(runtime.port!, {
      token: "phone-1",
      sessionId: "shared-parent-1",
      owner: "android",
    });

    // 1. Warm Desktop (admin, desktop, video), Android (device:phone-1, android, video),
    // iPad (admin, ios, video), and Watch (device:phone-1, watch, audio) on the SAME sessionId!
    const warmDesktop = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "shared-parent-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        surface: "desktop",
        videoEnabled: true,
      }),
    });
    expect(warmDesktop.status).toBe(201);
    const { ticketId: desktopTicket } = (await warmDesktop.json()) as { ticketId: string };

    const warmAndroid = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer phone-1", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "shared-parent-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        surface: "android",
        videoEnabled: true,
      }),
    });
    expect(warmAndroid.status).toBe(201);
    const { ticketId: androidTicket } = (await warmAndroid.json()) as { ticketId: string };

    const warmIpad = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "shared-parent-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        surface: "ios",
        videoEnabled: true,
      }),
    });
    expect(warmIpad.status).toBe(201);
    const { ticketId: ipadTicket } = (await warmIpad.json()) as { ticketId: string };

    const warmWatch = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer phone-1", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "shared-parent-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        surface: "watch",
        audioOnly: true,
      }),
    });
    expect(warmWatch.status).toBe(201);
    const { ticketId: watchTicket } = (await warmWatch.json()) as { ticketId: string };

    expect(instantConnect.listSessionTickets("shared-parent-1")).toHaveLength(4);
    expect(fakeClient.revoked).toEqual([]);

    // 2. Re-warming Watch replaces ONLY Watch and does NOT evict Desktop, Android, or iPad!
    const rewarmWatch = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer phone-1", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "shared-parent-1",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        surface: "watch",
        audioOnly: true,
      }),
    });
    expect(rewarmWatch.status).toBe(201);
    const { ticketId: watchTicket2 } = (await rewarmWatch.json()) as { ticketId: string };
    expect(fakeClient.revoked).toEqual([watchTicket]);
    expect(instantConnect.listSessionTickets("shared-parent-1")).toHaveLength(4);
    expect(instantConnect.peekTicket(desktopTicket)?.ticketId).toBe(desktopTicket);
    expect(instantConnect.peekTicket(androidTicket)?.ticketId).toBe(androidTicket);
    expect(instantConnect.peekTicket(ipadTicket)?.ticketId).toBe(ipadTicket);
    expect(instantConnect.peekTicket(watchTicket2)?.ticketId).toBe(watchTicket2);

    // 3. Revoking phone-1 invalidates ONLY Android & Watch while Desktop and iPad stay warm and activatable!
    const revokePhoneRes = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/android/devices/phone-1`,
      {
        method: "DELETE",
        headers: { Authorization: "Bearer admin" },
      },
    );
    expect(revokePhoneRes.status).toBe(200);
    expect(fakeClient.revoked).toContain(androidTicket);
    expect(fakeClient.revoked).toContain(watchTicket2);
    expect(fakeClient.revoked).not.toContain(desktopTicket);
    expect(fakeClient.revoked).not.toContain(ipadTicket);
    expect(instantConnect.peekTicket(androidTicket)).toBeNull();
    expect(instantConnect.peekTicket(watchTicket2)).toBeNull();
    expect(instantConnect.peekTicket(desktopTicket)?.ticketId).toBe(desktopTicket);
    expect(instantConnect.peekTicket(ipadTicket)?.ticketId).toBe(ipadTicket);

    // 4. Settings change invalidates ALL remaining warm tickets on the session (Desktop + iPad)!
    const defaults = ledger.defaultSettings();
    const patchRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/settings/defaults`, {
      method: "PATCH",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        expectedRevision: defaults.revision,
        settings: defaults.settings,
      }),
    });
    expect(patchRes.status).toBe(200);
    await Bun.sleep(20);
    expect(fakeClient.revoked).toContain(desktopTicket);
    expect(fakeClient.revoked).toContain(ipadTicket);
    expect(instantConnect.listSessionTickets("shared-parent-1")).toEqual([]);
  });
});
