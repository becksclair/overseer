import { afterEach, describe, expect, test } from "bun:test";
import {
  PROTOCOL_VERSION,
  activePhoneCallSnapshotSchema,
  type ActivePhoneCallSnapshot,
  type EventEnvelope,
  type PhoneLineTranscriptEntry,
  type VocalisHealthSummary,
} from "@overseer/protocol";
import {
  DEFAULT_OWNER_HANGUP_REASON,
  PHONE_LINE_LIVE_HTTP_BODY_MAX_BYTES,
  createRuntimePhoneLineLiveEndpoint,
  extractPhoneCallTranscript,
  handlePhoneLineLiveHttpRequest,
  handlePhoneLineLiveWsMessage,
  isPhoneLineLiveWsMessage,
  resolvePhonePersonaDisplayName,
  type ActivePhoneCallRuntimeRecord,
  type PhoneLineLiveEndpoint,
  type RuntimePhoneLineLiveDeps,
} from "./phone-line-live-routes.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { createControlService } from "./service.ts";

const ACTIVE_CALL_PATH = "/v1/phone-line/active-call";
const WHISPER_PATH = "/v1/phone-line/active-call/whisper";
const HANGUP_PATH = "/v1/phone-line/active-call/hangup";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function httpCall(method: string, pathname: string, body?: string) {
  const url = new URL(`http://127.0.0.1:1${pathname}`);
  const request = new Request(url, {
    method,
    ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/json" } }),
  });
  return { url, request };
}

async function runHttp(
  method: string,
  pathname: string,
  options: { body?: string; endpoint?: PhoneLineLiveEndpoint } = {},
) {
  const { url, request } = httpCall(method, pathname, options.body);
  const response = await handlePhoneLineLiveHttpRequest({
    url,
    request,
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
  });
  if (!response) throw new Error(`expected a response for ${method} ${pathname}`);
  return response;
}

async function errorBody(response: Response) {
  return (await response.json()) as {
    error: { code: string; message: string };
  };
}

const activeSnapshot: ActivePhoneCallSnapshot = {
  active: true,
  sessionId: "sess-call",
  phase: "active",
  callerNumber: "+34669910242",
  callDirection: "inbound",
  personaId: "marta-public",
  personaDisplayName: "Marta Serrano",
  authState: "owner_unlocked",
  startedAt: "2026-01-01T00:00:00.000Z",
  transcript: [
    {
      id: "event-c1",
      role: "caller",
      text: "Book me a table",
      createdAt: "2026-01-01T00:00:01.000Z",
      sequence: 2,
    },
  ],
  vocalis: { status: "connected", usbAudioState: "active" },
  recordCalls: false,
};

type EndpointCalls = {
  whispers: Array<{ instruction: string; sessionId?: string }>;
  hangups: Array<{ reason: string; sessionId?: string }>;
  vocalis: VocalisHealthSummary[];
};

function endpointHarness(
  overrides: Partial<PhoneLineLiveEndpoint> = {},
): PhoneLineLiveEndpoint & { calls: EndpointCalls } {
  const calls: EndpointCalls = { whispers: [], hangups: [], vocalis: [] };
  return {
    calls,
    getActiveCall: () => activeSnapshot,
    whisper(input) {
      calls.whispers.push(input);
      return { ok: true, sessionId: "sess-call", delivered: true };
    },
    hangup(input) {
      calls.hangups.push(input);
      return { ok: true, sessionId: "sess-call", ended: true };
    },
    updateVocalisHealth(health) {
      calls.vocalis.push(health);
    },
    ...overrides,
  };
}

describe("handlePhoneLineLiveHttpRequest routing", () => {
  test("returns null for unrelated paths", async () => {
    for (const pathname of [
      "/v1/phone-line",
      "/v1/phone-line/active-call/unknown",
      "/v1/phone-line/active",
      "/v1/sessions/sess-call/btw",
    ]) {
      const { url, request } = httpCall("GET", pathname);
      expect(await handlePhoneLineLiveHttpRequest({ url, request })).toBeNull();
    }
  });

  test("serves an idle snapshot when the daemon has no endpoint", async () => {
    const response = await runHttp("GET", ACTIVE_CALL_PATH);
    expect(response.status).toBe(200);
    const body = activePhoneCallSnapshotSchema.parse(await response.json());
    expect(body).toEqual({
      active: false,
      sessionId: null,
      phase: "idle",
      callerNumber: null,
      callDirection: null,
      personaId: null,
      personaDisplayName: null,
      authState: null,
      startedAt: null,
      transcript: [],
      vocalis: { status: "disconnected" },
      recordCalls: false,
    });
  });

  test("serves an idle snapshot when the endpoint reports no active call", async () => {
    const endpoint = endpointHarness({
      getActiveCall: () =>
        activePhoneCallSnapshotSchema.parse({
          ...activeSnapshot,
          active: false,
          sessionId: null,
          phase: "idle",
          callerNumber: null,
          callDirection: null,
          personaId: null,
          personaDisplayName: null,
          authState: null,
          startedAt: null,
          transcript: [],
        }),
    });
    const response = await runHttp("GET", ACTIVE_CALL_PATH, { endpoint });
    expect(response.status).toBe(200);
    const body = activePhoneCallSnapshotSchema.parse(await response.json());
    expect(body.active).toBe(false);
    expect(body.phase).toBe("idle");
    expect(body.recordCalls).toBe(false);
  });

  test("serves the active snapshot for every auth state", async () => {
    for (const authState of ["external_public", "owner_locked", "owner_unlocked"] as const) {
      const snapshot = { ...activeSnapshot, authState };
      const endpoint = endpointHarness({ getActiveCall: () => snapshot });
      const response = await runHttp("GET", ACTIVE_CALL_PATH, { endpoint });
      expect(response.status).toBe(200);
      const body = activePhoneCallSnapshotSchema.parse(await response.json());
      expect(body).toEqual(snapshot);
      expect(body).toMatchObject({
        active: true,
        callerNumber: "+34669910242",
        callDirection: "inbound",
        personaDisplayName: "Marta Serrano",
        authState,
        transcript: [{ id: "event-c1", role: "caller", text: "Book me a table" }],
        vocalis: { status: "connected", usbAudioState: "active" },
        recordCalls: false,
      });
    }
  });

  test("reports endpoint failures reading the snapshot as 500", async () => {
    const endpoint = endpointHarness({
      getActiveCall: () => {
        throw new Error("ledger unavailable");
      },
    });
    const response = await runHttp("GET", ACTIVE_CALL_PATH, { endpoint });
    expect(response.status).toBe(500);
    expect(await errorBody(response)).toEqual({
      error: { code: "internal_error", message: "ledger unavailable" },
    });

    const malformed = endpointHarness({
      getActiveCall: () => ({ ...activeSnapshot, active: "yes" }) as never,
    });
    const failed = await runHttp("GET", ACTIVE_CALL_PATH, {
      endpoint: malformed,
    });
    expect(failed.status).toBe(500);
    expect((await errorBody(failed)).error.code).toBe("internal_error");
  });

  test("rejects non-GET snapshot reads with 405", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await runHttp(method, ACTIVE_CALL_PATH, { body: "{}" });
      expect(response.status).toBe(405);
      expect(await errorBody(response)).toEqual({
        error: {
          code: "method_not_allowed",
          message: "Use GET for /v1/phone-line/active-call",
        },
      });
    }
  });
});

describe("POST /v1/phone-line/active-call/whisper", () => {
  test("delivers a valid whisper and forwards the session id", async () => {
    const endpoint = endpointHarness();
    const response = await runHttp("POST", WHISPER_PATH, {
      endpoint,
      body: JSON.stringify({
        instruction: "  Ask about the patio  ",
        sessionId: "sess-call",
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      sessionId: "sess-call",
      delivered: true,
    });
    expect(endpoint.calls.whispers).toEqual([
      { instruction: "Ask about the patio", sessionId: "sess-call" },
    ]);
  });

  test("omits an absent session id when forwarding", async () => {
    const endpoint = endpointHarness();
    const response = await runHttp("POST", WHISPER_PATH, {
      endpoint,
      body: JSON.stringify({ instruction: "Quietly wrap up" }),
    });
    expect(response.status).toBe(200);
    expect(endpoint.calls.whispers).toEqual([{ instruction: "Quietly wrap up" }]);
  });

  test("rejects malformed, empty, control-character, and oversize bodies", async () => {
    const endpoint = endpointHarness();

    const invalidJson = await runHttp("POST", WHISPER_PATH, {
      endpoint,
      body: "{",
    });
    expect(invalidJson.status).toBe(400);
    expect(await errorBody(invalidJson)).toEqual({
      error: { code: "invalid_request", message: "Invalid whisper JSON" },
    });

    const empty = await runHttp("POST", WHISPER_PATH, {
      endpoint,
      body: JSON.stringify({ instruction: "   " }),
    });
    expect(empty.status).toBe(400);
    expect((await errorBody(empty)).error.code).toBe("invalid_request");

    const noBody = await runHttp("POST", WHISPER_PATH, { endpoint });
    expect(noBody.status).toBe(400);
    expect((await errorBody(noBody)).error.code).toBe("invalid_request");

    const controlChars = await runHttp("POST", WHISPER_PATH, {
      endpoint,
      body: JSON.stringify({ instruction: "line one\nline two" }),
    });
    expect(controlChars.status).toBe(400);
    expect(await errorBody(controlChars)).toEqual({
      error: {
        code: "invalid_request",
        message: "Whisper instruction must not contain control characters",
      },
    });

    const extraField = await runHttp("POST", WHISPER_PATH, {
      endpoint,
      body: JSON.stringify({ instruction: "hi", extra: true }),
    });
    expect(extraField.status).toBe(400);

    const oversize = await runHttp("POST", WHISPER_PATH, {
      endpoint,
      body: "x".repeat(PHONE_LINE_LIVE_HTTP_BODY_MAX_BYTES + 1),
    });
    expect(oversize.status).toBe(413);
    expect(await errorBody(oversize)).toEqual({
      error: {
        code: "invalid_request",
        message: "Whisper request is too large",
      },
    });

    const atLimit = await runHttp("POST", WHISPER_PATH, {
      endpoint,
      body: JSON.stringify({ instruction: "y".repeat(1000) }),
    });
    expect(atLimit.status).toBe(200);
    expect(endpoint.calls.whispers).toHaveLength(1);
  });

  test("returns 409 when the endpoint declines the whisper", async () => {
    const refused = {
      ok: false,
      delivered: false,
      reason: "No active phone call to steer.",
    };
    const endpoint = endpointHarness({ whisper: () => refused });
    const response = await runHttp("POST", WHISPER_PATH, {
      endpoint,
      body: JSON.stringify({ instruction: "steer" }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(refused);
  });

  test("returns 503 when the endpoint is unavailable", async () => {
    const response = await runHttp("POST", WHISPER_PATH, {
      body: JSON.stringify({ instruction: "steer" }),
    });
    expect(response.status).toBe(503);
    expect(await errorBody(response)).toEqual({
      error: {
        code: "unavailable",
        message: "Live phone-call whisper is unavailable",
      },
    });
  });

  test("returns 500 when the endpoint throws or answers with a bad shape", async () => {
    const throwing = endpointHarness({
      whisper: () => {
        throw new Error("voice link dropped");
      },
    });
    const failed = await runHttp("POST", WHISPER_PATH, {
      endpoint: throwing,
      body: JSON.stringify({ instruction: "steer" }),
    });
    expect(failed.status).toBe(500);
    expect(await errorBody(failed)).toEqual({
      error: { code: "internal_error", message: "voice link dropped" },
    });

    const malformed = endpointHarness({
      whisper: () => ({ ok: "yes" }) as never,
    });
    const invalid = await runHttp("POST", WHISPER_PATH, {
      endpoint: malformed,
      body: JSON.stringify({ instruction: "steer" }),
    });
    expect(invalid.status).toBe(500);
    expect((await errorBody(invalid)).error.code).toBe("internal_error");
  });

  test("rejects non-POST whispers with 405", async () => {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const response = await runHttp(method, WHISPER_PATH);
      expect(response.status).toBe(405);
      expect(await errorBody(response)).toEqual({
        error: {
          code: "method_not_allowed",
          message: "Use POST for /v1/phone-line/active-call/whisper",
        },
      });
    }
  });
});

describe("POST /v1/phone-line/active-call/hangup", () => {
  test("accepts an empty body and uses the default owner reason", async () => {
    const endpoint = endpointHarness();
    const response = await runHttp("POST", HANGUP_PATH, { endpoint });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      sessionId: "sess-call",
      ended: true,
    });
    expect(endpoint.calls.hangups).toEqual([{ reason: DEFAULT_OWNER_HANGUP_REASON }]);
  });

  test("accepts a blank body and treats JSON null as no reason", async () => {
    const blank = endpointHarness();
    expect((await runHttp("POST", HANGUP_PATH, { endpoint: blank, body: "   " })).status).toBe(200);
    expect(blank.calls.hangups).toEqual([{ reason: DEFAULT_OWNER_HANGUP_REASON }]);

    const whitespaceJson = endpointHarness();
    expect(
      (
        await runHttp("POST", HANGUP_PATH, {
          endpoint: whitespaceJson,
          body: "{}",
        })
      ).status,
    ).toBe(200);
    expect(whitespaceJson.calls.hangups).toEqual([{ reason: DEFAULT_OWNER_HANGUP_REASON }]);
  });

  test("forwards an explicit reason and session id", async () => {
    const endpoint = endpointHarness();
    const response = await runHttp("POST", HANGUP_PATH, {
      endpoint,
      body: JSON.stringify({
        reason: "  Owner closed the monitor  ",
        sessionId: "sess-call",
      }),
    });
    expect(response.status).toBe(200);
    expect(endpoint.calls.hangups).toEqual([
      { reason: "Owner closed the monitor", sessionId: "sess-call" },
    ]);
  });

  test("rejects invalid JSON, blank reasons, control characters, and oversize bodies", async () => {
    const endpoint = endpointHarness();

    const invalidJson = await runHttp("POST", HANGUP_PATH, {
      endpoint,
      body: "{",
    });
    expect(invalidJson.status).toBe(400);
    expect(await errorBody(invalidJson)).toEqual({
      error: { code: "invalid_request", message: "Invalid hangup JSON" },
    });

    const blankReason = await runHttp("POST", HANGUP_PATH, {
      endpoint,
      body: JSON.stringify({ reason: "   " }),
    });
    expect(blankReason.status).toBe(400);

    const controlChars = await runHttp("POST", HANGUP_PATH, {
      endpoint,
      body: JSON.stringify({ reason: "ended\0now" }),
    });
    expect(controlChars.status).toBe(400);
    expect(await errorBody(controlChars)).toEqual({
      error: {
        code: "invalid_request",
        message: "Hangup reason must not contain control characters",
      },
    });

    const tooLong = await runHttp("POST", HANGUP_PATH, {
      endpoint,
      body: JSON.stringify({ reason: "r".repeat(241) }),
    });
    expect(tooLong.status).toBe(400);

    const extraField = await runHttp("POST", HANGUP_PATH, {
      endpoint,
      body: JSON.stringify({ reason: "done", extra: 1 }),
    });
    expect(extraField.status).toBe(400);

    const oversize = await runHttp("POST", HANGUP_PATH, {
      endpoint,
      body: "x".repeat(PHONE_LINE_LIVE_HTTP_BODY_MAX_BYTES + 1),
    });
    expect(oversize.status).toBe(413);
    expect(await errorBody(oversize)).toEqual({
      error: {
        code: "invalid_request",
        message: "Hangup request is too large",
      },
    });

    expect(endpoint.calls.hangups).toEqual([]);
  });

  test("returns 409 when there is no active call to hang up", async () => {
    const refused = {
      ok: false,
      ended: false,
      reason: "No active phone call to hang up.",
    };
    const endpoint = endpointHarness({ hangup: () => refused });
    const response = await runHttp("POST", HANGUP_PATH, { endpoint });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(refused);
  });

  test("returns 503 when the endpoint is unavailable", async () => {
    const response = await runHttp("POST", HANGUP_PATH, {});
    expect(response.status).toBe(503);
    expect(await errorBody(response)).toEqual({
      error: {
        code: "unavailable",
        message: "Live phone-call hangup is unavailable",
      },
    });
  });

  test("returns 500 when the endpoint throws", async () => {
    const endpoint = endpointHarness({
      hangup: () => {
        throw new Error("teardown failed");
      },
    });
    const response = await runHttp("POST", HANGUP_PATH, { endpoint });
    expect(response.status).toBe(500);
    expect(await errorBody(response)).toEqual({
      error: { code: "internal_error", message: "teardown failed" },
    });
  });

  test("rejects non-POST hangups with 405", async () => {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const response = await runHttp(method, HANGUP_PATH);
      expect(response.status).toBe(405);
      expect(await errorBody(response)).toEqual({
        error: {
          code: "method_not_allowed",
          message: "Use POST for /v1/phone-line/active-call/hangup",
        },
      });
    }
  });
});

describe("live phone-call HTTP routes over the control service", () => {
  test("serves the snapshot and both write routes, and 404s unrelated paths", async () => {
    const endpoint = endpointHarness();
    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
      phoneLineLive: endpoint,
    });
    closers.push(() => service.close());
    const base = `http://127.0.0.1:${service.port}`;
    const headers = {
      Authorization: "Bearer admin",
      "Content-Type": "application/json",
    };

    const snapshot = await fetch(`${base}${ACTIVE_CALL_PATH}`, { headers });
    expect(snapshot.status).toBe(200);
    expect(activePhoneCallSnapshotSchema.parse(await snapshot.json())).toEqual(activeSnapshot);

    const whisper = await fetch(`${base}${WHISPER_PATH}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ instruction: "Mention the terrace" }),
    });
    expect(whisper.status).toBe(200);
    expect(endpoint.calls.whispers).toEqual([{ instruction: "Mention the terrace" }]);

    const hangup = await fetch(`${base}${HANGUP_PATH}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "Monitor closed" }),
    });
    expect(hangup.status).toBe(200);
    expect(endpoint.calls.hangups).toEqual([{ reason: "Monitor closed" }]);

    const unrelated = await fetch(`${base}/v1/phone-line/active-call/unknown`, {
      headers,
    });
    expect(unrelated.status).toBe(404);

    const bridgeHealth = await fetch(`${base}/v1/phone-line/bridge-health`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        status: "connected",
        usingCachedIp: true,
        usbAudioState: "active",
        reconnectCount: 1,
        lastError: null,
      }),
    });
    expect(bridgeHealth.status).toBe(200);
    expect(await bridgeHealth.json()).toEqual({
      ok: true,
      vocalis: {
        status: "connected",
        usingCachedIp: true,
        usbAudioState: "active",
        reconnectCount: 1,
        lastError: null,
      },
    });
    expect(endpoint.calls.vocalis).toEqual([
      {
        status: "connected",
        usingCachedIp: true,
        usbAudioState: "active",
        reconnectCount: 1,
        lastError: null,
      },
    ]);
  });

  test("rejects bridge-health from non-admin device tokens and validates payload/method/size", async () => {
    const endpoint = endpointHarness();
    const service = createControlService({
      port: 0,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin") return { kind: "admin" };
        if (auth === "Bearer device") return { kind: "device", deviceId: "dev-1" };
        return false;
      },
      phoneLineLive: endpoint,
    });
    closers.push(() => service.close());
    const base = `http://127.0.0.1:${service.port}`;

    const deviceForbidden = await fetch(`${base}/v1/phone-line/bridge-health`, {
      method: "POST",
      headers: { Authorization: "Bearer device", "Content-Type": "application/json" },
      body: JSON.stringify({ status: "connected" }),
    });
    expect(deviceForbidden.status).toBe(403);

    const wrongMethod = await fetch(`${base}/v1/phone-line/bridge-health`, {
      method: "GET",
      headers: { Authorization: "Bearer admin" },
    });
    expect(wrongMethod.status).toBe(405);

    const badPayload = await fetch(`${base}/v1/phone-line/bridge-health`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({ status: "not-a-real-status" }),
    });
    expect(badPayload.status).toBe(400);

    const tooLarge = await fetch(`${base}/v1/phone-line/bridge-health`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({ status: "error", lastError: "a".repeat(20_000) }),
    });
    expect(tooLarge.status).toBe(413);
  });

  test("requires authentication for every live phone-call route", async () => {
    const service = createControlService({
      port: 0,
      authenticate: () => false,
      phoneLineLive: endpointHarness(),
    });
    closers.push(() => service.close());
    const base = `http://127.0.0.1:${service.port}`;
    expect((await fetch(`${base}${ACTIVE_CALL_PATH}`)).status).toBe(401);
    expect((await fetch(`${base}${WHISPER_PATH}`, { method: "POST", body: "{}" })).status).toBe(
      401,
    );
    expect((await fetch(`${base}${HANGUP_PATH}`, { method: "POST" })).status).toBe(401);
  });
});

describe("isPhoneLineLiveWsMessage", () => {
  test("recognizes only the three live phone-call message types", () => {
    expect(isPhoneLineLiveWsMessage({ type: "phone_line.active_call.get" })).toBe(true);
    expect(isPhoneLineLiveWsMessage({ type: "phone_line.active_call.whisper" })).toBe(true);
    expect(isPhoneLineLiveWsMessage({ type: "phone_line.active_call.hangup" })).toBe(true);
    expect(isPhoneLineLiveWsMessage({ type: "phone_line.active_call.take_over" })).toBe(true);
    for (const value of [
      null,
      undefined,
      "phone_line.active_call.get",
      42,
      {},
      { type: "phone_line.active_call" },
      { type: "btw.ask" },
      { type: "phone_line.active_call.snapshot" },
    ]) {
      expect(isPhoneLineLiveWsMessage(value)).toBe(false);
    }
  });
});

function wsHarness(endpoint?: PhoneLineLiveEndpoint) {
  const events: Array<Record<string, unknown>> = [];
  const handle = (value: unknown) =>
    handlePhoneLineLiveWsMessage({
      ...(endpoint ? { endpoint } : {}),
      value,
      send: (event) => {
        events.push(event as unknown as Record<string, unknown>);
        return true;
      },
    });
  return { events, handle };
}

describe("handlePhoneLineLiveWsMessage", () => {
  test("returns false for unrelated messages without sending anything", async () => {
    const { events, handle } = wsHarness(endpointHarness());
    expect(await handle({ type: "btw.ask", requestId: "r1", question: "q" })).toBe(false);
    expect(await handle(null)).toBe(false);
    expect(events).toEqual([]);
  });

  test("answers phone_line.active_call.get with the active snapshot", async () => {
    const { events, handle } = wsHarness(endpointHarness());
    expect(
      await handle({
        type: "phone_line.active_call.get",
        requestId: "req-get",
      }),
    ).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: "phone_line.active_call.response",
      requestId: "req-get",
      action: "get",
      ok: true,
      snapshot: activeSnapshot,
    });
  });

  test("answers get with an idle snapshot when the daemon has no endpoint", async () => {
    const { events, handle } = wsHarness();
    expect(
      await handle({
        type: "phone_line.active_call.get",
        requestId: "req-idle",
      }),
    ).toBe(true);
    expect(events[0]).toMatchObject({
      type: "phone_line.active_call.response",
      requestId: "req-idle",
      action: "get",
      ok: true,
      snapshot: { active: false, phase: "idle", recordCalls: false },
    });
  });

  test("forwards whisper instructions and reports the whisper action", async () => {
    const endpoint = endpointHarness();
    const { events, handle } = wsHarness(endpoint);
    expect(
      await handle({
        type: "phone_line.active_call.whisper",
        requestId: " req-whisper ",
        instruction: "  Suggest the tasting menu  ",
        sessionId: "sess-call",
      }),
    ).toBe(true);
    expect(endpoint.calls.whispers).toEqual([
      { instruction: "Suggest the tasting menu", sessionId: "sess-call" },
    ]);
    expect(events).toEqual([
      {
        type: "phone_line.active_call.response",
        requestId: "req-whisper",
        action: "whisper",
        ok: true,
        whisper: { ok: true, sessionId: "sess-call", delivered: true },
      },
    ]);
  });

  test("reports a declined whisper with ok false and its reason", async () => {
    const endpoint = endpointHarness({
      whisper: () => ({
        ok: false,
        delivered: false,
        reason: "No active phone call to steer.",
      }),
    });
    const { events, handle } = wsHarness(endpoint);
    await handle({
      type: "phone_line.active_call.whisper",
      requestId: "req-declined",
      instruction: "steer",
    });
    expect(events[0]).toMatchObject({
      action: "whisper",
      ok: false,
      reason: "No active phone call to steer.",
      whisper: { ok: false, delivered: false },
    });
  });

  test("forwards hangup reasons and reports the hangup action", async () => {
    const endpoint = endpointHarness();
    const { events, handle } = wsHarness(endpoint);
    expect(
      await handle({
        type: "phone_line.active_call.hangup",
        requestId: "req-hangup",
        reason: "Owner ended the call",
      }),
    ).toBe(true);
    expect(endpoint.calls.hangups).toEqual([{ reason: "Owner ended the call" }]);
    expect(events[0]).toEqual({
      type: "phone_line.active_call.response",
      requestId: "req-hangup",
      action: "hangup",
      ok: true,
      hangup: { ok: true, sessionId: "sess-call", ended: true },
    });
  });

  test("defaults the hangup reason when the command omits one", async () => {
    const endpoint = endpointHarness();
    const { handle } = wsHarness(endpoint);
    await handle({
      type: "phone_line.active_call.hangup",
      requestId: "req-default",
    });
    expect(endpoint.calls.hangups).toEqual([{ reason: DEFAULT_OWNER_HANGUP_REASON }]);
  });

  test("returns safe failure responses instead of throwing for invalid payloads", async () => {
    const endpoint = endpointHarness();
    const { events, handle } = wsHarness(endpoint);

    expect(await handle({ type: "phone_line.active_call.get" })).toBe(true);
    expect(events[0]).toEqual({
      type: "phone_line.active_call.response",
      requestId: "invalid",
      action: "get",
      ok: false,
      reason: "Invalid active-call snapshot request",
    });

    expect(
      await handle({
        type: "phone_line.active_call.whisper",
        requestId: "req-blank",
        instruction: "   ",
      }),
    ).toBe(true);
    expect(events[1]).toMatchObject({
      requestId: "req-blank",
      action: "whisper",
      ok: false,
      reason: "Whisper instruction must not be empty",
    });

    expect(
      await handle({
        type: "phone_line.active_call.hangup",
        requestId: "req-bad-reason",
        reason: "cut\nhere",
      }),
    ).toBe(true);
    expect(events[2]).toMatchObject({
      requestId: "req-bad-reason",
      action: "hangup",
      ok: false,
      reason: "Hangup reason must not contain control characters",
    });

    expect(endpoint.calls.whispers).toEqual([]);
    expect(endpoint.calls.hangups).toEqual([]);
  });

  test("reports unavailable controls without a numeric throw", async () => {
    const { events, handle } = wsHarness();
    await handle({
      type: "phone_line.active_call.whisper",
      requestId: "req-unavailable",
      instruction: "steer",
    });
    expect(events[0]).toEqual({
      type: "phone_line.active_call.response",
      requestId: "req-unavailable",
      action: "whisper",
      ok: false,
      reason: "Live phone-call controls are unavailable on this daemon",
    });
  });

  test("clamps overlong error reasons to 500 characters", async () => {
    const endpoint = endpointHarness({
      hangup: () => {
        throw new Error("E".repeat(1200));
      },
    });
    const { events, handle } = wsHarness(endpoint);
    await handle({
      type: "phone_line.active_call.hangup",
      requestId: "req-long",
    });
    expect(events[0]?.reason).toBe("E".repeat(500));
  });

  test("keeps the request id from the frame when snapshot reads fail", async () => {
    const endpoint = endpointHarness({
      getActiveCall: () => {
        throw new Error("ledger unavailable");
      },
    });
    const { events, handle } = wsHarness(endpoint);
    await handle({ type: "phone_line.active_call.get", requestId: "req-fail" });
    expect(events[0]).toEqual({
      type: "phone_line.active_call.response",
      requestId: "req-fail",
      action: "get",
      ok: false,
      reason: "ledger unavailable",
    });
  });
});

describe("control WebSocket live phone-call route", () => {
  test("answers get/whisper/hangup frames on an authenticated control socket", async () => {
    const endpoint = endpointHarness();
    const service = createControlService({
      port: 0,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer admin" ? { kind: "admin" } : false,
      phoneLineLive: endpoint,
    });
    closers.push(() => service.close());

    const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: {
        Authorization: "Bearer admin",
        "x-client-id": "phone-line-client",
      },
    } as never);
    closers.push(async () => {
      socket.close();
    });
    const replies = new Map<
      string,
      ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>
    >();
    const ready = Promise.withResolvers<void>();
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message.type === "session") ready.resolve();
      else if (message.type === "phone_line.active_call.response") {
        const waiter = replies.get(String(message.requestId ?? ""));
        if (waiter) {
          replies.delete(String(message.requestId ?? ""));
          waiter.resolve(message);
        }
      }
    });
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "sess-phone-line",
        provider: "openai",
        owner: "desktop",
      }),
    );
    await ready.promise;

    const send = (payload: Record<string, unknown>) => {
      const waiter = Promise.withResolvers<Record<string, unknown>>();
      replies.set(String(payload.requestId ?? ""), waiter);
      socket.send(JSON.stringify(payload));
      return waiter.promise;
    };

    const got = await send({
      type: "phone_line.active_call.get",
      requestId: "ws-get",
    });
    expect(got).toEqual({
      type: "phone_line.active_call.response",
      requestId: "ws-get",
      action: "get",
      ok: true,
      snapshot: activeSnapshot,
    });

    const whisper = await send({
      type: "phone_line.active_call.whisper",
      requestId: "ws-whisper",
      instruction: "Nudge toward the specials",
    });
    expect(whisper).toMatchObject({
      requestId: "ws-whisper",
      action: "whisper",
      ok: true,
      whisper: { ok: true, delivered: true },
    });
    expect(endpoint.calls.whispers).toEqual([{ instruction: "Nudge toward the specials" }]);

    const hangup = await send({
      type: "phone_line.active_call.hangup",
      requestId: "ws-hangup",
      reason: "Owner hung up",
    });
    expect(hangup).toMatchObject({
      requestId: "ws-hangup",
      action: "hangup",
      ok: true,
      hangup: { ok: true, ended: true },
    });
    expect(endpoint.calls.hangups).toEqual([{ reason: "Owner hung up" }]);
  });
});

describe("resolvePhonePersonaDisplayName", () => {
  const names = { martaSurname: "Serrano", kateSurname: "Vance" };

  test("maps the public phone personas to full display names", () => {
    expect(
      resolvePhonePersonaDisplayName({
        personaId: "marta-public",
        displayName: "Marta",
        ...names,
      }),
    ).toBe("Marta Serrano");
    expect(
      resolvePhonePersonaDisplayName({
        personaId: "kate-public",
        displayName: "Kate",
        ...names,
      }),
    ).toBe("Kate Vance");
    expect(
      resolvePhonePersonaDisplayName({
        personaId: "marta-public",
        displayName: null,
        ...names,
      }),
    ).toBe("Marta Serrano");
  });

  test("falls back to the trimmed display name and then the persona id", () => {
    expect(
      resolvePhonePersonaDisplayName({
        personaId: "custom-voice",
        displayName: "  Aurora  ",
        ...names,
      }),
    ).toBe("Aurora");
    expect(
      resolvePhonePersonaDisplayName({
        personaId: "custom-voice",
        displayName: " ",
        ...names,
      }),
    ).toBe("custom-voice");
    expect(
      resolvePhonePersonaDisplayName({
        personaId: null,
        displayName: null,
        ...names,
      }),
    ).toBeNull();
    expect(
      resolvePhonePersonaDisplayName({
        personaId: "",
        displayName: null,
        ...names,
      }),
    ).toBe("");
  });
});

function envelope(input: {
  type: "UserTurnFinal" | "AssistantTurnFinal";
  eventId: string;
  text: string;
  createdAt: string;
  sequence: number;
}): EventEnvelope {
  return {
    protocolVersion: PROTOCOL_VERSION,
    sessionId: "sess-call",
    provider: "openai",
    connectionEpoch: 1,
    eventId: input.eventId,
    source: "openai",
    ingestionPolicy: "eligible",
    createdAt: input.createdAt,
    sequence: input.sequence,
    type: input.type,
    payload: { turnId: `turn-${input.eventId}`, text: input.text },
  } as EventEnvelope;
}

describe("extractPhoneCallTranscript", () => {
  test("interleaves caller, assistant, and whisper entries chronologically", () => {
    const events: EventEnvelope[] = [
      envelope({
        type: "UserTurnFinal",
        eventId: "u1",
        text: "  I need a table for two  ",
        createdAt: "2026-01-01T00:00:01.000Z",
        sequence: 1,
      }),
      envelope({
        type: "AssistantTurnFinal",
        eventId: "a1",
        text: "Of course, when would you like it?",
        createdAt: "2026-01-01T00:00:02.000Z",
        sequence: 2,
      }),
      envelope({
        type: "UserTurnFinal",
        eventId: "u2",
        text: "Tonight at eight",
        createdAt: "2026-01-01T00:00:04.000Z",
        sequence: 4,
      }),
    ];
    const whispers: PhoneLineTranscriptEntry[] = [
      {
        id: "whisper:1",
        role: "whisper",
        text: "They asked for the terrace earlier",
        createdAt: "2026-01-01T00:00:03.000Z",
      },
    ];

    const transcript = extractPhoneCallTranscript(events, whispers);
    expect(transcript.map((entry) => [entry.role, entry.text])).toEqual([
      ["caller", "I need a table for two"],
      ["assistant", "Of course, when would you like it?"],
      ["whisper", "They asked for the terrace earlier"],
      ["caller", "Tonight at eight"],
    ]);
    expect(transcript[0]).toMatchObject({ id: "u1", sequence: 1 });
    expect(transcript.map((entry) => entry.createdAt)).toEqual([
      "2026-01-01T00:00:01.000Z",
      "2026-01-01T00:00:02.000Z",
      "2026-01-01T00:00:03.000Z",
      "2026-01-01T00:00:04.000Z",
    ]);
  });

  test("ignores empty turns and caps the transcript at maxEntries from the tail", () => {
    const events: EventEnvelope[] = [
      envelope({
        type: "UserTurnFinal",
        eventId: "blank",
        text: "   ",
        createdAt: "2026-01-01T00:00:00.500Z",
        sequence: 0,
      }),
      ...Array.from({ length: 5 }, (_, index) =>
        envelope({
          type: index % 2 === 0 ? "UserTurnFinal" : "AssistantTurnFinal",
          eventId: `e${index + 1}`,
          text: `line ${index + 1}`,
          createdAt: `2026-01-01T00:00:0${index + 1}.000Z`,
          sequence: index + 1,
        }),
      ),
    ];

    const capped = extractPhoneCallTranscript(events, [], 3);
    expect(capped.map((entry) => entry.text)).toEqual(["line 3", "line 4", "line 5"]);

    const all = extractPhoneCallTranscript(events, [], 200);
    expect(all).toHaveLength(5);
    expect(all.some((entry) => entry.text.trim() === "")).toBe(false);
  });

  test("breaks ties with the event sequence and keeps whispers last", () => {
    const sameTime = "2026-01-01T00:00:01.000Z";
    const events: EventEnvelope[] = [
      envelope({
        type: "AssistantTurnFinal",
        eventId: "a1",
        text: "second",
        createdAt: sameTime,
        sequence: 9,
      }),
      envelope({
        type: "UserTurnFinal",
        eventId: "u1",
        text: "first",
        createdAt: sameTime,
        sequence: 3,
      }),
    ];
    const transcript = extractPhoneCallTranscript(
      events,
      [
        {
          id: "whisper:tie",
          role: "whisper",
          text: "tail",
          createdAt: sameTime,
        },
      ],
      10,
    );
    expect(transcript.map((entry) => entry.text)).toEqual(["first", "second", "tail"]);
  });

  test("returns an empty transcript when no call events exist", () => {
    expect(extractPhoneCallTranscript([], [])).toEqual([]);
  });
});

/** Reads a runtime snapshot, asserting these endpoints stay synchronous for HTTP and WS callers. */
function readSnapshot(endpoint: PhoneLineLiveEndpoint): ActivePhoneCallSnapshot {
  const value = endpoint.getActiveCall();
  if (value instanceof Promise) throw new Error("expected a synchronous active-call snapshot");
  return value;
}

function record(
  overrides: Partial<ActivePhoneCallRuntimeRecord> = {},
): ActivePhoneCallRuntimeRecord {
  return {
    sessionId: "sess-call",
    phase: "active",
    callerNumber: "+34669910242",
    callDirection: "inbound",
    startedAt: "2026-01-01T00:00:00.000Z",
    whispers: [],
    ...overrides,
  };
}

function runtimeHarness(
  options: {
    active?: ActivePhoneCallRuntimeRecord | null;
    events?: readonly EventEnvelope[];
    persona?: { id: string; displayName: string } | undefined;
    authState?: "external_public" | "owner_locked" | "owner_unlocked" | null;
    deliverWhisper?: RuntimePhoneLineLiveDeps["deliverWhisper"];
    hangupCall?: RuntimePhoneLineLiveDeps["hangupCall"];
    settings?: { martaSurname: string; kateSurname: string };
  } = {},
) {
  const state = {
    active: options.active === undefined ? record() : (options.active ?? undefined),
    whispers: [] as Array<{ sessionId: string; instruction: string }>,
    hangups: [] as Array<{ sessionId: string; reason: string }>,
  };
  const endpoint = createRuntimePhoneLineLiveEndpoint({
    getActiveRecord: () => state.active,
    getAuthState: () =>
      options.authState === undefined ? "owner_unlocked" : (options.authState ?? undefined),
    getPersona: () =>
      options.persona === undefined
        ? { id: "marta-public", displayName: "Marta" }
        : options.persona,
    getPhoneLineSettings: () =>
      options.settings ?? { martaSurname: "Serrano", kateSurname: "Vance" },
    readSessionEvents: () => options.events ?? [],
    deliverWhisper: (sessionId, instruction) => {
      state.whispers.push({ sessionId, instruction });
      return options.deliverWhisper ? options.deliverWhisper(sessionId, instruction) : true;
    },
    hangupCall: (sessionId, reason) => {
      state.hangups.push({ sessionId, reason });
      return options.hangupCall
        ? options.hangupCall(sessionId, reason)
        : Promise.resolve({ ok: true, ended: true });
    },
    now: () => new Date("2026-01-01T00:00:10.000Z"),
  });
  return { endpoint, state };
}

describe("createRuntimePhoneLineLiveEndpoint", () => {
  test("returns an idle snapshot when no call is active", () => {
    const { endpoint } = runtimeHarness({ active: null });
    expect(readSnapshot(endpoint)).toEqual({
      active: false,
      sessionId: null,
      phase: "idle",
      callerNumber: null,
      callDirection: null,
      personaId: null,
      personaDisplayName: null,
      authState: null,
      startedAt: null,
      transcript: [],
      vocalis: { status: "disconnected" },
      recordCalls: false,
    });
  });

  test("maps Marta and Kate public personas to their display names", () => {
    const marta = runtimeHarness({
      persona: { id: "marta-public", displayName: "Marta" },
    });
    expect(readSnapshot(marta.endpoint).personaDisplayName).toBe("Marta Serrano");

    const kate = runtimeHarness({
      persona: { id: "kate-public", displayName: "Kate" },
    });
    expect(readSnapshot(kate.endpoint).personaDisplayName).toBe("Kate Vance");
  });

  test("uses custom surnames from phone-line settings", () => {
    const { endpoint } = runtimeHarness({
      persona: { id: "kate-public", displayName: "Kate" },
      settings: { martaSurname: "Ortiz", kateSurname: "Bennett" },
    });
    expect(readSnapshot(endpoint).personaDisplayName).toBe("Kate Bennett");
  });

  test("reports call state, transcript, auth state, and recordCalls false", () => {
    const whisperEntry: PhoneLineTranscriptEntry = {
      id: "whisper:prior",
      role: "whisper",
      text: "Earlier steering",
      createdAt: "2026-01-01T00:00:03.000Z",
    };
    const { endpoint } = runtimeHarness({
      active: record({
        phase: "ringing",
        callDirection: "outbound",
        whispers: [whisperEntry],
      }),
      authState: "owner_locked",
      events: [
        envelope({
          type: "UserTurnFinal",
          eventId: "u1",
          text: "Hello?",
          createdAt: "2026-01-01T00:00:01.000Z",
          sequence: 1,
        }),
        envelope({
          type: "AssistantTurnFinal",
          eventId: "a1",
          text: "Hi, this is Marta",
          createdAt: "2026-01-01T00:00:02.000Z",
          sequence: 2,
        }),
      ],
    });

    const snapshot = readSnapshot(endpoint);
    expect(activePhoneCallSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(snapshot).toMatchObject({
      active: true,
      sessionId: "sess-call",
      phase: "ringing",
      callerNumber: "+34669910242",
      callDirection: "outbound",
      personaId: "marta-public",
      personaDisplayName: "Marta Serrano",
      authState: "owner_locked",
      startedAt: "2026-01-01T00:00:00.000Z",
      recordCalls: false,
    });
    expect(snapshot.transcript.map((entry) => entry.role)).toEqual([
      "caller",
      "assistant",
      "whisper",
    ]);

    expect(readSnapshot(runtimeHarness({ authState: "external_public" }).endpoint).authState).toBe(
      "external_public",
    );
    expect(readSnapshot(runtimeHarness({ authState: "owner_unlocked" }).endpoint).authState).toBe(
      "owner_unlocked",
    );
    expect(readSnapshot(runtimeHarness({ authState: null }).endpoint).authState).toBe(
      "external_public",
    );
  });

  test("treats a phase ending call as active", () => {
    const { endpoint } = runtimeHarness({
      active: record({ phase: "ending" }),
    });
    const snapshot = readSnapshot(endpoint);
    expect(snapshot.active).toBe(true);
    expect(snapshot.phase).toBe("ending");
  });

  test("appends a delivered whisper to the transcript tail", async () => {
    const { endpoint, state } = runtimeHarness({
      events: [
        envelope({
          type: "UserTurnFinal",
          eventId: "u1",
          text: "One moment",
          createdAt: "2026-01-01T00:00:01.000Z",
          sequence: 1,
        }),
      ],
    });

    const result = await endpoint.whisper({
      instruction: "Offer the window table",
    });
    expect(result).toEqual({
      ok: true,
      sessionId: "sess-call",
      delivered: true,
    });
    expect(state.whispers).toEqual([
      { sessionId: "sess-call", instruction: "Offer the window table" },
    ]);

    const snapshot = readSnapshot(endpoint);
    expect(snapshot.transcript).toHaveLength(2);
    expect(snapshot.transcript.at(-1)).toMatchObject({
      role: "whisper",
      text: "Offer the window table",
      createdAt: "2026-01-01T00:00:10.000Z",
    });
    expect(snapshot.recordCalls).toBe(false);
  });

  test("keeps at most 50 whispers in the transcript feed", async () => {
    const { endpoint } = runtimeHarness();
    for (let index = 0; index < 55; index += 1)
      await endpoint.whisper({ instruction: `steer ${index}` });
    const whispers = readSnapshot(endpoint).transcript;
    expect(whispers).toHaveLength(50);
    expect(whispers[0]?.text).toBe("steer 5");
    expect(whispers.at(-1)?.text).toBe("steer 54");
  });

  test("refuses to whisper without an active or steerable call", async () => {
    for (const [label, active] of [
      ["idle record", record({ phase: "idle" })],
      ["ending record", record({ phase: "ending" })],
      ["no record", null],
    ] as const) {
      const { endpoint, state } = runtimeHarness({ active });
      expect(await endpoint.whisper({ instruction: "steer" })).toEqual({
        ok: false,
        delivered: false,
        reason: "No active phone call to steer.",
      });
      expect(state.whispers).toEqual([]);
      expect(label.length).toBeGreaterThan(0);
    }
  });

  test("reports a session mismatch or undeliverable whisper", async () => {
    const mismatch = runtimeHarness();
    expect(
      await mismatch.endpoint.whisper({
        instruction: "steer",
        sessionId: "other",
      }),
    ).toEqual({
      ok: false,
      sessionId: "sess-call",
      delivered: false,
      reason: "Requested session does not match the active phone call.",
    });
    expect(mismatch.state.whispers).toEqual([]);

    const undeliverable = runtimeHarness({ deliverWhisper: () => false });
    expect(await undeliverable.endpoint.whisper({ instruction: "steer" })).toEqual({
      ok: false,
      sessionId: "sess-call",
      delivered: false,
      reason: "Could not deliver whisper to the active voice call.",
    });
    expect(readSnapshot(undeliverable.endpoint).transcript).toEqual([]);
  });

  test("hangup transitions the phase to ending and invokes hangupCall", async () => {
    const { endpoint, state } = runtimeHarness();
    const result = await endpoint.hangup({
      reason: "Owner closed the monitor",
    });
    expect(result).toEqual({ ok: true, sessionId: "sess-call", ended: true });
    expect(state.hangups).toEqual([{ sessionId: "sess-call", reason: "Owner closed the monitor" }]);
    expect(readSnapshot(endpoint).phase).toBe("ending");
    expect(readSnapshot(endpoint).active).toBe(true);
  });

  test("hangup reports telephony failures without clearing the phase", async () => {
    const { endpoint } = runtimeHarness({
      hangupCall: () => Promise.resolve({ ok: false, ended: false, reason: "bridge refused" }),
    });
    expect(await endpoint.hangup({ reason: "Owner hung up" })).toEqual({
      ok: false,
      sessionId: "sess-call",
      ended: false,
      reason: "bridge refused",
    });

    const partial = runtimeHarness({
      hangupCall: () => Promise.resolve({ ok: true }),
    });
    expect(await partial.endpoint.hangup({ reason: "Owner hung up" })).toEqual({
      ok: true,
      sessionId: "sess-call",
      ended: true,
    });
  });

  test("hangup refuses idle calls and session mismatches", async () => {
    const idle = runtimeHarness({ active: record({ phase: "idle" }) });
    expect(await idle.endpoint.hangup({ reason: "done" })).toEqual({
      ok: false,
      ended: false,
      reason: "No active phone call to hang up.",
    });
    expect(idle.state.hangups).toEqual([]);

    const none = runtimeHarness({ active: null });
    expect(await none.endpoint.hangup({ reason: "done" })).toEqual({
      ok: false,
      ended: false,
      reason: "No active phone call to hang up.",
    });

    const mismatch = runtimeHarness();
    expect(await mismatch.endpoint.hangup({ reason: "done", sessionId: "other" })).toEqual({
      ok: false,
      sessionId: "sess-call",
      ended: false,
      reason: "Requested session does not match the active phone call.",
    });
    expect(mismatch.state.hangups).toEqual([]);
    expect(readSnapshot(mismatch.endpoint).phase).toBe("active");
  });

  test("updateVocalisHealth replaces the vocalis section of the snapshot", () => {
    const { endpoint } = runtimeHarness({ active: null });
    expect(readSnapshot(endpoint).vocalis).toEqual({ status: "disconnected" });

    endpoint.updateVocalisHealth?.({
      status: "reconnecting",
      usingCachedIp: true,
      reconnectCount: 3,
      lastError: "socket reset",
    });
    expect(readSnapshot(endpoint).vocalis).toEqual({
      status: "reconnecting",
      usingCachedIp: true,
      reconnectCount: 3,
      lastError: "socket reset",
    });

    const health: VocalisHealthSummary = {
      status: "connected",
      usbAudioState: "active",
    };
    endpoint.updateVocalisHealth?.(health);
    health.status = "error";
    expect(readSnapshot(endpoint).vocalis).toEqual({
      status: "connected",
      usbAudioState: "active",
    });
    // Health lives on the endpoint, not the shared deps, so a fresh endpoint starts disconnected.
    expect(readSnapshot(runtimeHarness().endpoint).vocalis).toEqual({
      status: "disconnected",
    });
  });

  test("includes nativeAudio status and audioBackend in active-call snapshots", () => {
    const endpoint = createRuntimePhoneLineLiveEndpoint({
      getActiveRecord: () => record(),
      getAuthState: () => "external_public",
      getPersona: () => ({ id: "marta-public", displayName: "Marta" }),
      getPhoneLineSettings: () => ({
        martaSurname: "Serrano",
        kateSurname: "Vance",
        audioBackend: "auto",
      }),
      getNativeAudio: () => ({
        mode: "shizuku",
        available: true,
        active: true,
        txStrategy: "usage_media_incall_music",
      }),
      readSessionEvents: () => [],
      deliverWhisper: () => true,
      hangupCall: async () => ({ ok: true, ended: true }),
    });

    const snapshot = readSnapshot(endpoint);
    expect(snapshot.nativeAudio).toEqual({
      mode: "shizuku",
      available: true,
      active: true,
      txStrategy: "usage_media_incall_music",
    });
    expect(snapshot.audioBackend).toBe("auto");
    expect(snapshot.recordCalls).toBe(false);
  });
});

describe("enrolled Android phone-line device phone_call sessions", () => {
  test("allows pinned phone-line device to start/end phone_call with recordCalls:false and rejects other devices", async () => {
    const bridge = new PhoneLineControlBridge({ authorizedDeviceId: "dev-redmi" });
    const createdCalls: Array<{
      sessionId: string;
      sessionChannel?: string;
      recordCalls?: boolean;
      callerNumber?: string | null;
      callDirection?: string;
    }> = [];
    const endedCalls: Array<{ sessionId: string; connectionEpoch: number }> = [];

    const service = createControlService({
      port: 0,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer redmi-cred") return { kind: "device", deviceId: "dev-redmi" };
        if (auth === "Bearer other-cred") return { kind: "device", deviceId: "dev-other" };
        return false;
      },
      phoneLineControl: bridge,
      prepareSession: async () => ({
        commit: async () => undefined,
        rollback: async () => undefined,
      }),
      createOpenAiCall: async (req) => {
        createdCalls.push({
          sessionId: req.sessionId,
          sessionChannel: req.sessionChannel,
          recordCalls: req.recordCalls,
          callerNumber: req.callerNumber,
          callDirection: req.callDirection,
        });
        return { answerSdp: "v=0\r\ns=answer\r\n", outputGainDb: 5.5 };
      },
      endOpenAiCall: async (req) => {
        endedCalls.push({
          sessionId: req.sessionId,
          connectionEpoch: req.connectionEpoch,
        });
        return { closed: true };
      },
    });
    closers.push(async () => {
      await service.close();
      bridge.close();
    });
    const base = `http://127.0.0.1:${service.port}`;
    const wsBase = `ws://127.0.0.1:${service.port}`;

    const openControlStart = (credential: string, deviceId: string, sessionId: string) =>
      new Promise<{ ok: boolean; epoch?: number; error?: string }>((resolve) => {
        const ws = new WebSocket(`${wsBase}/v1/control`, {
          headers: {
            Authorization: `Bearer ${credential}`,
            "X-Client-Id": `android:${deviceId}`,
          },
        } as unknown as string[]);
        ws.addEventListener("open", () => {
          ws.send(
            JSON.stringify({
              type: "start",
              sessionId,
              provider: "openai",
              owner: "android",
              sessionChannel: "phone_call",
              callerNumber: "+34669910242",
              callDirection: "inbound",
            }),
          );
        });
        ws.addEventListener("message", (event) => {
          const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (msg.type === "session") {
            ws.close();
            resolve({ ok: true, epoch: Number(msg.connectionEpoch) });
          } else if (msg.type === "error") {
            ws.close();
            const nested =
              typeof msg.error === "object" && msg.error !== null
                ? (msg.error as { message?: unknown }).message
                : undefined;
            resolve({ ok: false, error: String(nested ?? msg.message ?? "") });
          }
        });
      });

    // Non-pinned device is rejected on /v1/control phone_call start.
    const rejected = await openControlStart("other-cred", "dev-other", "phone-native-bad");
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("not authorized for phone-line sessions");

    // Pinned phone-line device starts /v1/control session and signals /v1/openai/calls.
    const started = await openControlStart("redmi-cred", "dev-redmi", "phone-native-ok");
    expect(started.ok).toBe(true);
    expect(started.epoch).toBe(1);

    const callRes = await fetch(`${base}/v1/openai/calls`, {
      method: "POST",
      headers: {
        Authorization: "Bearer redmi-cred",
        "X-Client-Id": "android:dev-redmi",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "phone-native-ok",
        connectionEpoch: started.epoch,
        sdp: "v=0\r\ns=offer\r\n",
        sessionChannel: "phone_call",
        callerNumber: "+34669910242",
        callDirection: "inbound",
        recordCalls: true, // Even if a client attempts true, server enforces false.
      }),
    });
    expect(callRes.status).toBe(200);
    expect(createdCalls).toEqual([
      {
        sessionId: "phone-native-ok",
        sessionChannel: "phone_call",
        recordCalls: false,
        callerNumber: "+34669910242",
        callDirection: "inbound",
      },
    ]);

    const endRes = await fetch(`${base}/v1/openai/calls`, {
      method: "DELETE",
      headers: {
        Authorization: "Bearer redmi-cred",
        "X-Client-Id": "android:dev-redmi",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sessionId: "phone-native-ok",
        connectionEpoch: started.epoch,
      }),
    });
    expect(endRes.status).toBe(200);
    expect(endedCalls).toEqual([{ sessionId: "phone-native-ok", connectionEpoch: 1 }]);
  });

  test("POST /v1/phone-line/active-call/take-over is admin-only and supports HTTP + WS take over", async () => {
    const takeOvers: Array<{ reason: string; sessionId?: string }> = [];
    const endpoint: PhoneLineLiveEndpoint = {
      ...endpointHarness(),
      takeOver: async (input) => {
        takeOvers.push(input);
        return { ok: true, sessionId: input.sessionId ?? "sess-call", takenOver: true };
      },
    };
    const service = createControlService({
      port: 0,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin") return { kind: "admin" };
        if (auth === "Bearer device") return { kind: "device", deviceId: "dev-1" };
        return false;
      },
      phoneLineLive: endpoint,
      prepareSession: async () => ({
        commit: async () => undefined,
        rollback: async () => undefined,
      }),
    });
    closers.push(() => service.close());
    const base = `http://127.0.0.1:${service.port}`;

    // Non-admin device rejected with 403.
    const forbidden = await fetch(`${base}/v1/phone-line/active-call/take-over`, {
      method: "POST",
      headers: { Authorization: "Bearer device", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(forbidden.status).toBe(403);

    // Admin succeeds with 200.
    const okRes = await fetch(`${base}/v1/phone-line/active-call/take-over`, {
      method: "POST",
      headers: { Authorization: "Bearer admin", "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "sess-call", reason: "Owner picked up" }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      sessionId: "sess-call",
      takenOver: true,
    });
    expect(takeOvers).toEqual([{ sessionId: "sess-call", reason: "Owner picked up" }]);

    // WS take_over RPC works cleanly for direct handler calls.
    const { events, handle } = wsHarness(endpoint);
    expect(
      await handle({
        type: "phone_line.active_call.take_over",
        requestId: "req-take-over",
        sessionId: "sess-call",
      }),
    ).toBe(true);
    expect(events[0]).toMatchObject({
      type: "phone_line.active_call.response",
      requestId: "req-take-over",
      action: "take_over",
      ok: true,
      takeOver: { ok: true, sessionId: "sess-call", takenOver: true },
    });

    // Live /v1/control WS take_over enforces admin-only authorization (matches HTTP gate).
    const wsBase = `ws://127.0.0.1:${service.port}`;
    const sendWsTakeOver = (token: string, sessionId: string, requestId: string) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/v1/control`, {
          headers: {
            Authorization: `Bearer ${token}`,
            "X-Client-Id": `client-${token}`,
          },
        } as unknown as string[]);
        ws.addEventListener("open", () => {
          ws.send(
            JSON.stringify({
              type: "start",
              sessionId,
              provider: "openai",
              owner: token === "admin" ? "desktop" : "android",
            }),
          );
        });
        ws.addEventListener("message", (event) => {
          const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (msg.type === "session") {
            ws.send(
              JSON.stringify({
                type: "phone_line.active_call.take_over",
                requestId,
                sessionId: "sess-call",
                reason: "WS take over",
              }),
            );
          } else if (
            msg.type === "phone_line.active_call.response" &&
            msg.requestId === requestId
          ) {
            ws.close();
            resolve(msg);
          } else if (msg.type === "error") {
            ws.close();
            reject(new Error(JSON.stringify(msg)));
          }
        });
        ws.addEventListener("error", () => reject(new Error("WebSocket error")));
      });

    const beforeDeviceCount = takeOvers.length;
    const deviceWsResponse = await sendWsTakeOver("device", "sess-ws-device", "req-ws-dev");
    expect(deviceWsResponse).toMatchObject({
      type: "phone_line.active_call.response",
      requestId: "req-ws-dev",
      action: "take_over",
      ok: false,
      reason: "Live phone-call take over requires admin access",
    });
    expect(takeOvers).toHaveLength(beforeDeviceCount);

    const adminWsResponse = await sendWsTakeOver("admin", "sess-ws-admin", "req-ws-admin");
    expect(adminWsResponse).toMatchObject({
      type: "phone_line.active_call.response",
      requestId: "req-ws-admin",
      action: "take_over",
      ok: true,
      takeOver: { ok: true, sessionId: "sess-call", takenOver: true },
    });
    expect(takeOvers).toHaveLength(beforeDeviceCount + 1);
  });

  test("POST /v1/phone-line/bridge-health forwards vocalis_health SSE and vocalisGatewayHealthy in settings_updated to Android subscribers", async () => {
    const bridge = new PhoneLineControlBridge({
      authorizedDeviceId: "dev-redmi",
      keepaliveIntervalMs: 0,
      getLiveSettings: () => ({
        revision: 12,
        answerRingDelay: 2,
        audioBackend: "vocalis",
      }),
    });
    const phoneLineLive = createRuntimePhoneLineLiveEndpoint({
      getActiveRecord: () => undefined,
      getAuthState: () => undefined,
      getPersona: () => undefined,
      getPhoneLineSettings: () => ({
        martaSurname: "Serrano",
        kateSurname: "Vance",
        audioBackend: "vocalis",
      }),
      readSessionEvents: () => [],
      deliverWhisper: () => false,
      hangupCall: async () => ({ ok: false }),
    });

    const service = createControlService({
      port: 0,
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer admin-token") return { kind: "admin" };
        if (auth === "Bearer redmi-cred") return { kind: "device", deviceId: "dev-redmi" };
        return false;
      },
      phoneLineControl: bridge,
      phoneLineLive,
    });
    closers.push(async () => {
      await service.close();
      bridge.close();
    });

    const base = `http://127.0.0.1:${service.port}`;
    const abort = new AbortController();
    const sseResponse = await fetch(`${base}/v1/phone-line/commands/stream`, {
      headers: { Authorization: "Bearer redmi-cred" },
      signal: abort.signal,
    });
    expect(sseResponse.status).toBe(200);
    const reader = sseResponse.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const nextSseEvent = async (): Promise<{ event: string; data: unknown }> => {
      for (;;) {
        const sep = buffer.indexOf("\n\n");
        if (sep !== -1) {
          const raw = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          let event = "";
          let data: unknown;
          for (const line of raw.split("\n")) {
            if (line.startsWith("event: ")) event = line.slice("event: ".length);
            else if (line.startsWith("data: ")) data = JSON.parse(line.slice("data: ".length));
          }
          return { event, data };
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("SSE stream closed early");
        buffer += decoder.decode(value, { stream: true });
      }
    };

    try {
      expect((await nextSseEvent()).event).toBe("connected");
      const initialSettings = await nextSseEvent();
      expect(initialSettings.event).toBe("settings_updated");
      expect(initialSettings.data).toMatchObject({
        audioBackend: "auto",
        vocalisGatewayHealthy: false,
      });

      // Production HTTP POST /v1/phone-line/bridge-health -> Android SSE immediately receives vocalis_health!
      const healthyRes = await fetch(`${base}/v1/phone-line/bridge-health`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: "connected", usbAudioState: "idle" }),
      });
      expect(healthyRes.status).toBe(200);

      const vocalisHealthyEvent = await nextSseEvent();
      expect(vocalisHealthyEvent.event).toBe("vocalis_health");
      expect(vocalisHealthyEvent.data).toMatchObject({
        status: "connected",
        healthy: true,
      });

      // Subsequent settings_updated carries vocalisGatewayHealthy: true.
      bridge.notifySettingsUpdated({
        revision: 13,
        answerRingDelay: 2,
        audioBackend: "auto",
      });
      const updatedSettings = await nextSseEvent();
      expect(updatedSettings.event).toBe("settings_updated");
      expect(updatedSettings.data).toMatchObject({
        revision: 13,
        audioBackend: "auto",
        vocalisGatewayHealthy: true,
      });

      // Disconnected bridge-health POST flips vocalis_health back to healthy: false.
      const unhealthyRes = await fetch(`${base}/v1/phone-line/bridge-health`, {
        method: "POST",
        headers: {
          Authorization: "Bearer admin-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ status: "disconnected", lastError: "usb unplug" }),
      });
      expect(unhealthyRes.status).toBe(200);

      const vocalisDownEvent = await nextSseEvent();
      expect(vocalisDownEvent.event).toBe("vocalis_health");
      expect(vocalisDownEvent.data).toMatchObject({
        status: "disconnected",
        healthy: false,
      });
    } finally {
      abort.abort();
      await reader.cancel().catch(() => undefined);
    }
  });
});
