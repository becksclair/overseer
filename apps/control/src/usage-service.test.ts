import { expect, test } from "bun:test";
import { roundTrip } from "@overseer/test-support";
import {
  callCostUpdatedControlMessageSchema,
  callUsageRollupSchema,
  monthlyUsageRollupSchema,
  type CallCostUpdatedControlMessage,
} from "@overseer/protocol";
import { createAnalysisToolBinding } from "./analysis-tools.ts";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";

const ADMIN_TOKEN = "usage-test-admin-token";

async function openSocket(url: string, sessionId: string) {
  const ws = new WebSocket(url, {
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  } as unknown as string[]);
  const messages: Record<string, unknown>[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WebSocket handshake timed out")), 5_000);
    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner: "desktop",
        }),
      );
    });
    ws.addEventListener("message", (event) => {
      const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      messages.push(parsed);
      if (parsed.type === "session") {
        clearTimeout(timer);
        resolve();
      }
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("WebSocket error"));
    });
  });
  return { ws, messages };
}

test("/v1/usage, /v1/sessions/:id/usage, and session-scoped CallCostUpdated WS broadcast", async () => {
  const ledger = new Ledger(":memory:");
  const service = createControlService({
    ledger,
    port: 0,
    hasPendingCallUsage: (sid, id) => sid === "sess-a" && id === "call-a",
    authenticate: (request) =>
      request.headers.get("authorization") === `Bearer ${ADMIN_TOKEN}` ? { kind: "admin" } : false,
  });
  const baseUrl = `http://127.0.0.1:${service.port}`;
  const wsUrl = `ws://127.0.0.1:${service.port}/v1/control`;
  const headers = { Authorization: `Bearer ${ADMIN_TOKEN}` };

  try {
    ledger.usage.upsertVoiceUsage({
      voiceSessionId: "sess-a",
      logicalCallId: "call-a",
      providerSessionId: "live-1",
      activeSeconds: 120,
      pausedSeconds: 24,
      firstSeenAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:03:00.000Z",
    });
    ledger.usage.recordLlmUsage({
      voiceSessionId: "sess-a",
      logicalCallId: "call-a",
      threadId: "sess-a/1",
      surface: "brain",
      provider: "fireworks",
      model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
      inputTokens: 100_000,
      cachedInputTokens: 200_000,
      outputTokens: 10_000,
      createdAt: "2026-12-10T10:01:00.000Z",
    });
    ledger.usage.recordLlmUsage({
      voiceSessionId: "sess-a",
      logicalCallId: "call-a",
      threadId: "sess-a/1",
      surface: "compaction",
      provider: "fireworks",
      model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
      inputTokens: 50_000,
      outputTokens: 2_000,
      createdAt: "2026-12-10T10:02:00.000Z",
    });

    const monthlyRes = await fetch(`${baseUrl}/v1/usage?month=2026-12`, { headers });
    expect(monthlyRes.status).toBe(200);
    const monthly = monthlyUsageRollupSchema.parse(await monthlyRes.json());
    expect(monthly.month).toBe("2026-12");
    expect(monthly.voiceCostUsd).toBe(0.12);
    expect(monthly.voicePausedSeconds).toBe(60);
    expect(monthly.surfaces.brain.compactionCostUsd).toBe(0.02175);
    expect(monthly.totalCostUsd).toBe(0.19575);

    const badMonthRes = await fetch(`${baseUrl}/v1/usage?month=2026-13`, { headers });
    expect(badMonthRes.status).toBe(400);

    const defaultMonthRes = await fetch(`${baseUrl}/v1/usage`, { headers });
    expect(defaultMonthRes.status).toBe(200);
    const defaultMonthly = monthlyUsageRollupSchema.parse(await defaultMonthRes.json());
    expect(defaultMonthly.availableMonths).toContain("2026-12");

    const sessionRes = await fetch(`${baseUrl}/v1/sessions/sess-a/usage`, { headers });
    expect(sessionRes.status).toBe(200);
    const callRollup = callUsageRollupSchema.parse(await sessionRes.json());
    expect(callRollup.voiceSessionId).toBe("sess-a");
    expect(callRollup.totalCostUsd).toBe(0.19575);

    const sockA = await openSocket(wsUrl, "sess-a");
    const sockB = await openSocket(wsUrl, "sess-b");
    try {
      service.broadcastCallCostUpdated("sess-a", "call-a");
      for (const { ws } of [sockA, sockB]) await roundTrip(ws);
      const updatesA = sockA.messages.filter(
        (m) => m.type === "CallCostUpdated",
      ) as CallCostUpdatedControlMessage[];
      const updatesB = sockB.messages.filter((m) => m.type === "CallCostUpdated");
      expect(updatesA).toHaveLength(1);
      expect(updatesB).toHaveLength(0);
      const parsed = callCostUpdatedControlMessageSchema.parse(updatesA[0]);
      expect(parsed.voiceSessionId).toBe("sess-a");
      expect(parsed.rollup.totalCostUsd).toBe(0.19575);
      expect(parsed.rollup.costBasis?.missing).toBe(1);
    } finally {
      sockA.ws.close();
      sockB.ws.close();
    }
  } finally {
    await service.close();
    ledger.close();
  }
});

test("Analysis Mode inspect_usage_cost reports call and monthly rollups and rejects invalid month", async () => {
  const ledger = new Ledger(":memory:");
  try {
    ledger.usage.upsertVoiceUsage({
      voiceSessionId: "sess-analysis",
      providerSessionId: "live-1",
      activeSeconds: 60,
      pausedSeconds: 0,
      firstSeenAt: "2026-12-17T10:00:00.000Z",
      updatedAt: "2026-12-17T10:01:00.000Z",
    });
    ledger.usage.recordLlmUsage({
      voiceSessionId: "sess-analysis",
      surface: "brain",
      provider: "openai-codex",
      model: "gpt-6.1-terra",
      inputTokens: 5_000,
      outputTokens: 1_000,
      createdAt: "2026-12-17T10:00:30.000Z",
    });

    const binding = createAnalysisToolBinding({
      sessionId: "sess-analysis",
      now: () => Date.parse("2026-12-17T12:00:00.000Z"),
      usage: {
        callRollup: (sid) => ledger.usage.callRollup(sid),
        monthlyRollup: (month) => ledger.usage.monthlyRollup(month),
      },
      getSessionState: () => ({
        sessionId: "sess-analysis",
        analysisMode: true,
        standby: false,
        desktopAccess: { mode: "off", expired: false, held: false },
        camera: { active: false },
        tasks: {},
        availableReplayTools: [],
      }),
    });

    const result = (await binding.invoke("inspect_usage_cost", {}, { toolCallId: "tc-1" })) as {
      available: boolean;
      call: { totalCostUsd: number; subscriptionTokens: number };
      monthly: { month: string; totalCostUsd: number };
    };
    expect(result.available).toBe(true);
    expect(result.call.totalCostUsd).toBe(0.05);
    expect(result.call.subscriptionTokens).toBe(6_000);
    expect(result.monthly.month).toBe("2026-12");
    expect(result.monthly.totalCostUsd).toBe(0.05);

    const invalid = (await binding.invoke(
      "inspect_usage_cost",
      { month: "bad" },
      { toolCallId: "tc-2" },
    )) as {
      ok: boolean;
      code: string;
    };
    expect(invalid.ok).toBe(false);
    expect(invalid.code).toBe("INVALID_ARGUMENTS");
  } finally {
    ledger.close();
  }
});

test("/v1/sessions/:id/usage enforces device session authorization while keeping /v1/usage readable", async () => {
  const ledger = new Ledger(":memory:");
  const deviceA = "11111111-1111-4111-8111-111111111111";
  const deviceB = "22222222-2222-4222-8222-222222222222";
  const tokenA = "device-a-token";
  const service = createControlService({
    ledger,
    port: 0,
    authenticate: (request) => {
      const auth = request.headers.get("authorization");
      if (auth === `Bearer ${ADMIN_TOKEN}`) return { kind: "admin" };
      if (auth === `Bearer ${tokenA}`) return { kind: "device", deviceId: deviceA };
      return false;
    },
  });
  const baseUrl = `http://127.0.0.1:${service.port}`;
  const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}` };
  const deviceAHeaders = { Authorization: `Bearer ${tokenA}` };

  try {
    ledger.startSessionConnection("desktop-sess", "openai", "desktop");
    ledger.startSessionConnection("device-a-sess", "openai", "android", undefined, deviceA);
    ledger.startSessionConnection("device-b-sess", "openai", "android", undefined, deviceB);
    ledger.usage.recordLlmUsage({
      voiceSessionId: "device-a-sess",
      surface: "brain",
      provider: "fireworks",
      model: "deepseek-v4p1-flash-1214",
      inputTokens: 100_000,
      outputTokens: 10_000,
      createdAt: "2026-12-17T10:00:00.000Z",
    });

    // Enrolled device can read monthly summary and its own session usage.
    expect(
      (await fetch(`${baseUrl}/v1/usage?month=2026-12`, { headers: deviceAHeaders })).status,
    ).toBe(200);
    const ownRes = await fetch(`${baseUrl}/v1/sessions/device-a-sess/usage`, {
      headers: deviceAHeaders,
    });
    expect(ownRes.status).toBe(200);
    expect(callUsageRollupSchema.parse(await ownRes.json()).voiceSessionId).toBe("device-a-sess");

    // Enrolled device is forbidden from desktop, other-device, and unknown/deleted sessions.
    expect(
      (await fetch(`${baseUrl}/v1/sessions/desktop-sess/usage`, { headers: deviceAHeaders }))
        .status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/v1/sessions/device-b-sess/usage`, { headers: deviceAHeaders }))
        .status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/v1/sessions/unknown-sess/usage`, { headers: deviceAHeaders }))
        .status,
    ).toBe(403);

    // Admin retains access to all sessions.
    expect(
      (await fetch(`${baseUrl}/v1/sessions/desktop-sess/usage`, { headers: adminHeaders })).status,
    ).toBe(200);
    expect(
      (await fetch(`${baseUrl}/v1/sessions/device-b-sess/usage`, { headers: adminHeaders })).status,
    ).toBe(200);
  } finally {
    await service.close();
    ledger.close();
  }
});

test("mobile recovery has no receipt, repeated final hangups reconcile only the originating call", async () => {
  const ledger = new Ledger(":memory:");
  const deviceId = "fixture-device",
    sessionId = "shared",
    voiceCallId = crypto.randomUUID();
  let pending = true;
  const service = createControlService({
    ledger,
    port: 0,
    authenticate: () => ({ kind: "device", deviceId }),
    endOpenAiCall: () => ({ closed: true }),
    hasPendingCallUsage: (sid, id) => pending && sid === sessionId && id === voiceCallId,
  });
  const base = `http://127.0.0.1:${service.port}/v1`;
  try {
    const connectionEpoch = ledger.startSessionConnection(
      sessionId,
      "openai",
      "android",
      undefined,
      deviceId,
    );
    const hangup = async (reason?: string, includeCallCostText = false) =>
      (
        await fetch(base + "/openai/calls", {
          method: "DELETE",
          body: JSON.stringify({
            sessionId,
            connectionEpoch,
            voiceCallId,
            reason,
            includeCallCostText,
          }),
        })
      ).json();
    const leg = { voiceSessionId: sessionId, logicalCallId: voiceCallId, activeSeconds: 15 };
    ledger.usage.upsertVoiceUsage({ ...leg, providerSessionId: "one" });
    expect(await hangup("media-recovery", true)).toEqual({ closed: true });
    ledger.usage.upsertVoiceUsage({ ...leg, providerSessionId: "two" });
    ledger.usage.upsertVoiceUsage({
      ...leg,
      providerSessionId: "other",
      logicalCallId: "elsewhere",
    });
    expect(await hangup(undefined, true)).toMatchObject({
      callCostText: "Call cost · ~$0.03 · partial  Voice ~$0.03  Brain & tools Unavailable",
      rollup: { totalCostUsd: 0.025, costBasis: { missing: 1 } },
    });
    ledger.usage.recordLlmUsage({
      ...leg,
      inputTokens: 0,
      outputTokens: 0,
      surface: "ephemeral",
      provider: "fireworks",
      model: "fixture",
      reportedCostUsd: 0.0004295,
    });
    pending = false;
    const final = callUsageRollupSchema.parse(
      await (await fetch(base + `/sessions/${sessionId}/usage?callId=${voiceCallId}`)).json(),
    );
    expect(final.totalCostUsd).toBe(0.0254295);
    expect(final.voice.providerSessionCount).toBe(2);
    expect(await hangup()).toEqual({ closed: true, rollup: final });
    expect(await hangup(undefined, true)).toEqual({
      closed: true,
      rollup: final,
      callCostText: "Call cost · ~$0.03  Voice ~$0.03  Brain & tools < $0.01",
    });
  } finally {
    await service.close();
    ledger.close();
  }
});
