/** What a coding job asks, answered by the owner in the inbox, with T3 as it takes the answers. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CommandEnvelope,
  conversationCardSchema,
  DEFAULT_VOICE_SETTINGS,
  isCodingQuestion,
  parseCommandEnvelope,
} from "@overseer/protocol";
import { type CodingAnswers, type CodingQuestion, T3McpError } from "@overseer/t3-operator";
import { ownerAnswers } from "./coding-answers.ts";
import { CodingInbox } from "./coding-inbox.ts";
import { Ledger } from "./ledger.ts";
import { startBoundSession } from "./test-support.ts";
import { codingLane } from "./typed-work-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const FINISH: CodingQuestion = {
  requestId: "finish",
  prompt: "Which finish should the lamp page show first?",
  questions: [
    {
      id: "finish",
      header: "Finish",
      question: "Which finish should the lamp page show first?",
      options: [
        { label: "Brass", description: "Warm, and most orders have it" },
        { label: "Steel", value: "steel-01" },
      ],
    },
  ],
};
const SEVERAL: CodingQuestion = {
  requestId: "several",
  questions: [
    {
      id: "rooms",
      question: "Which rooms get a filter?",
      options: [{ label: "Kitchen" }, { label: "Hall", value: "hallway" }, { label: "Study" }],
      multiSelect: true,
      minSelections: 2,
    },
    {
      id: "sort",
      question: "How is the list sorted?",
      options: [{ label: "By price", preview: "12, 40, 95" }, { label: "By name" }],
      allowCustomAnswer: false,
    },
    { id: "title", question: "What is the page called?" },
  ],
};

type Reply = "taken" | "lost" | "lost on the way" | "refused" | "unreachable";

/** A job that asks these. T3 keeps the first answer to each, and lists what still waits. */
async function asked(...questions: CodingQuestion[]) {
  return askedBy("sky", questions);
}
async function askedBy(persona: "sky" | "marta", questions: CodingQuestion[]) {
  const home = mkdtempSync(join(tmpdir(), "coding-inbox-"));
  const path = join(home, "ledger.sqlite");
  let ledger = new Ledger(path);
  cleanups.push(() => {
    ledger.close();
    rmSync(home, { recursive: true, force: true });
  });
  ledger.operatorDriver = "t3";
  const connectionEpoch = startBoundSession(
    ledger,
    "desk",
    "openai",
    "desktop",
    {
      voiceSessionId: "desk",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "operator",
      directory: "/project",
      agent: "overseer",
      providerId: "openai",
      modelId: "gpt-5.6-terra",
      variant: "low",
    },
    { ...DEFAULT_VOICE_SETTINGS, persona_id: persona },
  );
  const t3 = {
    waiting: [...questions],
    got: [] as CodingAnswers[],
    reply: "taken" as Reply,
    isUp: true,
    isRunning: true,
    /** What happens while the answer is on its way. */
    during: undefined as (() => void | Promise<void>) | undefined,
  };
  const open = () => {
    const lane = codingLane(
      ledger,
      [],
      async () => {
        if (!t3.isUp) throw new T3McpError("T3 is down", "definite", "unreachable");
        return {
          status: "waiting",
          running: t3.isRunning,
          runId: "run",
          questions: [...t3.waiting],
        };
      },
      undefined,
      undefined,
      {
        async answer(_thread, requestId, answers, authorized) {
          if (!t3.isUp) throw new T3McpError("T3 is down", "definite", "unreachable");
          if (!t3.waiting.some((one) => one.requestId === requestId) || !authorized()) return false;
          await t3.during?.();
          if (t3.reply === "refused") throw new T3McpError("No", "definite");
          if (t3.reply === "unreachable")
            throw new T3McpError("T3 went down", "definite", "unreachable");
          if (t3.reply !== "lost on the way") {
            t3.got.push(answers);
            t3.waiting = t3.waiting.filter((one) => one.requestId !== requestId);
          }
          if (t3.reply !== "taken") throw new T3McpError("Reply lost", "ambiguous");
          return true;
        },
      },
    );
    const inbox = new CodingInbox({
      ledger,
      send: lane.answerFromInbox,
      look: lane.lookAtQuestion,
    });
    return { lane, inbox };
  };
  let now = open();
  await now.lane.start();
  const tools = now.lane.bind(
    {
      sessionId: "desk",
      taskId: "task-1",
      dispatchId: "dispatch-1",
      threadGeneration: 1,
    },
    () => true,
  )!;
  const { jobId } = (await tools.invoke(
    "delegate_coding",
    { task: "Build the lamp page" },
    { toolCallId: "start" },
  )) as unknown as { jobId: string };
  await now.lane.start();

  const card = () => now.inbox.cards()[0]!;
  const command = (answers: string[][], id: string, key = card().card.cardId) =>
    parseCommandEnvelope({
      protocolVersion: 1,
      sessionId: "desk",
      provider: "openai",
      connectionEpoch,
      eventId: `event-${id}`,
      commandId: id,
      source: "android",
      ingestionPolicy: "eligible",
      createdAt: new Date().toISOString(),
      type: "QuestionRespond",
      taskId: jobId,
      payload: { questionId: key, answers },
    }) as Extract<CommandEnvelope, { type: "QuestionRespond" }>;
  const say = (sent: ReturnType<typeof command>, lookup = false, isAllowed = () => true) =>
    now.inbox.answer(sent, lookup, isAllowed).then(
      ({ outcome }) => outcome.status as string,
      (error: Error) => error.message,
    );
  return {
    t3,
    jobId,
    tools,
    command,
    say,
    card,
    get ledger() {
      return ledger;
    },
    get lane() {
      return now.lane;
    },
    cards: () => now.inbox.cards().map(({ card: { card: shown } }) => shown),
    look: () => now.lane.start(),
    items: () => ledger.phoneErrands.listInboxItems().filter(isCodingQuestion),
    item: () => ledger.phoneErrands.listInboxItems().find(isCodingQuestion)!,
    answers: () => ownerAnswers(ledger.database, { since: "" }),
    /** The daemon starts again on what it had saved. */
    restart() {
      now.lane[Symbol.dispose]();
      ledger.close();
      ledger = new Ledger(path);
      now = open();
    },
  };
}
const CLOSED = "This question no longer waits for an answer, so yours was not sent.";
const OUTDONE = "This question is over, and this answer did not count.";
const UNCONFIRMED = expect.stringContaining("has not confirmed your answer");

const only = (question: object): CodingQuestion => ({
  requestId: "odd",
  questions: [{ id: "odd", question: "Which odd one?", ...question }],
});
/** They answered FINISH three times, and T3 confirmed none of that. */
async function unconfirmed() {
  const at = await asked(FINISH);
  at.t3.reply = "lost on the way";
  const [first, second] = [at.command([["Brass"]], "first"), at.command([["Steel"]], "second")];
  for (const answer of [first, second, at.command([["Brass"]], "third")])
    expect(await at.say(answer)).toEqual(UNCONFIRMED);
  expect(at.answers()).toMatchObject([{ answers: ["Steel", "Brass"], isConfirmed: false }]);
  return { ...at, first };
}

describe("the whole question", () => {
  test("is in the item and on its card, with every choice", async () => {
    const at = await asked(SEVERAL);
    expect(at.item()).toMatchObject({
      state: "unread",
      priority: "normal",
      job: { status: "needs_decision" },
      summary:
        "Which rooms get a filter?\n• Kitchen\n• Hall\n• Study\n\n" +
        "How is the list sorted?\n• By price\n12, 40, 95\n• By name\n\nWhat is the page called?",
    });
    expect(at.card()).toMatchObject({
      item: { itemId: at.item().itemId },
      card: { sessionId: "desk", taskId: at.jobId, cardId: at.item().dedupeKey, kind: "question" },
    });
    expect(at.cards()).toEqual([
      {
        questionId: at.item().dedupeKey,
        prompt: "Which rooms get a filter?",
        questions: [
          {
            header: "",
            question: "Which rooms get a filter?",
            options: ["Kitchen", "Hall", "Study"].map((label) => ({ label, description: "" })),
            multiple: true,
            atLeast: 2,
            custom: true,
          },
          {
            header: "",
            question: "How is the list sorted?",
            options: [
              { label: "By price", description: "12, 40, 95" },
              { label: "By name", description: "" },
            ],
            multiple: false,
            custom: false,
          },
          {
            header: "",
            question: "What is the page called?",
            options: [],
            multiple: false,
            custom: true,
          },
        ],
      },
    ]);
  });

  test("is on the card in full, also if the item has only its beginning", async () => {
    const long = `${"A line of the plan.\n".repeat(4_000)}Is that right?`;
    const at = await asked({ requestId: "plan", questions: [{ id: "plan", question: long }] });
    expect(at.cards()[0]!.questions[0]!.question).toBe(long);
    expect(at.item().summary).toStartWith("A line of the plan.");
    expect(at.item().summary).toEndWith("The rest is in T3 Code.");
  });

  test("has no form if T3 did not name all that it asks", async () => {
    const at = await asked({
      requestId: "half",
      questions: [{ id: "one", question: "Which one?" }, { question: "And why?" }],
    });
    expect(at.cards()).toEqual([]);
    expect(at.item().summary).toBe("Which one?\n\nAnd why?");
  });

  test.each([
    ["is too long for the connection of a phone", { question: "A long line. ".repeat(12_000) }],
    ["has a choice without a name", { options: [{ label: "" }, { label: "Brass" }] }],
    ["names two choices alike", { options: [{ label: "Brass" }, { label: "Brass", value: "2" }] }],
    ["asks for fewer than none", { multiSelect: true, minSelections: -1 }],
    ["asks for part of a choice", { multiSelect: true, minSelections: 0.5 }],
    [
      "asks for more than there are",
      {
        options: [{ label: "Brass" }],
        allowCustomAnswer: false,
        multiSelect: true,
        minSelections: 2,
      },
    ],
  ])("is an item without a form if it %s, and the others keep theirs", async (_, question) => {
    const at = await asked(only(question), FINISH);
    expect(at.items()).toHaveLength(2);
    expect(at.cards().map(({ prompt }) => prompt)).toEqual([FINISH.prompt!]);
    expect(conversationCardSchema.safeParse(at.card().card).success).toBe(true);
  });

  test("keeps its form if nothing has to be chosen, and still wants an answer", async () => {
    const at = await asked(only({ multiSelect: true, minSelections: 0 }));
    expect(at.cards()).toHaveLength(1);
    expect(await at.say(at.command([[" "]], "blank"))).toBe("Answer each question before sending.");
    expect(at.t3.got).toEqual([]);
  });

  test("from before its key said that it is one is a question like the others", async () => {
    const at = await asked(FINISH);
    const { itemId, dedupeKey: key } = at.item();
    const old = key.replace(":question-", ":");
    const { database } = at.ledger;
    database.run("UPDATE coding_questions SET dedupe_key = ?", [old]);
    database.run("UPDATE phone_inbox_items SET dedupe_key = ? WHERE dedupe_key = ?", [old, key]);
    expect(at.items()).toEqual([]);

    at.restart();
    expect(at.item()).toMatchObject({ itemId, dedupeKey: key, state: "unread" });
    expect(await at.say(at.command([["Brass"]], "old"))).toBe("succeeded");
    await at.look();
    expect(at.items()).toHaveLength(1);
    expect(at.item().summary).toStartWith("Your answer: Brass\n");
  });
});

describe("an answer", () => {
  test("goes out once and whole, as T3 takes it, and the item then shows it", async () => {
    const at = await asked(SEVERAL);
    const answer = at.command([["Kitchen", "Hall"], ["By price"], ["Lamps"]], "first");
    expect(await at.say(answer)).toBe("succeeded");
    expect(at.t3.got).toEqual([
      { rooms: ["Kitchen", "hallway"], sort: "By price", title: "Lamps" },
    ]);
    const shown = at.item();
    expect(shown).toMatchObject({ state: "read" });
    expect(shown.job).toBeUndefined();
    expect(shown.summary).toStartWith(
      "Your answer:\n• Which rooms get a filter?\n  Kitchen, Hall\n" +
        "• How is the list sorted?\n  By price\n• What is the page called?\n  Lamps\n\n",
    );
    expect(shown.summary).toContain("• Study");
    expect(at.cards()).toEqual([]);

    // The app lost the reply, and asks or sends again.
    expect(await at.say(answer, true)).toBe("succeeded");
    expect(await at.say(answer)).toBe("succeeded");
    expect(at.t3.got).toHaveLength(1);
    expect(at.answers()).toMatchObject([{ key: shown.dedupeKey, isConfirmed: true }]);
  });

  test("can be in their own words, and the item and its card say it in their language", async () => {
    const at = await askedBy("marta", [FINISH]);
    expect(at.card().card.language).toBe("es-ES");
    at.t3.isUp = false;
    expect(await at.say(at.command([["Cobre"]], "down"))).toStartWith(
      "Tu respuesta no se ha enviado",
    );
    at.t3.isUp = true;
    expect(await at.say(at.command([["Cobre, si lo hay"]], "own"))).toBe("succeeded");
    expect(at.t3.got).toEqual([{ finish: "Cobre, si lo hay" }]);
    expect(at.item().summary).toStartWith("Tu respuesta: Cobre, si lo hay\n\n");
  });

  test.each([
    ["one is missing", [["Kitchen", "Hall"], ["By price"]]],
    ["too few are chosen", [["Kitchen"], ["By price"], ["Lamps"]]],
    ["one takes only its choices", [["Kitchen", "Hall"], ["By mood"], ["Lamps"]]],
    ["one takes a single choice", [["Kitchen", "Hall"], ["By price", "By name"], ["Lamps"]]],
  ])("does not go out if %s", async (_, answers) => {
    const at = await asked(SEVERAL);
    expect(await at.say(at.command(answers, "half"))).toBe("Answer each question before sending.");
    expect([at.t3.got, at.answers(), at.cards().length]).toEqual([[], [], 1]);
  });

  test("has each choice once, and no blank words", async () => {
    const at = await asked(SEVERAL);
    const twice = at.command([["Hall", "Hall", " "], ["By name"], ["Lamps"]], "twice");
    expect(await at.say(twice)).toBe("Answer each question before sending.");
    const whole = at.command([["Hall", "Study", "Hall", " "], ["By name", " "], [" Lamps "]], "ok");
    expect(await at.say(whole)).toBe("succeeded");
    expect(at.t3.got).toEqual([{ rooms: ["hallway", "Study"], sort: "By name", title: "Lamps" }]);
  });

  test("goes to the question that was asked, beside another of the same job", async () => {
    const at = await asked(SEVERAL, FINISH);
    const key = at.items().find(({ summary }) => summary.includes("finish"))!.dedupeKey;
    expect(await at.say(at.command([["Steel"]], "steel", key))).toBe("succeeded");
    expect(at.t3.got).toEqual([{ finish: "steel-01" }]);
    expect(at.cards().map(({ prompt }) => prompt)).toEqual(["Which rooms get a filter?"]);
  });

  test("of two devices at once counts as the first one that goes out", async () => {
    const at = await asked(FINISH);
    const [phone, desk] = [at.command([["Brass"]], "phone"), at.command([["Steel"]], "desk")];
    expect(await Promise.all([at.say(phone), at.say(desk)])).toEqual(["succeeded", CLOSED]);
    expect(at.t3.got).toEqual([{ finish: "Brass" }]);
    expect(at.item().summary).toStartWith("Your answer: Brass\n");
    expect(await at.say(desk, true)).toBe(CLOSED);
  });

  test("that is still on its way is waited for, and not sent twice", async () => {
    const at = await asked(FINISH);
    const arrives = Promise.withResolvers<void>();
    at.t3.during = () => arrives.promise;
    const answer = at.command([["Brass"]], "slow");
    const [sent, again, lookup] = [at.say(answer), at.say(answer), at.say(answer, true)];
    arrives.resolve();
    expect(await Promise.all([sent, again, lookup])).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
    expect(at.t3.got).toHaveLength(1);
  });

  test("does not go out once the device may not answer any more", async () => {
    const at = await asked(FINISH);
    const command = at.command([["Brass"]], "revoked");
    expect(await at.say(command, false, () => false)).toContain("was not sent");
    expect([at.t3.got, at.cards().length]).toEqual([[], 1]);
  });
});

describe("a question that waits for weeks", () => {
  const DAY = 24 * 60 * 60 * 1000;
  /** The rounds of the daemon, once a day. */
  const live = ({ phoneErrands }: Ledger, days: number) => {
    for (let day = 1; day <= days; day += 1) {
      const now = new Date(Date.now() + day * DAY).toISOString();
      if (phoneErrands.scheduledWorkDue(now).purge) phoneErrands.purgeExpiredInboxItems(now);
    }
  };

  test.each(["unread", "read"])("is still there and takes its answer, %s", async (state) => {
    const at = await asked(FINISH);
    const { itemId, createdAt } = at.item();
    if (state === "read") at.ledger.phoneErrands.markInboxItemReviewed(itemId, "read");
    live(at.ledger, 60);
    at.restart();
    expect(at.item()).toMatchObject({ itemId, state, createdAt });
    expect(Date.parse(at.item().expiresAt)).toBeGreaterThan(Date.now() + 60 * DAY);
    expect(await at.say(at.command([["Steel"]], "late"))).toBe("succeeded");
    expect(at.t3.got).toEqual([{ finish: "steel-01" }]);
  });

  test("goes once T3 no longer waits, and a late answer reads that", async () => {
    const at = await asked(FINISH);
    const late = at.command([["Brass"]], "late");
    live(at.ledger, 30);
    at.t3.waiting = [];
    await at.look();
    expect(at.item().summary).toStartWith("This no longer waits for an answer.");
    expect(await at.say(late)).toBe(CLOSED);
    live(at.ledger, 2);
    expect(at.items()).toEqual([]);
  });
});

describe("a question that is over", () => {
  test("was answered in T3 or replaced there, and a late answer goes nowhere", async () => {
    const at = await asked(FINISH);
    const late = at.command([["Brass"]], "late");
    at.t3.waiting = [SEVERAL];
    // The sweep has not seen that yet.
    expect(await at.say(late)).toBe(CLOSED);
    expect([at.t3.got, at.answers()]).toEqual([[], []]);
    const [first, next] = at.items().toSorted((a, b) => a.summary.localeCompare(b.summary));
    expect(first).toMatchObject({
      state: "read",
      summary: expect.stringMatching(/^This no longer waits for an answer\. .*\n\nWhich finish/su),
    });
    expect(next).toMatchObject({ state: "unread", job: { status: "needs_decision" } });
    expect(at.cards().map(({ prompt }) => prompt)).toEqual(["Which rooms get a filter?"]);
  });

  test("went with its job when that was stopped", async () => {
    const at = await asked(FINISH);
    const late = at.command([["Brass"]], "late");
    at.ledger.database.run("UPDATE coding_job_starts SET stopping = 1");
    expect(at.cards()).toEqual([]);
    expect(await at.say(late)).toContain("was not sent");
    at.t3.waiting = [];
    await at.tools.invoke("coding_cancel", { jobId: at.jobId }, { toolCallId: "stop" });
    expect(at.t3.got).toEqual([]);
    expect(await at.say(late, true)).toBe(CLOSED);
  });

  test("can only be answered in T3 once the job cannot be reached from here", async () => {
    const at = await asked(FINISH);
    const late = at.command([["Brass"]], "late");
    at.ledger.database.run("UPDATE coding_worker_jobs SET project_id = 'another'");
    await at.look();
    expect(at.item().summary).toStartWith("I can no longer reach this job from here.");
    expect(at.cards()).toEqual([]);
    expect(await at.say(late)).toBe(CLOSED);
  });

  test("was answered by her, and the item says what she said", async () => {
    const at = await asked(FINISH);
    expect(
      await at.tools.invoke(
        "coding_steer",
        { jobId: at.jobId, requestId: "finish", answers: { finish: "Steel" } },
        { toolCallId: "steer" },
      ),
    ).toEqual({ kind: "result", status: "answered" });
    expect(at.item().summary).toStartWith("I answered this for you: Steel\n");
    expect(at.answers()).toEqual([]);
  });
});

describe("if T3 does not say what became of it", () => {
  test("the owner reads that, and the question is over once T3 no longer lists it", async () => {
    const at = await asked(FINISH);
    at.t3.reply = "lost";
    const answer = at.command([["Brass"]], "lost");
    expect(await at.say(answer)).toBe("indeterminate");
    expect(at.item().summary).toStartWith(
      "Your answer: Brass\nT3 Code did not confirm that it arrived,",
    );
    expect(await at.say(answer, true)).toBe("indeterminate");
    expect([at.t3.got.length, at.cards()]).toEqual([1, []]);
  });

  test("they can answer again while it still waits, and one answer counts", async () => {
    const at = await asked(FINISH);
    at.t3.reply = "lost on the way";
    const first = at.command([["Brass"]], "first");
    expect(await at.say(first)).toEqual(UNCONFIRMED);
    expect(await at.say(first, true)).toEqual(UNCONFIRMED);
    expect(at.cards()).toHaveLength(1);
    at.t3.reply = "taken";
    expect(await at.say(at.command([["Steel"]], "second"))).toBe("succeeded");
    expect(at.t3.got).toEqual([{ finish: "steel-01" }]);
    expect(at.item().summary).toStartWith("Your answer: Steel\n");
    expect(at.answers()).toMatchObject([{ answers: ["Steel"], isConfirmed: true }]);
    expect(await at.say(first, true)).toBe(OUTDONE);
  });

  test("all of them are named if it is over and nothing says which one counted", async () => {
    const { t3, look, item, answers, say, first } = await unconfirmed();
    t3.waiting = [];
    await look();
    expect(item().summary).toStartWith(
      "Your answer: Steel\nYour answer: Brass\nT3 Code did not confirm that it arrived,",
    );
    expect(answers()).toHaveLength(1);
    expect(await say(first, true)).toBe("indeterminate");
  });

  test("none of them counts any more once she has answered", async () => {
    const { t3, tools, jobId, item, answers, say, first } = await unconfirmed();
    t3.reply = "taken";
    await tools.invoke(
      "coding_steer",
      { jobId, requestId: "finish", answers: { finish: "Copper" } },
      { toolCallId: "steer" },
    );
    expect(item().summary).toStartWith("I answered this for you: Copper\n");
    expect(answers()).toEqual([]);
    expect(await say(first, true)).toBe(OUTDONE);
  });

  test("none of them counts any more once the job is stopped", async () => {
    const { t3, tools, jobId, item, answers, say, first } = await unconfirmed();
    t3.isRunning = false;
    await tools.invoke("coding_cancel", { jobId }, { toolCallId: "stop" });
    expect(item().summary).toStartWith(
      "Your answer: Steel\nYour answer: Brass\n" +
        "The job was stopped before T3 Code confirmed that it arrived.\n",
    );
    expect(answers()).toEqual([]);
    expect(await say(first, true)).toBe(OUTDONE);
  });

  test("it stays open if T3 refuses the answer", async () => {
    const at = await asked(FINISH);
    at.t3.reply = "refused";
    const answer = at.command([["Brass"]], "refused");
    expect(await at.say(answer)).toStartWith("T3 Code did not take your answer.");
    expect(await at.say(answer, true)).toStartWith("T3 Code did not take your answer.");
    expect([at.cards().length, at.answers()]).toEqual([1, []]);
  });

  test("nothing goes out while the job is out of reach, and it can be sent later", async () => {
    const at = await asked(FINISH);
    at.t3.isUp = false;
    const answer = at.command([["Brass"]], "away");
    expect(await at.say(answer)).toContain("was not sent because the job cannot be reached");
    expect([at.cards().length, at.answers(), at.item().state]).toEqual([1, [], "unread"]);
    at.t3.isUp = true;
    expect(await at.say(answer)).toBe("succeeded");
    expect(at.t3.got).toEqual([{ finish: "Brass" }]);
  });

  test("an answer that found T3 down has not been given, and can be sent again", async () => {
    const at = await asked(FINISH);
    at.t3.reply = "unreachable";
    const answer = at.command([["Brass"]], "down");
    const unsent = expect.stringContaining("was not sent because the job cannot be reached");
    expect(await at.say(answer)).toEqual(unsent);
    expect(await at.say(answer, true)).toEqual(unsent);
    expect([at.cards().length, at.answers(), at.t3.got]).toEqual([1, [], []]);
    at.t3.reply = "taken";
    expect(await at.say(answer)).toBe("succeeded");
    expect(at.t3.got).toEqual([{ finish: "Brass" }]);
  });

  test("the item claims nothing of an answer that found T3 down", async () => {
    const at = await asked(FINISH);
    at.t3.reply = "unreachable";
    await at.say(at.command([["Brass"]], "down"));
    at.t3.waiting = [];
    await at.look();
    expect(at.item().summary).toStartWith("This no longer waits for an answer.");
    expect(at.item().summary).not.toContain("Your answer");
  });

  test.each(["lost", "lost on the way"] as const)(
    "a restart in between sends nothing again, and tells what T3 says then (%s)",
    async (reply) => {
      const at = await asked(FINISH);
      at.t3.reply = reply;
      const answer = at.command([["Brass"]], "crash");
      at.t3.during = () => at.lane[Symbol.dispose]();
      await at.say(answer);
      at.t3.during = undefined;
      at.restart();
      expect(at.answers()).toMatchObject([{ answers: ["Brass"], isConfirmed: false }]);
      expect(at.cards()).toHaveLength(1);
      const before = at.t3.got.length;
      expect(await at.say(answer, true)).toEqual(reply === "lost" ? "indeterminate" : UNCONFIRMED);
      expect(at.t3.got).toHaveLength(before);
      expect(at.cards()).toHaveLength(reply === "lost" ? 0 : 1);
    },
  );
});
