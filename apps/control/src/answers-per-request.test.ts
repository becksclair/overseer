/**
 * What came of each request, as the inbox shows it: all of it in one row, and nothing of another
 * request, also when one helper was at both. On the real daemon runtime with scripted models.
 */
import { expect, test } from "bun:test";
import type { PhoneInboxItem, PhoneInboxSnapshot } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { MAC, session } from "./chat-lane-fixture.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { changeRequestTool, stopRequestTool } from "./request-tools.ts";
import { openAiCall } from "./runtime-fixture.ts";
import type { ReminderDefinition } from "./reminders.ts";
import { saveReminderTool } from "./voice-reminders.ts";
import { PASSED_ON } from "./source-facts.ts";
import { openRequestsIn, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

/** A call on which every helper files the words that it is given. */
async function onCall() {
  const all = await session({
    jobAlertTiming: { seenWaitMs: 1, reconnectWaitMs: 1, startDelayMs: 0 },
  });
  // What nobody has told them goes to the inbox, and not into a message that she writes herself.
  all.ledger.setOwnWriting(all.ledger.ownWriting().revision, false);
  all.work.helpWith(async (tools, given) => {
    const decision = given.split("\n\n").find((part) => part !== PASSED_ON)!;
    await tools.invoke(
      "report_result",
      { outcome: "answered", decision, reference: "The notes" },
      { toolCallId: crypto.randomUUID() },
    );
    return "filed";
  });
  const owner = await all.owner();
  const { epoch } = owner.socket;
  await openCall(all.work.runtime, MAC, epoch);
  return {
    ...all,
    owner,
    ask: async (instruction: string, steps: Step[]) => {
      all.work.follow(steps);
      const ended = outcomes(all.ledger, MAC).length;
      await all.work.runtime.handleOpenAiFunctionCall({
        voiceSessionId: MAC,
        providerSessionId: `rtc_${MAC}`,
        providerCallId: crypto.randomUUID(),
        name: "delegate_to_operator",
        instruction,
      });
      await until(() => outcomes(all.ledger, MAC).length > ended);
    },
    /** Types something that the chat does with these steps. */
    type(words: string, steps: Step[]) {
      all.work.followInChat(steps);
      return owner.say(crypto.randomUUID(), words, [], []);
    },
    /** Gives the one helper something else. */
    again:
      (message: string): Step =>
      () => ["send_input", { target: all.helpers()[0]!.id, message, interrupt: true }],
    hangUp: () =>
      openAiCall(all.work.runtime, "DELETE", { sessionId: MAC, connectionEpoch: epoch }),
    /** The inbox as the app shows it. */
    async rows(): Promise<PhoneInboxItem[]> {
      const { port } = all.work.runtime;
      const inbox = await fetch(`http://127.0.0.1:${port}/v1/phone-inbox`);
      return ((await inbox.json()) as PhoneInboxSnapshot).items;
    },
    /** What stands under each request in the inbox, once there is something for so many of them. */
    async inbox(count: number) {
      const items = await until(() => {
        const found = all.ledger.phoneErrands
          .listInboxItems()
          .filter(({ dedupeKey }) => dedupeKey?.startsWith("job:"));
        return found.length >= count && found;
      });
      return Object.fromEntries(items.map(({ title, summary }) => [title, summary]));
    },
  };
}

const starts = (message: string, timeout_ms = 60_000): Step => [
  "spawn_agent",
  { task_name: "The lists", message, plugins: ["messenger"], timeout_ms },
];

test("each request keeps its own answer when a helper is used again", async () => {
  const all = await onCall();
  await all.ask("What is missing from the suitcase?", [
    starts("The charger is missing"),
    { says: "You still need the charger." },
  ]);
  await all.ask("Which plants need shade?", [
    all.again("The fern needs shade"),
    { says: "Only the fern." },
  ]);
  expect(all.helpers()).toHaveLength(1);
  await all.hangUp();

  // Each answer was written with what the helper had brought for it, so that is no news beside it.
  expect(await all.inbox(2)).toEqual({
    "What is missing from the suitcase?": "You still need the charger.",
    "Which plants need shade?": "Only the fern.",
  });
});

test("what a helper found after her answer stays with that request once it does something else", async () => {
  const all = await onCall();
  const release = all.work.holdWorkers();
  await all.ask("When is the visit?", [
    starts("The visit is at five", 1_000),
    { says: "I am still looking." },
  ]);
  release();
  await until(() => all.helpers()[0]!.status === "completed");
  await all.ask("Write to the vet.", [all.again("The draft is saved"), { says: "It is saved." }]);
  await all.hangUp();

  expect(await all.inbox(2)).toEqual({
    "When is the visit?": "The visit is at five\n\nI am still looking.",
    "Write to the vet.": "It is saved.",
  });
});

/** Gives what is typed to the one request that is open, or stops that. */
const passesOn = (tool: { name: string } = changeRequestTool): Step => {
  return (prompt) => {
    const [open] = openRequestsIn(prompt.replaceAll('\\\\"', '"').replaceAll('\\"', '"'));
    return [tool.name, { request_id: open!.request_id }];
  };
};

test.each([
  ["breaks off", "The calendar is down", "A part of it failed. The calendar is down"],
  ["files nothing", "Next week is not in it", "Next week is not in it"],
])("a change that %s is told under its request, whose answer was known", async (how, end, told) => {
  const all = await onCall();
  await all.hangUp();
  // It goes on after it filed that, so the request is still open when its answer has been written.
  const filed = Promise.withResolvers<void>();
  all.work.helpWith(async (tools) => {
    await tools.invoke(
      "report_result",
      { outcome: "answered", decision: "Wednesday is free", reference: "The notes" },
      { toolCallId: crypto.randomUUID() },
    );
    filed.resolve();
    return Promise.withResolvers<string>().promise;
  });
  await all.type("Which day is free?", [
    starts("Look for a day", 1_000),
    { says: "Wednesday is free, and I am still at the rest." },
  ]);
  await filed.promise;
  all.work.helpWith(async () => {
    if (how === "breaks off") throw new Error(end);
    return end;
  });
  await all.type("Only look at next week", [passesOn(), { says: "Passed on." }]);
  const items = await until(() => {
    const found = all.ledger.phoneErrands.listInboxItems();
    return found.some(({ summary }) => summary.includes(end)) && found;
  });
  const about = items.filter(({ summary }) => summary.includes(end));
  expect(about.map(({ title }) => title)).toEqual(["Which day is free?"]);
  expect(about[0]!.summary).toStartWith(told);
});

test("what it found for a change stands under the request that was changed", async () => {
  const all = await onCall();
  await all.hangUp();
  const release = all.work.holdWorkers();
  await all.type("Which day is free?", [
    starts("Wednesday is free", 1_000),
    { says: "I am still looking." },
  ]);
  await all.type("Only look at next week", [passesOn(), { says: "Passed on." }]);
  release();
  await until(() => all.helpers()[0]!.status === "completed");
  await all.type("Write to the vet.", [all.again("The draft is saved"), { says: "It is saved." }]);

  const inbox = await all.inbox(3);
  expect(inbox).toEqual({
    "Which day is free?": "Only look at next week\n\nI am still looking.",
    "Only look at next week": "Passed on.",
    "Write to the vet.": "It is saved.",
  });
});

test("what a request found before it was dropped alerts nobody and can still be looked up", async () => {
  const all = await onCall();
  await all.hangUp();
  const filed = Promise.withResolvers<void>();
  all.work.helpWith(async (tools) => {
    await tools.invoke(
      "report_result",
      { outcome: "answered", decision: "Wednesday is free", reference: "The notes" },
      { toolCallId: crypto.randomUUID() },
    );
    filed.resolve();
    return Promise.withResolvers<string>().promise;
  });
  await all.type("Which day is free?", [
    starts("Look for a day", 1_000),
    { says: "Wednesday is free, and I am still at the rest." },
  ]);
  await filed.promise;
  await all.type("Leave it", [passesOn(stopRequestTool), { says: "It is off." }]);

  await all.inbox(2);
  const rows = await all.rows();
  expect(rows.find(({ title }) => title === "Which day is free?")).toMatchObject({
    state: "read",
    priority: "normal",
    summary: expect.stringContaining("Wednesday is free"),
  });
});

const set = (what: string) =>
  `Your reminder “Water the ${what}” is set for Saturday, 3 January 2099 at 17:30 (Europe/Madrid).`;

test("a reminder that was changed after the call stands in the inbox as it is now", async () => {
  const all = await onCall();
  await all.ask("Remind me at half past five to water the tulips", [
    [
      saveReminderTool.name,
      {
        title: "Water the tulips",
        dueAt: "2099-01-03T17:30:00+01:00",
        timezone: "Europe/Madrid",
        settledBy: "at half past five",
        asksFor: "new",
      },
    ],
    { says: "It is set for half past five." },
  ]);
  await all.hangUp();
  await all.inbox(1);
  const text = async () => (await all.rows()).map(({ summary }) => summary);
  expect(await text()).toEqual([expect.stringContaining(set("tulips"))]);

  // The app is open, and it is changed there.
  const { messages } = all.owner.socket;
  const isTold = () => messages.some(({ type }) => type === "phone_inbox.changed");
  await until(isTold);
  messages.length = 0;
  const [{ id, revision }] = all.ledger.reminders.scheduled() as [ReminderDefinition];
  const change = { revision, title: "Water the roses" };
  const url = `http://127.0.0.1:${all.work.runtime.port}/v1/reminders/${id}`;
  expect((await fetch(url, { method: "PATCH", body: JSON.stringify(change) })).status).toBe(200);
  await until(isTold);
  const [changed, ...others] = await text();
  expect(others).toEqual([]);
  expect(changed).toStartWith(`**As it is now**\n\n${set("roses")}\n\n`);
  // What she had said is still there, below that and with its time.
  expect(changed).toContain("It is set for half past five.");
});
