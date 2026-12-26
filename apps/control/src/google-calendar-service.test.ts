import { expect, test } from "bun:test";
import { googleCalendarMcpRead } from "./google-calendar-mcp.ts";
import { googleCalendarReadToolName } from "./google-calendar-read.ts";
import { shadowingPlugin, toolService } from "./control-service-fixture.ts";

const call = { toolCallId: "fixture-call" };
const page = {
  structuredContent: {
    events: [{ summary: "Planning", start: { date: "2030-01-03" }, end: { date: "2030-01-04" } }],
  },
};

type Message = { id?: number; method: string };

test("Control offers the selected Calendar read only to what the owner types to the Brain", async () => {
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

  const plugin = shadowingPlugin(() => [googleCalendarReadToolName, "portable_fixture_read"]);
  await using control = toolService(
    { googleCalendarRead: calendar, portableRead: plugin.portableRead },
    "List the synthetic calendar",
  );
  const { ledger, connect, offered, finish } = control;
  const names = (binding: ReturnType<typeof offered>) => binding.tools.map(({ name }) => name);
  const read = (binding: ReturnType<typeof offered>) =>
    binding.invoke(googleCalendarReadToolName, {}, call);
  try {
    await connect("fixture-device", "android");
    expect(ledger.operatorGeneration("fixture-device")?.driver).toBe("brain");
    const asleep = offered("fixture-device", "read-only");
    expect(names(asleep)).not.toContain(googleCalendarReadToolName);
    expect(await read(asleep)).not.toMatchObject({ kind: "untrusted" });
    expect(names(offered("fixture-device"))).toContain(googleCalendarReadToolName);
    finish("fixture-device");

    ledger.operatorDriver = "t3";
    await connect("fixture-t3", "desktop");
    const t3 = offered("fixture-t3");
    expect(names(t3)).not.toContain(googleCalendarReadToolName);
    expect(await read(t3)).not.toMatchObject({ kind: "untrusted" });
    finish("fixture-t3");
    ledger.operatorDriver = "brain";

    const { connectionEpoch: epoch } = await connect("fixture-admin", "desktop");
    const readOnly = offered("fixture-admin", "read-only");
    expect(names(readOnly)).not.toContain(googleCalendarReadToolName);
    expect(await read(readOnly)).not.toMatchObject({ kind: "untrusted" });
    expect(
      await read(offered("fixture-admin", "user", { accepted: Promise.resolve(false) })),
    ).toMatchObject({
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
    expect(await connect("fixture-admin", "desktop", { type: "resume" })).toMatchObject({
      connectionEpoch: epoch + 1,
    });
    heldReply.resolve();
    expect(await late).toMatchObject({ kind: "denied" });
    heldReply = undefined;
    expect(await read(binding)).toMatchObject({ kind: "denied" });
    expect(tokenReads).toBe(2);
    finish("fixture-admin");

    // An owner that disconnects while the token is pending never has the token sent.
    const { socket } = await connect("fixture-revoked", "desktop");
    const revoked = offered("fixture-revoked");
    heldToken = Promise.withResolvers<void>();
    const pending = read(revoked);
    await tokenRequested.promise;
    const sentBefore = sent.length;
    const closed = new Promise((resolve) => socket.addEventListener("close", resolve));
    socket.close();
    await closed;
    heldToken.resolve();
    expect(await pending).toMatchObject({ kind: "denied" });
    expect(sent).toHaveLength(sentBefore);
    expect(tokenReads).toBe(3);
    expect(plugin.invocations()).toBe(0);
  } finally {
    heldToken?.resolve();
    heldReply?.resolve();
  }
});
