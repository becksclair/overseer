import { describe, expect, test } from "bun:test";
import {
  InstantConnectError,
  MAX_INSTANT_CONNECT_THINKING_APPEND_CHARS,
  OPENAI_INSTANT_CONNECT_MODEL,
  OpenAiInstantConnectClient,
  buildInstantConnectSessionConfig,
  buildInstantConnectSidebandUrl,
  computeBriefingDelta,
  createInstantConnectActivationHandoff,
  extractInstantConnectStartedSession,
  formatInstantConnectBindingMarker,
  isValidInstantConnectBindingToken,
  redactInstantConnectTicketForLog,
  sanitizeInstantConnectDetail,
  verifyInstantConnectStartedBinding,
} from "./instant-connect.ts";

const SAMPLE_OFFER_SDP = [
  "v=0",
  "o=- 12345 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "a=ice-ufrag:abcd",
  "a=ice-pwd:supersecreticepassword123456",
  "a=fingerprint:sha-256 AA:BB:CC:DD",
  "a=candidate:1 1 UDP 2122252543 192.168.1.10 50000 typ host",
].join("\r\n");

const SAMPLE_ANSWER_SDP = [
  "v=0",
  "o=- 67890 2 IN IP4 10.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "a=ice-pwd:servericepassword987654",
].join("\r\n");

const REPLACEMENT_ANSWER_SDP = [
  "v=0",
  "o=- 99999 2 IN IP4 10.0.0.2",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
].join("\r\n");

describe("OpenAiInstantConnectClient", () => {
  test("creates a ticket via POST /v1/live/connections with full GPT-Live 1.2 session config", async () => {
    const calls: Array<{ url: string; method?: string; headers: Headers; body: unknown }> = [];
    const nowMs = 1_797_687_583_000;
    const client = new OpenAiInstantConnectClient({
      apiKey: "sk-test-secret-1234567890",
      now: () => nowMs,
      fetch: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method,
          headers: new Headers(init?.headers),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return new Response(
          JSON.stringify({
            id: "R2huRzJmTlh4RmNmZy91MQ",
            expires_at: 1_797_705_583,
            transport: { type: "webrtc", sdp: SAMPLE_ANSWER_SDP },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    });

    const session = buildInstantConnectSessionConfig({
      instructions: "You are Kate.",
      voice: "voice_custom_123",
      delegation: { type: "client" },
      wakePolicy: { type: "speech", vad_threshold: 0.5 },
      idleTimeoutSeconds: 12,
      speechEagerness: "low",
      store: true,
    });

    const ticket = await client.createTicket({
      sdp: SAMPLE_OFFER_SDP,
      dcid: 4,
      session,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/live/connections");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer sk-test-secret-1234567890");
    expect(calls[0]!.body).toEqual({
      transport: { type: "webrtc", sdp: SAMPLE_OFFER_SDP, dcid: 4 },
      session: {
        model: OPENAI_INSTANT_CONNECT_MODEL,
        instructions: "You are Kate.",
        audio: { output: { voice: { id: "voice_custom_123" } } },
        delegation: { type: "client" },
        wake_policy: { type: "speech", vad_threshold: 0.5 },
        idle_timeout_s: 12,
        speech_eagerness: "low",
        store: true,
      },
    });

    expect(ticket).toEqual({
      id: "R2huRzJmTlh4RmNmZy91MQ",
      expiresAtSeconds: 1_797_705_583,
      expiresAtMs: 1_797_705_583_000,
      createdAtMs: nowMs,
      refreshedAtMs: nowMs,
      answerSdp: SAMPLE_ANSWER_SDP,
      transportType: "webrtc",
      dcid: 4,
      startupMode: "auto",
    });

    const redacted = redactInstantConnectTicketForLog(ticket);
    expect(redacted.id).toBe(ticket.id);
    expect(redacted.answerSdpChars).toBe(SAMPLE_ANSWER_SDP.length);
    expect(JSON.stringify(redacted)).not.toContain("ice-pwd");
  });

  test("refreshes a ticket: handles 200 OK (extended, keeps original answer) and 201 Created (replaced)", async () => {
    let step = 0;
    let clock = 1_797_687_583_000;
    const client = new OpenAiInstantConnectClient({
      apiKey: "sk-test-secret-1234567890",
      now: () => clock,
      fetch: async (input, init) => {
        step += 1;
        expect(String(input)).toBe(
          "https://api.openai.com/v1/live/connections/R2huRzJmTlh4RmNmZy91MQ",
        );
        expect(init?.method).toBe("POST");
        if (step === 1) {
          return new Response(
            JSON.stringify({
              id: "R2huRzJmTlh4RmNmZy91MQ",
              expires_at: 1_797_719_983,
              transport: { type: "webrtc", sdp: REPLACEMENT_ANSWER_SDP },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "NEW_TICKET_ID_201",
            expires_at: 1_797_723_583,
            transport: { type: "webrtc", sdp: REPLACEMENT_ANSWER_SDP },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    });

    const original = {
      id: "R2huRzJmTlh4RmNmZy91MQ",
      answerSdp: SAMPLE_ANSWER_SDP,
      createdAtMs: 1_797_687_583_000,
      dcid: 4,
      startupMode: "auto" as const,
    };

    clock = 1_797_701_983_000;
    const extended = await client.refreshTicket({
      ticketId: original.id,
      sdp: SAMPLE_OFFER_SDP,
      dcid: 4,
      session: buildInstantConnectSessionConfig({ voice: "marin" }),
      existingTicket: original,
    });
    expect(extended.outcome).toBe("extended");
    expect(extended.status).toBe(200);
    expect(extended.ticket.id).toBe("R2huRzJmTlh4RmNmZy91MQ");
    expect(extended.ticket.answerSdp).toBe(SAMPLE_ANSWER_SDP);
    expect(extended.ticket.expiresAtSeconds).toBe(1_797_719_983);
    expect(extended.ticket.createdAtMs).toBe(original.createdAtMs);
    expect(extended.ticket.refreshedAtMs).toBe(clock);

    clock = 1_797_705_583_000;
    const replaced = await client.refreshTicket({
      ticketId: original.id,
      sdp: SAMPLE_OFFER_SDP,
      dcid: 4,
      session: buildInstantConnectSessionConfig({ voice: "marin" }),
      existingTicket: original,
    });
    expect(replaced.outcome).toBe("replaced");
    expect(replaced.status).toBe(201);
    if (replaced.outcome === "replaced") {
      expect(replaced.previousTicketId).toBe("R2huRzJmTlh4RmNmZy91MQ");
    }
    expect(replaced.ticket.id).toBe("NEW_TICKET_ID_201");
    expect(replaced.ticket.answerSdp).toBe(REPLACEMENT_ANSWER_SDP);
    expect(replaced.ticket.expiresAtSeconds).toBe(1_797_723_583);
  });

  test("revokes a ticket via DELETE with honest provider confirmation (200/204/410 vs 404/405/501 vs 503)", async () => {
    const statuses = [200, 204, 410, 404, 503, 429, 401];
    let index = 0;
    const client = new OpenAiInstantConnectClient({
      apiKey: "sk-test-secret-1234567890",
      fetch: async (input, init) => {
        expect(String(input)).toBe("https://api.openai.com/v1/live/connections/ticket_abc");
        expect(init?.method).toBe("DELETE");
        const status = statuses[index++]!;
        return new Response(status === 503 ? "upstream overloaded" : null, { status });
      },
    });

    expect(await client.revokeTicket("ticket_abc")).toEqual({
      ticketId: "ticket_abc",
      revoked: true,
      confirmedAtProvider: true,
      unsupportedByProvider: false,
      alreadyGone: false,
      status: 200,
    });
    expect(await client.revokeTicket("ticket_abc")).toEqual({
      ticketId: "ticket_abc",
      revoked: true,
      confirmedAtProvider: true,
      unsupportedByProvider: false,
      alreadyGone: false,
      status: 204,
    });
    expect(await client.revokeTicket("ticket_abc")).toEqual({
      ticketId: "ticket_abc",
      revoked: true,
      confirmedAtProvider: true,
      unsupportedByProvider: false,
      alreadyGone: true,
      status: 410,
    });
    // Live OpenAI returns empty 404 while leaving tickets live; NEVER treat 404 as confirmed.
    expect(await client.revokeTicket("ticket_abc")).toEqual({
      ticketId: "ticket_abc",
      revoked: false,
      confirmedAtProvider: false,
      unsupportedByProvider: true,
      alreadyGone: false,
      status: 404,
    });

    await expect(client.revokeTicket("ticket_abc")).rejects.toMatchObject({
      code: "http_error",
      status: 503,
      retryable: true,
    });
    await expect(client.revokeTicket("ticket_abc")).rejects.toMatchObject({
      code: "http_error",
      status: 429,
      retryable: true,
    });
    await expect(client.revokeTicket("ticket_abc")).rejects.toMatchObject({
      code: "http_error",
      status: 401,
      retryable: false,
    });
  });

  test("never leaks secrets or raw SDP in errors or sanitized diagnostics", async () => {
    const apiKey = "sk-live-very-secret-key-999999";
    const leakedBody = JSON.stringify({
      error: {
        message: `Rejected Authorization: Bearer ${apiKey} for SDP:\r\n${SAMPLE_OFFER_SDP}`,
      },
    });
    const client = new OpenAiInstantConnectClient({
      apiKey,
      fetch: async () => new Response(leakedBody, { status: 400 }),
    });

    let caught: unknown;
    try {
      await client.createTicket({ sdp: SAMPLE_OFFER_SDP });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(InstantConnectError);
    const err = caught as InstantConnectError;
    expect(err.code).toBe("http_error");
    expect(err.status).toBe(400);
    expect(err.retryable).toBe(false);
    expect(err.message).not.toContain(apiKey);
    expect(err.message).not.toContain("supersecreticepassword123456");
    expect(err.message).not.toContain("192.168.1.10");
    expect(err.message).toContain("[redacted-secret]");
    expect(err.message).toContain("[redacted-sdp]");

    const sanitized = sanitizeInstantConnectDetail(
      `Bearer abcdef123456 sk-abcdef12345678\nv=0\na=ice-pwd:xyz`,
    );
    expect(sanitized).not.toContain("abcdef123456");
    expect(sanitized).not.toContain("ice-pwd");
  });

  test("extracts session.started metadata and builds sideband handoff + briefing delta events", () => {
    const startedEvent = {
      event_id: "event_1",
      type: "session.started",
      session: {
        id: "live_u1_Ewowxp3oMzrKq045QKASoXVlg4coeSDo",
        expires_at: 1_797_694_767,
        model: "gpt-live-1.2",
        speech_eagerness: "low",
        status: "active",
        store: true,
      },
    };

    expect(extractInstantConnectStartedSession(startedEvent)).toEqual({
      providerSessionId: "live_u1_Ewowxp3oMzrKq045QKASoXVlg4coeSDo",
      expiresAtSeconds: 1_797_694_767,
      model: "gpt-live-1.2",
      speechEagerness: "low",
      status: "active",
      store: true,
    });
    expect(buildInstantConnectSidebandUrl("live_u1_abc")).toBe(
      "wss://api.openai.com/v1/live/sessions/live_u1_abc/attach",
    );

    const handoff = createInstantConnectActivationHandoff({
      startedEvent,
      warmedBriefing: {
        sections: {
          "Recent dialogue": "User: Check PR 42\nAssistant: Looking now.",
          "Active tasks": "PR 42 CI check running",
        },
      },
      currentBriefing: {
        sections: {
          "Recent dialogue": "User: Check PR 42\nAssistant: Looking now.",
          "Active tasks": "PR 42 CI check running\nPR 42 CI passed all checks",
          Reminders: "Standup in 10 minutes",
        },
      },
      deltaOptions: {
        header: "Context updated after ticket pre-warm:",
        eventIdFactory: (i) => `delta_${i}`,
      },
    });

    expect(handoff.providerSessionId).toBe("live_u1_Ewowxp3oMzrKq045QKASoXVlg4coeSDo");
    expect(handoff.sidebandUrl).toBe(
      "wss://api.openai.com/v1/live/sessions/live_u1_Ewowxp3oMzrKq045QKASoXVlg4coeSDo/attach",
    );
    expect(handoff.briefingDelta.hasDelta).toBe(true);
    expect(handoff.briefingDelta.truncated).toBe(false);
    expect(handoff.postStartEvents).toEqual([
      {
        type: "session.thinking.append",
        event_id: "delta_0",
        delegation_id: null,
        content: [
          "Context updated after ticket pre-warm:",
          "Active tasks:\nPR 42 CI passed all checks",
          "",
          "Reminders:\nStandup in 10 minutes",
        ].join("\n"),
      },
    ]);
  });

  test("computeBriefingDelta returns empty for identical briefings and chunks large deltas cleanly", () => {
    const identical = computeBriefingDelta("Line A\r\nLine B  ", "Line A\nLine B");
    expect(identical).toEqual({
      hasDelta: false,
      deltaText: "",
      events: [],
      truncated: false,
    });

    const longLine = Array.from({ length: 120 }, (_, i) => `Update item #${i}: build green.`).join(
      "\n",
    );
    const chunked = computeBriefingDelta(
      "Initial warmed context.",
      `Initial warmed context.\n${longLine}`,
      {
        eventIdFactory: (i) => `chunk_${i}`,
      },
    );
    expect(chunked.hasDelta).toBe(true);
    expect(chunked.truncated).toBe(false);
    expect(chunked.events.length).toBeGreaterThan(1);
    for (const event of chunked.events) {
      expect(event.type).toBe("session.thinking.append");
      expect(event.delegation_id).toBeNull();
      expect(event.content.length).toBeLessThanOrEqual(MAX_INSTANT_CONNECT_THINKING_APPEND_CHARS);
    }

    const capped = computeBriefingDelta("Initial.", `Initial.\n${longLine}`, {
      maxEvents: 1,
      eventIdFactory: (i) => `cap_${i}`,
    });
    expect(capped.events).toHaveLength(1);
    expect(capped.truncated).toBe(true);
  });

  test("rejects path traversal and control characters in ticket and session identifiers", async () => {
    const client = new OpenAiInstantConnectClient({
      apiKey: "sk-test-secret-1234567890",
      fetch: async () => {
        throw new Error("fetch must not be called for invalid identifiers");
      },
    });

    const invalidIds = [".", "..", "foo..bar", "id/sub", "id?q=1", "id#frag", "id\x00x", "id.txt"];
    for (const badId of invalidIds) {
      await expect(
        client.refreshTicket({ ticketId: badId, sdp: SAMPLE_OFFER_SDP }),
      ).rejects.toMatchObject({ code: "invalid_input" });
      await expect(client.revokeTicket(badId)).rejects.toMatchObject({ code: "invalid_input" });
      expect(() => buildInstantConnectSidebandUrl(badId)).toThrow(InstantConnectError);
      expect(
        extractInstantConnectStartedSession({
          type: "session.started",
          session: { id: badId },
        }),
      ).toBeNull();
    }
  });

  test("refreshTicket validates session.model, preserves dcid on wire, and switches startupMode when session omitted", async () => {
    const bodies: unknown[] = [];
    const client = new OpenAiInstantConnectClient({
      apiKey: "sk-test-secret-1234567890",
      now: () => 1_797_700_000_000,
      fetch: async (_input, init) => {
        bodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return new Response(
          JSON.stringify({
            id: "REPLACED_TICKET_201",
            expires_at: 1_797_718_000,
            transport: { type: "webrtc", sdp: REPLACEMENT_ANSWER_SDP },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    });

    await expect(
      client.refreshTicket({
        ticketId: "ticket_orig",
        sdp: SAMPLE_OFFER_SDP,
        session: { model: "   " },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    const refreshed = await client.refreshTicket({
      ticketId: "ticket_orig",
      sdp: SAMPLE_OFFER_SDP,
      existingTicket: {
        id: "ticket_orig",
        answerSdp: SAMPLE_ANSWER_SDP,
        createdAtMs: 1_797_687_583_000,
        dcid: 4,
        startupMode: "auto",
      },
    });

    expect(bodies).toEqual([
      {
        transport: {
          type: "webrtc",
          sdp: SAMPLE_OFFER_SDP,
          dcid: 4,
        },
      },
    ]);
    expect(refreshed.outcome).toBe("replaced");
    expect(refreshed.ticket.dcid).toBe(4);
    expect(refreshed.ticket.startupMode).toBe("server");
  });

  test("redacts escaped/inline SDP fragments and Bearer tokens with base64 padding or trailing punctuation", async () => {
    const rawJsonBody = JSON.stringify({
      detail: `Auth Bearer tok+/abc== and Bearer key-end- rejected for offer: ${SAMPLE_OFFER_SDP}`,
    });
    const client = new OpenAiInstantConnectClient({
      apiKey: "sk-test-secret-1234567890",
      fetch: async () => new Response(rawJsonBody, { status: 400 }),
    });

    let caught: unknown;
    try {
      await client.createTicket({ sdp: SAMPLE_OFFER_SDP });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(InstantConnectError);
    const err = caught as InstantConnectError;
    expect(err.message).not.toContain("tok+/abc==");
    expect(err.message).not.toContain("==");
    expect(err.message).not.toContain("key-end-");
    expect(err.message).not.toContain("supersecreticepassword123456");
    expect(err.message).not.toContain("AA:BB:CC:DD");
    expect(err.message).not.toContain("192.168.1.10");
    expect(err.message).not.toContain("v=0");

    const inlineSanitized = sanitizeInstantConnectDetail(
      "Inline failure Bearer base64Token+/== with v=0 and a=ice-pwd:secret999 a=ice-ufrag:ufrag1 a=fingerprint:sha-256 11:22:33 a=candidate:1 1 UDP 99 10.20.30.40 5000 typ host",
    );
    expect(inlineSanitized).not.toContain("base64Token");
    expect(inlineSanitized).not.toContain("==");
    expect(inlineSanitized).not.toContain("secret999");
    expect(inlineSanitized).not.toContain("ufrag1");
    expect(inlineSanitized).not.toContain("11:22:33");
    expect(inlineSanitized).not.toContain("10.20.30.40");
    expect(inlineSanitized).not.toContain("v=0");
  });

  test("computeBriefingDelta avoids mid-line prefix slicing, guards NaN maxCharsPerEvent, and preserves UTF-16 surrogate pairs", () => {
    const midLine = computeBriefingDelta("PR 4", "PR 42 failed", {
      eventIdFactory: (i) => `mid_${i}`,
    });
    expect(midLine.hasDelta).toBe(true);
    expect(midLine.deltaText).toBe("PR 42 failed");
    expect(midLine.events[0]!.content).toBe("PR 42 failed");

    const longBody = Array.from({ length: 120 }, (_, i) => `Item ${i}: status changed`).join("\n");
    const nanChunked = computeBriefingDelta("Start", `Start\n${longBody}`, {
      maxCharsPerEvent: Number.NaN,
      eventIdFactory: (i) => `nan_${i}`,
    });
    expect(nanChunked.events.length).toBeGreaterThan(1);
    for (const ev of nanChunked.events) {
      expect(ev.content.length).toBeLessThanOrEqual(MAX_INSTANT_CONNECT_THINKING_APPEND_CHARS);
    }

    // Build an unbroken string where index 64 falls right in the middle of a surrogate pair (63 ASCII + emoji pairs).
    const emojiWall = `${"a".repeat(63)}${"🚀".repeat(40)}`;
    const surrogateSafe = computeBriefingDelta(undefined, emojiWall, {
      maxCharsPerEvent: 64,
      eventIdFactory: (i) => `emoji_${i}`,
    });
    expect(surrogateSafe.events.length).toBeGreaterThan(1);
    for (const ev of surrogateSafe.events) {
      expect(ev.content.length).toBeLessThanOrEqual(64);
      const last = ev.content.charCodeAt(ev.content.length - 1);
      const first = ev.content.charCodeAt(0);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
    }
    expect(surrogateSafe.events.map((e) => e.content).join("")).toBe(emojiWall);
  });

  test("revokeTicket handles HTTP 404, 405, and 501 as unsupportedByProvider without throwing", async () => {
    const statuses = [404, 405, 501];
    let index = 0;
    const client = new OpenAiInstantConnectClient({
      apiKey: "sk-test-secret-1234567890",
      fetch: async () => new Response(null, { status: statuses[index++]! }),
    });

    expect(await client.revokeTicket("ticket_404")).toEqual({
      ticketId: "ticket_404",
      revoked: false,
      confirmedAtProvider: false,
      unsupportedByProvider: true,
      alreadyGone: false,
      status: 404,
    });
    expect(await client.revokeTicket("ticket_405")).toEqual({
      ticketId: "ticket_405",
      revoked: false,
      confirmedAtProvider: false,
      unsupportedByProvider: true,
      alreadyGone: false,
      status: 405,
    });
    expect(await client.revokeTicket("ticket_501")).toEqual({
      ticketId: "ticket_501",
      revoked: false,
      confirmedAtProvider: false,
      unsupportedByProvider: true,
      alreadyGone: false,
      status: 501,
    });
  });

  test("computeBriefingDelta prioritizes Active tasks and newest Recent dialogue over a 9k Owner briefing and preserves tail under tight maxEvents (Finding 1)", () => {
    const ownerBriefing9k = Array.from(
      { length: 45 },
      (_, i) => `- Background dossier fact #${i}: ${"d".repeat(170)}`,
    ).join("\n");
    const activeTasks1200 = Array.from(
      { length: 6 },
      (_, i) => `- [active] Task #${i}: ${"t".repeat(180)}`,
    ).join("\n");
    const dialogueLines = Array.from({ length: 12 }, (_, i) => {
      const suffix = i === 11 ? " LATEST_CANARY" : "";
      return `User: Turn #${i} ${"m".repeat(360)}${suffix}`;
    }).join("\n");

    const result8 = computeBriefingDelta(
      "",
      {
        sections: {
          "Owner briefing": ownerBriefing9k,
          "Active tasks": activeTasks1200,
          "Recent dialogue": dialogueLines,
        },
      },
      {
        header: "Fresh session context:",
        maxEvents: 8,
        eventIdFactory: (i) => `canary_${i}`,
      },
    );

    expect(result8.hasDelta).toBe(true);
    expect(result8.events).toHaveLength(8);
    expect(result8.truncated).toBe(true);
    const joined8 = result8.events.map((e) => e.content).join("\n");
    expect(joined8).toContain("Task #0");
    expect(joined8).toContain("Task #5");
    expect(joined8).toContain("LATEST_CANARY");
    expect(joined8.indexOf("Active tasks:")).toBeLessThan(joined8.indexOf("Recent dialogue:"));
    expect(joined8.indexOf("Recent dialogue:")).toBeLessThan(joined8.indexOf("Owner briefing:"));

    // Even under an ultra-tight cap where Recent dialogue itself overflows, keepTailSections retains LATEST_CANARY!
    const result3 = computeBriefingDelta(
      "",
      {
        sections: {
          "Owner briefing": ownerBriefing9k,
          "Active tasks": activeTasks1200,
          "Recent dialogue": dialogueLines,
        },
      },
      {
        header: "Fresh session context:",
        maxEvents: 3,
        eventIdFactory: (i) => `tight_${i}`,
      },
    );
    expect(result3.events.length).toBeLessThanOrEqual(3);
    expect(result3.truncated).toBe(true);
    const joined3 = result3.events.map((e) => e.content).join("\n");
    expect(joined3).toContain("Task #0");
    expect(joined3).toContain("LATEST_CANARY");
    expect(joined3).not.toContain("Background dossier fact #44");

    // P2 #3: single long newest dialogue line after multiple newline-split task chunks under tight maxEvents
    // MUST binary-search its tail slice into the remaining chunk instead of dropping Recent dialogue completely.
    const fiveTaskChunks = Array.from(
      { length: 20 },
      (_, i) => `- [active] Task chunk item #${i}: ${"x".repeat(290)}`,
    ).join("\n");
    const singleLongDialogueLine = `${"conversation filler ".repeat(115)}LATEST_CANARY`;
    const result6 = computeBriefingDelta(
      "",
      {
        sections: {
          "Active tasks": fiveTaskChunks,
          "Recent dialogue": singleLongDialogueLine,
        },
      },
      {
        header: "Fresh session context:",
        maxEvents: 6,
        eventIdFactory: (i) => `tail_${i}`,
      },
    );
    expect(result6.events.length).toBeLessThanOrEqual(6);
    expect(result6.truncated).toBe(true);
    const joined6 = result6.events.map((e) => e.content).join("\n");
    expect(joined6).toContain("LATEST_CANARY");
  });

  test("validates, formats, verifies, and redacts 128-bit Instant Connect ticket binding tokens (Finding 3)", () => {
    const tokenA = "ovw_0123456789abcdef0123456789abcdef";
    const tokenB = "ovw_fedcba9876543210fedcba9876543210";
    expect(isValidInstantConnectBindingToken(tokenA)).toBe(true);
    expect(isValidInstantConnectBindingToken("ovw_short")).toBe(false);
    expect(isValidInstantConnectBindingToken("bad_0123456789abcdef0123456789abcdef")).toBe(false);

    const marker = formatInstantConnectBindingMarker(tokenA);
    expect(marker).toBe(`[overseer-ticket-binding:${tokenA}]`);

    expect(
      verifyInstantConnectStartedBinding(
        {
          type: "session.started",
          session: { id: "live_u1_abc", instructions: `Warm rules\n${marker}` },
        },
        "live_u1_abc",
        tokenA,
      ),
    ).toBe("match");
    expect(
      verifyInstantConnectStartedBinding(
        {
          type: "session.started",
          session: {
            id: "live_u1_abc",
            instructions: `Warm rules\n${formatInstantConnectBindingMarker(tokenB)}`,
          },
        },
        "live_u1_abc",
        tokenA,
      ),
    ).toBe("mismatch");
    expect(
      verifyInstantConnectStartedBinding(
        {
          type: "session.started",
          session: { id: "live_u1_other", instructions: `Warm rules\n${marker}` },
        },
        "live_u1_abc",
        tokenA,
      ),
    ).toBe("mismatch");
    expect(
      verifyInstantConnectStartedBinding(
        { type: "session.started", session: { id: "live_u1_abc" } },
        "live_u1_abc",
        tokenA,
      ),
    ).toBe("mismatch");
    expect(
      verifyInstantConnectStartedBinding({ type: "session.paused" }, "live_u1_abc", tokenA),
    ).toBe("not_started");

    const sanitized = sanitizeInstantConnectDetail(`Failed binding ${tokenA}`);
    expect(sanitized).not.toContain(tokenA);
    expect(sanitized).toContain("[redacted-binding]");
  });
});
