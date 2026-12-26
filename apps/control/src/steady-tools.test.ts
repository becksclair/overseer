/**
 * The tools are sent ahead of the conversation, so a change in them loses the provider's cache of
 * all that follows. Requests that find the same tools at hand must therefore send the same bytes.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { DeferredToolRegistry } from "./brain-tool-search.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { type Call, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const CARDS = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  draftCards: 1,
  conversationCards: 1,
};
const PHONE = { ...CARDS, phoneActions: 1, intentActions: 1 };
const MAC = { ...CARDS, codingApprovalCards: 1, reminderCreateCards: 1, desktopMapActions: 1 };
const find = (query: string): Call => ["tool_search", { query }];

const work = () =>
  startTypedWork({
    deferredTools: new DeferredToolRegistry(),
    draftTransport: { channel: "Post", send: async () => ({ status: "sent", messageRef: "1" }) },
  });

test.each([
  ["a phone", PHONE, true],
  ["an iPad, which has no actions for her", CARDS, false],
] as const)("%s sends the same tools while its app is open and away", async (_, cards, acts) => {
  const { owner, ledger, requests, runtime, state, keepBusy } = await work();
  enrollPhone(ledger, "device");
  const device = await owner("chat", "device", cards);
  await device.say("first", "One", [], []);
  const release = keepBusy();
  const send = (id: string) =>
    device.socket.send({ ...task("chat", device.socket.epoch, id, id), source: "android" });
  send("running");
  await until(() => state("running") === "active");
  // This one starts only once the app has gone.
  send("waiting");
  await until(() => state("waiting") === "queued");
  device.socket.close();
  await until(() => !runtime.appConnected("chat"));
  release();
  await until(() => outcomes(ledger, "chat").length === 3);
  await (await owner("chat", "device", cards)).say("back", "Two", [], []);

  expect(requests).toHaveLength(4);
  expect(new Set(requests.map(({ sentTools }) => sentTools)).size).toBe(1);
  expect(requests[0]!.sentTools.includes("open_link")).toBe(acts);
});

test("a computer sends the same tools whatever else is connected, and through a call", async () => {
  const { owner, ledger, requests, runtime } = await work();
  enrollPhone(ledger, "device");
  const mac = await owner("chat", undefined, MAC);
  await mac.say("alone", "One", [], []);
  await owner("pocket", "device", PHONE);
  await mac.say("with the phone", "Two", [], []);
  expect(requests[1]!.sentTools).toBe(requests[0]!.sentTools);

  await openCall(runtime, "chat", mac.socket.epoch, { sessionChannel: "standard" });
  const [onCall] = await mac.say("on a call", "Three", [], []);
  expect(onCall!.tools).toContain("end_voice_call");
  const again = await owner("chat", undefined, MAC);
  const [reconnected] = await again.say("reconnected", "Four", [], []);
  expect(reconnected!.sentTools).toBe(onCall!.sentTools);
});

test("the weather of a call is found by a search, which always says it may be there", async () => {
  const { owner, runtime } = await work();
  const mac = await owner("chat", undefined, MAC);
  const [alone] = await mac.say("no call", "Hello.", [], []);
  await openCall(runtime, "chat", mac.socket.epoch, { sessionChannel: "standard" });
  const [before, after] = await mac.say("ask", "How warm is it?", [], [find("weather")]);
  expect(alone!.sentTools).toContain("such as the weather during a call");
  expect(before!.sentTools).not.toContain("get_call_weather");
  expect(before!.sentTools).toContain("such as the weather during a call");
  expect(after!.tools).toContain("get_call_weather");
});
