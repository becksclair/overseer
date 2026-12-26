import { until } from "@overseer/test-support";
import { afterEach, expect, test } from "bun:test";
import type { OperatorContract, OperatorManagerContract } from "@overseer/operator-contract";
import { LiveCreditsExhausted, LiveSessionRateLimit } from "@overseer/provider-openai";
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

async function connectSession(
  port: number,
  options: {
    token: string;
    sessionId: string;
    owner: "desktop" | "android";
    clientId?: string;
    resume?: boolean;
    calendar?: boolean;
    voiceCallId?: string;
  },
) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/control`, {
    headers: {
      Authorization: `Bearer ${options.token}`,
      ...(options.clientId ? { "x-client-id": options.clientId } : {}),
    },
  } as never);
  let calendar = false;
  const ready = Promise.withResolvers<number>();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type: string;
      connectionEpoch?: number;
      message?: string;
      callCalendar?: number;
    };
    if (message.type === "session" && typeof message.connectionEpoch === "number") {
      calendar = message.callCalendar === 1;
      ready.resolve(message.connectionEpoch);
    }
    if (message.type === "error") {
      ready.reject(new Error(message.message ?? String(data)));
    }
  });
  await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
  socket.send(
    JSON.stringify({
      type: options.resume ? "resume" : "start",
      ...(options.resume && { afterSequence: 0 }),
      sessionId: options.sessionId,
      provider: "openai",
      owner: options.owner,
      ...(options.calendar && {
        callCalendar: 1,
        callDevice: { kind: "phone", name: "Test phone", timeZone: "Europe/Madrid" },
      }),
      ...(options.voiceCallId ? { voiceCallId: options.voiceCallId } : {}),
    }),
  );
  const epoch = await ready.promise;
  closers.push(async () => {
    socket.close();
  });
  return { socket, epoch, calendar };
}

test("negotiated calendar follows only the matching private device call and epoch", async () => {
  const ledger = new Ledger(":memory:");
  const delivered: string[] = [];
  const resumed = Promise.withResolvers<void>();
  const cleared = Promise.withResolvers<void>();
  const coverage: string[][] = [];
  let instructions = "";
  const runtime = await createOperatorRuntime({
    port: 0,
    ledger,
    operators: fakeOperators(),
    authenticate: (request) =>
      request.headers.get("authorization") === "Bearer phone"
        ? { kind: "device", deviceId: "phone-a" }
        : false,
    openAiRealtime: {
      setOwnerBriefingCoverage(_, areas) {
        coverage.push([...areas]);
      },
      async createCall({ persona }) {
        instructions = persona.effectiveLiveInstructions;
        return { providerSessionId: "live_mobile", answerSdp: "v=0\r\n" };
      },
      closeCall() {},
      closeAll() {},
      waitUntilConnected: async () => {},
      sendFunctionOutput: async () => {},
      addBackground(input) {
        if (!input.brief.includes("Device calendar")) return;
        expect(input.trust).toBe("untrusted");
        expect(input.volatile).toBeTrue();
        expect(input.isCurrent?.()).toBeTrue();
        input.onSent?.();
        delivered.push(input.brief);
        if (delivered.length === 1) resumed.resolve();
        else cleared.resolve();
      },
    },
  });
  closers.push(() => runtime.close());
  const sessionId = "mobile-calendar";
  const voiceCallId = crypto.randomUUID();
  const settings = {
    token: "phone",
    sessionId,
    owner: "android" as const,
    voiceCallId,
    calendar: true,
  };
  const mobile = await connectSession(runtime.port!, settings);
  expect(mobile.calendar).toBeTrue();
  const send = (socket: WebSocket, epoch: number, title: string) =>
    socket.send(
      JSON.stringify({
        type: "call.calendar",
        sessionId,
        connectionEpoch: epoch,
        events: [
          {
            title,
            allDay: false,
            start: new Date().toISOString(),
            endExclusive: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      }),
    );
  send(mobile.socket, mobile.epoch + 1, "Wrong epoch");
  send(mobile.socket, mobile.epoch, "Lunch with a friend");
  const result = await fetch("http://127.0.0.1:" + runtime.port + "/v1/openai/calls", {
    method: "POST",
    headers: { authorization: "Bearer phone", "content-type": "application/json" },
    body: JSON.stringify({
      sessionId,
      connectionEpoch: mobile.epoch,
      voiceCallId,
      sdp: "v=0\r\n",
    }),
  });
  expect(result.status).toBe(200);
  await result.body?.cancel();
  expect(instructions).toContain("Lunch with a friend");
  expect(coverage.at(-1)).toContain("calendar");
  const next = await connectSession(runtime.port!, { ...settings, resume: true });
  expect(next.calendar).toBeTrue();
  send(next.socket, mobile.epoch, "Replaced connection");
  send(next.socket, next.epoch, "Changed plan");
  await resumed.promise;
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatch(
    /New: .*Changed plan\n- Cancelled or taken off the calendar: .*Lunch with a friend/u,
  );
  const empty = await connectSession(runtime.port!, { ...settings, resume: true });
  empty.socket.send(
    JSON.stringify({
      type: "call.calendar",
      sessionId,
      connectionEpoch: empty.epoch,
      events: [],
    }),
  );
  await cleared.promise;
  expect(delivered[1]).toMatch(/Cancelled or taken off the calendar: .*Changed plan/u);
  // She knows that it is empty, until it is no longer shared.
  expect(coverage.at(-1)).toContain("calendar");
  const disabled = await connectSession(runtime.port!, {
    ...settings,
    calendar: false,
    resume: true,
  });
  expect(disabled.calendar).toBeFalse();
  await until(() => !coverage.at(-1)?.includes("calendar"));
  const noCall = await connectSession(runtime.port!, {
    ...settings,
    sessionId: "control-only",
    voiceCallId: undefined,
  });
  expect(noCall.calendar).toBeFalse();
});

for (const mode of [
  "direct",
  "replacement",
  "another desktop",
  "before admission",
  "rate limited callback",
  "out of credits callback",
  "busy cancellation",
  "unconfirmed",
  "unconfirmed replacement",
])
  test("desktop attempt cleanup: " + mode, async () => {
    const ledger = new Ledger(":memory:");
    let closed = 0;
    let retried = 0;
    let creates = 0;
    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      openAiRealtime: {
        createCall: async () => {
          creates++;
          if (mode === "rate limited callback" && creates === 2)
            throw new LiveSessionRateLimit("30");
          if (mode === "out of credits callback" && creates === 2) throw new LiveCreditsExhausted();
          if (
            mode === "busy cancellation" ||
            mode === "unconfirmed" ||
            (mode === "unconfirmed replacement" && creates === 2)
          ) {
            throw Object.assign(new Error("provider cleanup pending"), {
              code: "provider-hangup-unconfirmed",
              retryHangup: async () => {
                retried++;
              },
            });
          }
          return { answerSdp: "v=0\r\nanswer", providerSessionId: `leg_${creates}` };
        },
        closeCall() {
          closed++;
        },
        closeAll() {},
        waitUntilConnected: async () => {},
        sendFunctionOutput: async () => {},
      },
    });
    closers.push(() => runtime.close());
    const sessionId = "desktop-attempt";
    const desktop = {
      sessionId,
      owner: "desktop" as const,
      clientId: "desktop-main",
      token: "admin",
    };
    const first = await connectSession(runtime.port!, desktop);
    const desktopAttemptId = crypto.randomUUID();
    const post = (path: string, extra: object, method = "POST") =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/openai/${path}`, {
        method,
        headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, connectionEpoch: first.epoch, ...extra }),
      });
    const offer = { dcid: 4, sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" };
    const call = (attempt = desktopAttemptId) =>
      post("calls", { ...offer, desktopAttemptId: attempt });
    const end = (extra: object = {}) => post("calls", { desktopAttemptId, ...extra }, "DELETE");
    if (mode === "before admission") {
      expect(await (await end()).json()).toEqual({ closed: false });
      expect((await call()).ok).toBe(false);
      expect((await call(crypto.randomUUID())).ok).toBe(true);
      return;
    }
    if (mode === "another desktop" || mode.endsWith("replacement")) {
      expect((await call()).ok).toBe(true);
      if (mode.endsWith("replacement")) {
        expect(await (await end({ reason: "media-recovery" })).json()).toEqual({
          closed: true,
        });
        closed = 0;
      } else {
        first.socket.close();
        const other = { ...desktop, clientId: "other-desktop", resume: true };
        await expect(connectSession(runtime.port!, other)).rejects.toThrow("call_elsewhere");
        // The first connection is not the current one any more.
        ledger.resumeSessionConnection(sessionId, "openai", "desktop");
        expect((await end()).ok).toBe(false);
        const resumed = await connectSession(runtime.port!, { ...desktop, resume: true });
        expect(resumed.epoch).toBeGreaterThan(first.epoch);
        expect((await end({ desktopAttemptId: crypto.randomUUID() })).ok).toBe(false);
        expect(closed).toBe(0);
        expect(await (await end()).json()).toMatchObject({
          closed: true,
          rollup: { logicalCallId: desktopAttemptId, costBasis: { missing: 1 } },
        });
        expect(closed).toBe(1);
        return;
      }
    }
    const created = await call();
    if (mode === "busy cancellation" || mode.startsWith("unconfirmed")) {
      expect(created.status).toBe(400);
      const cancelled = crypto.randomUUID();
      if (mode === "busy cancellation") {
        expect((await end({ desktopAttemptId: cancelled })).ok).toBe(false);
        expect(retried).toBe(0);
      }
      expect((await end()).ok).toBe(true);
      expect(retried).toBe(1);
      if (mode === "busy cancellation") {
        await call(cancelled);
        expect(creates).toBe(1);
      }
      return;
    }
    expect(created.ok).toBe(true);
    const lastLeg = `leg_${creates}`;
    await created.body?.cancel();
    expect((await end({ desktopAttemptId: crypto.randomUUID() })).ok).toBe(false);
    expect(closed).toBe(0);
    ledger.usage.upsertVoiceUsage({
      voiceSessionId: sessionId,
      providerSessionId: lastLeg,
      activeSeconds: 60,
    });
    if (mode === "replacement")
      ledger.usage.upsertVoiceUsage({
        voiceSessionId: sessionId,
        providerSessionId: "leg_1",
        pausedSeconds: 12,
      });
    expect(await (await end()).json()).toMatchObject({
      closed: true,
      rollup: {
        logicalCallId: desktopAttemptId,
        totalCostUsd: mode === "replacement" ? 0.06 : 0.05,
        voice: { providerSessionCount: mode === "replacement" ? 2 : 1 },
      },
    });
    if (mode === "rate limited callback" || mode === "out of credits callback") {
      const callback = crypto.randomUUID();
      const refused = await call(callback);
      const limited = mode === "rate limited callback";
      expect(refused.status).toBe(limited ? 429 : 402);
      const { error } = (await refused.json()) as { error: { message: string } };
      expect(error.message).toContain(limited ? "rate limited" : "out of credits");
      const cleanup = await end({ desktopAttemptId: callback });
      expect(cleanup.status).toBe(200);
      expect(await cleanup.json()).toEqual({ closed: false });
    }
    expect(closed).toBe(1);
    if (mode === "direct") expect((await call(crypto.randomUUID())).ok).toBe(true);
  });

test("records how long calls take to connect, and refuses fields it does not know", async () => {
  const ledger = new Ledger(":memory:");
  const runtime = await createOperatorRuntime({
    port: 0,
    ledger,
    operators: fakeOperators(),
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
      recordedAt: new Date().toISOString(),
      unexpectedField: 123,
    }),
  });
  expect(badRes.status).toBe(400);

  const directRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency`, {
    method: "POST",
    headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
    body: JSON.stringify({
      surface: "desktop",
      recordedAt: new Date().toISOString(),
      tapToSessionStartedMs: 900,
      tapToFirstAudioMs: 1200,
    }),
  });
  expect(directRes.status).toBe(201);

  const summaryRes = await fetch(
    `http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency?surface=desktop`,
    { headers: { Authorization: "Bearer admin" } },
  );
  expect(summaryRes.status).toBe(200);
  const summary = (await summaryRes.json()) as {
    sampleCount: number;
    bySurface: Record<string, { sampleCount: number }>;
  };
  expect(summary.sampleCount).toBe(1);
  expect(summary.bySurface.desktop?.sampleCount).toBe(1);
});

test("revoking a device ends its live, dropped and connecting calls, and leaves another device's call alone", async () => {
  const ledger = new Ledger(":memory:");
  const closed: string[] = [];
  let providerClosed: ((sessionId: string, providerSessionId: string) => void) | undefined;
  const connecting = Promise.withResolvers<AbortSignal>();
  const runtime = await createOperatorRuntime({
    port: 0,
    ledger,
    operators: fakeOperators(),
    revokeAndroidDevice: (deviceId) => ({ deviceId, revoked: true }),
    authenticate: (request) => {
      const auth = request.headers.get("authorization");
      if (auth === "Bearer admin") return { kind: "admin" };
      if (auth === "Bearer phone-a") return { kind: "device", deviceId: "phone-a" };
      if (auth === "Bearer phone-b") return { kind: "device", deviceId: "phone-b" };
      return false;
    },
    openAiRealtime: {
      createCall: async ({ voiceSessionId: sessionId, signal }) => {
        if (sessionId === "a-connecting") {
          connecting.resolve(signal!);
          await new Promise<void>((resolve) =>
            signal!.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        return { answerSdp: "v=0\r\n", providerSessionId: `sess_${sessionId}` };
      },
      closeCall: (sessionId) => void closed.push(sessionId),
      setCallClosedObserver: (observer) => {
        providerClosed = observer;
      },
      closeAll() {},
      waitUntilConnected: async () => {},
      sendFunctionOutput: async () => {},
    },
  });
  closers.push(() => runtime.close());

  const start = async (token: string, sessionId: string) => {
    const voiceCallId = crypto.randomUUID();
    const { epoch } = await connectSession(runtime.port!, {
      token,
      sessionId,
      owner: "android",
      voiceCallId,
    });
    return fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, connectionEpoch: epoch, voiceCallId, sdp: "v=0\r\n" }),
    });
  };
  expect((await start("phone-a", "a-live")).status).toBe(200);
  expect((await start("phone-a", "a-dropped")).status).toBe(200);
  providerClosed!("a-dropped", "sess_a-dropped");
  expect((await start("phone-b", "b-live")).status).toBe(200);
  const pending = start("phone-a", "a-connecting");
  const signal = await connecting.promise;
  expect(closed).toEqual([]);

  const revoked = await fetch(`http://127.0.0.1:${runtime.port}/v1/android/devices/phone-a`, {
    method: "DELETE",
    headers: { Authorization: "Bearer admin" },
  });
  expect(revoked.status).toBe(200);
  expect(closed).toContain("a-live");
  expect(closed).toContain("a-dropped");
  expect(signal.aborted).toBeTrue();
  expect((await pending).ok).toBeFalse();
  expect(closed).toContain("a-connecting");
  expect(closed).not.toContain("b-live");
});

test("scopes call-latency telemetry routes by principal and surface", async () => {
  const ledger = new Ledger(":memory:");
  const runtime = await createOperatorRuntime({
    port: 0,
    ledger,
    operators: fakeOperators(),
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
        recordedAt: new Date().toISOString(),
        tapToSessionStartedMs: 250,
      }),
    },
  );
  expect(androidFromDevice.status).toBe(201);

  // Paired device cannot read GET /v1/telemetry/call-latency (403).
  const getFromDevice = await fetch(`http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency`, {
    headers: { Authorization: "Bearer phone-a" },
  });
  expect(getFromDevice.status).toBe(403);

  // Admin can read GET /v1/telemetry/call-latency (200).
  const getFromAdmin = await fetch(
    `http://127.0.0.1:${runtime.port}/v1/telemetry/call-latency?surface=android`,
    { headers: { Authorization: "Bearer admin" } },
  );
  expect(getFromAdmin.status).toBe(200);
  expect(((await getFromAdmin.json()) as { sampleCount: number }).sampleCount).toBe(1);
});
