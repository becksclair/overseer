import { expect, test } from "bun:test";
import { z } from "zod";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { googleContactsRead, googleContactsReadToolName } from "./google-contacts-read.ts";
import { Ledger } from "./ledger.ts";
import { createControlService, type GoogleContactsReadBinding } from "./service.ts";

const call = { toolCallId: "fixture-call" };
const group = "contactGroups/fixtureGroup";

function contactsFixture() {
  let tokenReads = 0;
  const requests: string[] = [];
  let heldToken: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let heldReply: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const tokenRequested = Promise.withResolvers<void>();
  const replyRequested = Promise.withResolvers<void>();
  const adapter = googleContactsRead(
    { groupResourceName: group },
    {
      async accessToken() {
        tokenReads++;
        if (heldToken) {
          tokenRequested.resolve();
          await heldToken.promise;
        }
        return "contacts-fixture-token";
      },
      async fetch(url) {
        requests.push(url);
        if (!url.includes("people:batchGet"))
          return Response.json({
            resourceName: group,
            groupType: "USER_CONTACT_GROUP",
            memberCount: 1,
            memberResourceNames: ["people/c1"],
          });
        if (heldReply) {
          replyRequested.resolve();
          await heldReply.promise;
        }
        return Response.json({
          responses: [
            {
              requestedResourceName: "people/c1",
              person: {
                names: [{ metadata: { source: { type: "CONTACT" } }, displayName: "Ada Fixture" }],
              },
            },
          ],
        });
      },
    },
  );
  // Each binding gets one lookup attempt; per-dispatch limits belong to the startup adapter.
  const binding: GoogleContactsReadBinding = {
    bind: (_expected, isAuthorized, prefix) =>
      prefix ? adapter.bind(prefix, isAuthorized) : undefined,
  };
  return {
    binding,
    tokenReads: () => tokenReads,
    requests,
    holdToken() {
      heldToken = Promise.withResolvers<void>();
      return { requested: tokenRequested.promise, release: () => heldToken?.resolve() };
    },
    holdReply() {
      heldReply = Promise.withResolvers<void>();
      return { requested: replyRequested.promise, release: () => heldReply?.resolve() };
    },
  };
}

test("Control offers the selected Contacts read only to the current admin desktop brain owner", async () => {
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

  const contacts = contactsFixture();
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
    googleContactsRead: contacts.binding,
    portableRead: {
      bind: () => ({
        tools: [
          {
            name: googleContactsReadToolName,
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
        payload: { instruction: "Find the synthetic contact" },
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
    return service.bindOperatorTools(scope!, trigger, accepted, () => true, undefined, {
      kind: "contact",
      prefix: "Ada",
    })!;
  };
  const names = (binding: ReturnType<typeof offered>) => binding.tools.map(({ name }) => name);
  const read = (binding: ReturnType<typeof offered>) =>
    binding.invoke(googleContactsReadToolName, {}, call);
  const finish = (sessionId: string) =>
    ledger.transitionTaskDispatch(`command-${sessionId}`, "pending", "completed");
  try {
    await connect("fixture-device", "android");
    expect(ledger.operatorGeneration("fixture-device")?.driver).toBe("brain");
    const device = offered("fixture-device");
    expect(names(device)).not.toContain(googleContactsReadToolName);
    expect(await read(device)).not.toMatchObject({ kind: "untrusted" });
    finish("fixture-device");

    ledger.operatorDriver = "t3";
    await connect("fixture-t3", "desktop");
    const t3 = offered("fixture-t3");
    expect(names(t3)).not.toContain(googleContactsReadToolName);
    expect(await read(t3)).not.toMatchObject({ kind: "untrusted" });
    finish("fixture-t3");
    ledger.operatorDriver = "brain";

    const epoch = await connect("fixture-admin", "desktop");
    const ordinary = service.bindOperatorTools(
      scopes.get("fixture-admin")!,
      "user",
      Promise.resolve(true),
      () => true,
    )!;
    expect(names(ordinary)).not.toContain(googleContactsReadToolName);
    const readOnly = offered("fixture-admin", "read-only");
    expect(names(readOnly)).not.toContain(googleContactsReadToolName);
    expect(await read(readOnly)).not.toMatchObject({ kind: "untrusted" });
    expect(await read(offered("fixture-admin", "user", Promise.resolve(false)))).toMatchObject({
      kind: "denied",
    });
    expect(contacts.tokenReads()).toBe(0);
    expect(contacts.requests).toEqual([]);

    // The reserved name keeps the desktop read and drops the colliding portable binding whole.
    const binding = offered("fixture-admin");
    expect(names(binding).filter((name) => name === googleContactsReadToolName)).toHaveLength(1);
    expect(names(binding)).not.toContain("portable_fixture_read");
    expect(await binding.invoke(googleContactsReadToolName, { prefix: "Grace" }, call)).toEqual({
      kind: "denied",
      reason: "Invalid Contacts read request",
    });
    expect(await read(binding)).toEqual({
      kind: "untrusted",
      source: "google-contacts",
      data: { matches: [{ displayName: "Ada Fixture" }], incomplete: false },
    });
    expect(await read(binding)).toMatchObject({ kind: "denied" });
    expect(contacts.tokenReads()).toBe(1);
    expect(contacts.requests).toHaveLength(2);

    // A resume that lands while the provider reply is in flight discards the late names.
    const reply = contacts.holdReply();
    const late = read(offered("fixture-admin"));
    await reply.requested;
    expect(await connect("fixture-admin", "desktop", "resume")).toBe(epoch + 1);
    reply.release();
    expect(await late).toMatchObject({ kind: "denied" });
    expect(contacts.tokenReads()).toBe(2);
    finish("fixture-admin");

    // An owner that disconnects while the token is pending never has the token sent.
    await connect("fixture-revoked", "desktop");
    const revoked = offered("fixture-revoked");
    const token = contacts.holdToken();
    const pending = read(revoked);
    await token.requested;
    const sentBefore = contacts.requests.length;
    const socket = sockets.get("fixture-revoked:start")!;
    const closed = new Promise((resolve) => socket.addEventListener("close", resolve));
    socket.close();
    await closed;
    token.release();
    expect(await pending).toMatchObject({ kind: "denied" });
    expect(contacts.requests).toHaveLength(sentBefore);
    expect(contacts.tokenReads()).toBe(3);
    expect(portableInvocations).toBe(0);
  } finally {
    for (const socket of sockets.values()) socket.close();
    await service.close();
    ledger.close();
  }
});
