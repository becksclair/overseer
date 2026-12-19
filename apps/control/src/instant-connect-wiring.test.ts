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

    // 2. Another device cannot revoke phone-a's ticket (403).
    const forbiddenDelete = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/${warmWatchBody.ticketId}`,
      {
        method: "DELETE",
        headers: { Authorization: "Bearer other-phone" },
      },
    );
    expect(forbiddenDelete.status).toBe(403);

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
});
