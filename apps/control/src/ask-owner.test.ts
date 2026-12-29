/** Work of a call that asks the owner something waits for the answer, and is not over until then. */
import { describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import type { AnswerMatcher, FunctionCall } from "@overseer/provider-openai";
import { askOwnerTool } from "./ask-owner.ts";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { command } from "./brain-driver-fixture.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { MAC, session, working } from "./chat-lane-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { passphrase, setup } from "./owner-line-fixture.ts";
import { FakePhoneRealtime } from "./phone-runtime-fixture.ts";
import { changeRequestTool, stopRequestTool } from "./request-tools.ts";
import { type Call, openRequestsIn, type Step } from "./typed-work-fixture.ts";
import { voiceNoteTag } from "./voice-note.ts";

useBrainDaemon();

const COLOUR = "Which colour is it to be?";
const asks = (question: string): Call => [askOwnerTool.name, { question }];
/** Passes the message on to the work that asks this, as listed in the prompt. */
const passesOnTo =
  (question: string) =>
  (text: string): Call => {
    const listed = JSON.parse(text) as { content: string | null | { text?: string }[] }[];
    const words = listed
      .flatMap(({ content }) =>
        Array.isArray(content) ? content.map((part) => part.text ?? "") : [content ?? ""],
      )
      .join("\n");
    const { request_id, question_id } = openRequestsIn(words).findLast(
      (one) => one.question === question,
    )!;
    return [changeRequestTool.name, { request_id, question_id }];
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
    more: Partial<FunctionCall> = {},
  ) => {
    const before = new Set(events().map(({ taskId }) => taskId));
    work.follow(steps);
    await work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: `rtc_${MAC}`,
      providerCallId,
      name: "delegate_to_operator",
      instruction,
      ...more,
    });
    const taskId = events().find(
      (event) => event.type === "TaskAccepted" && !before.has(event.taskId),
    )?.taskId;
    return { taskId: taskId!, providerCallId };
  };
  const openWork = () => work.runtime.openWork(MAC);
  const requestOf = (id: string) =>
    work.ledger.requests.of({ kind: "task", id, sessionId: MAC })[0]!.id;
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
    requestOf: (id: string) => work.ledger.requests.of({ kind: "task", id, sessionId: MAC })[0]!.id,
    /** What is on record of the messages that were for this work's request. */
    receipts: (id: string) =>
      work.ledger.database
        .query<{ type: string }, [string]>(
          `SELECT type FROM request_events WHERE turn GLOB 'accepted:*' AND request_id = ?
             AND type IN ('change', 'stop', 'told', 'passing', 'late') ORDER BY seq`,
        )
        .all(requestOf(id))
        .map(({ type }) => type),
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
    /** The answer that it got to what it asked last. */
    answered: (taskId: string) =>
      work.ledger.askedOwner({ sessionId: MAC, taskId })?.answer?.answers,
    /** Answers on the card in the app. */
    answer(taskId: string, words: string, screen = socket) {
      const question = questions().findLast((event) => event.taskId === taskId)!;
      if (question.type !== "TaskQuestion") throw new Error("Not a question");
      const { questionId } = question.payload;
      screen.send({
        ...command(MAC, screen.epoch, `answer-${questionId}`),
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

test("a chat is at rest only without a call and with nothing left to answer", async () => {
  const call = await onCall();
  const isAtRest = () => call.work.runtime.isThreadAtRest(`${MAC}/1`);
  expect(isAtRest()).toBe(false);
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  await call.hangUp();
  expect(isAtRest()).toBe(false);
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
  await until(isAtRest, "nothing to be left");
});

test("what they type after the call can be the answer", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  await call.hangUp();
  const before = call.requests.length;
  let goOn!: () => void;
  let answer!: () => void;
  const typing = call.typed("The dark green", "It goes on.", [
    (text) => {
      goOn = call.work.holdRequests();
      return passesOnTo(COLOUR)(text);
    },
    // The work goes on while the chat still answers, so the last request is not the chat's.
    () => {
      answer = call.work.keepBusy();
      goOn();
      return undefined;
    },
  ]);
  await until(() => call.requests.length === before + 3, "the work beside the chat");
  answer();
  const prompt = await typing;
  const { questionId } = call.questions()[0]!.payload as { questionId: string };
  // The call that passes it on is in there too.
  expect(openRequestsIn(prompt.replaceAll('\\"', '"'))[0]).toMatchObject({
    state: "waits_for_answer",
    question: COLOUR,
    question_id: questionId,
    takes_changes: true,
  });
  await until(() => call.endOf(paint.taskId), "the result");
  expect(call.endOf(paint.taskId)?.type).toBe("TaskCompleted");
  expect(call.receipts(paint.taskId)).toEqual(["change"]);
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

const CARD = "Light green";
/** The words of the call and the card in the app are both for one question, and only one gets there. */
describe.each([
  ["while nothing else runs", "delegate_to_operator"],
  ["while other work runs", "steer_operator"],
] as const)("an answer on a call and one on the card, %s", (_, name) => {
  test.each([
    ["before the words are matched", "before", "Dark green"],
    ["before the words are matched, which ask for more", "before", "Dark green, and text Bob"],
    ["while the words are matched", "during", "Dark green"],
    ["while the words are matched, which ask for more", "during", "Dark green, and text Bob"],
    ["after the words", "after", "Dark green"],
    ["after the words, which ask for more", "after", "Dark green, and text Bob"],
  ])("the card comes %s", async (_when, when, said) => {
    const entered = Promise.withResolvers<void>();
    const matched = Promise.withResolvers<void>();
    const asksMore = said.includes("Bob");
    const call = await onCall({
      async matchAnswer(input) {
        if (input.said !== said) return { answered: [] };
        entered.resolve();
        await matched.promise;
        return { answered: [0], asksMore };
      },
    });
    const paint = await call.asked("Order the paint for the shed", COLOUR);
    const { questionId } = call.questions()[0]!.payload as { questionId: string };
    const isBeside = name === "steer_operator";
    const releaseBus = isBeside ? call.work.holdWorkers() : undefined;
    const bus = isBeside ? await call.say("Find a bus", [working("bus")]) : undefined;
    if (isBeside) await until(() => call.helpers().length > 0, "the other work");
    // Whoever gets the answer is still at it as the rest of the words is looked at.
    const release = call.work.keepBusy();
    const cardWins = async () => {
      call.answer(paint.taskId, CARD);
      await until(() => call.answered(paint.taskId), "the card");
    };
    if (when === "before") await cardWins();
    const speaking = call.say(said, [], undefined, { name, askedThen: [questionId] });
    await entered.promise;
    if (when === "during") await cardWins();
    matched.resolve();
    const { taskId, providerCallId } = await speaking;
    if (when === "after") call.answer(paint.taskId, CARD);

    // It never becomes a change to either work, nor a job for the answer alone.
    for (const work of [paint, ...(bus ? [bus] : [])]) {
      const { delegationId } = call.ledger.delegationForTask(MAC, work.taskId)!;
      expect(call.ledger.delegationSteers(delegationId)).toEqual([]);
    }
    expect(taskId !== undefined).toBe(asksMore);
    const given =
      when === "after" ? { status: "answered" } : { status: "answered_already", answer: CARD };
    expect(call.given(providerCallId)).toEqual([given]);
    const accepted = () => call.events().filter(({ type }) => type === "TaskAccepted").length;
    const before = accepted();
    await call.say(said, [], providerCallId, { name, askedThen: [questionId] });
    expect(accepted()).toBe(before);

    if (bus) await call.say("Never mind the bus", [], undefined, { name: "cancel_operator_task" });
    call.work.follow([{ says: "Paint ordered." }, { says: "Bob has it." }]);
    release();
    releaseBus?.();
    await until(() => call.endOf(paint.taskId), "the paint");
    expect(call.answered(paint.taskId)).toEqual([[when === "after" ? said : CARD]]);
    expect(call.endOf(paint.taskId)).toMatchObject({ payload: { summary: "Paint ordered." } });
    if (!asksMore) return;
    await until(() => call.endOf(taskId), "the rest");
    expect(call.endOf(taskId)).toMatchObject({ payload: { summary: "Bob has it." } });
    const { text } = call.requests.at(-1)!;
    const note = text.slice(text.lastIndexOf("A part of this message answers"));
    expect(note).toContain(COLOUR);
    expect(note).toContain("do only what else the message asks for");
  });
});

test("words that the call has matched already are not matched again, and are no job", async () => {
  // As the call hands them over, once the work is over that the card has answered.
  const call = await onCall({
    matchAnswer: async () => {
      throw new Error("Matched twice");
    },
  });
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const { questionId } = call.questions()[0]!.payload as { questionId: string };
  call.work.follow([{ says: "Light green ordered." }]);
  call.answer(paint.taskId, CARD);
  await until(() => call.endOf(paint.taskId), "the paint");
  const { taskId, providerCallId } = await call.say("Dark green", [], undefined, {
    askedThen: [questionId],
    answers: { questionIds: [questionId], asksMore: false },
  });
  expect(taskId).toBeUndefined();
  expect(call.given(providerCallId)).toEqual([{ status: "answered_already", answer: CARD }]);
});

/** Hands words over that the call has matched to this question before they get here. */
const matchedTo = (questionId: string, asksMore = false): Partial<FunctionCall> => ({
  askedThen: [questionId],
  answers: { questionIds: [questionId], asksMore },
});

describe("words matched to a question that earlier words have answered", () => {
  test.each([
    ["in the chat", false],
    ["on the call", false],
    ["on the call, with a further request", true],
  ])(
    "correct the answer that was given %s, and never go to other work",
    async (where, asksMore) => {
      const call = await onCall();
      const paint = await call.asked("Order the paint for the shed", COLOUR);
      const { questionId } = call.questions()[0]!.payload as { questionId: string };
      const release = call.work.holdWorkers();
      const bus = await call.say("Find a bus", [working("bus")]);
      await until(() => call.helpers().length > 0, "the other work");
      if (where === "in the chat") {
        const owner = await call.owner();
        call.work.followInChat([passesOnTo(COLOUR), { says: "Passed on." }]);
        await owner.say("colour", CARD, [], []);
      } else
        await call.say(CARD, [], undefined, { ...matchedTo(questionId), name: "steer_operator" });
      expect(call.answered(paint.taskId)).toEqual([[CARD]]);

      const said = asksMore ? "No, dark green, and text Bob" : "No, dark green";
      const more = { ...matchedTo(questionId, asksMore), name: "steer_operator" } as const;
      const { taskId, providerCallId } = await call.say(said, [], undefined, more);
      await call.say(said, [], providerCallId, more);
      const steersOf = (id: string) =>
        call.ledger
          .delegationSteers(call.ledger.delegationForTask(MAC, id)!.delegationId)
          .map(({ instruction }) => instruction);
      expect(steersOf(bus.taskId)).toEqual([]);
      expect(steersOf(paint.taskId)).toEqual([said]);
      expect(call.given(providerCallId)).toEqual([{ status: "answered" }]);
      expect(taskId !== undefined).toBe(asksMore);

      // It goes on with the answer and the newer word on it together.
      await call.say("Never mind the bus", [], undefined, { name: "cancel_operator_task" });
      const before = call.requests.length;
      call.work.follow([{ says: "Dark green ordered." }, { says: "Bob has it." }]);
      release();
      await until(() => call.endOf(paint.taskId), "the paint");
      const { text } = call.requests[before]!;
      expect(text).toContain(CARD);
      const note = text.slice(text.lastIndexOf("This was said on the call too."));
      expect(note).toContain(said);
      expect(note).toContain("the owner's newer word on it");
      expect(note.includes("newer word on it. Whatever else")).toBe(asksMore);
      expect(steersOf(paint.taskId)).toEqual([said]);
      if (asksMore) await until(() => call.endOf(taskId), "the rest");
    },
  );

  test("reach that work while it is at it with the answer, beside a new request", async () => {
    const call = await onCall();
    const paint = await call.asked("Order the paint for the shed", COLOUR);
    const { questionId } = call.questions()[0]!.payload as { questionId: string };
    const release = call.work.keepBusy();
    const before = call.requests.length;
    await call.say(CARD, [], undefined, matchedTo(questionId));
    await until(() => call.requests.length > before, "the answer");
    const { taskId, providerCallId } = await call.say("No, dark green", [], undefined, {
      ...matchedTo(questionId),
    });
    expect(taskId).toBeUndefined();
    expect(call.given(providerCallId)).toEqual([{ status: "answered" }]);
    const { delegationId } = call.ledger.delegationForTask(MAC, paint.taskId)!;
    expect(call.ledger.delegationSteers(delegationId)).toMatchObject([
      { instruction: "No, dark green", state: "completed" },
    ]);
    release();
  });

  test("are no job once that work is over, and she hears what the answer was", async () => {
    const call = await onCall();
    const paint = await call.asked("Order the paint for the shed", COLOUR);
    const { questionId } = call.questions()[0]!.payload as { questionId: string };
    await call.say(CARD, [{ says: "Light green ordered." }], undefined, matchedTo(questionId));
    await until(() => call.endOf(paint.taskId), "the paint");
    const { taskId, providerCallId } = await call.say(
      "No, dark green",
      [],
      undefined,
      matchedTo(questionId),
    );
    expect(taskId).toBeUndefined();
    expect(call.given(providerCallId)).toEqual([{ status: "answered_already", answer: CARD }]);
  });
});

/** As the owner said them on the call, some seconds in. */
const saidAt = (startMs: number): Partial<FunctionCall> => ({
  name: "steer_operator",
  said: [{ providerSessionId: `rtc_${MAC}`, role: "user", startMs }],
});

describe("of two answers in words, the one that was said last counts", () => {
  const LIGHT = "Light green";
  const DARK = "No, dark green";
  /** Each of these is matched only once it is let go. */
  async function matchedApart(...held: string[]) {
    const waits = new Map(
      held.map((said) => [
        said,
        { entered: Promise.withResolvers<void>(), go: Promise.withResolvers<void>() },
      ]),
    );
    const call = await onCall({
      async matchAnswer({ said }) {
        const wait = waits.get(said);
        wait?.entered.resolve();
        await wait?.go.promise;
        return { answered: wait || said === "Red" ? [0] : [] };
      },
    });
    const paint = await call.asked("Order the paint for the shed", COLOUR);
    const { questionId } = call.questions()[0]!.payload as { questionId: string };
    const steers = () =>
      call.ledger
        .delegationSteers(call.ledger.delegationForTask(MAC, paint.taskId)!.delegationId)
        .map(({ instruction }) => instruction);
    /** Hands both over, the later words first, and has them matched in this order. */
    const both = async (order: readonly string[]) => {
      const says = [DARK, LIGHT].map(async (said) => {
        const when = saidAt(said === LIGHT ? 5_000 : 15_000);
        const { providerCallId } = await call.say(said, [], undefined, {
          ...when,
          askedThen: [questionId],
        });
        return [said, providerCallId] as const;
      });
      await Promise.all([...waits.values()].map(({ entered }) => entered.promise));
      for (const said of order) {
        waits.get(said)!.go.resolve();
        await says[said === DARK ? 0 : 1];
      }
      return Object.fromEntries(await Promise.all(says));
    };
    return { call, paint, questionId, steers, both };
  }

  test.each([
    ["first", [LIGHT, DARK]],
    ["last", [DARK, LIGHT]],
  ])("for work that waits its turn, if the older one is matched %s", async (_, order) => {
    const { call, paint, steers, both } = await matchedApart(LIGHT, DARK);
    const release = call.work.holdWorkers();
    await call.say("Find a bus", [working("bus")]);
    await until(() => call.helpers().length > 0, "the other work");
    const ids = await both(order);
    const isInOrder = order[0] === LIGHT;
    expect(call.answered(paint.taskId)).toEqual([[order[0]!]]);
    expect(steers()).toEqual(isInOrder ? [DARK] : []);
    expect(call.given(ids[LIGHT]!)).toEqual([
      isInOrder ? { status: "answered" } : { status: "answered_already", answer: DARK },
    ]);
    await call.say("Never mind the bus", [], undefined, { name: "cancel_operator_task" });
    const before = call.requests.length;
    call.work.follow([{ says: "Dark green ordered." }]);
    release();
    await until(() => call.endOf(paint.taskId), "the paint");
    const { text } = call.requests[before]!;
    const newer = text.lastIndexOf("the owner's newer word on it");
    expect(newer >= 0).toBe(isInOrder);
    if (isInOrder) expect(text.slice(0, newer)).toContain(`Owner: ${DARK}`);
    expect(text).not.toContain(`Owner: ${LIGHT}`);
  });

  test.each([
    ["first", [LIGHT, DARK]],
    ["last", [DARK, LIGHT]],
  ])("for work that is at it, if the older one is matched %s", async (_, order) => {
    const { call, steers, both } = await matchedApart(LIGHT, DARK);
    const release = call.work.keepBusy();
    const before = call.requests.length;
    await Promise.all([
      call.say("Red", [], undefined, saidAt(1_000)),
      until(() => call.requests.length > before, "the answer"),
    ]);
    const ids = await both(order);
    const isInOrder = order[0] === LIGHT;
    expect(steers()).toEqual(isInOrder ? [LIGHT, DARK] : [DARK]);
    expect(call.given(ids[LIGHT]!)).toEqual([
      isInOrder ? { status: "answered" } : { status: "answered_already", answer: DARK },
    ]);
    release();
  });

  test.each([
    ["before", -60_000],
    ["after", 60_000],
  ])("if one was typed, and the other was said %s it", async (when, offset) => {
    const { call, paint, questionId, steers } = await matchedApart();
    const release = call.work.holdWorkers();
    await call.say("Find a bus", [working("bus")]);
    await until(() => call.helpers().length > 0, "the other work");
    const owner = await call.owner();
    call.work.followInChat([passesOnTo(COLOUR), { says: "Passed on." }]);
    await owner.say("colour", LIGHT, [], []);
    expect(call.answered(paint.taskId)).toEqual([[LIGHT]]);
    // The time of the call is that of another clock, so only the time of day can be compared.
    const { providerCallId } = await call.say(DARK, [], undefined, {
      ...matchedTo(questionId),
      ...saidAt(5_000),
      beganAt: Date.now() + offset,
    });
    const isOlder = when === "before";
    expect(steers()).toEqual(isOlder ? [] : [DARK]);
    expect(call.given(providerCallId)).toEqual([
      isOlder ? { status: "answered_already", answer: LIGHT } : { status: "answered" },
    ]);
    release();
  });

  test("and is what she hears once the work is over", async () => {
    const { call, paint, questionId } = await matchedApart();
    const release = call.work.keepBusy();
    const before = call.requests.length;
    await call.say(LIGHT, [], undefined, matchedTo(questionId));
    await until(() => call.requests.length > before, "the answer");
    await call.say(DARK, [], undefined, matchedTo(questionId));
    call.work.follow([{ says: "Dark green ordered." }]);
    release();
    await until(() => call.endOf(paint.taskId), "the paint");
    const { providerCallId } = await call.say("Dark blue", [], undefined, matchedTo(questionId));
    expect(call.given(providerCallId)).toEqual([{ status: "answered_already", answer: DARK }]);
  });
});

test.each([
  ["the later one is taken for the answer", "delegate_to_operator", [0], []],
  ["the later one is taken for the answer, as an addition", "steer_operator", [0], []],
  ["the first one is taken for the answer", "delegate_to_operator", [], [0]],
] as const)(
  "the same words that come twice at once count once, if %s",
  async (_, name, one, two) => {
    const entered = Promise.withResolvers<void>();
    const matched = Promise.withResolvers<void>();
    let count = 0;
    const call = await onCall({
      async matchAnswer({ said }) {
        if (said !== "Dark green") return { answered: [] };
        if (count++ > 0) return { answered: [...one] };
        entered.resolve();
        await matched.promise;
        return { answered: [...two] };
      },
    });
    const paint = await call.asked("Order the paint for the shed", COLOUR);
    const accepted = () => call.events().filter(({ type }) => type === "TaskAccepted").length;
    const isBeside = name === "steer_operator";
    const release = isBeside ? call.work.holdWorkers() : undefined;
    if (isBeside) {
      await call.say("Find a bus", [working("bus")]);
      await until(() => call.helpers().length > 0, "the other work");
    }
    const before = accepted();
    const id = crypto.randomUUID();
    const first = call.say("Dark green", [], id, { name });
    await entered.promise;
    await call.say("Dark green", [{ says: "Done." }], id, { name });
    matched.resolve();
    await first;
    const isAnswer = one.length > 0;
    expect(accepted() - before).toBe(isAnswer ? 0 : 1);
    expect(call.answered(paint.taskId)).toEqual(isAnswer ? [["Dark green"]] : undefined);
    const steers = call.ledger.delegationSteers();
    expect(steers).toEqual([]);
    release?.();
  },
);

test("words that correct an answer on the call reach the work, also if it still asked as they were said", async () => {
  const call = await onCall({ matchAnswer: async () => ({ answered: [0] }) });
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const askedThen = [(call.questions()[0]!.payload as { questionId: string }).questionId];
  const release = call.work.keepBusy();
  const before = call.requests.length;
  await call.say("Dark green", [], undefined, { askedThen });
  await until(() => call.requests.length > before, "the answer");
  await call.say("No, light green", [], undefined, { askedThen, name: "steer_operator" });
  const { delegationId } = call.ledger.delegationForTask(MAC, paint.taskId)!;
  expect(call.ledger.delegationSteers(delegationId)).toMatchObject([
    { instruction: "No, light green" },
  ]);
  release();
});

test("words are matched to nothing, and wait for nothing, while no question is open", async () => {
  const call = await onCall({ matchAnswer: () => new Promise(() => {}) });
  const { taskId } = await call.done("What is the weather?", "Rain.");
  expect(taskId).toBeDefined();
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

test("a stop stays behind an addition that is still matched to an open question", async () => {
  const entered = Promise.withResolvers<void>();
  const matched = Promise.withResolvers<void>();
  const call = await onCall({
    async matchAnswer({ said }) {
      if (said !== "Only the late ones") return { answered: [] };
      entered.resolve();
      await matched.promise;
      return { answered: [] };
    },
  });
  await call.asked("Order the paint for the shed", COLOUR);
  const release = call.work.holdWorkers();
  const bus = await call.say("Find the buses", [working("bus")]);
  await until(() => call.helpers().length > 0);
  const hears = (name: "steer_operator" | "cancel_operator_task", instruction?: string) =>
    call.work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: `rtc_${MAC}`,
      providerCallId: name,
      name,
      ...(instruction && { instruction }),
    });
  const both = [hears("steer_operator", "Only the late ones"), hears("cancel_operator_task")];
  await entered.promise;
  expect(call.ledger.cancelRequestOf(MAC, bus.taskId)).toBeUndefined();
  matched.resolve();
  await Promise.all(both);
  await until(() => call.endOf(bus.taskId), "the end");
  expect(call.endOf(bus.taskId)?.type).toBe("TaskCancelled");
  // So the request that was stopped has the addition with it.
  const { delegationId } = call.ledger.delegationForTask(MAC, bus.taskId)!;
  expect(call.ledger.delegationSteers(delegationId)).toMatchObject([
    { instruction: "Only the late ones" },
  ]);
  release();
});

test("words with two answers and something more go to both, and the rest is a request of its own", async () => {
  const call = await onCall({
    matchAnswer: async ({ said }) =>
      said.startsWith("Four") ? { answered: [0, 1], asksMore: true } : { answered: [] },
  });
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const table = await call.asked("Book a table", "For how many?");
  const before = call.requests.length;
  const done = { says: "Done." };
  const rest = await call.say("Four people, green, and also text Bob", [done, done, done]);
  await until(() => [paint, table, rest].every(({ taskId }) => call.endOf(taskId)), "all results");
  const told = call.requests.slice(before).map(({ text }) => toldLast(text));
  expect(told).toHaveLength(3);
  for (const [index, question] of [COLOUR, "For how many?"].entries()) {
    expect(told[index]).toContain(question);
    expect(told[index]).toContain("Leave that part alone");
  }
  const { text } = call.requests.at(-1)!;
  expect(text.slice(text.lastIndexOf("A part of this message"))).toContain(
    JSON.stringify(JSON.stringify([COLOUR, "For how many?"])).slice(1, -1),
  );
});

test("a typed answer that comes after the card goes to the work in no way", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const release = call.work.holdWorkers();
  await call.say("Find a bus", [working("bus")]);
  await until(() => call.helpers().length > 0);
  const owner = await call.owner();
  const before = call.requests.length;
  const goOn = call.work.keepBusy();
  const { delegationId } = call.ledger.delegationForTask(MAC, paint.taskId)!;
  let heard = "";
  const again: Step = (text) => {
    heard = text;
    return [changeRequestTool.name, { request_id: call.requestOf(paint.taskId) }];
  };
  call.work.followInChat([passesOnTo(COLOUR), again, { says: "It has light green." }]);
  const typing = owner.say("colour", "Dark green", [], []);
  await until(() => call.requests.length > before, "the message");
  // The chat has read the question by now, and the work waits for its turn with the answer.
  call.answer(paint.taskId, CARD, owner.socket);
  await until(() => call.answered(paint.taskId), "the card");
  goOn();
  await typing;
  expect(call.answered(paint.taskId)).toEqual([[CARD]]);
  expect(call.ledger.delegationSteers(delegationId)).toEqual([]);
  expect(heard).toContain("was settled before this message came");
  expect(call.receipts(paint.taskId)).toEqual(["late"]);
  release();
});

test("a typed answer to a request that is over by then goes nowhere, and they hear how it ended", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  await call.hangUp();
  const owner = await call.owner();
  const before = call.requests.length;
  const goOn = call.work.keepBusy();
  call.work.followInChat([passesOnTo(COLOUR), { says: "It was stopped." }]);
  const typing = owner.say("colour", "Dark green", [], []);
  await until(() => call.requests.length > before, "the message");
  owner.socket.send({
    ...command(MAC, owner.socket.epoch, "cancel-paint"),
    type: "TaskCancel",
    taskId: paint.taskId,
    payload: {},
  });
  await until(() => call.endOf(paint.taskId), "the end");
  goOn();
  await typing;
  const { text } = call.requests.at(-1)!;
  expect(text).toContain("was settled before this message came");
  expect(text).toContain("That request is over: stopped.");
  expect(call.receipts(paint.taskId)).toEqual(["late"]);
  expect(call.answered(paint.taskId)).toBeUndefined();
});

test("the list shows a question while it is open, and no longer once it is answered", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const release = call.work.holdWorkers();
  await call.say("Find a bus", [working("bus")]);
  await until(() => call.helpers().length > 0);
  const owner = await call.owner();
  const listed = async (id: string) => {
    call.work.followInChat([{ says: "Good." }]);
    await owner.say(id, "Good morning", [], []);
    return openRequestsIn(call.requests.at(-1)!.text.replaceAll('\\"', '"')).findLast(
      ({ request_id }) => request_id === call.requestOf(paint.taskId),
    );
  };
  expect(await listed("one")).toMatchObject({ state: "waits_for_answer", question: COLOUR });
  // The other work goes first, so this one has its answer and is not over yet.
  call.answer(paint.taskId, "Dark green", owner.socket);
  await until(() => call.answered(paint.taskId), "the card");
  const after = await listed("two");
  expect(after?.state).not.toBe("waits_for_answer");
  expect(after).not.toHaveProperty("question");
  expect(after).not.toHaveProperty("question_id");
  release();
});

test("they can stop from the chat what waits for an answer", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  await call.hangUp();
  await call.typed("Forget the paint", "Stopped.", [
    [stopRequestTool.name, { request_id: call.requestOf(paint.taskId) }],
  ]);
  expect(call.endOf(paint.taskId)?.type).toBe("TaskCancelled");
  expect(call.receipts(paint.taskId)).toEqual(["stop"]);
  expect(call.listed(paint.taskId)).toEqual(["stopped"]);
});

test("an addition to work that asks something meanwhile is not taken for the answer", async () => {
  const call = await onCall();
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const owner = await call.owner();
  const { questionId } = call.questions()[0]!.payload as { questionId: string };
  call.work.followInChat([
    // As it was listed before it asked.
    [changeRequestTool.name, { request_id: call.requestOf(paint.taskId) }],
    { says: "It asks for the colour." },
  ]);
  await owner.say("tins", "Make it two tins", [], []);
  expect(call.answered(paint.taskId)).toBeUndefined();
  expect(call.requests.at(-1)!.text).toContain("It waits for the owner to answer this");
  expect(call.requests.at(-1)!.text).toContain(questionId);
  expect(call.receipts(paint.taskId)).toEqual([]);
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

test("what they ask for as they hang up still has its tools if it was being matched", async () => {
  const matching = Promise.withResolvers<void>();
  const isMatched = Promise.withResolvers<void>();
  const call = await onCall({
    async matchAnswer() {
      matching.resolve();
      await isMatched.promise;
      return { answered: [] };
    },
  });
  const paint = await call.asked("Order the paint for the shed", COLOUR);
  const last = call.say("What is left for today?", [["list_reminders"], { says: "Nothing." }]);
  await matching.promise;
  await call.hangUp();
  isMatched.resolve();
  const { taskId } = await last;
  await until(() => call.endOf(taskId), "the result");
  expect(call.endOf(taskId)).toMatchObject({ payload: { summary: "Nothing." } });
  expect(call.requests.at(-1)!.text).toContain('source=\\\"reminders\\\"');
  expect(call.endOf(paint.taskId)).toBeUndefined();
});
