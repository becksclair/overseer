import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, SETTINGS, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { working } from "./chat-lane-fixture.ts";
import { scriptedExplorers } from "./explorers-fixture.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { controlPrompts } from "./prompts/index.ts";
import { changeRequestTool } from "./request-tools.ts";
import { openRequestsIn, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

async function phone(persona = "sky", explorers?: ReturnType<typeof scriptedExplorers>) {
  const work = await startTypedWork({ explorers }, { isOn: true });
  enrollPhone(work.ledger, "phone");
  work.ledger.startSessionConnection(
    "here",
    "openai",
    "android",
    { ...SETTINGS, persona_id: persona },
    "phone",
  );
  const owner = await work.owner("here", "phone");
  const { socket } = owner;
  // WearDictation.command, including the phone's authenticated source and unmodified payload.
  function dictate(id: string, instruction: string) {
    socket.send({
      ...task("here", socket.epoch, id, instruction),
      source: "android",
      eventId: "android:" + id,
      taskId: id,
      watchDictation: true,
      payload: { instruction },
    });
  }
  async function wait(id: string, state = "completed") {
    await until(() => work.state(id) === state || socket.errors.length > 0);
    expect(socket.errors).toEqual([]);
  }
  return { work, owner, dictate, wait };
}

test.each([
  ["sky", "en"],
  ["marta", "es-ES"],
  ["renata", "it-IT"],
] as const)("only the reply to the watch gets the cue (%s)", async (persona, locale) => {
  const explorers = scriptedExplorers([]);
  const { work, owner, dictate, wait } = await phone(persona, explorers);
  const { wristDictation, wristDelivery } = controlPrompts(locale);
  dictate("watch", "How long is the drive?");
  await wait("watch");
  const first = work.requests[0]!;
  expect(first.text).toContain(wristDictation);
  expect(first.text).not.toContain(wristDelivery);
  const [next] = await owner.say("phone", "And by train?", [], []);
  expect(next!.text).not.toContain(wristDictation);
  expect(next!.tools).toEqual(first.tools);
  expect(work.askedOf()[1]).toEqual(work.askedOf()[0]);
  expect(explorers.asked.map((input) => JSON.parse(input).words)).toEqual([
    "How long is the drive?",
    "And by train?",
  ]);
  expect(explorers.runs).toBe(2);
});

test("sending a failed dictation again from chat keeps the watch as its origin", async () => {
  const { work, owner, dictate, wait } = await phone();
  work.follow(["fails", "fails"]);
  dictate("watch", "When is the next train?");
  await wait("watch", "failed");
  work.follow(["answers"]);
  const again = task("here", owner.socket.epoch, "again", "When is the next train?");
  owner.socket.send({
    ...again,
    source: "android",
    payload: { ...again.payload, repeats: "watch" },
  });
  await wait("again");
  expect(work.requests.at(-1)!.text).toContain(controlPrompts().wristDictation);
});

test("dictation arriving during another request keeps its cue across a daemon restart", async () => {
  const { work, owner, dictate, wait } = await phone();
  const release = work.keepBusy();
  owner.socket.send({
    ...task("here", owner.socket.epoch, "first", "Check my calendar"),
    source: "android",
  });
  await wait("first", "active");
  dictate("watch", "What's next?");
  await wait("watch", "queued");
  const saved = work.ledger.database.serialize();
  release();
  await work.kill(saved, () => {
    work.requests.length = 0;
  });
  await work.owner("here", "phone");
  await wait("watch");
  expect(work.requests.at(-1)!.text).toContain("What's next?");
  expect(work.requests.at(-1)!.text).toContain(controlPrompts().wristDictation);
});

test("a dictation passed on by chat reaches the running work with the same cue", async () => {
  const { work, owner, dictate, wait } = await phone();
  await openCall(work.runtime, "here", owner.socket.epoch, {}, "android:phone");
  const release = work.holdWorkers();
  work.follow([working("ferns")]);
  await work.runtime.handleOpenAiFunctionCall({
    voiceSessionId: "here",
    providerSessionId: "rtc_here",
    providerCallId: "call",
    name: "delegate_to_operator",
    instruction: "Note the ferns",
  });
  await until(() => work.workers.length > 0);
  work.followInChat([
    (text) => [
      changeRequestTool.name,
      { request_id: openRequestsIn(text.replaceAll('\\"', '"')).at(-1)!.request_id },
    ],
    { says: "Passed on." },
  ]);
  dictate("change", "Make it the cactus instead");
  await wait("change");
  release();
  const answer = await until(() =>
    work.requests.find(
      ({ isChat, text }) => !isChat && text.includes("Make it the cactus instead"),
    ),
  );
  expect(work.requests[0]!.text).not.toContain(controlPrompts().wristDictation);
  const messages = JSON.parse(answer.text) as { role: string; content: unknown }[];
  const guided = messages.filter((message) =>
    JSON.stringify(message.content).includes(controlPrompts().wristDictation),
  );
  expect(guided.map(({ role }) => role)).toEqual(["user"]);
  expect(JSON.stringify(guided[0]!.content)).toContain("Make it the cactus instead");
});
