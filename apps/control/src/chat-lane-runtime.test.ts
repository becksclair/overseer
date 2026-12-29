/**
 * With a chat of its own, a session has two threads: one for what the owner types, and one for what
 * calls ask for. On the real daemon runtime with scripted models.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import {
  connect,
  onCleanup,
  outcomes,
  reset as resetCommand,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { count, laneOf, MAC, note, session } from "./chat-lane-fixture.ts";
import { reset } from "./main-conversation-fixture.ts";
import { OperatorDrivers } from "./operator-drivers.ts";
import { calendarCoverage } from "./personal-read-fixture.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { everyCommit } from "./test-support.ts";
import { type Step, write } from "./typed-work-fixture.ts";
import { voiceNoteTag } from "./voice-note.ts";

useBrainDaemon();

const laneRequests = (ledger: Ledger) =>
  ledger.database
    .query<{ n: number }, []>("SELECT count(*) AS n FROM task_dispatches WHERE lane = 'chat'")
    .get()!.n;

describe("what one thread has", () => {
  test("is told to the other once, also after a restart", async () => {
    const { work, typed, onCall } = await session();
    await typed("The ferns need water", "Noted.");
    const called = await onCall("List what needs water", "Only the ferns do.");
    expect(count(called, "Owner: The ferns need water")).toBe(1);
    await work.restart();

    const answered = await typed("And the cat?", "She is fed.");
    expect(count(answered, "You: Only the ferns do.")).toBe(1);
    // It is there as the request that it was, and is not told as well.
    expect(count(answered, "The ferns need water")).toBe(1);
    expect(answered).not.toContain("List what needs water");
    const next = await onCall("Who was fed?", "The cat was.");
    expect(count(next, "Owner: And the cat?")).toBe(1);
    expect(count(next, "Owner: The ferns need water")).toBe(1);
    expect(next).not.toContain("You: Only the ferns do.");
  });

  test("goes along into the first thread of the chat, and is not told as news", async () => {
    const { work, chatLane, ledger, typed, onCall } = await session({ isOn: false });
    await typed("The ferns need water", "Noted.");
    await onCall("List what needs water", "Only the ferns do.");
    await work.restart(() => (chatLane.isOn = true));

    const first = await typed("And the cat?", "She is fed.");
    for (const words of ["The ferns need water", "List what needs water"])
      expect(count(first, words)).toBe(1);
    expect(first).not.toContain("BEGIN WHAT WAS SAID ELSEWHERE");
    expect(ledger.operatorGeneration(MAC, "chat")?.threadGeneration).toBe(2);
    // The work goes on in its own thread, and only hears what is new.
    const next = await onCall("Who was fed?", "The cat was.");
    expect(count(next, "Owner: And the cat?")).toBe(1);
    expect(count(next, "The ferns need water")).toBe(1);
  });

  test("is told with its end if it failed", async () => {
    const { work, ledger, typed, onCall } = await session();
    const { socket } = await work.owner(MAC);
    work.follow(["fails", "fails"]);
    socket.send({ ...task(MAC, socket.epoch, "lost", "Water the cactus"), source: "desktop" });
    await until(() => outcomes(ledger, MAC).at(-1)?.type === "TaskFailed");
    const told = "Owner: Water the cactus (This request failed.";
    expect(count(await onCall("List what needs water", "Only the ferns do."), told)).toBe(1);
    expect(count(await onCall("Is that all?", "It is."), told)).toBe(1);
    const own = await typed("And the cat?", "She is fed.");
    expect(own).not.toContain(told);
    expect(count(own, "ended without an answer")).toBe(1);
    expect(count(await typed("Good", "Yes."), "ended without an answer")).toBe(1);
  });

  test("is told to the other also in a session that no other one may know of", async () => {
    const { ledger, typed, onCall } = await session();
    await typed("The ferns need water", "Noted.");
    ledger.conversation.withhold(MAC);
    const called = await onCall("List what needs water", "Only the ferns do.");
    expect(count(called, "Owner: The ferns need water")).toBe(1);
    expect(count(await typed("And the cat?", "She is fed."), "You: Only the ferns do.")).toBe(1);
  });

  test.each([
    ["typed", "on a call", false],
    ["typed", "on a call", true],
    ["on a call", "typed", false],
    ["on a call", "typed", true],
  ] as const)(
    "is told to the other if nobody knows whether it was sent (%s, asked %s, kept private: %s)",
    async (from, _, isWithheld) => {
      const { work, owner: device, typed, onCall } = await session({ isWithheld });
      const [sent, asked] = from === "typed" ? [typed, onCall] : [onCall, typed];
      const [name, args] = write("See you at eight");
      await sent("Write to Nora", "It waits for you.", [[name, { ...args, wait: false }]]);
      const owner = await device();
      const answer = work.holdAnswers();
      owner.approve(await owner.card());
      await until(() => work.notes.length === 1);
      // A daemon that closes waits for the answer, which one that is killed never gets.
      const atKill = work.ledger.database.serialize();
      answer();
      await work.kill(atKill);
      const unknown = "No answer came back, so nobody knows whether it went through.";
      expect(count(await asked("Did it go out?", "Nobody knows."), unknown)).toBe(1);
      expect(work.notes).toHaveLength(1);
    },
  );

  test("is gone from both with a Reset", async () => {
    const { ledger, typed, onCall } = await session();
    await typed("The ferns need water", "Noted.");
    await onCall("List what needs water", "Only the ferns do.");
    reset(ledger, MAC);
    for (const text of [await typed("Hello", "Hello."), await onCall("Hello again", "Hello.")])
      expect(text).not.toContain("ferns");
  });
});

test.each(["chat", "work"] as const)(
  "a request that is answered in the thread for %s leaves that thread at rest",
  async (lane) => {
    const { typed, isAtRest } = await session({ isOn: lane === "chat" });
    let seen: boolean[] = [];
    const look = () => void (seen = [isAtRest(lane), lane === "chat" && isAtRest("work")]);
    await typed("The ferns need water", "Noted.", [look]);
    // To the other thread, it is something that is still under way.
    expect(seen).toEqual([true, false]);
  },
);

test("a chat is not at rest during a call, nor while a card waits for the owner", async () => {
  const { work, typed, begin, owner: device, isAtRest } = await session();
  await typed("The ferns need water", "Noted.");
  await until(() => isAtRest(), "nothing to be left");
  const { hangUp } = await begin();
  expect(isAtRest()).toBe(false);
  await hangUp();
  await until(() => isAtRest(), "the call to be over");

  const [name, args] = write("See you at eight");
  await typed("Write to Nora", "It waits for you.", [[name, { ...args, wait: false }]]);
  const owner = await device();
  const card = await owner.card();
  expect(isAtRest()).toBe(false);
  owner.approve(card);
  await until(() => work.notes.length === 1);
  await until(() => isAtRest(), "nothing to be left");
});

test("a Reset closes the thread of the chat, which is not at rest any more", async () => {
  const discard = spyOn(OperatorDrivers.prototype, "discard");
  onCleanup(() => discard.mockRestore());
  const { work, ledger, typed, owner } = await session();
  await typed("The ferns need water", "Noted.");
  const thread = `${MAC}/${ledger.operatorGeneration(MAC, "chat")!.threadGeneration}`;
  await until(() => work.runtime.isThreadAtRest(thread), "nothing to be left");

  const { socket } = await owner();
  const { threadGeneration } = ledger.operatorGeneration(MAC)!;
  socket.send(resetCommand(MAC, socket.epoch, "reset", threadGeneration));
  await until(() => ledger.operatorGeneration(MAC)!.threadGeneration > threadGeneration);
  await until(() => discard.mock.calls.length > 0, "the thread to be closed");
  expect(discard.mock.calls.map(([{ target }]) => target.threadId)).toContain(thread);
  expect(work.runtime.isThreadAtRest(thread)).toBe(false);
});

test("what is typed during a call goes to the thread of the chat", async () => {
  const { work, ledger, begin, typed } = await session();
  await typed("The ferns need water", "Noted.");
  const { socket, hangUp } = await begin();
  const ended = outcomes(ledger, MAC).length;
  socket.send({ ...task(MAC, socket.epoch, "during", "And the cat?"), source: "desktop" });
  await until(() => outcomes(ledger, MAC).length > ended);
  await hangUp();
  expect(laneOf(ledger, "during")).toBe("chat");
  const { text } = work.requests.at(-1)!;
  expect(count(text, "The ferns need water")).toBe(1);
  expect(text).not.toContain("BEGIN WHAT WAS SAID ELSEWHERE");
});

describe("helpers", () => {
  test("of both threads are known in each, and only their own one instructs them", async () => {
    const { isAtRest, work, ledger, helpers, holdWorkers, typed, onCall } = await session();
    const release = holdWorkers();
    await typed("Note the ferns", "On it.", [note("Ferns")]);
    await onCall("Note the cat", "Will do.", [note("Cat")]);
    expect(work.runtime.openWork(MAC)!.map(({ what, by }) => [what, by])).toEqual(
      expect.arrayContaining([
        ["Ferns", "helper"],
        ["Cat", "helper"],
      ]),
    );

    expect(isAtRest()).toBe(false);

    const cat = helpers().find(({ name }) => name === "Cat")!.id;
    const asked = await typed("How is it going?", "Well.", [
      ["list_agents"],
      ["send_input", { target: cat, message: "Hurry" }],
      ["wait_agent", { targets: [cat] }],
      ["close_agent", { target: cat }],
    ]);
    expect(asked).toContain("Your other thread of this session, which started it.");
    expect(count(asked, "belongs to your other thread of this session")).toBe(3);
    expect(helpers().map(({ status }) => status)).toEqual(["running", "running"]);

    release();
    await until(() => helpers().every(({ status }) => status === "completed"));
    await until(() => isAtRest(), "nothing to be left");
    // Each thread learns of both once. Only writing turns can repeat an open report.
    for (const ask of [typed, onCall])
      for (const words of ["Is it done?", "Really?"]) {
        const text = await ask(words, "Yes.");
        const messages = (JSON.parse(text) as unknown[]).map((message) => JSON.stringify(message));
        for (const name of ["Ferns", "Cat"]) {
          const status = `] ${name}. Finished`;
          const reports = messages.filter((message) => message.includes(status));
          expect(reports.length).toBeGreaterThan(0);
          for (const report of reports) expect(count(report, status)).toBe(1);
          for (const repeat of reports.slice(1)) expect(repeat).toContain("BEGIN ENDED WORK");
        }
      }
    expect(ledger.subagents.sessionsAtWork()).toEqual([]);
  });

  test("of the other thread are not said to wait for nothing while their card is up", async () => {
    const { work, owner: device, helpers, typed, onCall } = await session();
    const [name, args] = write("See you at eight");
    await onCall("Write to Nora", "It is on your screen.", [[name, { ...args, wait: false }]]);
    await (await device()).card();
    const looked = await typed("Is anything waiting for me?", "The message to Nora.", [
      ["list_agents"],
    ]);
    expect(looked).toContain("It is on your screen.");
    expect(count(looked, "This worker has an approval card waiting for the owner's answer")).toBe(
      1,
    );
    expect(looked).not.toContain("This worker has no card waiting");

    const owner = await device();
    owner.approve(await owner.card());
    await until(() => helpers().every(({ status }) => status === "completed"));
    expect(work.notes).toEqual(["send_message See you at eight"]);
    const after = await typed("Did it go out?", "Yes.");
    expect(count(after, 'through \\"messenger\\" and approved it there')).toBe(1);
  });

  test("of the other thread go on when a request is cancelled", async () => {
    const { work, ledger, helpers, holdWorkers, onCall } = await session();
    const release = holdWorkers();
    await onCall("Note the cat", "Will do.", [note("Cat")]);
    const owner = await work.owner(MAC);
    work.follow([
      ["spawn_agent", { task_name: "Ferns", message: "Note Ferns", plugins: ["messenger"] }],
    ]);
    owner.socket.send({
      ...task(MAC, owner.socket.epoch, "ferns", "Note the ferns"),
      source: "desktop",
    });
    await until(() => helpers().length === 2);
    expect(laneOf(ledger, "ferns")).toBe("chat");
    owner.cancel("ferns");
    await until(() => work.state("ferns") === "cancelled");
    expect(helpers().map(({ name, status }) => [name, status])).toEqual([
      ["Cat", "running"],
      ["Ferns", "cancelled"],
    ]);
    release();
    await until(() => helpers()[0]!.status === "completed");
  });
});

/** The same, and somebody can call on it. */
async function sessionWithCaller() {
  const all = await session();
  const { runtime, ledger } = all.work;
  return Object.assign(all, {
    /** They leave a message on this session, and hang up. */
    async leaveMessage() {
      const line = await connect(
        runtime.port!,
        MAC,
        {
          type: ledger.operatorGeneration(MAC) ? "resume" : "start",
          owner: "desktop",
          sessionChannel: "phone_call",
          callerNumber: "+34600111222",
          callDirection: "inbound",
        },
        `client-${MAC}`,
      );
      onCleanup(() => line.close());
      await openCall(runtime, MAC, line.epoch, { sessionChannel: "phone_call" });
      const ended = outcomes(ledger, MAC).length;
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: MAC,
        providerSessionId: `rtc_${MAC}`,
        providerCallId: "message",
        name: "delegate_to_operator",
        instruction: "Please ask for a call back about the lemon trees.",
      });
      await until(() => outcomes(ledger, MAC).length > ended);
      await openAiCall(runtime, "DELETE", { sessionId: MAC, connectionEpoch: line.epoch });
    },
  });
}

describe("somebody who calls", () => {
  test("does not get to work in a session that has a chat of the owner", async () => {
    const { ledger, requests, typed, onCall, leaveMessage } = await sessionWithCaller();
    await typed("The ferns need water", "Noted.");
    await leaveMessage();
    expect(requests).toHaveLength(1);
    expect(ledger.isCallersThread(MAC)).toBe(false);
    expect(count(await typed("Any calls?", "One."), "about the lemon trees")).toBe(1);
    // Nothing of this session is told elsewhere any more, but its two threads know of each other.
    const next = await onCall("List what needs water", "Only the ferns do.");
    expect(count(next, "Owner: The ferns need water")).toBe(1);
    expect(count(await typed("Good", "Yes."), "You: Only the ferns do.")).toBe(1);
    reset(ledger, MAC);
    for (const text of [await typed("Hello", "Hello."), await onCall("Hello again", "Hello.")])
      expect(text).not.toContain("ferns");
  });

  test("before the owner used the session leaves it with one thread, which knows of the call", async () => {
    const { ledger, typed, leaveMessage } = await sessionWithCaller();
    await leaveMessage();
    expect(ledger.isCallersThread(MAC)).toBe(true);
    expect(await typed("Who wants a call back?", "Somebody.")).toContain("about the lemon trees");
    expect(ledger.operatorGeneration(MAC, "chat")).toBeUndefined();
  });
});

test("a stop after any commit of the first typed request neither repeats nor loses anything", async () => {
  const { work, chatLane, ledger, typed, onCall } = await session({ isOn: false });
  await typed("The ferns need water", "Noted.");
  await onCall("List what needs water", "Only the ferns do.");
  await work.restart(() => (chatLane.isOn = true));
  const { copies, stop } = everyCommit(ledger.database);
  await typed("And the cat?", "She is fed.");
  stop();

  expect(copies.length).toBeGreaterThan(5);
  const seen = new Set<number>();
  for (const [index, copy] of copies.entries()) {
    await work.kill(copy);
    const isEnded = () =>
      work.ledger.database
        .query("SELECT 1 FROM task_dispatches WHERE state NOT IN ('completed', 'failed') LIMIT 1")
        .get() === null;
    const isAsked = laneRequests(work.ledger) > 0;
    await typed("Good night", "Good night.");
    await until(isEnded);
    const { text } = work.requests.findLast((request) => request.text.includes("Good night"))!;
    const words = ["The ferns need water", "List what needs water", "And the cat?"];
    const counts = words.map((asked) => count(text, asked));
    expect([index, ...counts]).toEqual([index, 1, 1, Number(isAsked)]);
    seen.add(counts[2]!);
  }
  // The daemon was stopped before and after it had the request.
  expect(seen.size).toBe(2);
}, 120_000);

describe("the first thread of the chat", () => {
  /** Reads a calendar for calls, so the work is told to leave questions about it to the voice. */
  const googleCalendarRead = {
    bind: () => ({
      tools: [],
      invoke: async () => ({
        kind: "untrusted" as const,
        source: "google-calendar" as const,
        data: {
          observedAt: "2030-01-01T08:00:00.000Z",
          timeZone: "Europe/Madrid",
          ...calendarCoverage,
          coverage: "unknown" as const,
          hasMore: false,
          truncated: false,
          events: [],
        },
      }),
    }),
  };
  const tag = voiceNoteTag(MAC);
  const question = "Whether 10:15 on Sunday works for the roofer";
  const left = `<${tag}>${question}</${tag}>`;
  const lookups: Step[] = [
    ["list_plugins"],
    { says: `Let me see.\n${left}`, call: ["list_plugins"] },
  ];

  test.each([
    ["beside a reply", `Teo said Corvid.\n${left}`, [], ["Teo said Corvid."]],
    ["as a whole reply", "Teo said Corvid.", [{ says: left }], ["Teo said Corvid."]],
    ["beside a second tool call", "Teo said Corvid.", lookups, ["Let me see.", "Teo said Corvid."]],
  ] as const)(
    "does not learn from the work to leave notes for a voice (%s)",
    async (_, says, steps, replies) => {
      const { work, chatLane, typed, onCall } = await session({ isOn: false, googleCalendarRead });
      const asked = "Which paper did Teo name, and can the roofer come on Sunday at 10:15?";
      await onCall(asked, says, [...steps]);

      await work.restart(() => (chatLane.isOn = true));
      const first = await typed("Any news?", "None.");
      expect(first).not.toContain("for-voice");
      // All else that the request came with is still there, and what was left is told as a fact.
      expect(count(first, asked)).toBe(1);
      expect(count(first, "The owner said this on a call and speech recognition wrote")).toBe(1);
      const messages = JSON.parse(first) as { role: string; content: unknown }[];
      const said = (by: string) =>
        messages.flatMap(({ role, content }) => (role === by ? [content] : []));
      expect(said("assistant")).toEqual([...replies]);
      const facts = said("user").map((content) => (content as { text: string }[])[0]!.text);
      expect(facts.filter((text) => text.includes(question))).toEqual([
        expect.stringContaining("left to the voice assistant of the call, and was no part"),
      ]);
      // The tools that one request called are named together.
      expect(count(first, "list_plugins (finished) x2")).toBe(steps === lookups ? 1 : 0);
      expect(count(first, "Tools you called")).toBe(steps === lookups ? 1 : 0);

      // The work goes on with calls, so it keeps what it was told.
      const next = await onCall("Is that all?", "It is.");
      expect(count(next, left)).toBe(1);
    },
  );
});
