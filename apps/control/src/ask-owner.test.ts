/** Work of a call that asks the owner something waits for the answer, and is not over until then. */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import type { AnswerMatcher } from "@overseer/provider-openai";
import { askOwnerTool } from "./ask-owner.ts";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { command } from "./brain-driver-fixture.ts";
import { MAC, session } from "./chat-lane-fixture.ts";
import { addToOtherWorkTool } from "./other-work.ts";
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
const never: AnswerMatcher = async () => [];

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
  const say = async (instruction: string, steps: Step[]) => {
    const before = new Set(events().map(({ taskId }) => taskId));
    work.follow(steps);
    const providerCallId = crypto.randomUUID();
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
    matchAnswer: async ({ said }) => (said === "The dark green" ? [0] : []),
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
