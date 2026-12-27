/**
 * What the owner types while a call is up goes to the chat at once, whatever the call waits for. On
 * the real daemon runtime with scripted models.
 */
import { describe, expect, test } from "bun:test";
import { type Sources, voiceTurnId } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { count, laneOf, MAC, note, session, working } from "./chat-lane-fixture.ts";
import { addToOtherWorkTool, stopOtherWorkTool } from "./other-work.ts";
import type { Realtime } from "./outbound-errand-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { TYPED_TOO } from "./source-facts.ts";
import { recordSources } from "./source-labels.ts";
import { type Card, type Step, write } from "./typed-work-fixture.ts";

useBrainDaemon();

type Note = Parameters<NonNullable<Realtime["noteWatch"]>>[0];

/** A call that is up, and what its voice is given. */
async function onCall(options: Parameters<typeof session>[0] = {}) {
  const notes: Note[] = [];
  const realtime = Object.assign(new FakePhoneRealtime(), {
    noteWatch: (given: Note) => notes.push(given) > 0,
  });
  const all = await session({ realtime, ...options });
  const { work } = all;
  await all.typed("Hello", "Hello.");
  const owner = await all.owner();
  const { epoch } = owner.socket;
  await openCall(work.runtime, MAC, epoch);
  const ended = (id: string) =>
    outcomes(work.ledger, MAC).find(({ taskId }) => taskId === `task-${id}`);
  const requestsOf = (lane: "chat" | "call") =>
    work.requests
      .filter(({ tools }) => tools.includes(addToOtherWorkTool.name) === (lane === "chat"))
      .map(({ text }) => text);
  let saidAt = 0;
  /** Says something on the call, which its request then takes along. */
  const say = (text: string, sources: Sources = []) => {
    const eventId = voiceTurnId(`rtc_${MAC}`, "user", (saidAt += 1_000));
    work.ledger.appendEvent(MAC, epoch, {
      eventId,
      source: "openai",
      ingestionPolicy: "eligible",
      type: "UserTurnFinal",
      payload: { turnId: eventId, text },
    });
    recordSources(work.ledger.database, MAC, eventId, sources);
  };
  const ask = async (text: string, more: { isLasting?: true } = {}, sources?: Sources) => {
    say(text, sources);
    await work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: `rtc_${MAC}`,
      providerCallId: crypto.randomUUID(),
      name: "delegate_to_operator",
      instruction: text,
      ...more,
    });
  };
  const type = (id: string, words: string, more: object = {}) =>
    owner.socket.send({
      ...task(MAC, epoch, id, words),
      source: "desktop",
      ...more,
    });
  return {
    ...all,
    owner,
    connectAgain: all.owner,
    hangUp: () => openAiCall(work.runtime, "DELETE", { sessionId: MAC, connectionEpoch: epoch }),
    say,
    ask,
    /** What the model was given for the thread of the chat, or for that of the calls. */
    requestsOf,
    type,
    ended,
    /** Types something that the chat answers, and returns the requests that its model got. */
    async typeAndWait(id: string, words: string, steps: Step[], more: object = {}) {
      const before = requestsOf("chat").length;
      work.followInChat(steps);
      type(id, words, more);
      await until(() => ended(id) || owner.socket.errors.length);
      expect(owner.socket.errors).toEqual([]);
      return requestsOf("chat").slice(before);
    },
    /** Has the call ask for something that a helper then works on until the function runs. */
    async working(what: string) {
      const release = work.holdWorkers();
      const before = all.helpers().length;
      work.follow([working(what)]);
      await ask(`Note ${what}`);
      await until(() => all.helpers().length > before);
      return release;
    },
    heard: () => realtime.outputs.map(({ output }) => (output as { status?: string }).status),
    /** What the voice was given of this typed request. */
    told: (id: string) => notes.filter(({ key }) => key === `typed:${id}`),
    callsTask: () =>
      work.ledger.database
        .query<{ id: string }, []>("SELECT task_id AS id FROM delegations ORDER BY rowid DESC")
        .get()!.id,
  };
}

/** What a request says of the work outside of its thread. */
const listed = (text: string) =>
  (JSON.parse(text) as { content: unknown }[])
    .flatMap(({ content }) => {
      const words = typeof content === "string" ? content : JSON.stringify(content);
      return words.replaceAll('\\"', '"').match(/\{"work_id":[^}]*\}/gu) ?? [];
    })
    .map((line) => JSON.parse(line) as { work_id: string; request: string; state: string });
/** What its last tool call came to. */
const resultOf = (text: string) => {
  const { content } = (JSON.parse(text) as { role: string; content: unknown }[]).findLast(
    ({ role }) => role === "tool",
  )!;
  return typeof content === "string" ? content : (content as { text: string }[])[0]!.text;
};
const otherWork =
  (name: string): Step =>
  (request) => [name, { work_id: listed(request).at(-1)!.work_id }];
const ADD = otherWork(addToOtherWorkTool.name);
const STOP = otherWork(stopOtherWorkTool.name);

describe("something typed during a call", () => {
  test("is answered at once while the work of the call waits for a card", async () => {
    const all = await onCall();
    all.work.follow([write("See you at eight")]);
    await all.ask("Tell Nora about eight");
    const card = await all.owner.card();
    const spoken = all.heard();

    const [asked] = await all.typeAndWait("ferns", "Do the ferns need water?", [
      { says: "They do." },
    ]);
    expect(laneOf(all.ledger, "ferns")).toBe("chat");
    expect(all.ended("ferns")).toMatchObject({ payload: { summary: "They do." } });
    // It knows what was said on the call and what that is at.
    expect(count(asked!, "Tell Nora about eight")).toBe(2);
    expect(listed(asked!)).toEqual([
      expect.objectContaining({
        request: "Tell Nora about eight",
        asked_for: "on the call that is up now",
        state: "waits_for_approval",
        takes_additions: true,
      }),
    ]);

    const [came, ended, ...more] = all.told("ferns");
    expect(more).toEqual([]);
    expect(came).toMatchObject({ bare: true, isMinor: true, sources: [] });
    expect(came!.brief).toContain(`"Do the ferns need water?"`);
    expect(ended!.brief).toContain("The answer: They do.");
    for (const { toSay } of [came!, ended!]) expect(toSay).toBeUndefined();
    expect(all.heard()).toEqual(spoken);

    all.owner.approve(card);
    await until(() => all.work.notes.length > 0);
    expect(all.work.notes).toEqual(["send_message See you at eight"]);
  });

  test("tells the voice nothing of what it says if it is private", async () => {
    const all = await onCall();
    await all.typeAndWait("code", "The gate code is larch", [{ says: "Noted." }], {
      ingestionPolicy: "exclude",
    });
    expect(all.told("code")).toHaveLength(2);
    for (const { brief } of all.told("code")) expect(brief).not.toMatch(/gate|larch/u);
  });

  test("is told once if it comes in and ends while the call is set up", async () => {
    const all = await onCall();
    await all.hangUp();
    const reached = Promise.withResolvers<void>();
    const connected = Promise.withResolvers<void>();
    const createCall = all.realtime.createCall.bind(all.realtime);
    all.realtime.createCall = async (input) => {
      reached.resolve();
      await connected.promise;
      return createCall(input);
    };
    const opened = openCall(all.work.runtime, MAC, all.owner.socket.epoch);
    await reached.promise;
    await all.typeAndWait("ferns", "Do the ferns need water?", [{ says: "They do." }]);
    expect(all.told("ferns")).toEqual([]);
    connected.resolve();
    await opened;
    expect(all.told("ferns").map(({ brief }) => brief)).toEqual([
      expect.stringContaining("The answer: They do."),
    ]);
  });

  test("offers the same tools as before the call and after it, but for the hang-up", async () => {
    const all = await onCall();
    await all.typeAndWait("during", "And now?", [{ says: "Now too." }]);
    const [before, during] = all.work.requests.map(({ tools }) => tools);
    expect(before).toContain("add_to_other_work");
    expect(before).toContain("stop_other_work");
    expect(during!.filter((name) => name !== "end_voice_call")).toEqual(before!);
  });
});

describe("a typed message about the work of the call", () => {
  test("reaches it word for word, once, and nothing else of the chat does", async () => {
    const all = await onCall();
    const release = await all.working("ferns");
    // The work reads it at once, and then waits for another helper.
    all.work.follow([working("cactus"), { says: "The cactus is noted." }]);
    const requests = await all.typeAndWait("change", "Make it the cactus instead", [
      ADD,
      ADD,
      { says: "Passed on." },
    ]);
    expect(requests.at(-1)!.split('\\"status\\":\\"added\\"')).toHaveLength(3);
    release();
    await until(() => all.heard().includes("completed"));
    const text = all.requestsOf("call").at(-1)!;
    expect(count(text, "Make it the cactus instead")).toBe(1);
    expect(count(text, TYPED_TOO)).toBe(1);
    expect(text).not.toContain("Passed on.");
    expect(all.told("change").at(-1)!.brief).toContain("The answer: Passed on.");
  });

  test("stops it with its helper, and the call hears that it was cancelled", async () => {
    const all = await onCall();
    const release = await all.working("ferns");
    const requests = await all.typeAndWait("stop", "Stop that", [STOP, { says: "Stopped." }]);
    expect(resultOf(requests.at(-1)!)).toContain('"status":"stopped"');
    release();
    await until(() => all.heard().includes("cancelled"));
    expect(all.work.notes).toEqual([]);
    expect(all.helpers().map(({ status }) => status)).toEqual(["cancelled"]);
    // The next message is not told that it still runs.
    const [next] = await all.typeAndWait("next", "Thanks", [{ says: "Sure." }]);
    expect(listed(next!)).toHaveLength(1);
  });

  test("reaches it also after the app has connected again", async () => {
    const all = await onCall();
    const release = await all.working("ferns");
    const again = await all.connectAgain();
    all.work.followInChat([ADD, { says: "Passed on." }]);
    again.socket.send({
      ...task(MAC, again.socket.epoch, "change", "Make it the cactus"),
      source: "desktop",
    });
    await until(() => all.ended("change"));
    expect(resultOf(all.requestsOf("chat").at(-1)!)).toContain('"status":"added"');
    release();
    await until(() => all.heard().includes("completed"));
    expect(all.requestsOf("call").at(-1)).toContain("Make it the cactus");
  });

  test("is not passed on if it is private", async () => {
    const all = await onCall();
    const release = await all.working("ferns");
    const words = "The gate code is larch";
    const requests = await all.typeAndWait("code", words, [ADD, { says: "No." }], {
      ingestionPolicy: "exclude",
    });
    expect(resultOf(requests.at(-1)!)).toContain("Nothing was done. This message is private");
    release();
    await until(() => all.heard().includes("completed"));
    expect(all.requestsOf("call").at(-1)).not.toContain("larch");
  });

  test("is known to work that has not begun, once that does", async () => {
    const all = await onCall();
    const release = await all.working("ferns");
    // A lasting wish is a request of its own, which comes after the work of the call.
    await all.ask("Always water the cactus", { isLasting: true });

    const requests = await all.typeAndWait("change", "Make it the orchid instead", [
      (request) => {
        const held = listed(request).find(({ state }) => state === "not_begun");
        return [addToOtherWorkTool.name, { work_id: held!.work_id }];
      },
      { says: "It will know." },
    ]);
    expect(resultOf(requests.at(-1)!)).toContain("Nothing was done. It has not begun yet.");
    all.work.follow([{ says: "The ferns are noted." }, { says: "The orchid it is." }]);
    release();
    await until(() => all.heard().filter((status) => status === "completed").length === 2);
    const text = all.requestsOf("call").at(-1)!;
    expect(count(text, "Make it the orchid instead")).toBe(1);
  });

  test("is not lost if the daemon ends before the work has it", async () => {
    const all = await onCall();
    await all.working("ferns");
    const { ledger } = all.work;
    const commit = ledger.commitDelegationSteer.bind(ledger);
    let saved: Uint8Array | undefined;
    ledger.commitDelegationSteer = (input) => {
      const committed = commit(input);
      saved = ledger.database.serialize();
      return committed;
    };
    await all.typeAndWait("change", "Make it the cactus instead", [ADD, { says: "Passed on." }]);
    const asked = all.work.requests.length;
    all.work.follow([{ says: "The cactus is noted." }, { says: "Passed on." }]);
    await all.work.kill(saved);
    await until(() => outcomes(all.work.ledger, MAC).length === 3);
    const given = all.work.requests.slice(asked).find(({ text }) => text.includes(TYPED_TOO));
    expect(count(given!.text, "Make it the cactus instead")).toBe(1);
  });

  test("can stop it also if its request may not be shown", async () => {
    const all = await onCall();
    all.work.holdWorkers();
    all.work.follow([working("ferns")]);
    await all.ask("Note what the diary says", {}, "kept-out");
    await until(() => all.helpers().length === 1);
    const [asked, answered] = await all.typeAndWait("stop", "Stop that", [STOP, { says: "Done." }]);
    expect(listed(asked!)).toEqual([expect.objectContaining({ request: "not shown here" })]);
    expect(resultOf(answered!)).toContain('"status":"stopped"');
  });

  test("changes nothing once the work is over", async () => {
    const all = await onCall();
    await all.working("ferns");
    const requests = await all.typeAndWait("stop", "Stop that", [STOP, ADD, { says: "Done." }]);
    expect(resultOf(requests.at(-1)!)).toContain(
      "Nothing was done. No such work is under way any more.",
    );
  });

  test("stops a helper that goes on after its request", async () => {
    const all = await onCall();
    all.work.holdWorkers();
    all.work.follow([note("ferns"), { says: "On it." }]);
    await all.ask("Note the ferns");
    await until(() => all.heard().includes("completed"));
    const [asked, answered] = await all.typeAndWait("stop", "Stop that", [STOP, { says: "Done." }]);
    expect(listed(asked!)).toEqual([
      expect.objectContaining({ request: "ferns", takes_additions: false }),
    ]);
    expect(resultOf(answered!)).toContain('"status":"stopped"');
    expect(all.helpers().map(({ status }) => status)).toEqual(["cancelled"]);
    expect(all.work.notes).toEqual([]);
  });

  test("is told that something they had approved is still on its way", async () => {
    const all = await onCall({ helperStopMs: 1 });
    const answer = all.work.holdAnswers();
    all.work.follow([write("See you at eight")]);
    await all.ask("Tell Nora about eight");
    all.owner.approve(await all.owner.card());
    await until(() => all.work.notes.length > 0);
    const requests = await all.typeAndWait("stop", "Stop that", [STOP, { says: "Stopping." }]);
    expect(resultOf(requests.at(-1)!)).toContain('"status":"stop_requested"');
    answer();
    await until(() => all.heard().includes("cancelled"));
  });
});

const nora = "+12025550101";
const address = "Elm Street 4, second floor.";
/** The same message to Nora. `asked` states that the owner asked for it, as in a clear request. */
const sends = (asked: boolean): Step => [
  "spawn_agent",
  {
    task_name: "Write to Nora",
    message: `Write ${address}`,
    plugins: ["messenger"],
    ...(asked && { owner_asked: { messages: [{ to: nora, text: address }] } }),
  },
];
const typedWords = `Send Nora the address, ${nora}: ${address}`;
const spokenWords = `Text Nora the address, ${nora}: ${address}`;

/** Both sides want to send it before either has. The scripted models never hold back by themselves. */
async function bothAtOnce(first: "typed" | "spoken" | "in one go", asked = true) {
  const all = await onCall({ judgeAskedMessage: async () => "aligned" });
  const release = all.work.holdWorkers();
  const from = { chat: all.requestsOf("chat").length, call: all.requestsOf("call").length };
  const sides = [async () => all.type("typed", typedWords), () => all.ask(spokenWords)];
  if (first === "spoken") sides.reverse();
  if (first === "in one go") {
    all.work.follow([sends(asked), sends(asked)]);
    await Promise.all(sides.map((begin) => begin()));
  } else
    for (const [index, begin] of sides.entries()) {
      all.work.follow([sends(asked)]);
      await begin();
      await until(() => all.helpers().length > index);
    }
  await until(() => all.helpers().length === 2);
  const promptOf = (lane: "chat" | "call") => all.requestsOf(lane)[from[lane]]!;
  return { ...all, release, chatsPrompt: promptOf("chat"), callsPrompt: promptOf("call") };
}

test("a message typed on another device reaches the work of the call as well", async () => {
  const all = await onCall();
  const release = await all.working("ferns");
  const kitchen = await all.work.owner("kitchen");
  const asked = all.requestsOf("chat").length;
  all.work.followInChat([ADD, { says: "Passed on." }]);
  kitchen.socket.send({
    ...task("kitchen", kitchen.socket.epoch, "change", "Make it the cactus"),
    source: "desktop",
  });
  await until(() => outcomes(all.ledger, "kitchen").length > 0);
  expect(listed(all.requestsOf("chat")[asked]!)).toEqual([
    expect.objectContaining({ request: "Note ferns", on_device: expect.any(String) }),
  ]);
  expect(resultOf(all.requestsOf("chat").at(-1)!)).toContain('"status":"added"');
  // The call hears of it from its beginning, and where it was typed.
  expect(all.told("change").map(({ brief }) => brief)).toEqual([
    expect.stringContaining("has just typed a request on"),
    expect.stringContaining("The answer: Passed on."),
  ]);
  release();
  await until(() => all.heard().includes("completed"));
  expect(all.requestsOf("call").at(-1)).toContain("Make it the cactus");
});

describe("the same message asked for in both ways", () => {
  test.each([
    ["typed", { toCall: true, toChat: false }],
    ["spoken", { toCall: false, toChat: true }],
    ["in one go", undefined],
  ] as const)("is known to the side that takes it up later (%s first)", async (first, expected) => {
    const all = await bothAtOnce(first);
    const told = {
      toCall: all.callsPrompt.includes(`Owner: ${typedWords}`),
      toChat: listed(all.chatsPrompt).some(({ request }) => request === spokenWords),
    };
    // Each prompt is put together after its own request is saved, so the later one has both.
    if (expected) expect(told).toEqual(expected);
    else expect(told.toCall || told.toChat).toBe(true);
    // The voice knows of the typed one from its beginning, whichever came first.
    expect(all.told("typed").map(({ brief }) => brief)).toEqual([
      expect.stringContaining("has just typed a request in this chat"),
    ]);
    all.release();
  });

  test.each([
    ["typed", true],
    ["spoken", true],
    ["in one go", true],
    ["typed", false],
    ["spoken", false],
  ] as const)("goes out twice only with a tap (%s first, stated: %s)", async (first, asked) => {
    const all = await bothAtOnce(first, asked);
    all.release();
    const repeat = () =>
      all.owner.socket.messages
        .filter(({ type }) => type === "action.approval")
        .map(({ approval }) => approval as Card | null)
        .findLast((card) => card?.reason?.includes("has already been sent to this person"));
    await until(repeat);
    expect(all.work.notes).toEqual([`send_message ${address}`]);
    all.owner.approve(repeat()!, "deny");
    await until(() => outcomes(all.ledger, MAC).length === 3);
    expect(all.work.notes).toEqual([`send_message ${address}`]);
  });
});
