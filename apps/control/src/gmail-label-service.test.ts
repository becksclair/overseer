import { expect, test } from "bun:test";
import { daemonToolScopeKey } from "./daemon-tool-approvals.ts";
import {
  gmailLabelRead,
  gmailLabelReadToolName,
  type GmailLabelReadBinding,
} from "./gmail-label-read.ts";
import { shadowingPlugin, toolService } from "./control-service-fixture.ts";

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

test("Control offers the selected Gmail label read to the current Brain owner on desktop or phone", async () => {
  const gmail = gmailFixture();
  const plugin = shadowingPlugin(() => [gmailLabelReadToolName, "portable_fixture_read"]);
  await using control = toolService(
    { gmailLabelRead: gmail.binding, portableRead: plugin.portableRead },
    "Count the synthetic label",
  );
  const { ledger, connect, offered, finish } = control;
  const names = (binding: ReturnType<typeof offered>) => binding.tools.map(({ name }) => name);
  const read = (binding: ReturnType<typeof offered>) =>
    binding.invoke(gmailLabelReadToolName, {}, call);
  await connect("fixture-device", "android");
  expect(ledger.operatorGeneration("fixture-device")?.driver).toBe("brain");
  const device = offered("fixture-device");
  expect(names(device)).toContain(gmailLabelReadToolName);
  expect(await read(device)).toMatchObject({
    kind: "untrusted",
    source: "gmail",
    data: { messagesTotal: 5193 },
  });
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
  expect(
    await read(offered("fixture-admin", "user", { accepted: Promise.resolve(false) })),
  ).toMatchObject({
    kind: "denied",
  });
  expect(gmail.tokenReads()).toBe(1);
  expect(gmail.requests).toHaveLength(1);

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
  expect(gmail.tokenReads()).toBe(2);
  expect(gmail.requests).toHaveLength(2);
  finish("fixture-admin");

  // A resume that lands while the provider reply is in flight discards the late counts.
  const { connectionEpoch: epoch } = await connect("fixture-resume", "desktop");
  const reply = gmail.holdReply();
  const late = read(offered("fixture-resume"));
  await reply.requested;
  expect(await connect("fixture-resume", "desktop", { type: "resume" })).toMatchObject({
    connectionEpoch: epoch + 1,
  });
  reply.release();
  expect(await late).toMatchObject({ kind: "denied" });
  expect(gmail.tokenReads()).toBe(3);
  finish("fixture-resume");

  // An owner that disconnects while the token is pending never has the token sent.
  const { socket } = await connect("fixture-revoked", "desktop");
  const revoked = offered("fixture-revoked");
  const token = gmail.holdToken();
  const pending = read(revoked);
  await token.requested;
  const sentBefore = gmail.requests.length;
  const closed = new Promise((resolve) => socket.addEventListener("close", resolve));
  socket.close();
  await closed;
  token.release();
  expect(await pending).toMatchObject({ kind: "denied" });
  expect(gmail.requests).toHaveLength(sentBefore);
  expect(gmail.tokenReads()).toBe(4);
  expect(plugin.invocations()).toBe(0);
});
