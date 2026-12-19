import { describe, expect, test } from "bun:test";
import {
  DEFAULT_DROP_RECOVERY_MAX_AGE_MS,
  DEFAULT_DROP_RECOVERY_MAX_CHAIN_DEPTH,
  LiveForkError,
  OPENAI_LIVE_FORK_RETENTION_MS,
  OpenAiLiveForkClient,
  SESSION_ID_PATTERN,
  classifyLiveForkFailure,
  evaluateDropRecoveryFork,
  evaluateForkEligibility,
  redactLiveForkResultForLog,
  shouldAllowDropRecoveryFork,
  type ForkEligibilityInput,
  type LiveForkFallbackReason,
  type LiveForkRequestInput,
} from "./live-fork.ts";

const SAMPLE_OFFER_SDP = [
  "v=0",
  "o=- 12345 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "a=ice-ufrag:abcd",
  "a=ice-pwd:supersecreticepassword123456",
  "a=fingerprint:sha-256 AA:BB:CC:DD",
].join("\r\n");

const SAMPLE_ANSWER_SDP = [
  "v=0",
  "o=- 67890 2 IN IP4 10.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "a=ice-pwd:servericepassword987654",
].join("\r\n");

describe("OpenAiLiveForkClient", () => {
  test("forks a stored GPT-Live 1.2 session and serializes ONLY official store/client/delegation overrides", async () => {
    const calls: Array<{ url: string; method?: string; headers: Headers; body: unknown }> = [];
    const client = new OpenAiLiveForkClient({
      apiKey: "sk-live-test-secret-123456",
      organization: "org_test",
      project: "proj_test",
      fetch: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method,
          headers: new Headers(init?.headers),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return new Response(
          JSON.stringify({
            session: {
              id: "live_u2_Ewox0p3oMZfcczxgtUhoS3NmOxfFzcyb",
              object: "live.session",
              model: "gpt-live-1.2",
              store: false,
              speech_eagerness: "low",
              expires_at: 1_797_694_786,
              status: "active",
            },
            transport: {
              type: "webrtc",
              sdp: SAMPLE_ANSWER_SDP,
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    });

    const result = await client.forkSession({
      sourceProviderSessionId: "live_u1_Ewowhp3oMXCjqb1Rn78GuqbEn1BmyjDE",
      sdp: SAMPLE_OFFER_SDP,
      dcid: 4,
      store: false,
      client: {
        data_channel: {
          allowed_client_events: ["session.thinking.append"],
          allowed_server_events: ["conversation.item.created"],
        },
      },
      delegation: { type: "responses", acknowledgement_delay_ms: 400 },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://api.openai.com/v1/live/sessions/live_u1_Ewowhp3oMXCjqb1Rn78GuqbEn1BmyjDE/fork",
    );
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer sk-live-test-secret-123456");
    expect(calls[0]!.headers.get("openai-organization")).toBe("org_test");
    expect(calls[0]!.headers.get("openai-project")).toBe("proj_test");
    expect(calls[0]!.body).toEqual({
      transport: { type: "webrtc", sdp: SAMPLE_OFFER_SDP, dcid: 4 },
      session: {
        store: false,
        client: {
          data_channel: {
            allowed_client_events: ["session.thinking.append"],
            allowed_server_events: ["conversation.item.created"],
          },
        },
        delegation: { type: "responses", acknowledgement_delay_ms: 400 },
      },
    });

    expect(result).toEqual({
      id: "live_u2_Ewox0p3oMZfcczxgtUhoS3NmOxfFzcyb",
      sourceProviderSessionId: "live_u1_Ewowhp3oMXCjqb1Rn78GuqbEn1BmyjDE",
      object: "live.session",
      model: "gpt-live-1.2",
      transport: {
        type: "webrtc",
        sdp: SAMPLE_ANSWER_SDP,
        dcid: 4,
      },
      store: false,
      speechEagerness: "low",
      expiresAtSeconds: 1_797_694_786,
      expiresAtMs: 1_797_694_786_000,
      status: "active",
      sidebandUrl:
        "wss://api.openai.com/v1/live/sessions/live_u2_Ewox0p3oMZfcczxgtUhoS3NmOxfFzcyb/attach",
    });

    const redacted = redactLiveForkResultForLog(result);
    expect(redacted.answerSdpChars).toBe(SAMPLE_ANSWER_SDP.length);
    expect(JSON.stringify(redacted)).not.toContain("servericepassword987654");
  });

  test("never serializes unsupported override fields onto POST /v1/live/sessions/{id}/fork", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const client = new OpenAiLiveForkClient({
      apiKey: "sk-live-test-strict-123456",
      fetch: async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            session: { id: "live_u2_strict123", model: "gpt-live-1.2", store: true },
            transport: { type: "webrtc", sdp: SAMPLE_ANSWER_SDP },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    });

    const taintedInput = {
      sourceProviderSessionId: "live_u1_source123",
      sdp: SAMPLE_OFFER_SDP,
      store: true,
      // Unsupported fields injected dynamically must never be serialized:
      model: "gpt-live-1.2",
      voice: "voice_custom_kate",
      instructions: "Should never be sent on fork",
      speechEagerness: "low",
      speech_eagerness: "low",
      wakePolicy: { type: "speech" },
      wake_policy: { type: "speech" },
      idleTimeoutS: 30,
      idle_timeout_s: 30,
      includeInputAudio: true,
      include_input_audio: true,
      session: {
        store: true,
        delegation: { type: "responses" },
        model: "gpt-live-1.2",
        audio: { output: { voice: "ash" } },
        instructions: "Should never be sent on fork",
        speech_eagerness: "high",
        wake_policy: { type: "speech" },
        idle_timeout_s: 20,
        include_input_audio: false,
      },
    } as unknown as LiveForkRequestInput;

    await client.forkSession(taintedInput);
    expect(capturedBody).toEqual({
      transport: { type: "webrtc", sdp: SAMPLE_OFFER_SDP },
      session: {
        store: true,
        delegation: { type: "responses" },
      },
    });
    const sessionKeys = Object.keys((capturedBody?.session as Record<string, unknown>) ?? {});
    for (const forbidden of [
      "model",
      "voice",
      "audio",
      "speechEagerness",
      "speech_eagerness",
      "instructions",
      "wakePolicy",
      "wake_policy",
      "idleTimeoutS",
      "idle_timeout_s",
      "includeInputAudio",
      "include_input_audio",
    ]) {
      expect(sessionKeys).not.toContain(forbidden);
    }
  });

  test("parses flat 201 Created response payloads as well as nested session payloads", async () => {
    const client = new OpenAiLiveForkClient({
      apiKey: "sk-live-test-flat-123456",
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "live_u2_flatFork123",
            object: "live.session",
            model: "gpt-live-1.2",
            store: true,
            speech_eagerness: "medium",
            transport: { type: "webrtc", sdp: SAMPLE_ANSWER_SDP },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
    });

    const result = await client.forkSession({
      sourceProviderSessionId: "live_u1_source123",
      sdp: SAMPLE_OFFER_SDP,
    });
    expect(result.id).toBe("live_u2_flatFork123");
    expect(result.object).toBe("live.session");
    expect(result.model).toBe("gpt-live-1.2");
    expect(result.store).toBe(true);
    expect(result.speechEagerness).toBe("medium");
    expect(result.transport.sdp).toBe(SAMPLE_ANSWER_SDP);
  });

  test("enforces strict SESSION_ID_PATTERN with no path traversal", async () => {
    let fetchCalled = false;
    const client = new OpenAiLiveForkClient({
      apiKey: "sk-live-test-validation-123456",
      fetch: async () => {
        fetchCalled = true;
        return new Response("{}", { status: 201 });
      },
    });

    const badIds = [
      "",
      "   ",
      "../other",
      "live_u1_abc/../../admin",
      "live_u1_abc?foo=bar",
      "live_u1_abc#frag",
      "live_u1_with spaces",
      "a".repeat(257),
    ];

    for (const badId of badIds) {
      expect(SESSION_ID_PATTERN.test(badId)).toBe(false);
      await expect(
        client.forkSession({ sourceProviderSessionId: badId, sdp: SAMPLE_OFFER_SDP }),
      ).rejects.toThrow(LiveForkError);
    }
    expect(fetchCalled).toBe(false);
  });

  test("redacts secrets and raw/escaped/inline SDP in all error messages", async () => {
    const apiKey = "sk-very-secret-live-fork-key-987654321";
    const client = new OpenAiLiveForkClient({
      apiKey,
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: {
              message: `Failed for Bearer ${apiKey} and sk-othersecret999999 with sdp v=0\\r\\na=ice-pwd:leakme12345\\r\\nc=IN IP4 192.168.1.9`,
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
    });

    let caught: unknown;
    try {
      await client.forkSession({
        sourceProviderSessionId: "live_u1_source123",
        sdp: SAMPLE_OFFER_SDP,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(LiveForkError);
    const err = caught as LiveForkError;
    expect(err.fallbackReason).toBe("transient_http");
    expect(err.retryable).toBe(true);
    const serialized = `${err.message} ${JSON.stringify(err.toJSON())}`;
    expect(serialized).not.toContain(apiKey);
    expect(serialized).not.toContain("sk-othersecret999999");
    expect(serialized).not.toContain("leakme12345");
    expect(serialized).not.toContain("192.168.1.9");
  });

  test("classifies all typed fork fallback reasons cleanly via forkSession and tryForkSession", async () => {
    expect(classifyLiveForkFailure({ status: 404, errorMessage: "Session not found" })).toBe(
      "not_found",
    );
    expect(classifyLiveForkFailure({ status: 409, errorMessage: "Session is still active" })).toBe(
      "unfinalized",
    );
    expect(
      classifyLiveForkFailure({ status: 400, errorMessage: "Cannot fork an unfinalized session" }),
    ).toBe("unfinalized");
    expect(classifyLiveForkFailure({ status: 410, errorMessage: "Session expired" })).toBe(
      "expired",
    );
    expect(
      classifyLiveForkFailure({
        status: 400,
        errorMessage: "Session was created with store=false and is not forkable",
      }),
    ).toBe("unsupported");
    expect(classifyLiveForkFailure({ status: 401, errorMessage: "Invalid API key" })).toBe(
      "unsupported",
    );
    expect(classifyLiveForkFailure({ status: 401, errorMessage: "Token expired" })).toBe(
      "unsupported",
    );
    expect(classifyLiveForkFailure({ status: 501, errorMessage: "Not implemented" })).toBe(
      "unsupported",
    );
    expect(classifyLiveForkFailure({ status: 429, errorMessage: "Rate limited" })).toBe(
      "transient_http",
    );
    expect(classifyLiveForkFailure({ status: 503, errorMessage: "Upstream unavailable" })).toBe(
      "transient_http",
    );
    expect(
      classifyLiveForkFailure({ status: 503, errorMessage: "Upstream lease expired temporarily" }),
    ).toBe("transient_http");
    expect(classifyLiveForkFailure({ kind: "invalid_response" })).toBe("invalid_response");

    const cases: Array<{ status: number; body: string; expected: LiveForkFallbackReason }> = [
      {
        status: 404,
        body: JSON.stringify({ error: { code: "session_not_found", message: "No such session" } }),
        expected: "not_found",
      },
      {
        status: 409,
        body: JSON.stringify({ error: { message: "Session is still active and not closed yet" } }),
        expected: "unfinalized",
      },
      {
        status: 410,
        body: JSON.stringify({ error: { message: "Session retention TTL expired" } }),
        expected: "expired",
      },
      {
        status: 400,
        body: JSON.stringify({ error: { message: "Forking unsupported because store is false" } }),
        expected: "unsupported",
      },
      {
        status: 503,
        body: JSON.stringify({ error: { message: "Service temporarily overloaded" } }),
        expected: "transient_http",
      },
      {
        status: 201,
        body: JSON.stringify({
          session: { id: "live_u2_ok" },
          transport: { type: "webrtc", sdp: "bad-sdp" },
        }),
        expected: "invalid_response",
      },
    ];

    for (const c of cases) {
      const client = new OpenAiLiveForkClient({
        apiKey: "sk-live-test-classify-123456",
        fetch: async () => new Response(c.body, { status: c.status }),
      });
      const res = await client.tryForkSession({
        sourceProviderSessionId: "live_u1_source123",
        sdp: SAMPLE_OFFER_SDP,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.fallbackReason).toBe(c.expected);
      }
    }
  });

  test("reports a decoded flat child before rejecting an aborted 201", async () => {
    const controller = new AbortController();
    const children: string[] = [];
    const client = new OpenAiLiveForkClient({
      apiKey: "fixture",
      fetch: async () =>
        Object.assign(new Response(null, { status: 201 }), {
          json: async () => {
            controller.abort();
            return { id: "child", transport: { sdp: SAMPLE_ANSWER_SDP } };
          },
        }),
    });
    const result = await client.tryForkSession({
      sourceProviderSessionId: "parent",
      sdp: SAMPLE_OFFER_SDP,
      signal: controller.signal,
      onChildSessionId: (id) => children.push(id),
    });
    expect(result).toMatchObject({ ok: false, error: { code: "aborted" } });
    expect(children).toEqual(["child"]);
  });

  test("never claims the parent, an invalid ID, an envelope ID or a non-201 response", async () => {
    const children: string[] = [];
    for (const [status, payload] of [
      [201, { session: { id: "parent" } }],
      [201, { session: { id: "bad/id" } }],
      [201, { session: {}, id: "foreign" }],
      [200, { session: { id: "foreign" } }],
    ] as const) {
      const client = new OpenAiLiveForkClient({
        apiKey: "fixture",
        fetch: async () =>
          Response.json({ ...payload, transport: { sdp: SAMPLE_ANSWER_SDP } }, { status }),
      });
      const result = await client.tryForkSession({
        sourceProviderSessionId: "parent",
        sdp: SAMPLE_OFFER_SDP,
        onChildSessionId: (id) => children.push(id),
      });
      expect(result.ok).toBeFalse();
    }
    expect(children).toEqual([]);
  });

  test("a stalled 201 body is cancelled when its drain grace expires", async () => {
    const controller = new AbortController();
    const client = new OpenAiLiveForkClient({
      apiKey: "fixture",
      fetch: async (_url, init) =>
        Object.assign(new Response(null, { status: 201 }), {
          json: () =>
            new Promise((_, reject) => {
              const transport = init!.signal!;
              transport.addEventListener("abort", () => reject(transport.reason));
              controller.abort();
            }),
        }),
    });
    const result = await client.tryForkSession({
      sourceProviderSessionId: "parent",
      sdp: SAMPLE_OFFER_SDP,
      signal: controller.signal,
      answerDrainMs: 1,
    });
    expect(result).toMatchObject({ ok: false, error: { code: "aborted" } });
  });

  test("maps abort during response body parsing to code aborted and fallbackReason transient_http", async () => {
    const controller = new AbortController();
    const fakeResponse = {
      status: 201,
      json: async () => {
        controller.abort();
        throw new DOMException("The operation was aborted.", "AbortError");
      },
    } as unknown as Response;

    const client = new OpenAiLiveForkClient({
      apiKey: "sk-live-test-abort-body-123456",
      fetch: async () => fakeResponse,
    });

    const result = await client.tryForkSession({
      sourceProviderSessionId: "live_u1_source123",
      sdp: SAMPLE_OFFER_SDP,
      signal: controller.signal,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("aborted");
      expect(result.fallbackReason).toBe("transient_http");
      expect(result.retryable).toBe(false);
    }
  });
});

describe("shouldAllowDropRecoveryFork & evaluateDropRecoveryFork", () => {
  const nowMs = Date.parse("2026-12-19T18:00:00.000Z");

  test("allows bounded same-episode drop recovery with store=true, age <= 30m, and chainDepth < 3", () => {
    for (const chainDepth of [0, 1, 2]) {
      expect(
        shouldAllowDropRecoveryFork({
          sourceProviderSessionId: "live_u1_abc123",
          closedAtMs: nowMs - 10 * 60_000,
          nowMs,
          chainDepth,
          storeEnabled: true,
        }),
      ).toBe(true);
    }

    const decision = evaluateDropRecoveryFork({
      sourceProviderSessionId: "live_u1_abc123",
      closedAtMs: nowMs - DEFAULT_DROP_RECOVERY_MAX_AGE_MS,
      nowMs,
      chainDepth: 1,
      storeEnabled: true,
    });
    expect(decision).toEqual({
      allow: true,
      nextChainDepth: 2,
      ageMs: DEFAULT_DROP_RECOVERY_MAX_AGE_MS,
    });
  });

  test("rejects multi-day boundaries, excessive chain depth, disabled store, and invalid IDs", () => {
    expect(
      evaluateDropRecoveryFork({
        sourceProviderSessionId: "live_u1_abc123",
        closedAtMs: nowMs - 5 * 60_000,
        nowMs,
        chainDepth: 0,
        storeEnabled: false,
      }),
    ).toEqual({ allow: false, reason: "store_disabled" });

    expect(
      evaluateDropRecoveryFork({
        sourceProviderSessionId: "live_u1_abc123",
        closedAtMs: nowMs - 5 * 60_000,
        nowMs,
        chainDepth: DEFAULT_DROP_RECOVERY_MAX_CHAIN_DEPTH,
        storeEnabled: true,
      }),
    ).toEqual({ allow: false, reason: "chain_depth_exceeded" });

    expect(
      shouldAllowDropRecoveryFork({
        sourceProviderSessionId: "live_u1_abc123",
        closedAtMs: nowMs - (DEFAULT_DROP_RECOVERY_MAX_AGE_MS + 1_000),
        nowMs,
        chainDepth: 0,
        storeEnabled: true,
      }),
    ).toBe(false);

    // Multi-day episode boundary must never chain forks.
    expect(
      evaluateDropRecoveryFork({
        sourceProviderSessionId: "live_u1_abc123",
        closedAtMs: nowMs - 2 * 24 * 60 * 60_000,
        nowMs,
        chainDepth: 0,
        storeEnabled: true,
      }),
    ).toEqual({ allow: false, reason: "window_expired" });

    expect(
      evaluateDropRecoveryFork({
        sourceProviderSessionId: "../bad-id",
        closedAtMs: nowMs - 60_000,
        nowMs,
        chainDepth: 0,
        storeEnabled: true,
      }),
    ).toEqual({ allow: false, reason: "invalid_source_session_id" });

    expect(
      evaluateDropRecoveryFork({
        sourceProviderSessionId: null,
        closedAtMs: nowMs - 60_000,
        nowMs,
        chainDepth: 0,
        storeEnabled: true,
      }),
    ).toEqual({ allow: false, reason: "missing_source_session" });

    expect(
      evaluateDropRecoveryFork({
        sourceProviderSessionId: "live_u1_abc123",
        closedAtMs: undefined,
        nowMs,
        chainDepth: 0,
        storeEnabled: true,
      }),
    ).toEqual({ allow: false, reason: "missing_closed_timestamp" });

    for (const badClosedAt of [0, -1_000, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        evaluateDropRecoveryFork({
          sourceProviderSessionId: "live_u1_abc123",
          closedAtMs: badClosedAt,
          nowMs,
          chainDepth: 0,
          storeEnabled: true,
        }),
      ).toEqual({ allow: false, reason: "missing_closed_timestamp" });
      expect(
        shouldAllowDropRecoveryFork({
          sourceProviderSessionId: "live_u1_abc123",
          closedAtMs: badClosedAt,
          nowMs,
          chainDepth: 0,
          storeEnabled: true,
        }),
      ).toBe(false);
    }

    for (const badNow of [Number.NaN, 0, -500, Number.POSITIVE_INFINITY]) {
      expect(
        evaluateDropRecoveryFork({
          sourceProviderSessionId: "live_u1_abc123",
          closedAtMs: nowMs - 60_000,
          nowMs: badNow,
          chainDepth: 0,
          storeEnabled: true,
        }),
      ).toEqual({ allow: false, reason: "window_expired" });
    }

    for (const badMaxAge of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(
        evaluateDropRecoveryFork({
          sourceProviderSessionId: "live_u1_abc123",
          closedAtMs: nowMs - 60_000,
          nowMs,
          maxAgeMs: badMaxAge,
          chainDepth: 0,
          storeEnabled: true,
        }),
      ).toEqual({ allow: false, reason: "window_expired" });
    }
  });
});

describe("evaluateForkEligibility", () => {
  const nowMs = Date.parse("2026-12-19T18:00:00.000Z");

  const baseConfig = {
    personaId: "kate",
    personaRevision: "rev-14",
    model: "gpt-live-1.2",
    voice: "voice_custom_kate",
    speechEagerness: "medium" as const,
    instructionsRevision: "inst-sha-abc",
    policyRevision: "pol-v3",
    trustTier: "owner",
    permissions: ["memory:read", "tools:owner"],
  };

  const baseInput = (): ForkEligibilityInput => ({
    sourceProviderSessionId: "live_u1_stored_ok",
    storeEnabled: true,
    zdrEnabled: false,
    isExternalPhone: false,
    sourceStatus: "completed",
    completedAtMs: nowMs - 10 * 60_000,
    nowMs,
    chainDepth: 0,
    sourceConfig: { ...baseConfig },
    desiredConfig: { ...baseConfig, permissions: ["tools:owner", "memory:read"] },
  });

  test("allows fork when identity, config, policy, permissions, storage, finalized state, and retention all match", () => {
    const decision = evaluateForkEligibility(baseInput());
    expect(decision).toEqual({
      allow: true,
      ageMs: 10 * 60_000,
      nextChainDepth: 1,
    });

    // Still eligible up to 30-day OpenAI retention window when no shorter drop-recovery window is requested.
    const day29 = evaluateForkEligibility({
      ...baseInput(),
      completedAtMs: nowMs - (OPENAI_LIVE_FORK_RETENTION_MS - 60_000),
    });
    expect(day29.allow).toBe(true);
  });

  test("rejects persona, policy, permissions, and model/voice/pacing drift", () => {
    const personaIdDrift = evaluateForkEligibility({
      ...baseInput(),
      desiredConfig: { ...baseConfig, personaId: "other-persona" },
    });
    expect(personaIdDrift.allow).toBe(false);
    if (!personaIdDrift.allow) expect(personaIdDrift.reason).toBe("persona_changed");

    const personaRevDrift = evaluateForkEligibility({
      ...baseInput(),
      desiredConfig: { ...baseConfig, personaRevision: "rev-15" },
    });
    expect(personaRevDrift.allow).toBe(false);
    if (!personaRevDrift.allow) expect(personaRevDrift.reason).toBe("persona_changed");

    const instructionsDrift = evaluateForkEligibility({
      ...baseInput(),
      desiredConfig: { ...baseConfig, instructionsRevision: "inst-sha-xyz" },
    });
    expect(instructionsDrift.allow).toBe(false);
    if (!instructionsDrift.allow) expect(instructionsDrift.reason).toBe("policy_changed");

    const policyDrift = evaluateForkEligibility({
      ...baseInput(),
      desiredConfig: { ...baseConfig, policyRevision: "pol-v4" },
    });
    expect(policyDrift.allow).toBe(false);
    if (!policyDrift.allow) expect(policyDrift.reason).toBe("policy_changed");

    const permissionsDrift = evaluateForkEligibility({
      ...baseInput(),
      desiredConfig: { ...baseConfig, permissions: ["memory:read"] },
    });
    expect(permissionsDrift.allow).toBe(false);
    if (!permissionsDrift.allow) expect(permissionsDrift.reason).toBe("permissions_changed");

    const modelDrift = evaluateForkEligibility({
      ...baseInput(),
      desiredConfig: { ...baseConfig, model: "gpt-live-1.3" },
    });
    expect(modelDrift.allow).toBe(false);
    if (!modelDrift.allow) expect(modelDrift.reason).toBe("config_drifted");

    const voiceDrift = evaluateForkEligibility({
      ...baseInput(),
      desiredConfig: { ...baseConfig, voice: "ash" },
    });
    expect(voiceDrift.allow).toBe(false);
    if (!voiceDrift.allow) expect(voiceDrift.reason).toBe("config_drifted");

    const pacingDrift = evaluateForkEligibility({
      ...baseInput(),
      desiredConfig: { ...baseConfig, speechEagerness: "low" },
    });
    expect(pacingDrift.allow).toBe(false);
    if (!pacingDrift.allow) expect(pacingDrift.reason).toBe("config_drifted");
  });

  test("rejects ZDR, store_disabled, external_phone without opt-in, unfinalized, expired retention, drop window, and chain depth", () => {
    expect(evaluateForkEligibility({ ...baseInput(), zdrEnabled: true })).toEqual({
      allow: false,
      reason: "zdr_ineligible",
    });

    expect(evaluateForkEligibility({ ...baseInput(), storeEnabled: false })).toEqual({
      allow: false,
      reason: "store_disabled",
    });

    expect(evaluateForkEligibility({ ...baseInput(), isExternalPhone: true })).toEqual({
      allow: false,
      reason: "external_phone_disallowed",
    });

    // External phone succeeds ONLY when explicitly opted in.
    expect(
      evaluateForkEligibility({
        ...baseInput(),
        isExternalPhone: true,
        allowExternalPhone: true,
        sourceConfig: { ...baseConfig, trustTier: "external_phone" },
        desiredConfig: { ...baseConfig, trustTier: "external_phone" },
      }).allow,
    ).toBe(true);

    expect(evaluateForkEligibility({ ...baseInput(), sourceStatus: "active" })).toEqual({
      allow: false,
      reason: "unfinalized",
    });

    expect(evaluateForkEligibility({ ...baseInput(), completedAtMs: null })).toEqual({
      allow: false,
      reason: "missing_completed_timestamp",
    });

    expect(
      evaluateForkEligibility({
        ...baseInput(),
        completedAtMs: nowMs - (OPENAI_LIVE_FORK_RETENTION_MS + 1_000),
      }),
    ).toEqual({
      allow: false,
      reason: "expired_retention",
    });

    // Optional shorter drop-recovery window rejects older sessions even within 30d retention.
    expect(
      evaluateForkEligibility({
        ...baseInput(),
        completedAtMs: nowMs - (DEFAULT_DROP_RECOVERY_MAX_AGE_MS + 60_000),
        maxAgeMs: DEFAULT_DROP_RECOVERY_MAX_AGE_MS,
      }),
    ).toEqual({
      allow: false,
      reason: "window_expired",
    });

    expect(
      evaluateForkEligibility({
        ...baseInput(),
        chainDepth: DEFAULT_DROP_RECOVERY_MAX_CHAIN_DEPTH,
      }),
    ).toEqual({
      allow: false,
      reason: "chain_depth_exceeded",
    });
  });
});
