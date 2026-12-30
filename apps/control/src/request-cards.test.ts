/**
 * What the owner asked for on a call, as the card of that call shows it: from the moment they ask,
 * with all that comes of it, also after the call. On the real daemon runtime with scripted models.
 */
import { describe, expect, onTestFinished, setSystemTime, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import {
  conversationPageSchema,
  conversationUpdatesSchema,
  type SessionCall,
  type SessionRequest,
} from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { askOwnerTool } from "./ask-owner.ts";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { command } from "./brain-driver-fixture.ts";
import { MAC, session, working } from "./chat-lane-fixture.ts";
import { changeReminderTool, deleteReminderTool } from "./reminder-changes.ts";
import { append, enrollPhone, exchange } from "./main-conversation-fixture.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { changeRequestTool, stopRequestTool } from "./request-tools.ts";
import { noteGone, noteMade, noteWork } from "./requests.ts";
import { on } from "./requests-fixture.ts";
import { type Call, openRequestsIn, type Step, waitsAgain, write } from "./typed-work-fixture.ts";
import { recordSources } from "./source-labels.ts";
import { saveReminderTool } from "./voice-reminders.ts";
import { closeCodingQuestions, saveCodingQuestion } from "./worker-jobs.ts";

useBrainDaemon();

/** A call that is up, and the rows that its card has on the owner's app. */
async function onCall(options: Parameters<typeof session>[0] = {}) {
  const all = await session(options);
  const owner = await all.owner();
  const { epoch } = owner.socket;
  await openCall(all.work.runtime, MAC, epoch);
  const cards = () =>
    owner.socket.messages
      .filter(({ type }) => type === "session.call")
      .map(({ call }) => call as SessionCall);
  const rows = () => cards().at(-1)?.requests ?? [];
  return {
    ...all,
    owner,
    cards,
    async hangUp() {
      await openAiCall(all.work.runtime, "DELETE", { sessionId: MAC, connectionEpoch: epoch });
      await until(() => cards().at(-1)?.endedAt);
    },
    rows,
    /** The states that a request was shown in, each once in a row. */
    statesOf: (words: string) =>
      cards()
        .flatMap(({ requests = [] }) => requests.filter((row) => row.words === words))
        .map(({ state }) => state)
        .filter((state, index, states) => state !== states[index - 1]),
    async shows(state: SessionRequest["state"], words?: string) {
      const shown = () => rows().find((row) => !words || row.words === words);
      await until(() => shown()?.state === state);
      return shown()!;
    },
    ask: (instruction: string, steps: Step[]) => {
      all.work.follow(steps);
      return all.work.runtime.handleOpenAiFunctionCall({
        voiceSessionId: MAC,
        providerSessionId: `rtc_${MAC}`,
        providerCallId: crypto.randomUUID(),
        name: "delegate_to_operator",
        instruction,
      });
    },
    /** Types something that the chat does with these steps. */
    async type(words: string, steps: Step[]) {
      all.work.followInChat(steps);
      await owner.say(crypto.randomUUID(), words, [], []);
    },
    /** The text of the messages of the chat that a result names. */
    textsOf: ({ eventIds = [] }: SessionRequest["results"][number]) => {
      const { events } = all.ledger.replay(MAC, 0);
      return eventIds.map((id) => {
        const { payload } = events.find(({ eventId }) => eventId === id)! as { payload: object };
        return "text" in payload ? payload.text : "summary" in payload && payload.summary;
      });
    },
  };
}

/** A helper that files what it found, and whose request goes on without it after a second. */
const files = (what: string): Step => [
  "spawn_agent",
  { task_name: what, message: `Filed ${what}`, plugins: ["messenger"], timeout_ms: 1_000 },
];

const onDay = (day: string) => `2099-01-${day}T18:00:00+01:00`;
const saves = (title: string): Call => [
  saveReminderTool.name,
  {
    title,
    dueAt: onDay("03"),
    timezone: "Europe/Madrid",
    asksFor: "new",
    settledBy: "18:00",
  },
];
/** Moves the only reminder there is by a day. */
const movesReminder =
  ({ ledger }: Pick<Awaited<ReturnType<typeof onCall>>, "ledger">): Step =>
  () => {
    const { id: reminderId, revision } = ledger.reminders.scheduled()[0]!;
    return [changeReminderTool.name, { reminderId, revision, dueAt: onDay("04") }];
  };

const asks = (question: string): Call => [askOwnerTool.name, { question }];

/** Names the open request that is about these words. */
const about =
  (name: string, words: string): Step =>
  (prompt) => [
    name,
    {
      request_id: openRequestsIn(prompt.replaceAll('\\\\"', '"').replaceAll('\\"', '"')).find(
        ({ request }) => request === words,
      )!.request_id,
    },
  ];

/** A call that is over, with one request on it for which nothing goes on any more. */
async function finished() {
  const all = await onCall();
  await all.ask("Note ferns", [{ says: "Noted." }]);
  await all.shows("done");
  await all.hangUp();
  const { id } = all.rows()[0]!;
  const [task] = all.ledger.requests.tasks(id);
  return { ...all, task: task!, row: () => all.rows()[0]! };
}

/** A helper of these sends one message, once the owner has approved it. */
const sends = async (tools: OperatorToolBinding, text: string) => {
  const code = `return await tools.messenger.send_message(${JSON.stringify({ text, proof: "v1" })});`;
  await tools.invoke("codemode", { code }, { toolCallId: text }).catch(() => {});
};
/** Asks for a message, whose card is still up when the answer comes. */
const asksForNora = (all: Awaited<ReturnType<typeof onCall>>) =>
  all.ask("Tell Nora about eight", [write("See you at eight"), { says: "It waits." }]);
const onRecord = (text: string) => ({ by: "helper", isRecord: true, text });

describe("the card of a call", () => {
  test("has a request from the moment it is asked, and what she answered", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns", [working("ferns"), { says: "The ferns are noted." }]);

    expect(await all.shows("working")).toMatchObject({ words: "Note ferns", results: [] });
    release();
    const { results, isTold } = await all.shows("done");
    const answer = results.find(({ by }) => by === "answer")!;
    expect(all.textsOf(answer)).toContain("The ferns are noted.");
    // Nobody knows yet what of it she will tell.
    expect(isTold).toBeUndefined();
    expect(all.statesOf("Note ferns")).toEqual(["asked", "working", "done"]);

    await all.hangUp();
    expect(all.rows()).toMatchObject([{ words: "Note ferns", state: "done", isTold: false }]);
  });

  test("says that a request waits while a card of it is up", async () => {
    const all = await onCall();
    await all.ask("Tell Nora about eight", [write("See you at eight"), waitsAgain]);
    const card = await all.owner.card();
    // The card itself says what they are asked.
    expect(await all.shows("waiting")).not.toHaveProperty("asks");
    all.owner.approve(card);
    await all.shows("done");
    expect(all.statesOf("Tell Nora about eight").slice(-3)).toEqual(["waiting", "working", "done"]);
  });

  describe("says what came of a card, below an answer from before it", () => {
    const SENT = "The message to Nora was accepted for sending.";
    const DECLINED = "The message to Nora was not sent, because you declined it.";

    test.each([
      ["sent", SENT],
      ["declined", DECLINED],
      ["sent a day later", SENT],
    ])("that was %s", async (how, text) => {
      const all = await onCall();
      await asksForNora(all);
      const card = await all.owner.card();
      await until(() => all.rows()[0]?.results.length === 1);
      expect(await all.shows("waiting")).toMatchObject({ results: [{ by: "answer" }] });
      if (how.endsWith("later")) {
        onTestFinished(() => void setSystemTime());
        setSystemTime(new Date(Date.now() + 25 * 60 * 60_000));
        const { subagents } = all.ledger;
        await until(() => subagents.listForSession("mac")[0]!.status === "completed");
        expect(all.rows()).toMatchObject([{ state: "waiting", results: [{ by: "answer" }] }]);
      }
      all.owner.approve(card, how === "declined" ? "deny" : "approve");
      const { results } = await all.shows("done");
      expect(results).toMatchObject([{ by: "answer" }, onRecord(text)]);
      // Her answer does not have it, so the row stands open once the call was read.
      await all.hangUp();
      expect(all.rows()).toMatchObject([{ isTold: false, results: { length: 2 } }]);
    });

    test("and above one that was written after that", async () => {
      const all = await onCall();
      onTestFinished(() => void setSystemTime());
      await all.ask("Tell Nora about eight", [
        write("See you at eight"),
        waitsAgain,
        (request) => {
          // Whatever she writes is later than the tap, on a machine of any speed.
          setSystemTime(new Date(Date.now() + 1000));
          return waitsAgain(request);
        },
        { says: "You declined it, so I left it." },
      ]);
      all.owner.approve(await all.owner.card(), "deny");
      const { results } = await all.shows("done");
      expect(results).toMatchObject([onRecord(DECLINED), { by: "answer" }]);
    });

    test("in the language of the session", async () => {
      const all = await onCall();
      all.ledger.database.run(`
        UPDATE session_persona_snapshots
        SET snapshot_json = json_set(snapshot_json, '$.language', 'es-ES')
      `);
      await asksForNora(all);
      all.owner.approve(await all.owner.card(), "deny");
      const { results } = await all.shows("done");
      const text = "El mensaje para Nora no se ha enviado, porque lo rechazaste.";
      expect(results).toContainEqual(expect.objectContaining(onRecord(text)));
    });

    test("of each in turn, while the next one waits", async () => {
      const all = await onCall();
      all.work.helpWith(async (tools) => {
        await sends(tools, "See you at eight");
        await sends(tools, "See you at nine");
        return "Reported.";
      });
      await asksForNora(all);
      const first = await all.owner.card();
      await until(() => all.rows()[0]?.results.length === 1);
      all.owner.approve(first, "deny");
      const second = await all.owner.card(first);
      await until(() => all.rows()[0]!.results.length === 2);
      expect(all.rows()).toMatchObject([
        { state: "waiting", results: [{ by: "answer" }, onRecord(DECLINED)] },
      ]);
      all.owner.approve(second);
      const { results } = await all.shows("done");
      expect(results).toMatchObject([{ by: "answer" }, onRecord(`${DECLINED}\n\n${SENT}`)]);
    });

    test("but not while the message is on its way", async () => {
      const all = await onCall();
      const release = all.work.holdAnswers();
      await asksForNora(all);
      const card = await all.owner.card();
      await until(() => all.rows()[0]?.results.length === 1);
      all.owner.approve(card);
      await until(() => all.work.notes.length === 1);
      await all.type("How is it going?", [{ says: "It is on its way." }]);
      expect(await all.shows("working")).toMatchObject({ results: [{ by: "answer" }] });
      release();
      const { results } = await all.shows("done");
      expect(results).toMatchObject([{ by: "answer" }, onRecord(SENT)]);
    });

    test("but not of one that was taken away as they changed the message", async () => {
      const all = await onCall();
      const texts = ["See you at eight", "See you at nine"];
      all.work.helpWith(async (tools) => {
        await sends(tools, texts.shift()!);
        return "Reported.";
      });
      await asksForNora(all);
      const first = await all.owner.card();
      await until(() => all.rows()[0]?.results.length === 1);
      await all.ask("Make it nine", [
        about(changeRequestTool.name, "Tell Nora about eight"),
        { says: "It says nine now." },
      ]);
      all.owner.approve(await all.owner.card(first));
      const { results } = await all.shows("done", "Tell Nora about eight");
      expect(all.work.notes).toEqual(["send_message See you at nine"]);
      expect(results).toMatchObject([{ by: "answer" }, onRecord(SENT)]);
      // Also not while the other one was still to come, or waited. Only between the two turns of the
      // helper the request stands stopped, and what was up is not sent.
      const shown = all
        .cards()
        .flatMap(({ requests = [] }) => requests)
        .filter(({ words, state }) => words === "Tell Nora about eight" && state !== "stopped")
        .flatMap((row) => row.results.flatMap(({ isRecord, text }) => (isRecord ? text : [])));
      expect(new Set(shown)).toEqual(new Set([SENT]));
    });
  });

  test("has what a request asks them, until it has the answer", async () => {
    const all = await onCall();
    await all.ask("Order the paint", [asks("Which colour is it to be?")]);
    const { asks: question, results } = await all.shows("waiting");
    expect(question).toBe("Which colour is it to be?");
    expect(results).toEqual([]);
    await all.hangUp();

    // It can need to know more once it has that.
    const answer = async (words: string, steps: Step[]) => {
      const { events } = all.ledger.replay(MAC, 0);
      const { payload, taskId } = events.findLast(({ type }) => type === "TaskQuestion")!;
      const { questionId } = payload as { questionId: string };
      all.work.follow(steps);
      all.owner.socket.send({
        ...command(MAC, all.owner.socket.epoch, `answer-${questionId}`),
        type: "QuestionRespond",
        taskId,
        payload: { questionId, answers: [[words]] },
      });
    };
    await answer("Green", [asks("How many tins?")]);
    await until(() => all.rows()[0]!.asks === "How many tins?");
    await answer("Two", [{ says: "Two tins of green are on their way." }]);
    const done = await all.shows("done");
    expect(done).not.toHaveProperty("asks");
    expect(all.rows()).toHaveLength(1);
    expect(all.textsOf(done.results[0]!)).toContain("Two tins of green are on their way.");
  });

  test("has one row for a request that two workers are at", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns and moss", [files("ferns"), files("moss"), { says: "Both are." }]);
    await until(() => all.helpers().length === 2);
    await until(() => all.rows()[0]?.results.length === 1);
    // Her answer has come, and the workers go on.
    expect(all.rows()).toMatchObject([{ words: "Note ferns and moss", state: "working" }]);
    release();
    const { results } = await all.shows("done");
    expect(all.rows()).toHaveLength(1);
    expect(results.map(({ by }) => by).toSorted()).toEqual(["answer", "helper", "helper"]);
  });

  test("keeps a request that was called off, beside the one that goes on", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns", [working("ferns")]);
    await until(() => all.helpers().length === 1);
    await all.type("Forget the ferns", [
      about(stopRequestTool.name, "Note ferns"),
      { says: "Dropped." },
    ]);
    await all.shows("stopped", "Note ferns");

    await all.ask("Note moss", [working("moss")]);
    await all.shows("working", "Note moss");
    release();
    await all.shows("done", "Note moss");
    expect(all.rows().map(({ words, state }) => [words, state])).toEqual([
      ["Note ferns", "stopped"],
      ["Note moss", "done"],
    ]);
  });

  test("has what a helper brings once the call is over", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns", [files("ferns"), { says: "It goes on." }]);
    await until(() => all.rows()[0]?.results.length === 1);
    await all.hangUp();
    expect(all.rows()).toMatchObject([{ state: "working", results: [{ by: "answer" }] }]);

    release();
    const { results } = await all.shows("done");
    expect(results).toMatchObject([
      { by: "answer" },
      { by: "helper", text: "Noting it", uncertain: "Whether it is kept" },
    ]);
    expect(all.cards().at(-1)!.endedAt).not.toBeNull();
  });

  test("shows a reminder as it is now, also when it is moved in the chat", async () => {
    const all = await onCall();
    await all.ask("Remind me of the tulips", [saves("Water the tulips"), { says: "I will." }]);
    await all.shows("done");
    await all.hangUp();
    const made = () => all.rows()[0]!.made;
    expect(made()).toEqual([
      {
        kind: "reminder",
        stands: true,
        text: "Water the tulips",
        dueAt: new Date(onDay("03")).toISOString(),
      },
    ]);

    await all.type("A day later", [movesReminder(all), { says: "Moved." }]);
    const moved = new Date(onDay("04")).toISOString();
    await until(() => (made()[0] as { dueAt?: string }).dueAt === moved);

    const { id: reminderId, revision } = all.ledger.reminders.scheduled()[0]!;
    await all.type("Never mind it", [
      [deleteReminderTool.name, { reminderId, revision }],
      { says: "Gone." },
    ]);
    await until(() => !made()[0]!.stands);
    expect(all.rows()).toMatchObject([{ words: "Remind me of the tulips", state: "done" }]);
  });

  test("takes what was typed about a request as no row of its own", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns", [working("ferns"), { says: "The moss is noted." }]);
    await until(() => all.helpers().length === 1);
    await all.type("Make it moss", [
      about(changeRequestTool.name, "Note ferns"),
      { says: "Passed on." },
    ]);
    release();
    await all.shows("done");
    expect(all.rows().map(({ words }) => words)).toEqual(["Note ferns"]);
  });

  test("no longer says that a draft or a rule stands once it does not", async () => {
    const { ledger, task, row } = await finished();
    const { database, standingInstructions } = ledger;
    const draft = { kind: "draft", plugin: "mail", id: "1" } as const;
    noteMade(database, task, draft);
    await until(() => row().made[0]?.stands);
    noteGone(database, draft);
    await until(() => !row().made[0]!.stands);

    const { instructions } = standingInstructions.change(
      { action: "add", text: "Use metric." },
      "owner",
    );
    const { id, revision } = instructions[0]!;
    noteMade(database, task, { kind: "rule", id });
    const rule = () => row().made.find((one) => one.kind === "rule");
    await until(() => rule()?.text === "Use metric.");
    const changed = standingInstructions.change(
      { action: "update", id, revision, text: "Use Celsius." },
      "owner",
    );
    await until(() => rule()!.text === "Use Celsius.");
    standingInstructions.change(
      { action: "delete", id, revision: changed.instructions[0]!.revision },
      "owner",
    );
    await until(() => !rule()!.stands);
  });

  test("waits for them again when something that was over asks them", async () => {
    const all = await finished();
    const { ledger, task } = all;
    const { code } = on(ledger, MAC);
    const { id } = code("codes", task);
    // The card has followed the new job by the time that it asks.
    await Promise.resolve();
    const job = ledger.database.query("SELECT * FROM coding_worker_jobs").get();
    saveCodingQuestion(ledger, job as Parameters<typeof saveCodingQuestion>[1], {
      requestId: "color",
      prompt: "Which color?",
    });
    expect(await all.shows("waiting")).toMatchObject({ asks: "Which color?" });
    closeCodingQuestions(ledger, id, "stopped");
    await all.shows("done");
  });

  test("follows a goal and a phone call to their end", async () => {
    const all = await finished();
    const { ledger, task } = all;
    const { objectives, phoneErrands } = ledger;
    const next = { kind: "waiting", for: "owner", text: "Which size?" } as const;
    const turn = { sessionId: MAC, id: exchange(ledger, MAC, "Find me a bike", "I will look.") };
    const made = objectives.create(
      { title: "Bike", goal: "Find a bike", seenOpen: [], next },
      { by: "user", turn, sources: [] },
    );
    if (!made.ok) throw new Error(made.reason);
    const goal = made.objective.id;
    noteWork(ledger.database, { kind: "objective", id: goal }, task);
    const revision = () => ({ expectedRevision: objectives.read(goal)!.revision });
    expect(await all.shows("waiting")).toMatchObject({ asks: "Which size?" });
    const result = { text: "Bought" };
    objectives.end(goal, { ...revision(), state: "done", result }, { by: "user" });
    await all.shows("done");

    const errand = on(ledger, MAC).phone("calls", "confirmed", task);
    phoneErrands.updateErrand(errand.id, { state: "partial" });
    await all.shows("waiting");
    phoneErrands.updateErrand(errand.id, { state: "confirmed" });
    await all.shows("done");
  });

  test("says that a request was called off in another session", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns", [working("ferns"), { says: "It goes on." }]);
    await all.shows("working");
    await until(() => all.helpers().length === 1);
    const kitchen = await all.work.owner("kitchen");
    all.work.followInChat([about(stopRequestTool.name, "Note ferns"), { says: "Dropped." }]);
    await kitchen.say(crypto.randomUUID(), "Forget the ferns", [], []);
    await all.shows("stopped");
    release();
  });

  test("keeps back what another device wrote for a request once it opened a secret", async () => {
    const all = await finished();
    const { ledger, task, row, owner, work } = all;
    const { instructions } = ledger.standingInstructions.change(
      { action: "add", text: "The door has a code." },
      "owner",
    );
    const rule = { kind: "rule", id: instructions[0]!.id } as const;
    noteMade(ledger.database, task, rule);
    await until(() => row().made.length);

    enrollPhone(ledger, "phone");
    await work.owner("hand", "phone");
    ledger.conversation.withhold("hand");
    const { ask, finish } = on(ledger, "hand");
    const later = ask({ heard: ["Put the door code in"], sessionId: "hand" });
    // Before the daemon could take it for one that it has to do.
    finish(later, "It is in there.");
    recordSources(ledger.database, "hand", later.id, "kept-out");
    noteMade(ledger.database, later, rule);
    ledger.standingInstructions.change(
      { action: "update", ...instructions[0]!, text: "The door code is 1234." },
      "owner",
    );
    await until(() => !all.rows().length);
    // Nor does it come with a new connection.
    owner.socket.close();
    const { socket } = await work.owner(MAC);
    const again = () => socket.messages.find(({ type }) => type === "session.call");
    await until(again);
    expect(again()!.call).not.toHaveProperty("requests");
    expect(JSON.stringify([...owner.socket.messages, ...socket.messages])).not.toContain("1234");
  });

  test("follows what goes on for a request in another session", async () => {
    const all = await finished();
    const kitchen = await all.work.owner("kitchen");
    const letGo = all.work.keepBusy();
    all.work.followInChat([{ says: "I am." }]);
    const id = crypto.randomUUID();
    const said = kitchen.say(id, "Go on with it", [], []);
    const work = { kind: "task", id: `task-${id}`, sessionId: "kitchen" } as const;
    await until(() => all.work.state(id) === "active");
    noteWork(all.ledger.database, work, all.task);
    await all.shows("working");
    letGo();
    await said;
    await all.shows("done");
  });
});

/** Reads the conversation, and returns what the device then gets when it comes back. */
async function leave({ work }: Pick<Awaited<ReturnType<typeof onCall>>, "work">) {
  const read = async (path: string) => {
    const url = `http://127.0.0.1:${work.runtime.port}/v1/conversation${path}`;
    return (await fetch(url)).json();
  };
  const { through } = conversationPageSchema.parse(await read(""));
  return async () =>
    conversationUpdatesSchema.parse(await read(`/updates?after=${encodeURIComponent(through)}`));
}

describe("a device that was away", () => {
  test("gets the card of a call whose work ended meanwhile", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.ask("Note ferns", [files("ferns"), { says: "It goes on." }]);
    await until(() => all.rows()[0]?.results.length === 1);
    await all.hangUp();
    await all.shows("working");
    const comeBack = await leave(all);
    release();
    await all.shows("done");
    expect(await comeBack()).toMatchObject({
      state: "current",
      calls: [{ call: { requests: [{ state: "done" }] } }],
    });
  });

  test("reads again if the card of finished work is another one, also over a restart", async () => {
    const all = await onCall();
    await all.ask("Remind me of the tulips", [saves("Water the tulips"), { says: "I will." }]);
    await all.shows("done");
    await all.hangUp();
    const comeBack = await leave(all);
    expect(await comeBack()).toMatchObject({ state: "current", calls: [] });

    all.owner.socket.close();
    await all.work.restart();
    expect(await comeBack()).toMatchObject({ state: "current", calls: [] });
    // No app has asked the new daemon for the card.
    const kitchen = await all.work.owner("kitchen");
    all.work.followInChat([movesReminder(all), { says: "Moved." }]);
    await kitchen.say(crypto.randomUUID(), "A day later", [], []);
    expect(await comeBack()).toEqual({ state: "reload" });
  });

  test("reads again also for the card of a call from before calls had a record", async () => {
    const all = await finished();
    const { ledger, task } = all;
    append(ledger, MAC, {
      eventId: `voice:rtc_${MAC}:user:1`,
      source: "openai",
      type: "UserTurnFinal",
      payload: { turnId: "1", text: "Note ferns" },
    });
    ledger.database.exec("DELETE FROM call_records; DELETE FROM voice_call_usage");
    const comeBack = await leave(all);
    const count = all.cards().length;
    const draft = { kind: "draft", plugin: "mail", id: "1" } as const;
    noteMade(ledger.database, task, draft);
    await until(() => all.row().made.length);
    expect(await comeBack()).toEqual({ state: "reload" });

    // Nothing that a card shows is another one with this.
    const again = await leave(all);
    noteMade(ledger.database, task, draft);
    await Promise.resolve();
    expect(all.cards()).toHaveLength(count + 1);
    expect(await again()).toMatchObject({ state: "current", calls: [] });
  });
});
