import { expect, test } from "bun:test";
import { z } from "zod";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { googleCalendarMcpRead } from "./google-calendar-mcp.ts";
import { googleCalendarReadToolName } from "./google-calendar-read.ts";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";

const call = { toolCallId: "fixture-call" };
const page = {
  structuredContent: {
    events: [{ summary: "Planning", start: { date: "2030-01-03" }, end: { date: "2030-01-04" } }],
  },
};

type Message = { id?: number; method: string };

test("Control offers the selected Calendar read only to the current admin desktop brain owner", async () => {
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  const deviceId = crypto.randomUUID();
  const enrollment = ledger.createAndroidEnrollmentTicket({
    origin: "https://fixture.invalid",
    displayName: "Fixture",
  });
  ledger.enrollAndroidDevice({
    ticket: JSON.parse(enrollment.payload).ticket,
    deviceId,
    credential: "a".repeat(43),
    displayName: "Fixture",
  });

  let tokenReads = 0;
  let heldToken: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let heldReply: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const tokenRequested = Promise.withResolvers<void>();
  const replyRequested = Promise.withResolvers<void>();
  const sent: string[] = [];
  const calendar = googleCalendarMcpRead("fixture-calendar@example.invalid", {
    async accessToken() {
      tokenReads++;
      if (heldToken) {
        tokenRequested.resolve();
        await heldToken.promise;
      }
      return "calendar-fixture-token";
    },
    async fetch(_url, init) {
      const message: Message = JSON.parse(String(init.body));
      sent.push(message.method);
      if (message.method === "initialize")
        return Response.json(
          {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
            },
          },
          { headers: { "mcp-session-id": "fixture-mcp-session" } },
        );
      if (message.method === "notifications/initialized")
        return new Response(null, { status: 202 });
      if (heldReply) {
        replyRequested.resolve();
        await heldReply.promise;
      }
      return Response.json({ jsonrpc: "2.0", id: message.id, result: page });
    },
  });

  let portableInvocations = 0;
  const scopes = new Map<string, DaemonToolScope>();
  const sockets = new Map<string, WebSocket>();
  const service = createControlService({
    ledger,
    authenticate: (request) =>
      request.headers.has("x-fixture-device") ? { kind: "device", deviceId } : { kind: "admin" },
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    afterCommit(command, _result, scope) {
      if (scope) scopes.set(command.sessionId, scope);
    },
    activeToolDispatch: (sessionId) => scopes.get(sessionId),
    googleCalendarRead: calendar,
    portableRead: {
      bind: () => ({
        tools: [
          {
            name: googleCalendarReadToolName,
            description: "Fixture collision",
            inputSchema: z.strictObject({}),
          },
          {
            name: "portable_fixture_read",
            description: "Fixture bystander",
            inputSchema: z.strictObject({}),
          },
        ],
        async invoke() {
          portableInvocations++;
          throw new Error("Portable read shadowed the reserved tool");
        },
      }),
    },
  });

  async function connect(
    sessionId: string,
    owner: "desktop" | "android",
    type: "start" | "resume" = "start",
  ) {
    const Socket = WebSocket as unknown as new (
      url: string,
      options: Bun.WebSocketOptions,
    ) => WebSocket;
    const socket = new Socket(`ws://127.0.0.1:${service.port}/v1/control`, {
      headers: owner === "android" ? { "x-fixture-device": "yes" } : {},
    });
    sockets.set(`${sessionId}:${type}`, socket);
    const ready = Promise.withResolvers<number>();
    const committed = Promise.withResolvers<void>();
    socket.addEventListener("open", () =>
      socket.send(JSON.stringify({ type, sessionId, provider: "openai", owner })),
    );
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type === "session") ready.resolve(message.connectionEpoch);
      if (message.type === "command") committed.resolve();
      if (message.type === "error") {
        const error = new Error(JSON.stringify(message.error));
        ready.reject(error);
        committed.reject(error);
      }
    });
    const connectionEpoch = await ready.promise;
    if (type === "resume") return connectionEpoch;
    socket.send(
      JSON.stringify({
        protocolVersion: 1,
        sessionId,
        provider: "openai",
        connectionEpoch,
        eventId: `event-${sessionId}`,
        commandId: `command-${sessionId}`,
        taskId: `task-${sessionId}`,
        source: owner,
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "TaskSteer",
        payload: { instruction: "List the synthetic calendar" },
      }),
    );
    await committed.promise;
    return connectionEpoch;
  }

  const offered = (
    sessionId: string,
    trigger: "user" | "read-only" = "user",
    accepted = Promise.resolve(true),
  ) => {
    const scope = scopes.get(sessionId);
    expect(scope).toBeDefined();
    return service.bindOperatorTools(scope!, trigger, accepted, () => true)!;
  };
  const names = (binding: ReturnType<typeof offered>) => binding.tools.map(({ name }) => name);
  const read = (binding: ReturnType<typeof offered>) =>
    binding.invoke(googleCalendarReadToolName, {}, call);
  const finish = (sessionId: string) =>
    ledger.transitionTaskDispatch(`command-${sessionId}`, "pending", "completed");
  try {
    await connect("fixture-device", "android");
    expect(ledger.operatorGeneration("fixture-device")?.driver).toBe("brain");
    const device = offered("fixture-device");
    expect(names(device)).not.toContain(googleCalendarReadToolName);
    expect(await read(device)).not.toMatchObject({ kind: "untrusted" });
    finish("fixture-device");

    ledger.operatorDriver = "t3";
    await connect("fixture-t3", "desktop");
    const t3 = offered("fixture-t3");
    expect(names(t3)).not.toContain(googleCalendarReadToolName);
    expect(await read(t3)).not.toMatchObject({ kind: "untrusted" });
    finish("fixture-t3");
    ledger.operatorDriver = "brain";

    const epoch = await connect("fixture-admin", "desktop");
    const readOnly = offered("fixture-admin", "read-only");
    expect(names(readOnly)).not.toContain(googleCalendarReadToolName);
    expect(await read(readOnly)).not.toMatchObject({ kind: "untrusted" });
    expect(await read(offered("fixture-admin", "user", Promise.resolve(false)))).toMatchObject({
      kind: "denied",
    });
    expect(tokenReads).toBe(0);
    expect(sent).toEqual([]);

    // The reserved name keeps the desktop read and drops the colliding portable binding whole.
    const binding = offered("fixture-admin");
    expect(names(binding).filter((name) => name === googleCalendarReadToolName)).toHaveLength(1);
    expect(names(binding)).not.toContain("portable_fixture_read");
    expect(
      await binding.invoke(googleCalendarReadToolName, { calendarId: "primary" }, call),
    ).toEqual({ kind: "denied", reason: "Invalid Calendar read request" });
    expect(await read(binding)).toMatchObject({
      kind: "untrusted",
      source: "google-calendar",
      data: { events: [{ title: "Planning", allDay: true, start: "2030-01-03" }] },
    });
    expect(tokenReads).toBe(1);
    expect(sent).toEqual(["initialize", "notifications/initialized", "tools/call"]);

    // A resume that lands while the provider reply is in flight discards the late page.
    heldReply = Promise.withResolvers<void>();
    const late = read(binding);
    await replyRequested.promise;
    expect(await connect("fixture-admin", "desktop", "resume")).toBe(epoch + 1);
    heldReply.resolve();
    expect(await late).toMatchObject({ kind: "denied" });
    heldReply = undefined;
    expect(await read(binding)).toMatchObject({ kind: "denied" });
    expect(tokenReads).toBe(2);
    finish("fixture-admin");

    // An owner that disconnects while the token is pending never has the token sent.
    await connect("fixture-revoked", "desktop");
    const revoked = offered("fixture-revoked");
    heldToken = Promise.withResolvers<void>();
    const pending = read(revoked);
    await tokenRequested.promise;
    const sentBefore = sent.length;
    const socket = sockets.get("fixture-revoked:start")!;
    const closed = new Promise((resolve) => socket.addEventListener("close", resolve));
    socket.close();
    await closed;
    heldToken.resolve();
    expect(await pending).toMatchObject({ kind: "denied" });
    expect(sent).toHaveLength(sentBefore);
    expect(tokenReads).toBe(3);
    expect(portableInvocations).toBe(0);
  } finally {
    heldToken?.resolve();
    heldReply?.resolve();
    for (const socket of sockets.values()) socket.close();
    await service.close();
    ledger.close();
  }
});
