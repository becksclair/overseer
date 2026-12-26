import { expect, test } from "bun:test";
import { googleCalendarMcpRead } from "./google-calendar-mcp.ts";
import { googleCalendarReadToolName, unreadCalendar } from "./google-calendar-read.ts";
import { atDeadline } from "./test-support.ts";

const endpoint = "https://calendarmcp.googleapis.com/mcp/v1self";
const calendarId = "fixture-calendar@example.invalid";
const token = "calendar-fixture-token";
const call = { toolCallId: "fixture-call" };
const hidden = "provider-only fixture text";
const initialization = {
  protocolVersion: "2025-11-25",
  capabilities: { tools: {} },
  serverInfo: { name: "fixture", version: "1" },
};
const page = {
  content: [{ type: "text", text: hidden }],
  structuredContent: {
    events: [
      {
        summary: "Planning",
        description: hidden,
        start: { date: "2030-01-03" },
        end: { date: "2030-01-04" },
      },
    ],
  },
};
const unavailable = unreadCalendar("failed");
const stale = { kind: "denied", reason: "Calendar read is no longer authorized" } as const;

type Message = { jsonrpc: "2.0"; id?: number; method: string; params?: unknown };
const reply = (message: Message, result: unknown) => ({
  jsonrpc: "2.0",
  id: message.id,
  result,
});
const sse = (...messages: unknown[]) =>
  new Response(messages.map((message) => `data: ${JSON.stringify(message)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

function fixture(
  respond?: (message: Message, signal: AbortSignal) => Response | Promise<Response> | undefined,
) {
  let allowed = true;
  const tokenSignals: AbortSignal[] = [];
  const sent: { url: string; init: RequestInit & { proxy: false }; message: Message }[] = [];
  const binding = googleCalendarMcpRead(calendarId, {
    async accessToken(signal) {
      tokenSignals.push(signal);
      return token;
    },
    async fetch(url, init) {
      expect(init.method).toBe("POST");
      const message: Message = JSON.parse(String(init.body));
      sent.push({ url, init, message });
      return (
        (await respond?.(message, init.signal!)) ??
        (message.method === "initialize"
          ? Response.json(reply(message, initialization), {
              headers: { "mcp-session-id": "fixture-mcp-session" },
            })
          : message.method === "notifications/initialized"
            ? new Response(null, { status: 202 })
            : Response.json(reply(message, page)))
      );
    },
  }).bind(() => allowed);
  return {
    sent,
    tokenSignals,
    revoke: () => (allowed = false),
    read: (signal?: AbortSignal) =>
      binding.invoke(googleCalendarReadToolName, {}, { ...call, signal }),
  };
}

test.each(["json", "sse"] as const)(
  "projects one selected Calendar read over %s",
  async (format) => {
    const cancelled = Promise.withResolvers<void>();
    const harness = fixture((message) => {
      if (format !== "sse" || message.method !== "tools/call") return;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(`data: ${JSON.stringify(reply(message, page))}\n\n`),
          );
        },
        cancel() {
          cancelled.resolve();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    expect(harness.tokenSignals).toHaveLength(0);
    expect(harness.sent).toHaveLength(0);
    expect(await harness.read()).toEqual({
      kind: "untrusted",
      source: "google-calendar",
      data: {
        observedAt: expect.any(String),
        calendar: null,
        listed: { from: expect.any(String), untilExclusive: expect.any(String) },
        notCovered: expect.any(Array),
        timeZone: null,
        coverage: "unknown",
        hasMore: false,
        truncated: false,
        events: [
          {
            title: "Planning",
            status: "confirmed",
            availability: "busy",
            responseStatus: null,
            allDay: true,
            start: "2030-01-03",
            endExclusive: "2030-01-04",
          },
        ],
      },
    });
    if (format === "sse") await cancelled.promise;
    expect(harness.tokenSignals).toHaveLength(1);
    expect(harness.sent.map(({ message }) => message.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
    ]);
    expect(harness.sent[0]!.message.params).toMatchObject({ capabilities: {} });
    expect(harness.sent[2]!.message.params).toEqual({
      name: "list_events",
      arguments: { calendarId, pageSize: 10, orderBy: "startTime", eventType: ["DEFAULT"] },
    });
    for (const [index, { url, init }] of harness.sent.entries()) {
      expect(url).toBe(endpoint);
      expect(init).toMatchObject({
        redirect: "error",
        proxy: false,
        signal: harness.tokenSignals[0],
      });
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${token}`);
      expect(headers.get("mcp-session-id")).toBe(index === 0 ? null : "fixture-mcp-session");
      expect(headers.get("mcp-protocol-version")).toBe(
        index === 0 ? null : initialization.protocolVersion,
      );
    }
  },
);

test.each([262_144, 262_145])(
  "bounds cumulative decoded replies at %i bytes",
  async (totalBytes) => {
    const cancelled = Promise.withResolvers<void>();
    const encoder = new TextEncoder();
    let handshakeBytes = 0;
    const harness = fixture((message) => {
      if (message.method === "initialize") {
        const body = encoder.encode(
          JSON.stringify(
            reply(message, { ...initialization, instructions: "é".repeat(70 * 1024) }),
          ),
        );
        handshakeBytes = body.byteLength;
        return new Response(body, { headers: { "content-type": "application/json" } });
      }
      if (message.method !== "tools/call") return;
      const event = encoder.encode(`data: ${JSON.stringify(reply(message, page))}\n\n`);
      const padding = totalBytes - handshakeBytes - event.byteLength;
      // An SSE comment pads a valid event without affecting the projection.
      const comment = encoder.encode(`:${"x".repeat(padding - 2)}\n`);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(comment);
          controller.enqueue(event);
        },
        cancel() {
          cancelled.resolve();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    const result = await harness.read();
    if (totalBytes === 262_144) {
      expect(result).toMatchObject({
        kind: "untrusted",
        data: { events: [{ title: "Planning" }] },
      });
    } else {
      expect(result).toEqual(unavailable);
    }
    await cancelled.promise;
    expect(harness.sent.map(({ message }) => message.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
    ]);
  },
);

test("rejects redirects and a response from a changed endpoint without resending", async () => {
  const redirect = fixture(() => Response.redirect(`${endpoint}/other`, 307));
  expect(await redirect.read()).toEqual(unavailable);
  expect(redirect.sent).toHaveLength(1);
  const changed = fixture((message) => {
    const response = Response.json(reply(message, initialization));
    Object.defineProperty(response, "url", { value: `${endpoint}/other` });
    return response;
  });
  expect(await changed.read()).toEqual(unavailable);
  expect(changed.sent).toHaveLength(1);
});

test("withholds denied or elicited reads without another upstream request", async () => {
  const denied = fixture(() => new Response(hidden, { status: 401 }));
  expect(await denied.read()).toEqual(unavailable);
  expect(denied.sent.map(({ message }) => message.method)).toEqual(["initialize"]);

  const rejected = fixture((message) =>
    message.method === "tools/call"
      ? Response.json(reply(message, { ...page, isError: true }))
      : undefined,
  );
  expect(await rejected.read()).toEqual(unavailable);
  expect(rejected.sent).toHaveLength(3);

  const elicited = fixture((message) =>
    message.method === "tools/call"
      ? sse(
          {
            jsonrpc: "2.0",
            id: "provider-approval",
            method: "elicitation/create",
            params: { message: hidden, requestedSchema: { type: "object", properties: {} } },
          },
          reply(message, page),
        )
      : undefined,
  );
  expect(await elicited.read()).toEqual(unavailable);
  expect(elicited.sent.map(({ message }) => message.method)).toEqual([
    "initialize",
    "notifications/initialized",
    "tools/call",
  ]);
});

test("revocation before the handshake settles sends no initialized notification or read", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const harness = fixture(async (message) => {
    entered.resolve();
    await release.promise;
    return Response.json(reply(message, initialization));
  });
  const pending = harness.read();
  await entered.promise;
  harness.revoke();
  release.resolve();
  expect(await pending).toEqual(stale);
  expect(harness.sent.map(({ message }) => message.method)).toEqual(["initialize"]);
  expect(await harness.read()).toEqual(stale);
  expect(harness.tokenSignals).toHaveLength(1);
});

test("a token resolved after revocation is never sent", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  let allowed = true;
  let sends = 0;
  const binding = googleCalendarMcpRead(calendarId, {
    accessToken() {
      entered.resolve();
      return release.promise;
    },
    async fetch() {
      sends++;
      throw new Error("Unexpected Calendar request");
    },
  }).bind(() => allowed);
  const pending = binding.invoke(googleCalendarReadToolName, {}, call);
  await entered.promise;
  allowed = false;
  release.resolve(token);
  expect(await pending).toEqual(stale);
  expect(sends).toBe(0);
});

test("abort stops a pending read and discards a late reply even if fetch ignores the signal", async () => {
  const entered = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<Response>();
  const discarded = Promise.withResolvers<void>();
  const harness = fixture((message, signal) => {
    if (message.method !== "tools/call") return;
    entered.resolve(signal);
    return late.promise;
  });
  const owner = new AbortController();
  const pending = harness.read(owner.signal);
  const signal = await entered.promise;
  harness.revoke();
  owner.abort();
  expect(await pending).toEqual(stale);
  expect(signal.aborted).toBe(true);
  late.resolve(
    new Response(new ReadableStream({ cancel: () => discarded.resolve() }), {
      headers: { "content-type": "application/json" },
    }),
  );
  await discarded.promise;
  expect(harness.sent.map(({ message }) => message.method)).toEqual([
    "initialize",
    "notifications/initialized",
    "tools/call",
  ]);
});

test("the read deadline bounds a stalled token, handshake and tool response", async () => {
  const tokenSignal = Promise.withResolvers<AbortSignal>();
  const tokenWait = Promise.withResolvers<string>();
  let tokenFixtureSends = 0;
  const tokenBinding = googleCalendarMcpRead(calendarId, {
    accessToken(signal) {
      tokenSignal.resolve(signal);
      return tokenWait.promise;
    },
    async fetch() {
      tokenFixtureSends++;
      throw new Error("Unexpected Calendar request");
    },
  }).bind(() => true);
  const cancelled = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const reading = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()];
  const phases = ["initialize", "tools/call"];
  const harnesses = phases.map((phase, index) =>
    fixture((message, signal) => {
      if (message.method !== phase) return;
      return new Response(
        // With no buffer, pull runs only once the reply body is being read.
        new ReadableStream(
          {
            pull: () => reading[index]!.resolve(signal),
            cancel: () => cancelled[index]!.resolve(),
          },
          { highWaterMark: 0 },
        ),
        { headers: { "content-type": "application/json" } },
      );
    }),
  );
  const timedOut = unreadCalendar("timed out");
  expect(
    await atDeadline(
      5_000,
      () =>
        Promise.all([
          tokenBinding.invoke(googleCalendarReadToolName, {}, call),
          ...harnesses.map((harness) => harness.read()),
        ]),
      async () => [
        await tokenSignal.promise,
        ...(await Promise.all(reading.map(({ promise }) => promise))),
      ],
    ),
  ).toEqual([timedOut, timedOut, timedOut]);
  expect(tokenFixtureSends).toBe(0);
  await Promise.all(cancelled.map(({ promise }) => promise));
  expect(harnesses.map(({ sent }) => sent.map(({ message }) => message.method))).toEqual([
    ["initialize"],
    ["initialize", "notifications/initialized", "tools/call"],
  ]);
});
