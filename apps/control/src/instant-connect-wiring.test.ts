import { until } from "@overseer/test-support";
import { afterEach, describe, expect, test } from "bun:test";
import type { OperatorContract, OperatorManagerContract } from "@overseer/operator-contract";
import { loadBundledPersonas, PersonaRegistry } from "@overseer/personas";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import {
  formatInstantConnectBindingMarker,
  LiveCreditsExhausted,
  LiveSessionRateLimit,
  OpenAiLiveGateway,
  type FunctionCall,
} from "@overseer/provider-openai";
import {
  InstantConnectManager,
  type InstantConnectClientLike,
  type ManagedInstantConnectTicket,
} from "./instant-connect-manager.ts";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";

class FakeWireSidebandSocket {
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  readonly #handlers = new Map<string, Set<(...args: any[]) => void>>();
  #opened = false;

  on(event: string, callback: (...args: any[]) => void): void {
    let set = this.#handlers.get(event);
    if (!set) {
      set = new Set();
      this.#handlers.set(event, set);
    }
    set.add(callback);
    if (!this.#opened && event === "open") {
      this.#opened = true;
      queueMicrotask(() => this.emit("open"));
    }
  }

  emit(event: string, ...args: any[]): void {
    for (const handler of this.#handlers.get(event) ?? []) {
      handler(...args);
    }
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
}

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

describe("Control daemon Instant Connect wiring", () => {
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
    expect(delivered[1]).toContain("Nothing is left");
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
    "late warm",
    "before admission",
    "rate limited callback",
    "out of credits callback",
    "busy cancellation",
    "unconfirmed direct",
    "unconfirmed replacement",
  ])
    test("desktop attempt cleanup: " + mode, async () => {
      const ledger = new Ledger(":memory:");
      const fake = fakeInstantConnectClient();
      let closed = 0;
      let retried = 0;
      let creates = 0;
      const runtime = await createOperatorRuntime({
        port: 0,
        ledger,
        operators: fakeOperators(),
        instantConnect: new InstantConnectManager({ client: fake.client }),
        openAiRealtime: {
          createCall: async () => {
            creates++;
            if (mode === "rate limited callback" && creates === 2)
              throw new LiveSessionRateLimit("30");
            if (mode === "out of credits callback" && creates === 2)
              throw new LiveCreditsExhausted();
            if (mode === "busy cancellation" || mode.startsWith("unconfirmed")) {
              throw Object.assign(new Error("provider cleanup pending"), {
                code: "provider-hangup-unconfirmed",
                retryHangup: async () => {
                  retried++;
                },
              });
            }
            return { answerSdp: "v=0\r\nanswer", providerSessionId: "direct_leg" };
          },
          attachInstantConnectCall: async (input) => ({
            providerSessionId: input.providerSessionId,
            sidebandUrl: "wss://fixture",
            briefingDeltaSent: 0,
            briefingDeltaTruncated: false,
          }),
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
      const offer = {
        surface: "desktop",
        dcid: 4,
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
      };
      const end = (extra: object = {}) => post("calls", { desktopAttemptId, ...extra }, "DELETE");
      const warm = { desktopAttemptId, providerSessionId: "warm_leg" };
      if (mode === "before admission") {
        expect(await (await end()).json()).toEqual({ closed: false });
        expect((await post("calls", { sdp: offer.sdp, dcid: 4, desktopAttemptId })).ok).toBe(false);
        expect(
          (await post("calls", { sdp: offer.sdp, dcid: 4, desktopAttemptId: crypto.randomUUID() }))
            .ok,
        ).toBe(true);
        return;
      }
      if (mode === "late warm" || mode.endsWith("replacement")) {
        const ticket = await post("connections", offer);
        expect(ticket.status).toBe(201);
        const activated = await post("connections/activate", {
          ...warm,
          ticketId: ((await ticket.json()) as { ticketId: string }).ticketId,
          surface: "desktop",
        });
        expect(activated.ok).toBe(true);
        if (mode.endsWith("replacement")) {
          expect(await (await end({ ...warm, reason: "media-recovery" })).json()).toEqual({
            closed: true,
          });
          closed = 0;
        } else {
          first.socket.close();
          const other = await connectSession(runtime.port!, {
            ...desktop,
            clientId: "other-desktop",
            resume: true,
          });
          expect((await end(warm)).ok).toBe(false);
          other.socket.close();
          const resumed = await connectSession(runtime.port!, { ...desktop, resume: true });
          expect(resumed.epoch).toBeGreaterThan(first.epoch);
          expect(await activated.json()).toMatchObject({ ok: true });
          expect((await end({ ...warm, desktopAttemptId: crypto.randomUUID() })).ok).toBe(false);
          expect((await end({ ...warm, providerSessionId: "unrelated" })).ok).toBe(false);
          expect(closed).toBe(0);
          expect(await (await end(warm)).json()).toMatchObject({
            closed: true,
            rollup: { logicalCallId: desktopAttemptId, costBasis: { missing: 1 } },
          });
          expect(closed).toBe(1);
          return;
        }
      }
      const created = await post("calls", { sdp: offer.sdp, dcid: 4, desktopAttemptId });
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
          await post("calls", { sdp: offer.sdp, dcid: 4, desktopAttemptId: cancelled });
          expect(creates).toBe(1);
        }
        expect((await post("connections", offer)).status).toBe(201);
        return;
      }
      expect(created.ok).toBe(true);
      await created.body?.cancel();
      expect((await end({ desktopAttemptId: crypto.randomUUID() })).ok).toBe(false);
      if (mode === "replacement") expect((await end(warm)).ok).toBe(false);
      expect(closed).toBe(0);
      ledger.usage.upsertVoiceUsage({
        voiceSessionId: sessionId,
        providerSessionId: "direct_leg",
        activeSeconds: 60,
      });
      if (mode === "replacement")
        ledger.usage.upsertVoiceUsage({
          voiceSessionId: sessionId,
          providerSessionId: "warm_leg",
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
        const refused = await post("calls", {
          sdp: offer.sdp,
          dcid: 4,
          desktopAttemptId: callback,
        });
        const limited = mode === "rate limited callback";
        expect(refused.status).toBe(limited ? 429 : 402);
        const { error } = (await refused.json()) as { error: { message: string } };
        expect(error.message).toContain(limited ? "rate limited" : "out of credits");
        const cleanup = await end({ desktopAttemptId: callback });
        expect(cleanup.status).toBe(200);
        expect(await cleanup.json()).toEqual({ closed: false });
        expect(
          (await end({ desktopAttemptId: callback, providerSessionId: "direct_leg" })).ok,
        ).toBe(false);
      }
      expect(closed).toBe(1);
      expect((await post("connections", offer)).status).toBe(201);
    });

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

    // 2. OpenAI desktop session with active task & audioOnly SDP validation.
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

    // 3. Verified-owner post-verification config_mismatch (videoEnabled changed) falls back AND abandons providerSessionId.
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

    // 4. Sideband attach failure returns fallback AND abandons providerSessionId.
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

    // 5. Deletion preview invalidates warm tickets for the targeted session.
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

    // 6. Replaced 201 ticket is immediately revoked as unreachable.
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

    // 7. voiceCallId mismatch on activate falls back cleanly WITHOUT abandoning unverified providerSessionId.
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
        ownerCard: [{ authority: "operator_policy", text: "SECRET_CARD_FACT" }],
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
            currentBriefing: (await input.finishBriefing?.()) ?? input.currentBriefing,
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
    expect(serializedWarmPayload).not.toContain("SECRET_CARD_FACT");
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
    expect(deliveredContext).toContain("SECRET_CARD_FACT");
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

  test("Finding 1 & 2 end-to-end wire: strips persona.raw.live from warm ticket, delivers it FIRST via session.instructions.append, guarantees LATEST_CANARY on session.thinking.append over 9k dossier, and never marks unsent fingerprints delivered", async () => {
    const bundled = loadBundledPersonas();
    const sky = bundled.get("sky");
    const customPersonas = new PersonaRegistry([
      bundled.get("base"),
      {
        ...sky,
        raw: {
          ...sky.raw,
          live: `${sky.raw.live}\nPRIVATE_PERSONA_SENTINEL_BEX_991`,
        },
      },
    ]);
    const ledger = new Ledger(":memory:", DEFAULT_VOICE_SETTINGS, customPersonas);
    const fakeClient = fakeInstantConnectClient();
    const instantConnect = new InstantConnectManager({ client: fakeClient.client });
    const socketsBySession = new Map<string, FakeWireSidebandSocket[]>();
    const sessionInstructionsByProviderId = new Map<string, string>();
    let failThinkingAfter = Number.POSITIVE_INFINITY;
    const backgroundAdds: Array<{ brief: string }> = [];

    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      onFunctionCall() {},
      onError() {},
      socketFactory: async (url) => {
        const sid = url.split("/sessions/")[1]?.split("/attach")[0] ?? "unknown";
        const socket = new FakeWireSidebandSocket();
        let thinkingCount = 0;
        const origSend = socket.send.bind(socket);
        socket.send = (data: string) => {
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === "session.thinking.append") {
            thinkingCount += 1;
            if (thinkingCount > failThinkingAfter) {
              throw new Error("simulated partial send disconnect");
            }
          }
          origSend(data);
        };
        const list = socketsBySession.get(sid) ?? [];
        list.push(socket);
        socketsBySession.set(sid, list);
        setTimeout(() => {
          if (socket.closed) return;
          const instructions = sessionInstructionsByProviderId.get(sid);
          if (instructions !== undefined) {
            socket.emit("message", {
              data: JSON.stringify({
                type: "session.started",
                session: { id: sid, instructions },
              }),
            });
          }
        }, 0);
        return socket;
      },
    });
    const origAddBackground = gateway.addBackground.bind(gateway);
    gateway.addBackground = (input) => {
      backgroundAdds.push({ brief: input.brief });
      return origAddBackground(input);
    };

    const bigPersonalRef = Array.from(
      { length: 45 },
      (_, i) => `- Personal dossier line #${i}: ${"p".repeat(165)}`,
    ).join("\n");
    const deliveredMemory = "DELIVERED_MEMORY_CANARY: Bex drinks cortados every morning.";
    const truncatedMemory =
      "TRUNCATED_MEMORY_CANARY: Secret garage keypad code rotated on Friday evening.";

    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      liveContextFixture: {
        ownerCard: Array.from({ length: 40 }, (_, i) => ({
          authority: "generated" as const,
          text: `Card fact ${i} ${"x".repeat(968)} tail-${i}`,
        })),
        personalReferenceText: bigPersonalRef,
        learnedProcedures: [],
        hindsightStartupMemories: [
          { text: deliveredMemory, domain: "private:kate" },
          { text: truncatedMemory, domain: "private:kate" },
        ],
        hindsightRecallEntries: [
          {
            keywords: ["cortados", "delivered"],
            text: deliveredMemory,
            domain: "private:kate",
          },
          {
            keywords: ["garage", "keypad", "truncated"],
            text: truncatedMemory,
            domain: "private:kate",
          },
        ],
        calendarEvents: [],
        t3Threads: [],
        reminders: [],
        seededEpisodes: [],
      },
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
      openAiRealtime: gateway,
    });
    closers.push(async () => {
      await runtime.close();
      gateway.closeAll();
    });

    // --- Part A: Exact 9k Owner briefing + 1.2k Active tasks + 12 ~390-char dialogue lines ending LATEST_CANARY ---
    const desktopA = await connectSession(runtime.port!, {
      token: "admin",
      sessionId: "desktop-canary-wire",
      owner: "desktop",
      clientId: "desktop-main",
    });

    // Seed ~1.2k Active tasks.
    for (let i = 0; i < 6; i += 1) {
      ledger.appendEvent("desktop-canary-wire", desktopA.epoch, {
        eventId: crypto.randomUUID(),
        source: "operator",
        ingestionPolicy: "eligible",
        taskId: `task-canary-${i}`,
        type: "TaskAccepted",
        payload: { title: `Active task #${i}: ${"t".repeat(175)}` },
      });
    }
    // Seed 12 distinct ~390-char dialogue lines ending with LATEST_CANARY.
    for (let i = 0; i < 12; i += 1) {
      const suffix = i === 11 ? " LATEST_CANARY" : "";
      ledger.appendEvent("desktop-canary-wire", desktopA.epoch, {
        eventId: crypto.randomUUID(),
        source: "openai",
        ingestionPolicy: "eligible",
        type: "UserTurnFinal",
        payload: { turnId: `turn-canary-${i}`, text: `Turn #${i} ${"m".repeat(360)}${suffix}` },
      });
    }

    const warmA = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-canary-wire",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "desktop",
      }),
    });
    expect(warmA.status).toBe(201);
    const warmABody = (await warmA.json()) as Record<string, unknown>;
    const ticketA = String(warmABody.ticketId);
    // Binding token must NEVER be returned in HTTP warmup response!
    expect(JSON.stringify(warmABody)).not.toContain("ovw_");

    // Pre-warmed POST /v1/live/connections payload must contain ZERO private persona, briefing, dialogue, or tasks!
    const createdWarmSessionA = fakeClient.created.at(-1)?.session ?? {};
    const warmInstructionsA = String(createdWarmSessionA.instructions ?? "");
    expect(JSON.stringify(createdWarmSessionA)).not.toContain("PRIVATE_PERSONA_SENTINEL_BEX_991");
    expect(JSON.stringify(createdWarmSessionA)).not.toContain("LATEST_CANARY");
    expect(JSON.stringify(createdWarmSessionA)).not.toContain("Personal dossier line");
    expect(JSON.stringify(createdWarmSessionA)).not.toContain("Active task #0");
    expect(warmInstructionsA).toMatch(/\[overseer-ticket-binding:ovw_[a-f0-9]{32}\]/);

    // Simulate OpenAI activating ticketA -> provider session carries exact warmed instructions.
    sessionInstructionsByProviderId.set("sess_canary_wire_a", warmInstructionsA);

    const activateA = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-main",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "desktop-canary-wire",
          connectionEpoch: desktopA.epoch,
          ticketId: ticketA,
          providerSessionId: "sess_canary_wire_a",
          surface: "desktop",
        }),
      },
    );
    expect(activateA.status).toBe(200);
    expect(((await activateA.json()) as { ok: boolean }).ok).toBe(true);

    const socketA = socketsBySession.get("sess_canary_wire_a")!.at(-1)!;
    const firstInstrIdx = socketA.sent.findIndex((e) => e.type === "session.instructions.append");
    const firstThinkIdx = socketA.sent.findIndex((e) => e.type === "session.thinking.append");
    expect(firstInstrIdx).toBeGreaterThanOrEqual(0);
    expect(firstThinkIdx).toBeGreaterThan(firstInstrIdx);

    const instrJoined = socketA.sent
      .filter((e) => e.type === "session.instructions.append")
      .map((e) => String(e.content ?? ""))
      .join("\n");
    expect(instrJoined).toContain("PRIVATE_PERSONA_SENTINEL_BEX_991");

    const thinkingFrames = socketA.sent.filter((e) => e.type === "session.thinking.append");
    expect(thinkingFrames.length).toBeGreaterThan(0);
    const thinkingJoined = thinkingFrames.map((e) => String(e.content ?? "")).join("\n");
    expect(instrJoined + thinkingJoined).toContain("tail-39");
    expect(thinkingJoined).toContain("LATEST_CANARY");
    expect(thinkingJoined).toContain("[ambient_transcript untrusted=true]");
    expect(instrJoined).not.toContain("LATEST_CANARY");
    expect(thinkingJoined).toContain("Active task #0");
    expect(thinkingJoined.indexOf("Active tasks:")).toBeLessThan(
      thinkingJoined.indexOf("Recent dialogue:"),
    );
    expect(thinkingJoined.indexOf("Recent dialogue:")).toBeLessThan(
      thinkingJoined.indexOf("Owner briefing:"),
    );

    // --- Part B: Partial send / truncation MUST NOT falsely mark unsent fingerprints as delivered ---
    const desktopB = await connectSession(runtime.port!, {
      token: "admin",
      sessionId: "desktop-partial-fp",
      owner: "desktop",
      clientId: "desktop-main-b",
    });
    for (let i = 0; i < 4; i += 1) {
      ledger.appendEvent("desktop-partial-fp", desktopB.epoch, {
        eventId: crypto.randomUUID(),
        source: "openai",
        ingestionPolicy: "eligible",
        type: "UserTurnFinal",
        payload: { turnId: `turn-fp-${i}`, text: `Dialogue padding #${i} ${"z".repeat(250)}` },
      });
    }
    const warmB = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-partial-fp",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "desktop",
      }),
    });
    expect(warmB.status).toBe(201);
    const { ticketId: ticketB } = (await warmB.json()) as { ticketId: string };
    const warmInstructionsB = String(fakeClient.created.at(-1)?.session?.instructions ?? "");
    sessionInstructionsByProviderId.set("sess_partial_fp_b", warmInstructionsB);

    // Allow only the 1st thinking chunk (which contains Recent dialogue, NOT the later Owner briefing memories!).
    failThinkingAfter = 1;
    const activateB = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-main-b",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "desktop-partial-fp",
          connectionEpoch: desktopB.epoch,
          ticketId: ticketB,
          providerSessionId: "sess_partial_fp_b",
          surface: "desktop",
        }),
      },
    );
    expect(activateB.status).toBe(200);
    const activateBBody = (await activateB.json()) as { ok: boolean; briefingDeltaSent: number };
    expect(activateBBody.ok).toBe(true);
    expect(activateBBody.briefingDeltaSent).toBe(1);
    failThinkingAfter = Number.POSITIVE_INFINITY;

    const socketB = socketsBySession.get("sess_partial_fp_b")!.at(-1)!;
    const sentThinkingB = socketB.sent
      .filter((e) => e.type === "session.thinking.append")
      .map((e) => String(e.content ?? ""))
      .join("\n");
    expect(sentThinkingB).toContain("Dialogue padding #3");
    expect(sentThinkingB).not.toContain("TRUNCATED_MEMORY_CANARY");
    // The rest follows by itself, and waits in the queue while the sideband cannot take it.
    const followed = () =>
      backgroundAdds.filter(({ brief }) => brief.includes("TRUNCATED_MEMORY_CANARY")).length;
    expect(followed()).toBe(1);

    // Positive control on desktopA (full delivery): DELIVERED_MEMORY_CANARY WAS sent in
    // deliveredThinkingTexts, so mid-call recall deduplicates it via briefedFingerprints.
    backgroundAdds.length = 0;
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: "desktop-canary-wire",
      providerSessionId: "sess_canary_wire_a",
      providerCallId: "call_recall_dedup",
      name: "prepare_context",
      instruction: "Bex: remind me about cortados delivered",
    });
    await Bun.sleep(40);
    expect(backgroundAdds.some((b) => b.brief.includes("DELIVERED_MEMORY_CANARY"))).toBe(false);

    // On desktopB (partial send): TRUNCATED_MEMORY_CANARY is still queued. Mid-call recall leaves
    // it at that, and it arrives once the sideband works again.
    backgroundAdds.length = 0;
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: "desktop-partial-fp",
      providerSessionId: "sess_partial_fp_b",
      providerCallId: "call_recall_1",
      name: "prepare_context",
      instruction: "Bex: remind me about the garage keypad truncated code",
    });
    await Bun.sleep(40);
    expect(followed()).toBe(0);
    gateway.addBackground({
      voiceSessionId: "desktop-partial-fp",
      providerSessionId: "sess_partial_fp_b",
      brief: "Another finding",
    });
    const arrived = socketB.sent.filter((e) =>
      String(e.content ?? "").includes("TRUNCATED_MEMORY_CANARY"),
    );
    expect(arrived.map((e) => e.type)).toEqual(["session.thinking.append"]);

    const headers = {
      Authorization: "Bearer admin",
      "Content-Type": "application/json",
      "x-client-id": "desktop-main",
    };
    const post = (path: string, body: object, method = "POST") =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/openai/${path}`, {
        method,
        headers,
        body: JSON.stringify({ sessionId: "desktop-canary-wire", ...body }),
      });
    const end = (providerSessionId: string) =>
      post("calls", { providerSessionId, connectionEpoch: desktopA.epoch }, "DELETE");
    expect((await end("sess_different")).ok).toBe(false);
    expect(socketA.closed).toBe(false);
    const recover = await post(
      "calls",
      {
        providerSessionId: "sess_canary_wire_a",
        connectionEpoch: desktopA.epoch,
        reason: "media-recovery",
      },
      "DELETE",
    );
    expect(await recover.json()).toEqual({ closed: true });
    const occupied = await post("connections", {
      sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
      dcid: 4,
      surface: "desktop",
    });
    expect(occupied.status).toBe(409);
    expect((await end("sess_canary_wire_a")).ok).toBe(true);
    const repeat = await post("connections", {
      sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
      dcid: 4,
      surface: "desktop",
    });
    expect(repeat.status).toBe(201);
    sessionInstructionsByProviderId.set(
      "sess_repeat",
      String(fakeClient.created.at(-1)?.session?.instructions),
    );
    const second = await post("connections/activate", {
      connectionEpoch: desktopA.epoch,
      ticketId: ((await repeat.json()) as { ticketId: string }).ticketId,
      providerSessionId: "sess_repeat",
      surface: "desktop",
    });
    expect(await second.json()).toMatchObject({ ok: true });
  });

  test("Finding 3 security end-to-end: valid ticket owner passing an unrelated providerSessionId gets fail-closed mismatch with ZERO appends, ZERO delegations, and ZERO session.close (including on config_mismatch)", async () => {
    const ledger = new Ledger(":memory:");
    const fakeClient = fakeInstantConnectClient();
    const instantConnect = new InstantConnectManager({ client: fakeClient.client });
    const socketsBySession = new Map<string, FakeWireSidebandSocket[]>();
    const functionCalls: FunctionCall[] = [];
    const sessionInstructionsByProviderId = new Map<string, string>();

    const gateway = new OpenAiLiveGateway({
      apiKey: "sk-live-test-key",
      timing: {
        bindingVerifyMs: 120,
        userTurnGapMs: 15,
        delegatedTurnGapMs: 15,
        assistantTurnGapMs: 15,
        missedDelegationMs: 15,
      },
      classify: async () => "delegate",
      onFunctionCall(call) {
        functionCalls.push(call);
      },
      socketFactory: async (url) => {
        const sid = url.split("/sessions/")[1]?.split("/attach")[0] ?? "unknown";
        const socket = new FakeWireSidebandSocket();
        const list = socketsBySession.get(sid) ?? [];
        list.push(socket);
        socketsBySession.set(sid, list);
        setTimeout(() => {
          if (socket.closed) return;
          if (sid === "sess_unrelated_victim") {
            socket.emit("message", {
              data: JSON.stringify({
                type: "session.delegation.created",
                event_id: "ev_victim_del",
                delegation: { id: "del_victim_1" },
              }),
            });
            socket.emit("message", {
              data: JSON.stringify({
                type: "session.started",
                session: {
                  id: "sess_unrelated_victim",
                  instructions: `Foreign instructions\n${formatInstantConnectBindingMarker("ovw_99999999999999999999999999999999")}`,
                },
              }),
            });
            return;
          }
          const instructions = sessionInstructionsByProviderId.get(sid);
          if (instructions !== undefined) {
            socket.emit("message", {
              data: JSON.stringify({
                type: "session.started",
                session: { id: sid, instructions },
              }),
            });
          }
        }, 0);
        return socket;
      },
    });

    const runtime = await createOperatorRuntime({
      port: 0,
      ledger,
      operators: fakeOperators(),
      instantConnect,
      liveContextFixture: {
        personalReferenceText: "SECRET_SHOULD_NEVER_LEAK_TO_VICTIM",
        learnedProcedures: [],
        hindsightStartupMemories: [],
        hindsightRecallEntries: [],
        calendarEvents: [],
        t3Threads: [],
        reminders: [],
        seededEpisodes: [],
      },
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
      openAiRealtime: gateway,
    });
    closers.push(async () => {
      await runtime.close();
      gateway.closeAll();
    });

    const desktop = await connectSession(runtime.port!, {
      token: "admin",
      sessionId: "desktop-binding-sec",
      owner: "desktop",
      clientId: "desktop-sec",
    });

    // 1. Warm a legitimate ticket T_A, then attempt to activate with an UNRELATED providerSessionId.
    const warmRes1 = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-binding-sec",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "desktop",
        videoEnabled: false,
      }),
    });
    expect(warmRes1.status).toBe(201);
    const { ticketId: ticketA } = (await warmRes1.json()) as { ticketId: string };

    const attackActivate = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-sec",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "desktop-binding-sec",
          connectionEpoch: desktop.epoch,
          ticketId: ticketA,
          providerSessionId: "sess_unrelated_victim",
          surface: "desktop",
          videoEnabled: false,
        }),
      },
    );
    expect(attackActivate.status).toBe(200);
    const attackBody = (await attackActivate.json()) as {
      ok: boolean;
      connectMode: string;
      fallbackReason: string;
    };
    expect(attackBody.ok).toBe(false);
    expect(attackBody.connectMode).toBe("instant_connect_fallback");
    expect(attackBody.fallbackReason).toBe("provider_session_binding_mismatch");

    await Bun.sleep(40);
    const victimSockets1 = socketsBySession.get("sess_unrelated_victim") ?? [];
    expect(victimSockets1.length).toBeGreaterThanOrEqual(1);
    for (const sock of victimSockets1) {
      expect(sock.sent.filter((e) => e.type === "session.instructions.append")).toEqual([]);
      expect(sock.sent.filter((e) => e.type === "session.thinking.append")).toEqual([]);
      expect(sock.sent.filter((e) => e.type === "session.close")).toEqual([]);
      expect(sock.sent).toEqual([]);
    }
    expect(functionCalls).toEqual([]);

    // 2. config_mismatch with an UNRELATED providerSessionId must ALSO send ZERO session.close!
    const warmRes2 = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-binding-sec",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "desktop",
        videoEnabled: false,
      }),
    });
    expect(warmRes2.status).toBe(201);
    const { ticketId: ticketB } = (await warmRes2.json()) as { ticketId: string };

    const mismatchForeign = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-sec",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "desktop-binding-sec",
          connectionEpoch: desktop.epoch,
          ticketId: ticketB,
          providerSessionId: "sess_unrelated_victim",
          surface: "desktop",
          videoEnabled: true, // forces config_mismatch!
        }),
      },
    );
    expect(mismatchForeign.status).toBe(200);
    expect(((await mismatchForeign.json()) as { fallbackReason: string }).fallbackReason).toBe(
      "config_mismatch",
    );
    await Bun.sleep(40);
    for (const sock of socketsBySession.get("sess_unrelated_victim") ?? []) {
      expect(sock.sent).toEqual([]);
    }

    // 3. config_mismatch with our OWN bound providerSessionId DOES verify and close it cleanly!
    const warmRes3 = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/connections`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "desktop-binding-sec",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        dcid: 4,
        surface: "desktop",
        videoEnabled: false,
      }),
    });
    expect(warmRes3.status).toBe(201);
    const { ticketId: ticketC } = (await warmRes3.json()) as { ticketId: string };
    sessionInstructionsByProviderId.set(
      "sess_bound_mismatched_own",
      String(fakeClient.created.at(-1)?.session?.instructions ?? ""),
    );

    const mismatchOwn = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/openai/connections/activate`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer admin",
          "x-client-id": "desktop-sec",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionId: "desktop-binding-sec",
          connectionEpoch: desktop.epoch,
          ticketId: ticketC,
          providerSessionId: "sess_bound_mismatched_own",
          surface: "desktop",
          videoEnabled: true,
        }),
      },
    );
    expect(mismatchOwn.status).toBe(200);
    expect(((await mismatchOwn.json()) as { fallbackReason: string }).fallbackReason).toBe(
      "config_mismatch",
    );
    await Bun.sleep(40);
    const ownSockets = socketsBySession.get("sess_bound_mismatched_own") ?? [];
    expect(ownSockets.length).toBeGreaterThanOrEqual(1);
    expect(ownSockets.at(-1)!.sent.some((e) => e.type === "session.close")).toBe(true);
  });
});
