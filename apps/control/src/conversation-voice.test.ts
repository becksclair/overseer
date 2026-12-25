import { afterEach, beforeEach, expect, test } from "bun:test";
import { conversationPageSchema } from "@overseer/protocol";
import { arrival, roundTrip, until } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import { enrollPhone } from "./main-conversation-fixture.ts";
import { BRAIN_PROJECT_ID } from "./operator-drivers.ts";
import {
  FakeOpenAiRealtime,
  FakeOperator,
  Inbox,
  managerFor,
  openAiCall,
  operatorReply,
} from "./runtime-fixture.ts";
import { createOperatorRuntime } from "./runtime.ts";

let ledger: Ledger;
let realtime: FakeOpenAiRealtime;
let operator: FakeOperator;
let runtime: Awaited<ReturnType<typeof createOperatorRuntime>>;
let inboxes: Inbox[];
beforeEach(async () => {
  ledger = new Ledger(":memory:");
  enrollPhone(ledger, "phone");
  realtime = new FakeOpenAiRealtime();
  operator = new FakeOperator();
  operator.target.projectId = BRAIN_PROJECT_ID;
  inboxes = [];
  runtime = await createOperatorRuntime({
    ledger,
    operators: managerFor(operator),
    openAiRealtime: realtime,
    authenticate(request) {
      const deviceId = request.headers.get("x-device");
      return deviceId ? { kind: "device", deviceId } : { kind: "admin" };
    },
  });
});
afterEach(async () => {
  for (const { socket } of inboxes) socket.close();
  await runtime.close();
  ledger.close();
});

async function connect(sessionId: string, device?: string) {
  const inbox = await Inbox.open(
    `ws://127.0.0.1:${runtime.port}/v1/control`,
    device ? { "x-device": device } : undefined,
  );
  inboxes.push(inbox);
  inbox.socket.send(
    JSON.stringify({
      type: "start",
      sessionId,
      provider: "openai",
      owner: device ? "android" : "desktop",
    }),
  );
  const { connectionEpoch } = await inbox.type("session");
  await roundTrip(inbox.socket);
  inbox.drain();
  return { inbox, connectionEpoch };
}

test("a spoken turn reaches the other devices with what is known of its sources", async () => {
  const { connectionEpoch } = await connect("voice-1");
  const { inbox: phone } = await connect("phone-leg", "phone");
  expect((await openAiCall(runtime, "POST", { connectionEpoch })).ok).toBe(true);
  ledger.conversation.withhold("voice-1");
  await roundTrip(phone.socket);
  phone.drain();

  const say = (text: string, startMs: number, sources?: "kept-out") =>
    runtime.recordVoiceTurn({
      voiceSessionId: "voice-1",
      providerSessionId: realtime.providerSessionId,
      role: "user",
      text,
      startMs,
      sources: sources ?? [],
    });
  say("Good morning", 1);
  say("It is 1234", 2, "kept-out");
  await roundTrip(phone.socket);
  expect(
    phone
      .drain()
      .filter(({ type }) => type === "conversation.event" || type === "conversation.reload"),
  ).toMatchObject([{ event: { payload: { text: "Good morning" } } }]);
});

test("an answer that comes after the call hung up reaches the other devices", async () => {
  const { connectionEpoch } = await connect("voice-1");
  const { inbox: phone } = await connect("phone-leg", "phone");
  expect((await openAiCall(runtime, "POST", { connectionEpoch })).ok).toBe(true);
  await runtime.handleOpenAiFunctionCall({
    voiceSessionId: "voice-1",
    providerSessionId: realtime.providerSessionId,
    providerCallId: "ask",
    name: "delegate_to_operator",
    instruction: "Count the files",
  });
  await until(() => operator.actions.length === 1);
  expect((await openAiCall(runtime, "DELETE", { connectionEpoch })).ok).toBe(true);
  await roundTrip(phone.socket);
  phone.drain();

  operatorReply(operator, "answer", "Two hundred files");
  await until(() =>
    ledger.replay("voice-1", 0).events.some(({ type }) => type === "AssistantTurnFinal"),
  );
  await roundTrip(phone.socket);
  expect(phone.drain().filter(({ type }) => type === "conversation.event")).toMatchObject([
    { event: { type: "AssistantTurnFinal", payload: { text: "Two hundred files" } } },
  ]);
});

test("a device goes on with the leg whose call is still being connected", async () => {
  const { connectionEpoch } = await connect("voice-1");
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const create = realtime.createCall.bind(realtime);
  realtime.createCall = async (...args) => {
    reached.resolve();
    await released.promise;
    return create(...args);
  };
  const call = openAiCall(runtime, "POST", { connectionEpoch });
  await arrival(reached.promise, "the call");
  const { settings, revision } = ledger.defaultSettings();
  ledger.updateDefaultSettings(revision, {
    ...settings,
    realtime: { ...settings.realtime, speech_eagerness: "low" },
  });
  const chosen = async () => {
    const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/conversation`);
    return conversationPageSchema.parse(await response.json()).leg;
  };
  expect(await chosen()).toMatchObject({ sessionId: "voice-1", mode: "resume" });
  released.resolve();
  expect((await call).ok).toBe(true);
  expect(await chosen()).toMatchObject({ sessionId: "voice-1", mode: "resume" });
});
