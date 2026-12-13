import { expect, test } from "bun:test";
import { z } from "zod";
import { daemonToolScopeKey, type DaemonToolScope } from "./daemon-tool-approvals.ts";
import {
  gmailLabelRead,
  gmailLabelReadToolName,
  type GmailLabelReadBinding,
} from "./gmail-label-read.ts";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";

const call = { toolCallId: "fixture-call" };
const labelId = "Label_fixture";

function gmailFixture() {
  let tokenReads = 0;
  const requests: string[] = [];
  let heldToken: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let heldReply: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const tokenRequested = Promise.withResolvers<void>();
  const replyRequested = Promise.withResolvers<void>();
  const dependencies: Parameters<typeof gmailLabelRead>[1] = {
    selection: () => ({ labelId, revision: 1 }),
    async accessToken() {
      tokenReads++;
      if (heldToken) {
        tokenRequested.resolve();
        await heldToken.promise;
      }
      return "gmail-fixture-token";
    },
    async fetch(url) {
      requests.push(url);
      if (heldReply) {
        replyRequested.resolve();
        await heldReply.promise;
      }
      return Response.json({
        id: labelId,
        type: "user",
        messagesTotal: 5193,
        messagesUnread: 4271,
        name: "Private label",
      });
    },
  };
  // One read per dispatch, as the startup adapter is expected to provide.
  const reads = new Map<string, ReturnType<typeof gmailLabelRead>>();
  const binding: GmailLabelReadBinding = {
    bind(expected, isAuthorized) {
      const key = daemonToolScopeKey(expected);
      const read = reads.get(key) ?? gmailLabelRead(expected, dependencies);
      reads.set(key, read);
      return read.bind(expected, isAuthorized);
    },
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

test("Control offers the selected Gmail label read only to the current admin desktop brain owner", async () => {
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

  const gmail = gmailFixture();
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
    gmailLabelRead: gmail.binding,
    portableRead: {
      bind: () => ({
        tools: [
          {
            name: gmailLabelReadToolName,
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
        payload: { instruction: "Count the synthetic label" },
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
    binding.invoke(gmailLabelReadToolName, {}, call);
  const finish = (sessionId: string) =>
    ledger.transitionTaskDispatch(`command-${sessionId}`, "pending", "completed");
  try {
    await connect("fixture-device", "android");
    expect(ledger.operatorGeneration("fixture-device")?.driver).toBe("brain");
    const device = offered("fixture-device");
    expect(names(device)).not.toContain(gmailLabelReadToolName);
    expect(await read(device)).not.toMatchObject({ kind: "untrusted" });
    finish("fixture-device");

    ledger.operatorDriver = "t3";
    await connect("fixture-t3", "desktop");
    const t3 = offered("fixture-t3");
    expect(names(t3)).not.toContain(gmailLabelReadToolName);
    expect(await read(t3)).not.toMatchObject({ kind: "untrusted" });
    finish("fixture-t3");
    ledger.operatorDriver = "brain";

    await connect("fixture-admin", "desktop");
    const readOnly = offered("fixture-admin", "read-only");
    expect(names(readOnly)).not.toContain(gmailLabelReadToolName);
    expect(await read(readOnly)).not.toMatchObject({ kind: "untrusted" });
    expect(await read(offered("fixture-admin", "user", Promise.resolve(false)))).toMatchObject({
      kind: "denied",
    });
    expect(gmail.tokenReads()).toBe(0);
    expect(gmail.requests).toEqual([]);

    // The reserved name keeps the desktop read and drops the colliding portable binding whole.
    const binding = offered("fixture-admin");
    expect(names(binding).filter((name) => name === gmailLabelReadToolName)).toHaveLength(1);
    expect(names(binding)).not.toContain("portable_fixture_read");
    expect(await binding.invoke(gmailLabelReadToolName, { labelId: "INBOX" }, call)).toEqual({
      kind: "denied",
      reason: "Invalid Gmail read request",
    });
    expect(await read(binding)).toEqual({
      kind: "untrusted",
      source: "gmail",
      data: { messagesTotal: 5193, messagesUnread: 4271 },
    });
    expect(await read(binding)).toMatchObject({ kind: "denied" });
    expect(names(offered("fixture-admin"))).not.toContain(gmailLabelReadToolName);
    expect(gmail.tokenReads()).toBe(1);
    expect(gmail.requests).toHaveLength(1);
    finish("fixture-admin");

    // A resume that lands while the provider reply is in flight discards the late counts.
    const epoch = await connect("fixture-resume", "desktop");
    const reply = gmail.holdReply();
    const late = read(offered("fixture-resume"));
    await reply.requested;
    expect(await connect("fixture-resume", "desktop", "resume")).toBe(epoch + 1);
    reply.release();
    expect(await late).toMatchObject({ kind: "denied" });
    expect(gmail.tokenReads()).toBe(2);
    finish("fixture-resume");

    // An owner that disconnects while the token is pending never has the token sent.
    await connect("fixture-revoked", "desktop");
    const revoked = offered("fixture-revoked");
    const token = gmail.holdToken();
    const pending = read(revoked);
    await token.requested;
    const sentBefore = gmail.requests.length;
    const socket = sockets.get("fixture-revoked:start")!;
    const closed = new Promise((resolve) => socket.addEventListener("close", resolve));
    socket.close();
    await closed;
    token.release();
    expect(await pending).toMatchObject({ kind: "denied" });
    expect(gmail.requests).toHaveLength(sentBefore);
    expect(gmail.tokenReads()).toBe(3);
    expect(portableInvocations).toBe(0);
  } finally {
    for (const socket of sockets.values()) socket.close();
    await service.close();
    ledger.close();
  }
});
