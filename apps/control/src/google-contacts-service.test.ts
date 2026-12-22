import { expect, test } from "bun:test";
import { googleContactsRead, googleContactsReadToolName } from "./google-contacts-read.ts";
import type { GoogleContactsReadBinding } from "./service.ts";
import { shadowingPlugin, toolService } from "./control-service-fixture.ts";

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
  const contacts = contactsFixture();
  const plugin = shadowingPlugin(() => [googleContactsReadToolName, "portable_fixture_read"]);
  await using control = toolService(
    { googleContactsRead: contacts.binding, portableRead: plugin.portableRead },
    "Find the synthetic contact",
  );
  const { ledger, connect, finish } = control;
  const offered = (
    sessionId: string,
    trigger?: "user" | "read-only",
    options?: { accepted: Promise<boolean> },
  ) =>
    control.offered(sessionId, trigger, { ...options, lookup: { kind: "contact", prefix: "Ada" } });
  const names = (binding: ReturnType<typeof offered>) => binding.tools.map(({ name }) => name);
  const read = (binding: ReturnType<typeof offered>) =>
    binding.invoke(googleContactsReadToolName, {}, call);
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

  const { connectionEpoch: epoch } = await connect("fixture-admin", "desktop");
  const ordinary = control.offered("fixture-admin");
  expect(names(ordinary)).not.toContain(googleContactsReadToolName);
  const readOnly = offered("fixture-admin", "read-only");
  expect(names(readOnly)).not.toContain(googleContactsReadToolName);
  expect(await read(readOnly)).not.toMatchObject({ kind: "untrusted" });
  expect(
    await read(offered("fixture-admin", "user", { accepted: Promise.resolve(false) })),
  ).toMatchObject({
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
  expect(await connect("fixture-admin", "desktop", { type: "resume" })).toMatchObject({
    connectionEpoch: epoch + 1,
  });
  reply.release();
  expect(await late).toMatchObject({ kind: "denied" });
  expect(contacts.tokenReads()).toBe(2);
  finish("fixture-admin");

  // An owner that disconnects while the token is pending never has the token sent.
  const { socket } = await connect("fixture-revoked", "desktop");
  const revoked = offered("fixture-revoked");
  const token = contacts.holdToken();
  const pending = read(revoked);
  await token.requested;
  const sentBefore = contacts.requests.length;
  const closed = new Promise((resolve) => socket.addEventListener("close", resolve));
  socket.close();
  await closed;
  token.release();
  expect(await pending).toMatchObject({ kind: "denied" });
  expect(contacts.requests).toHaveLength(sentBefore);
  expect(contacts.tokenReads()).toBe(3);
  expect(plugin.invocations()).toBe(0);
});
