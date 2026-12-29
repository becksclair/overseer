/** Work of a call that asks the owner something waits for the answer, and is not over until then. */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import type { AnswerMatcher } from "@overseer/provider-openai";
import { askOwnerTool } from "./ask-owner.ts";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { command } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { MAC, session, working } from "./chat-lane-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { addToOtherWorkTool } from "./other-work.ts";
import { passphrase, setup } from "./owner-line-fixture.ts";
import { FakePhoneRealtime } from "./phone-runtime-fixture.ts";
import type { Call, Step } from "./typed-work-fixture.ts";
import { voiceNoteTag } from "./voice-note.ts";

useBrainDaemon();

const COLOUR = "Which colour is it to be?";
const asks = (question: string): Call => [askOwnerTool.name, { question }];
/** Passes the message on to the work that asks this, as listed in the prompt. */
const passesOnTo =
  (question: string): Step =>
  (text) => {
    const listed = JSON.parse(text) as { content: string | null | { text?: string }[] }[];
    const words = listed
      .flatMap(({ content }) =>
        Array.isArray(content) ? content.map((part) => part.text ?? "") : [content ?? ""],
      )
      .join("\n");
    const line = words
      .split("\n")
      .findLast((one) => one.includes(`"asks_the_owner":"${question}"`));
    return [
      addToOtherWorkTool.name,
      { work_id: (JSON.parse(line!) as { work_id: string }).work_id },
    ];
  };
const never: AnswerMatcher = async () => ({ answered: [] });

async function onCall(options: Parameters<typeof session>[0] = {}) {
  const chat = await session({ matchAnswer: never, ...options });
  const { work, realtime } = chat;
  const events = () => work.ledger.replay(MAC, 0).events;
  const questions = () => events().filter(({ type }) => type === "TaskQuestion");
  const endOf = (taskId: string) =>
    events().find(
      (event) =>
        event.taskId === taskId &&
        ["TaskCompleted", "TaskFailed", "TaskCancelled"].includes(event.type),
    );
  const { socket, hangUp } = await chat.begin();
  /** Hands over what they said, and returns the task that it became, if it became one. */
  const say = async (
    instruction: string,
    steps: Step[],
    /** Words that come again have the one they had before. */
    providerCallId: string = crypto.randomUUID(),
  ) => {
    const before = new Set(events().map(({ taskId }) => taskId));
    work.follow(steps);
    await work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: `rtc_${MAC}`,
      providerCallId,
      name: "delegate_to_operator",
      instruction,
    });
    const taskId = events().find(
      (event) => event.type === "TaskAccepted" && !before.has(event.taskId),
    )?.taskId;
    return { taskId: taskId!, providerCallId };
  };
  const openWork = () => work.runtime.openWork(MAC);
  return {
    ...chat,
    socket,
    hangUp,
    say,
    events,
    questions,
    endOf,
    openWork,
    /** How the list of requests has it. */
    listed: (id: string) =>
      work.ledger.requests.of({ kind: "task", id, sessionId: MAC }).map(({ state }) => state),
    waiting: () => openWork()?.filter(({ state }) => state === "waits_for_answer"),
    /** Has them ask for work that comes back with this question. */
    async asked(instruction: string, question: string, before: Step[] = []) {
      const count = questions().length;
      const task = await say(instruction, [...before, asks(question)]);
      await until(() => questions().length > count, "the question");
      return task;
    },
    /** The same for work that ends with a result. */
    async done(instruction: string, says: string, steps: Step[] = []) {
      const task = await say(instruction, [...steps, { says }]);
      await until(() => endOf(task.taskId), "its result");
      return task;
    },
    given: (providerCallId: string) =>
      realtime.outputs
        .filter((output) => output.providerCallId === providerCallId)
        .map(({ output }) => output),
    /** Answers on the card in the app. */
    answer(taskId: string, words: string) {
      const question = questions().findLast((event) => event.taskId === taskId)!;
      if (question.type !== "TaskQuestion") throw new Error("Not a question");
      const { questionId } = question.payload;
      socket.send({
        ...command(MAC, socket.epoch, `answer-${questionId}`),
        type: "QuestionRespond",
        taskId,
        payload: { questionId, answers: [[words]] },
      });
    },
  };
}

test("its question keeps the request open, and the answer between other topics reaches it", async () => {
  const call = await onCall({
    matchAnswer: async ({ said }) => ({ answered: said === "The dark green" ? [0] : [] }),
  });
  const paint = await call.asked("Order the paint for the shed", COLOUR, [["list_reminders"]]);
  expect(call.endOf(paint.taskId)).toBeUndefined();
  expect(call.questions()[0]!.payload).toMatchObject({
    prompt: COLOUR,
    questions: [{ question: COLOUR, options: [], custom: true }],
  });
  await until(() => call.given(paint.providerCallId).length === 1);
  expect(call.given(paint.providerCallId)).toMatchObject([
    { status: "question", prompt: COLOUR, isParked: true },
  ]);
  expect(call.waiting()).toMatchObject([
    { what: "Order the paint for the shed", state: "waits_for_answer", question: COLOUR },
  ]);

  // It holds up nothing that they ask for meanwhile.
  await call.done("What is the weather?", "Sunny.");
  await call.done("And the news?", "Quiet.");
  expect(call.waiting()).toHaveLength(1);
  expect(call.listed(paint.taskId)).toEqual(["waiting"]);
  expect(call.questions()).toHaveLength(1);

  const answer = await call.say("The dark green", [
    { says: "Two tins of dark green are on their way." },
  ]);
  await until(() => call.endOf(paint.taskId), "the result");
  expect(call.endOf(paint.taskId)).toMatchObject({
    type: "TaskCompleted",
    payload: { summary: "Two tins of dark green are on their way." },
  });
  expect(answer.taskId).toBeUndefined();
  expect(call.given(answer.providerCallId)).toEqual([{ status: "answered" }]);
  // It goes on in the same thread, with all that it had found out.
  const { text } = call.requests.at(-1)!;
  expect(text).toContain("list_reminders");
  expect(text).toContain("The dark green");
  expect(text).toContain("This is the owner's answer to the question that you asked");
  expect(call.waiting()).toHaveLength(0);
  await until(() => call.given(paint.providerCallId).length === 2);
  expect(call.given(paint.providerCallId)[1]).toMatchObject({ status: "completed" });
});

test("a part that is done already is told with the question, and not again with the rest", async () => {
  const call = await onCall();
  const paint = await call.asked("Is the shop open, and order the paint", COLOUR);
  expect(call.given(paint.providerCallId)).toHaveLength(1);
  const both = await call.say("Is the library open, and book the hall", [
    { says: "The library is open until eight.", call: asks("For which day?") },
  ]);
  await until(() => call.given(both.providerCallId).length === 1, "the question");
  expect(call.given(both.providerCallId)[0]).toMatchObject({
    status: "question",
    prompt: "The library is open until eight.\n\nFor which day?",
  });
  expect(call.questions().at(-1)!.payload).toMatchObject({ prompt: "For which day?" });
  call.work.follow([{ says: "The hall is yours on Friday." }]);
  call.answer(both.taskId, "Friday");
  await until(() => call.endOf(both.taskId), "the result");
  expect(call.endOf(both.taskId)).toMatchObject({
    payload: { summary: expect.stringContaining("The hall is yours on Friday.") },
  });
});

test("the next request can pass the answer on if no judge took it for one", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  await call.done("The dark green", "Passed on.", [passesOnTo(COLOUR)]);
  await until(() => call.endOf(paint.taskId), "the result");
  expect(call.endOf(paint.taskId)?.type).toBe("TaskCompleted");
  expect(call.requests.at(-1)!.text).toContain("Go on with the request that you asked it for");
});

test("an answer in the app after the call reaches it, also once the daemon has started again", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  await call.hangUp();
  await call.work.restart();
  expect(call.endOf(paint.taskId)).toBeUndefined();
  expect(call.waiting()).toMatchObject([{ state: "waits_for_answer", question: COLOUR }]);
  const { socket } = await call.owner();
  call.work.follow([{ says: "Two tins of dark green are on their way." }]);
  const { questionId } = call.questions()[0]!.payload as { questionId: string };
  socket.send({
    ...command(MAC, socket.epoch, "answer-late"),
    type: "QuestionRespond",
    taskId: paint.taskId,
    payload: { questionId, answers: [["Dark green"]] },
  });
  await until(() => call.endOf(paint.taskId), "the result");
  expect(call.endOf(paint.taskId)).toMatchObject({
    payload: { summary: "Two tins of dark green are on their way." },
  });
  expect(call.questions()).toHaveLength(1);
});

test("an answer that is with the work when the daemon is killed is not lost, and nothing is asked again", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const release = call.work.keepBusy();
  const before = call.requests.length;
  call.answer(paint.taskId, "Dark green");
  await until(() => call.requests.length > before, "the answer at the work");
  const copy = call.ledger.database.serialize();
  release();
  call.work.follow([{ says: "Two tins of dark green are on their way." }]);
  await call.work.kill(copy);
  await until(() => call.endOf(paint.taskId), "the result");
  expect(call.endOf(paint.taskId)?.type).toBe("TaskCompleted");
  expect(call.requests.at(-1)!.text).toContain("Dark green");
  expect(call.questions()).toHaveLength(1);
});

test("what they type after the call can be the answer", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  await call.hangUp();
  const prompt = await call.typed("The dark green", "It goes on.", [passesOnTo(COLOUR)]);
  expect(prompt).toContain("asks_the_owner");
  await until(() => call.endOf(paint.taskId), "the result");
  expect(call.endOf(paint.taskId)?.type).toBe("TaskCompleted");
});

test("without an answer it stays open and is asked once", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  await call.done("What is the weather?", "Sunny.");
  await call.hangUp();
  await call.work.restart();
  await call.typed("Good morning", "Morning.");
  await call.work.restart();
  expect(call.endOf(paint.taskId)).toBeUndefined();
  expect(call.questions()).toHaveLength(1);
  expect(call.given(paint.providerCallId)).toHaveLength(1);
  const { socket } = await call.owner();
  expect(socket.messages.some(({ type }) => type === "waiting_tasks")).toBe(false);
  expect(call.ledger.resumePrompt(MAC)).toMatchObject({ payload: { prompt: COLOUR } });
});

test("a question that stays open holds up neither another model nor a Reset", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  await call.hangUp();
  const { threadGeneration, contextEpoch } = call.ledger.operatorGeneration(MAC)!;
  expect(call.ledger.whatHoldsModel(MAC, threadGeneration)).toBeUndefined();
  const { socket } = await call.owner();
  socket.send({
    ...command(MAC, socket.epoch, "reset"),
    type: "SessionReset",
    payload: { expectedThreadGeneration: threadGeneration, expectedContextEpoch: contextEpoch },
  });
  await until(
    () => call.ledger.operatorGeneration(MAC)!.threadGeneration > threadGeneration,
    "the Reset",
  );
  expect(call.endOf(paint.taskId)?.type).toBe("TaskCancelled");
  expect(call.waiting()).toHaveLength(0);
});

test("two questions wait side by side, and each gets its own answer", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const table = await call.asked("Book a table", "For how many?");
  expect(call.waiting()).toHaveLength(2);
  // An app shows one at a time: the last one, and the other as soon as that is done with.
  expect(call.ledger.resumePrompt(MAC)).toMatchObject({ payload: { prompt: "For how many?" } });
  call.work.follow([{ says: "Booked for four." }]);
  call.answer(table.taskId, "Four");
  await until(() => call.endOf(table.taskId), "the table");
  const told = await until(
    () =>
      call.socket.messages.find(
        ({ event }) =>
          (event as { eventId?: string })?.eventId === call.endOf(table.taskId)!.eventId,
      ),
    "the end in the app",
  );
  expect(told).toMatchObject({ openQuestion: { payload: { prompt: COLOUR } } });
  expect(call.waiting()).toMatchObject([{ question: COLOUR }]);
  call.work.follow([{ says: "Green ordered." }]);
  call.answer(paint.taskId, "Dark green");
  await until(() => call.endOf(paint.taskId), "the paint");
  expect(call.endOf(paint.taskId)).toMatchObject({ payload: { summary: "Green ordered." } });
});

test("they can call it off, and nothing goes on", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const asked = call.requests.length;
  call.socket.send({
    ...command(MAC, call.socket.epoch, "cancel-paint"),
    type: "TaskCancel",
    taskId: paint.taskId,
    payload: {},
  });
  await until(() => call.endOf(paint.taskId), "the end");
  expect(call.endOf(paint.taskId)?.type).toBe("TaskCancelled");
  expect(call.waiting()).toHaveLength(0);
  expect(call.requests).toHaveLength(asked);
});

test("a reply that is only a note for the voice is no result", async () => {
  const call = await onCall();
  const tag = voiceNoteTag(MAC);
  const { taskId } = await call.say("Does Sunday work?", [
    { says: `<${tag}>Whether Sunday works.</${tag}>` },
    { says: "Sunday is free." },
  ]);
  await until(() => call.endOf(taskId), "the result");
  expect(call.endOf(taskId)).toMatchObject({
    type: "TaskCompleted",
    payload: { summary: "Sunday is free." },
  });
  // Nobody tells the work how to write one.
  expect(call.requests[0]!.text).not.toContain(tag);
});

/** What the work was told last with an answer that is not its own words. */
const toldLast = (text: string) =>
  text.slice(text.lastIndexOf("This is the owner's answer to the question"));

test("a restart between the claim and the send neither loses the answer nor holds up the rest", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  /** The ledger as it is right after the work is claimed for its answer. */
  const claimedIn = async (ledger: Ledger, begin: () => unknown) => {
    const claim = ledger.claimTaskDispatch.bind(ledger);
    const copy = Promise.withResolvers<Uint8Array>();
    ledger.claimTaskDispatch = (id) => {
      const claimed = claim(id);
      if (claimed?.taskId === paint.taskId) copy.resolve(ledger.database.serialize());
      return claimed;
    };
    await begin();
    return copy.promise;
  };
  const first = await claimedIn(call.work.ledger, () => {
    call.work.follow([{ says: "Lost with that daemon." }]);
    call.answer(paint.taskId, "Dark green");
  });
  await until(() => call.endOf(paint.taskId));
  // It can happen again with the same answer.
  let second: Promise<Uint8Array> | undefined;
  await call.work.kill(first, () => {
    call.work.follow([{ says: "Lost as well." }]);
    second = claimedIn(call.work.ledger, () => {});
  });
  await call.work.kill(await second!, () =>
    call.work.follow([{ says: "Two tins of dark green are on their way." }]),
  );
  await until(() => call.endOf(paint.taskId), "the result");
  expect(call.endOf(paint.taskId)).toMatchObject({
    payload: { summary: "Two tins of dark green are on their way." },
  });
  expect(call.requests.at(-1)!.text).toContain("Dark green");
  expect(call.questions()).toHaveLength(1);
  await call.begin();
  await call.done("What is the weather?", "Rain.");
});

test.each([
  ["and they ask for nothing else", false],
  ["and what else they ask for is a request of its own", true],
])("a card answers first while the words are matched, %s", async (_, asksMore) => {
  const entered = Promise.withResolvers<void>();
  const matched = Promise.withResolvers<void>();
  const call = await onCall({
    async matchAnswer() {
      entered.resolve();
      await matched.promise;
      return { answered: [0], asksMore };
    },
  });
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const said = asksMore ? "Dark green, and text Bob" : "Dark green";
  const speaking = call.say(said, [{ says: "Green ordered." }]);
  await entered.promise;
  call.answer(paint.taskId, "Light green");
  await until(() => call.endOf(paint.taskId), "the paint");
  call.work.follow([{ says: "Bob has it." }]);
  matched.resolve();
  const answer = await speaking;
  if (asksMore) {
    await until(() => call.endOf(answer.taskId), "the text");
    const { text } = call.requests.at(-1)!;
    expect(text).toContain("That was settled before the message came");
    expect(text).toContain(COLOUR);
  } else {
    expect(answer.taskId).toBeUndefined();
    expect(call.given(answer.providerCallId)).toEqual([{ status: "answered_already" }]);
  }
  // The answer that won stands, on every screen and for the work.
  const { sessionId, taskId } = { sessionId: MAC, taskId: paint.taskId };
  expect(call.ledger.askedOwner({ sessionId, taskId })?.answer?.answers).toEqual([["Light green"]]);
  const accepted = call.events().filter(({ type }) => type === "TaskAccepted").length;
  await call.say(said, [], answer.providerCallId);
  expect(call.events().filter(({ type }) => type === "TaskAccepted")).toHaveLength(accepted);
});

test("words that answered a question do nothing if they come again", async () => {
  const call = await onCall({
    matchAnswer: async ({ said }) => ({ answered: said === "Dark green" ? [0] : [] }),
  });
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const { providerCallId } = await call.say("Dark green", [{ says: "Green ordered." }]);
  await until(() => call.endOf(paint.taskId), "the paint");
  // Also while another question waits that they would fit.
  await call.asked("Order the varnish", "Which shade?");
  const asked = call.requests.length;
  const again = await call.say("Dark green", [], providerCallId);
  expect(again.taskId).toBeUndefined();
  expect(call.waiting()).toHaveLength(1);
  expect(call.requests).toHaveLength(asked);
});

test("words with two answers and something more leave that to one of the two", async () => {
  const call = await onCall({
    matchAnswer: async ({ said }) =>
      said.startsWith("Four")
        ? { answered: [0, 1], asksMore: true, restWith: 1 }
        : { answered: [] },
  });
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const table = await call.asked("Book a table", "For how many?");
  const before = call.requests.length;
  await call.say("Four people, green, and also text Bob", [{ says: "Done." }, { says: "Done." }]);
  await until(() => call.endOf(paint.taskId) && call.endOf(table.taskId), "both results");
  const told = call.requests.slice(before).map(({ text }) => toldLast(text));
  expect(told).toHaveLength(2);
  const has = (question: string, owns: boolean) =>
    told.filter(
      (text) =>
        text.includes(question) &&
        text.includes("is yours to do as well") === owns &&
        text.includes("Leave that part alone") !== owns,
    ).length;
  expect([has("For how many?", true), has(COLOUR, false)]).toEqual([1, 1]);
});

test("a typed message that is passed on twice reaches the work once, also while the call has other work", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const release = call.work.holdWorkers();
  await call.say("Find a bus", [working("bus")]);
  await until(() => call.helpers().length > 0);
  const { delegationId } = call.ledger.delegationForTask(MAC, paint.taskId)!;
  const owner = await call.owner();
  call.work.followInChat([passesOnTo(COLOUR), passesOnTo(COLOUR), { says: "Passed on." }]);
  await owner.say("colour", "Dark green, and text Bob", [], []);
  const asked = call.ledger.askedOwner({ sessionId: MAC, taskId: paint.taskId });
  expect(asked).toMatchObject({ answer: { answers: [["Dark green, and text Bob"]] } });
  // Who passes it on does the rest of it.
  expect(asked?.leavesRest).toBe(true);
  expect(call.ledger.delegationSteers(delegationId)).toHaveLength(0);
  release();
});

test("after a restart another device gets the card of a question that waits", async () => {
  const call = await onCall();
  enrollPhone(call.work.ledger, "phone");
  await call.asked("Order the paint for the shed", COLOUR);
  const { questionId } = call.questions()[0]!.payload as { questionId: string };
  await call.hangUp();
  await call.work.restart();
  const { socket } = await call.work.owner("pocket", "phone", { conversationCards: 1 });
  await cardScreen(socket, "pocket", "android").sees(questionId);
});

test("a question that is called off before the call can hear it is never asked there", async () => {
  const realtime = new FakePhoneRealtime();
  const call = await onCall({ realtime });
  const connected = Promise.withResolvers<void>();
  const waits = Promise.withResolvers<void>();
  realtime.waitUntilConnected = async () => {
    waits.resolve();
    await connected.promise;
  };
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  await waits.promise;
  call.socket.send({
    ...command(MAC, call.socket.epoch, "cancel-paint"),
    type: "TaskCancel",
    taskId: paint.taskId,
    payload: {},
  });
  await until(() => call.endOf(paint.taskId), "the end");
  connected.resolve();
  await call.done("What is the weather?", "Rain.");
  expect(call.given(paint.providerCallId)).not.toContainEqual(
    expect.objectContaining({ status: "question" }),
  );
});

test.each(["delegate_to_operator", "steer_operator"] as const)(
  "on the phone line the owner answers once they have said the passphrase, which nobody else reads (%s)",
  async (name) => {
    const matched: string[] = [];
    const at = await setup({
      unlock: false,
      extra: {
        async matchAnswer({ said }) {
          matched.push(said);
          return { answered: [0] };
        },
      },
    });
    const { ask, calls, finished, ledger, providerSessionId, say, sessionId, work } = at;
    const hears = (instruction: string) =>
      work.runtime.handleOpenAiFunctionCall({
        voiceSessionId: sessionId,
        providerSessionId,
        providerCallId: crypto.randomUUID(),
        name,
        instruction,
      });
    await expect(hears("Dark green")).rejects.toThrow("locked");
    await say(passphrase);
    await ask("Order the paint for the shed", [asks(COLOUR)]);
    await until(() => ledger.waitingForAnswer(sessionId).length === 1, "the question");
    work.follow([{ says: "Green ordered." }]);
    await hears(`Dark green, ${passphrase}`);
    await until(() => finished() === 1, "the result");
    expect(matched).toHaveLength(1);
    expect(matched[0]).toContain("Dark green");
    expect(matched[0]).not.toContain(passphrase);
    expect(calls.outputs.map(({ output }) => output)).toContainEqual({ status: "answered" });
  },
);
