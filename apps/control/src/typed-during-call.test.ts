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
import { changeRequestTool, stopRequestTool } from "./request-tools.ts";
import type { Work } from "./request-work.ts";
import type { Realtime } from "./outbound-errand-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { exchange, excludeTask, reset } from "./main-conversation-fixture.ts";
import {
  ABOUT_REQUEST,
  CALLED_OFF,
  PASSED_ON,
  STANDS_ALREADY,
  TYPED_BEFORE,
  TYPED_ELSEWHERE,
  TYPED_TOO,
} from "./source-facts.ts";
import { type DurableDelegationSteer, type Ledger, typedAdditionId } from "./ledger.ts";
import { BRIEF } from "./requests-fixture.ts";
import { noteEnd } from "./requests.ts";
import { recordSources } from "./source-labels.ts";
import { CodingThreadChanged, type CodingWorkerHost, T3McpError } from "@overseer/t3-operator";
import { savesOutdated } from "./standing-instructions.ts";
import {
  type Call,
  type Card,
  codingLane,
  openRequestsIn,
  type Step,
  waitsAgain,
  write,
} from "./typed-work-fixture.ts";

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
    work.requests.filter(({ isChat }) => isChat === (lane === "chat")).map(({ text }) => text);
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
  /** Types on another device of the owner, and returns the requests that the chat's model got. */
  const typeOn = async (sessionId: string, id: string, words: string, steps: Step[]) => {
    const { socket } = await work.owner(sessionId);
    const before = requestsOf("chat").length;
    work.followInChat(steps);
    socket.send({ ...task(sessionId, socket.epoch, id, words), source: "desktop" });
    await until(
      () =>
        outcomes(work.ledger, sessionId).some(({ taskId }) => taskId === `task-${id}`) ||
        socket.errors.length,
    );
    expect(socket.errors).toEqual([]);
    return requestsOf("chat").slice(before);
  };
  return {
    ...all,
    owner,
    typeOn,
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

/** The open requests that one is given beside its message. */
const listed = (text: string) =>
  (JSON.parse(text) as { content: unknown }[]).flatMap(({ content }) => {
    const words = typeof content === "string" ? content : JSON.stringify(content);
    return openRequestsIn(words.replaceAll('\\"', '"'));
  });
/** What its last tool call came to. */
const resultOf = (text: string) => {
  const { content } = (JSON.parse(text) as { role: string; content: unknown }[]).findLast(
    ({ role }) => role === "tool",
  )!;
  return typeof content === "string" ? content : (content as { text: string }[])[0]!.text;
};
const onLast =
  (name: string): Step =>
  (request) => [name, { request_id: listed(request).at(-1)!.request_id }];
const CHANGE = onLast(changeRequestTool.name);
const STOP = onLast(stopRequestTool.name);

describe("something typed during a call", () => {
  test("is answered at once while the work of the call waits for a card", async () => {
    const all = await onCall();
    all.work.follow([write("See you at eight"), waitsAgain]);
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
        takes_changes: true,
      }),
    ]);

    const [came, ended, ...more] = all.told("ferns");
    expect(more).toEqual([]);
    expect(came).toMatchObject({ bare: true, isMinor: true, sources: [] });
    expect(came!.brief).toContain(`"Do the ferns need water?"`);
    expect(ended!.brief).toContain("What it wrote: They do.");
    for (const { toSay } of [came!, ended!]) expect(toSay).toBeUndefined();
    expect(all.heard()).toEqual(spoken);

    all.owner.approve(card);
    await until(() => all.work.notes.length > 0);
    expect(all.work.notes).toEqual(["send_message See you at eight"]);
  });

  test("tells the voice only the owner's words if it is kept out of memory", async () => {
    const all = await onCall();
    await all.typeAndWait("code", "The gate code is larch", [{ says: "Written down." }], {
      ingestionPolicy: "exclude",
    });
    expect(all.told("code")).toHaveLength(2);
    for (const { brief } of all.told("code")) {
      expect(brief).toContain("The gate code is larch");
      expect(brief).not.toContain("Written down");
    }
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
      expect.stringContaining("What it wrote: They do."),
    ]);
  });

  test("offers the same tools as before the call and after it, but for the hang-up", async () => {
    const all = await onCall();
    await all.typeAndWait("during", "And now?", [{ says: "Now too." }]);
    const [before, during] = all.work.requests.map(({ tools }) => tools);
    expect(before).toContain("change_request");
    expect(before).toContain("stop_request");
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
      CHANGE,
      CHANGE,
      { says: "Passed on." },
    ]);
    expect(requests.at(-1)!.split('\\"status\\":\\"added\\"')).toHaveLength(3);
    release();
    await until(() => all.heard().includes("completed"));
    const text = all.requestsOf("call").at(-1)!;
    expect(count(text, "Make it the cactus instead")).toBe(1);
    expect(count(text, TYPED_TOO)).toBe(1);
    expect(text).not.toContain("Passed on.");
    expect(all.told("change").at(-1)!.brief).toContain("What it wrote: Passed on.");
  });

  test.each(["pending", "dispatching"])(
    "is on its way if it is passed on again while it is %s",
    async (state) => {
      const all = await onCall();
      const release = await all.working("ferns");
      // The work reads it at once, and then waits for another helper.
      all.work.follow([working("cactus"), { says: "The cactus is noted." }]);
      const { database } = all.work.ledger;
      const states = () =>
        database.query<{ state: string }, []>("SELECT state FROM delegation_steers").all();
      const again: Step = (request) => {
        expect(states()).toEqual([{ state: "completed" }]);
        database.run("UPDATE delegation_steers SET state = ?", [state]);
        return (CHANGE as (text: string) => Call)(request);
      };
      const requests = await all.typeAndWait("change", "Make it the cactus instead", [
        CHANGE,
        again,
        { says: "Passed on." },
      ]);
      expect(resultOf(requests.at(-1)!)).toContain('"status":"on_its_way"');
      expect(states()).toEqual([{ state }]);
      database.run("UPDATE delegation_steers SET state = 'completed'");
      release();
      await until(() => all.heard().includes("completed"));
      expect(count(all.requestsOf("call").at(-1)!, "Make it the cactus instead")).toBe(1);
    },
  );

  test.each([
    ["the same device", false],
    ["another device", true],
  ] as const)("comes without the talk of the call, typed on %s", async (_, isElsewhere) => {
    const all = await onCall();
    const release = await all.working("ferns");
    all.say("Shall I paint the larch red?");
    const steps = [CHANGE, { says: "Passed on." }] satisfies Step[];
    const typed = "Yes, do that";
    if (isElsewhere) await all.typeOn(KITCHEN, "change", typed, steps);
    else await all.typeAndWait("change", typed, steps);
    release();
    await until(() => all.heard().includes("completed"));
    const text = all.requestsOf("call").at(-1)!;
    expect(count(text, typed)).toBe(1);
    expect(text).not.toContain("larch");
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
    all.work.followInChat([CHANGE, { says: "Passed on." }]);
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
    const requests = await all.typeAndWait("code", words, [CHANGE, { says: "No." }], {
      ingestionPolicy: "exclude",
    });
    expect(resultOf(requests.at(-1)!)).toContain("Nothing was done. This message is private");
    release();
    await until(() => all.heard().includes("completed"));
    expect(all.requestsOf("call").at(-1)).not.toContain("larch");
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
    await all.typeAndWait("change", "Make it the cactus instead", [CHANGE, { says: "Passed on." }]);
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
    const requests = await all.typeAndWait("stop", "Stop that", [STOP, CHANGE, { says: "Done." }]);
    expect(resultOf(requests.at(-1)!)).toContain(
      "Nothing was done. That request is over: stopped.",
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
      expect.objectContaining({
        request: "Note the ferns",
        done_by: "a helper",
        takes_changes: false,
      }),
    ]);
    expect(resultOf(answered!)).toContain('"status":"stopped"');
    expect(all.helpers().map(({ status }) => status)).toEqual(["cancelled"]);
    expect(all.work.notes).toEqual([]);
  });

  test("is told that something they had approved is still on its way", async () => {
    const all = await onCall({ helperStopMs: 1 });
    const answer = all.work.holdAnswers();
    all.work.follow([write("See you at eight"), waitsAgain]);
    await all.ask("Tell Nora about eight");
    all.owner.approve(await all.owner.card());
    await until(() => all.work.notes.length > 0);
    const requests = await all.typeAndWait("stop", "Stop that", [STOP, { says: "Stopping." }]);
    expect(resultOf(requests.at(-1)!)).toContain('"status":"stop_requested"');
    answer();
    await until(() => all.heard().includes("cancelled"));
  });

  test("names what went out before it was stopped", async () => {
    const all = await onCall();
    all.work.follow([write("See you at eight"), waitsAgain, working("ferns")]);
    await all.ask("Tell Nora about eight and note the ferns");
    const card = await all.owner.card();
    const release = all.work.holdWorkers();
    all.owner.approve(card);
    await until(() => all.helpers().length === 2);
    expect(all.work.notes).toHaveLength(1);

    const requests = await all.typeAndWait("stop", "Stop that", [STOP, STOP, { says: "Stopped." }]);
    const [stopped, over] = requests.slice(1).map(resultOf);
    expect(stopped).toContain('"status":"stopped"');
    expect(doneBefore(stopped!)).toContain(TO_NORA);
    expect(over).toContain("That request is over: stopped.");
    expect(withoutEscapes(over!)).toContain(TO_NORA);
    release();
    await until(() => all.heard().includes("cancelled"));
  });
});

/** How the record names a message to her that they approved. */
const TO_NORA = 'the message to "Nora" through "messenger" and approved it';
const withoutEscapes = (text: string) => text.replaceAll('\\"', '"');
/** What a stop says that was done until then. */
const doneBefore = (result: string) =>
  (JSON.parse(result.replaceAll(/<\/?untrusted[^>]*>/gu, "")) as { done_before?: string })
    .done_before;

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

const KITCHEN = "kitchen";
/** Passes the message on to the work that has not begun, or stops that. */
const withHeld =
  (name: string): Step =>
  (request) => [
    name,
    { request_id: listed(request).find(({ state }) => state === "not_begun")!.request_id },
  ];
const CHANGE_HELD = withHeld(changeRequestTool.name);
const STOP_HELD = withHeld(stopRequestTool.name);
const correction = "Make it the orchid instead";

describe.each(["the same device", "another device"])(
  "a correction from %s to work that has not begun",
  (where) => {
    const isElsewhere = where === "another device";
    /** The work of the call is under way, and a wish waits for it that is then corrected. */
    async function corrected(options: Parameters<typeof onCall>[0] = {}) {
      const all = await onCall(options);
      const release = await all.working("ferns");
      // A lasting wish is a request of its own, which comes after the work of the call.
      await all.ask("Always water the cactus", { isLasting: true });
      const wish = all.callsTask();
      await all.typeAndWait("earlier", "How are you?", [{ says: "Fine." }]);
      const steps: Step[] = [CHANGE_HELD, CHANGE_HELD, { says: "It will know." }];
      const requests = isElsewhere
        ? await all.typeOn(KITCHEN, "change", correction, steps)
        : await all.typeAndWait("change", correction, steps);
      const steers = () =>
        all.work.ledger.database
          .query<{ state: string; instruction: string }, [string]>(
            "SELECT state, instruction FROM delegation_steers WHERE task_id = ?",
          )
          .all(wish);
      const asked = all.requestsOf("call").length;
      return {
        ...all,
        release,
        wish,
        result: resultOf(requests.at(-1)!),
        steers,
        /** What the model was given for the wish. */
        wishes: () =>
          all
            .requestsOf("call")
            .slice(asked)
            // The retry of the ferns can hear the wish as background. Count only its own request.
            .filter((text) =>
              (JSON.parse(text) as { role: string; content: unknown }[]).some(
                ({ role, content }) =>
                  role === "user" &&
                  Array.isArray(content) &&
                  content[0]?.text === "Always water the cactus",
              ),
            ),
        /** Lets the work of the call end, and the wish after it. */
        async goOn() {
          all.work.follow([{ says: "The ferns are noted." }, { says: "Kept." }]);
          release();
          await until(() => all.heard().filter((status) => status === "completed").length === 2);
        },
      };
    }

    test("is kept with it and is in its first prompt, once and word for word", async () => {
      const all = await corrected();
      expect(all.result).toContain('"status":"kept"');
      expect(all.steers()).toEqual([{ state: "pending", instruction: correction }]);
      await all.goOn();
      const [first] = all.wishes();
      expect(count(first!, `${TYPED_BEFORE}\\nOwner: ${correction}`)).toBe(1);
      expect(first).not.toContain(TYPED_TOO);
      expect(all.steers()).toEqual([{ state: "completed", instruction: correction }]);
    });

    test("is among the words that a rule was saved from", async () => {
      const all = await corrected({ judgeRuleChange: async () => true });
      all.work.follow([
        { says: "The ferns are noted." },
        ["list_standing_instructions"],
        ["add_standing_instruction", { text: "Water the orchid." }],
        { says: "Kept." },
      ]);
      all.release();
      await until(() => all.heard().filter((status) => status === "completed").length === 2);
      const { database, standingInstructions } = all.ledger;
      // This call hands over its wish without a turn, so that it is known that words are missing.
      expect(
        database
          .query(
            "SELECT session_id AS id, event_id AS event FROM standing_instruction_words ORDER BY event_id",
          )
          .all(),
      ).toEqual([
        { id: MAC, event: "" },
        { id: isElsewhere ? KITCHEN : MAC, event: "accepted:change" },
      ]);
      const { id, revision } = standingInstructions.list()[0]!;
      standingInstructions.change({ action: "delete", id, revision }, "owner");
      expect(savesOutdated(database, () => true)).toEqual([]);
    });

    test("comes in the order in which they were typed, also within one millisecond", async () => {
      const all = await corrected();
      const { ledger } = all;
      const [{ steerId: _, state: _state, ...first }] = ledger.delegationSteers(
        ledger.delegationForTask(MAC, all.wish)!.delegationId,
      ) as [DurableDelegationSteer];
      const later = ["Water it on Mondays", "And turn it on Fridays"];
      for (const [index, instruction] of later.entries())
        ledger.commitDelegationSteer({
          ...first,
          steerId: `a-${9 - index}`,
          providerCallId: typedAdditionId(`later-${index}`, all.wish),
          instruction,
        });
      ledger.database.run("UPDATE delegation_steers SET created_at = '2030-01-01T08:00:00.000Z'");
      await all.goOn();
      const [prompt] = all.wishes();
      const places = [correction, ...later].map((words) => prompt!.indexOf(words));
      expect(places).not.toContain(-1);
      expect(places).toEqual(places.toSorted((a, b) => a - b));
    });

    test("is not told to be open beside an answer to that prompt", async () => {
      const early = "The orchid is kept.";
      const all = await corrected({ partialReplyDelayMs: 1, judgeNarration: async () => false });
      const release = all.work.holdWorkers();
      const call = working("orchid") as Call;
      all.work.follow([{ says: "The ferns are noted." }, { says: early, call }, { says: "Kept." }]);
      all.release();
      const outputs = () =>
        all.realtime.outputs.map(({ output }) => output as { status: string; summary?: string });
      await until(() => outputs().some(({ summary }) => summary === early));
      expect(outputs().find(({ summary }) => summary === early)).toEqual({
        status: "partial",
        summary: early,
      });
      release();
      await until(() => all.heard().filter((status) => status === "completed").length === 2);
    });

    test("is given to it once after a restart", async () => {
      const all = await corrected();
      all.work.follow([{ says: "The ferns are noted." }, { says: "Kept." }]);
      await all.work.kill();
      await until(() => all.work.state(commandOf(all.work.ledger, all.wish)) === "completed");
      expect(all.wishes()).toHaveLength(1);
      expect(count(all.wishes()[0]!, `${TYPED_BEFORE}\\nOwner: ${correction}`)).toBe(1);
      expect(count(all.requestsOf("call").join(""), `${TYPED_BEFORE}\\nOwner: ${correction}`)).toBe(
        1,
      );
      expect(all.steers()).toEqual([{ state: "completed", instruction: correction }]);
    });

    test("is not given again if the daemon ends once the work has it", async () => {
      const all = await corrected();
      const give = all.ledger.giveHeldAdditions.bind(all.ledger);
      const reached = Promise.withResolvers<void>();
      all.ledger.giveHeldAdditions = (...of) => {
        const given = give(...of);
        if (given.length > 0) reached.resolve();
        return given;
      };
      const { transitionTaskDispatch } = all.ledger;
      let saved: Uint8Array | undefined;
      all.ledger.transitionTaskDispatch = function (...of) {
        // Its thread has the prompt, and nothing here says so yet.
        if (of[0] === commandOf(this, all.wish)) saved ??= this.database.serialize();
        return transitionTaskDispatch.apply(this, of);
      };
      await all.goOn();
      await reached.promise;
      await all.work.kill(saved);
      await until(() => !["dispatching", "indeterminate"].includes(all.steers()[0]!.state));
      expect(all.steers()).toEqual([{ state: "completed", instruction: correction }]);
      const { ledger } = all.work;
      await until(() => outcomes(ledger, MAC).some(({ taskId }) => taskId === all.wish));
      for (const text of all.wishes()) expect(text).not.toContain(TYPED_TOO);
    });

    test("comes after the first prompt if it is too late for that", async () => {
      const all = await corrected();
      const { ledger } = all;
      const give = ledger.giveHeldAdditions.bind(ledger);
      ledger.giveHeldAdditions = (commandId) => {
        const given = give(commandId);
        // The prompt is put together, and nobody has said yet that its thread has it.
        if (given.length > 0) {
          const { steerId: _, state: _state, ...first } = given[0]!;
          ledger.commitDelegationSteer({
            ...first,
            steerId: "late",
            providerCallId: typedAdditionId("earlier", all.wish),
            instruction: "And water it on Mondays",
          });
        }
        return given;
      };
      all.work.follow([{ says: "The ferns are noted." }, { says: "Kept." }, { says: "Mondays." }]);
      all.release();
      await until(() => all.heard().filter((status) => status === "completed").length === 2);
      expect(all.steers().map(({ state }) => state)).toEqual(["completed", "completed"]);
      expect(count(all.wishes()[0]!, "Mondays")).toBe(0);
      expect(count(all.wishes().at(-1)!, "And water it on Mondays")).toBe(1);
      expect(count(all.wishes().at(-1)!, TYPED_TOO)).toBe(1);
    });

    test("goes with it if it is stopped before it begins", async () => {
      const all = await corrected();
      const steps = [STOP_HELD, { says: "Stopped." }] satisfies Step[];
      await all.typeAndWait("stop", "Forget the cactus", steps);
      expect(all.steers()).toEqual([{ state: "failed", instruction: correction }]);
      all.work.follow([{ says: "The ferns are noted." }]);
      all.release();
      await until(() => all.heard().includes("completed"));
      expect(all.wishes()).toEqual([]);
      expect(all.work.state(commandOf(all.ledger, all.wish))).toBe("cancelled");
    });

    if (isElsewhere)
      test.each([
        ["withheld", (ledger: Ledger) => ledger.conversation.withhold(KITCHEN)],
        ["Reset", (ledger: Ledger) => reset(ledger, KITCHEN)],
      ] as const)("is gone if that is %s before the work begins", async (_, takeBack) => {
        const all = await corrected();
        takeBack(all.ledger);
        expect(all.steers()).toEqual([{ state: "failed", instruction: "" }]);
        await all.goOn();
        expect(all.wishes()).toHaveLength(1);
        expect(all.wishes()[0]).not.toContain("orchid");
      });
  },
);
const commandOf = (ledger: Ledger, taskId: string) =>
  ledger.delegationForTask(MAC, taskId)!.commandId;

describe("what is shown of another device", () => {
  test("is only that something runs there, once it is withheld, and that can be stopped", async () => {
    const all = await onCall();
    const release = await all.working("beryllium");
    const [seen] = await all.typeOn(KITCHEN, "one", "Hello?", [{ says: "Yes." }]);
    expect(listed(seen!)).toEqual([expect.objectContaining({ request: "Note beryllium" })]);

    all.ledger.conversation.withhold(MAC);
    const steps = [CHANGE, STOP, { says: "Stopped." }] satisfies Step[];
    const requests = await all.typeOn(KITCHEN, "two", "Hello again?", steps);
    // Neither the new list nor what the thread was shown before names it.
    for (const text of requests) expect(text).not.toContain("beryllium");
    expect(listed(requests[0]!)).toEqual([
      expect.objectContaining({ request: "not shown here", takes_changes: false }),
    ]);
    expect(resultOf(requests[1]!)).toContain("It runs on a device that takes no part");
    expect(resultOf(requests[2]!)).toContain('"status":"stopped"');
    release();
    await until(() => all.heard().includes("cancelled"));
  });

  test("leaves the thread with a Reset of that device, also if it was only a title", async () => {
    const all = await onCall();
    const release = await all.working("beryllium");
    // Not a word of the call is in the prompt but for the title.
    await all.typeOn(KITCHEN, "one", "Hello?", [{ says: "Yes." }]);
    const { database } = all.ledger;
    expect(
      database
        .query("SELECT pointer_id AS id FROM leg_reads WHERE session_id = ? AND pointer_id = ?")
        .get(KITCHEN, `request:${MAC}:${all.callsTask()}`),
    ).not.toBeNull();
    release();
    await until(() => all.heard().includes("completed"));
    await all.hangUp();
    reset(all.ledger, MAC);
    const [asked] = await all.typeOn(KITCHEN, "two", "Hello again?", [{ says: "Yes." }]);
    expect(asked).toContain("Hello?");
    expect(asked).not.toContain("beryllium");
  });

  test("leaves the work that it was typed for", async () => {
    const all = await onCall();
    const release = await all.working("ferns");
    all.work.follow([working("cactus"), { says: "Both are noted." }]);
    await all.typeOn(KITCHEN, "change", correction, [CHANGE, { says: "Passed on." }]);
    await until(() => all.requestsOf("call").at(-1)!.includes(`Owner: ${correction}`));
    release();
    await until(() => all.heard().includes("completed"));
    reset(all.ledger, KITCHEN);

    all.work.follow([{ says: "Yes." }]);
    const asked = all.requestsOf("call").length;
    await all.ask("Is that all?");
    await until(() => all.requestsOf("call").length > asked);
    expect(all.requestsOf("call").at(-1)).toContain("Note ferns");
    expect(all.requestsOf("call").at(-1)).not.toContain("orchid");
  });

  test.each([
    ["withheld", false],
    ["withheld and Reset", true],
  ])("is not given to work if that device is %s on the way", async (_, isReset) => {
    const judged: string[][] = [];
    const all = await onCall({
      judgeReply: async ({ asked }) => {
        judged.push([...asked]);
        return "complete";
      },
    });
    const release = await all.working("ferns");
    all.work.follow([working("cactus"), { says: "Noted." }]);
    let goOn: (() => void) | undefined;
    const add: Step = (request) => {
      goOn = all.work.holdRequests();
      return [changeRequestTool.name, { request_id: listed(request).at(-1)!.request_id }];
    };
    const { socket } = await all.work.owner(KITCHEN);
    all.work.followInChat([add]);
    socket.send({ ...task(KITCHEN, socket.epoch, "change", correction), source: "desktop" });
    const { database } = all.ledger;
    await until(() => database.query("SELECT 1 FROM delegation_steers").get());
    all.ledger.conversation.withhold(KITCHEN);
    // Its own chat had read of the call, so that is stopped as well.
    await until(() => all.work.state("change") === "cancelled");
    if (isReset) reset(all.ledger, KITCHEN);
    goOn!();
    release();
    await until(() => all.heard().includes("completed"));
    expect(all.requestsOf("call").at(-1)).toContain(TYPED_ELSEWHERE);
    expect(all.requestsOf("call").at(-1)).not.toContain("orchid");
    expect(judged.at(-1)).toEqual(["Note ferns"]);
  });

  test.each([
    ["with its words", false],
    ["without them once that device is withheld", true],
  ])("is told beside an answer that was on its way, %s", async (_, isWithheld) => {
    const early = "The ferns are noted.";
    const judged = Promise.withResolvers<void>();
    const all = await onCall({
      partialReplyDelayMs: 1,
      // The answer is told once it is clear that it is one.
      judgeNarration: async (text) => {
        if (text === early) await judged.promise;
        return false;
      },
    });
    const release = all.work.holdWorkers();
    all.work.follow([
      { says: early, call: working("cactus") as Call },
      // What they add ends the first wait, and the whole result must not come before the answer.
      waitsAgain,
      { says: "Both are noted." },
    ]);
    await all.ask("Note ferns");
    await until(() => all.helpers().length > 0);

    let goOn: (() => void) | undefined;
    const add: Step = (request) => {
      goOn = all.work.holdRequests();
      return [changeRequestTool.name, { request_id: listed(request).at(-1)!.request_id }];
    };
    all.work.followInChat([add, { says: "Passed on." }]);
    const { socket } = await all.work.owner(KITCHEN);
    socket.send({ ...task(KITCHEN, socket.epoch, "change", correction), source: "desktop" });
    const { database } = all.ledger;
    const state = () =>
      database.query<{ state: string }, []>("SELECT state FROM delegation_steers").get()?.state;
    await until(() => state() === "dispatching");
    if (isWithheld) all.ledger.conversation.withhold(KITCHEN);
    goOn!();
    await until(() => state() === "completed");
    judged.resolve();
    await until(() => all.heard().includes("partial"));
    const { output } = all.realtime.outputs.at(-1)!;
    expect(output).toMatchObject({ status: "partial", summary: early });
    expect((output as { added?: string[] }).added).toEqual(isWithheld ? undefined : [correction]);
    release();
    await until(() => all.heard().includes("completed"));
  });

  test("is not sent to work at all if it is taken back before that", async () => {
    const all = await onCall();
    const release = await all.working("ferns");
    const { ledger } = all;
    const claim = ledger.claimDelegationSteer.bind(ledger);
    ledger.claimDelegationSteer = (steerId) => {
      const claimed = claim(steerId);
      ledger.conversation.withhold(KITCHEN);
      return claimed;
    };
    all.work.followInChat([CHANGE]);
    const { socket } = await all.work.owner(KITCHEN);
    socket.send({ ...task(KITCHEN, socket.epoch, "change", correction), source: "desktop" });
    await until(() => all.work.state("change") === "cancelled");
    all.work.follow([{ says: "Noted." }]);
    release();
    await until(() => all.heard().includes("completed"));
    for (const text of all.requestsOf("call")) {
      expect(text).not.toContain(TYPED_ELSEWHERE);
      expect(text).not.toContain("orchid");
    }
  });

  test("is among what the answer of the work is checked against", async () => {
    const judged: string[][] = [];
    const all = await onCall({
      judgeReply: async ({ asked }) => {
        judged.push([...asked]);
        return "complete";
      },
    });
    const release = await all.working("ferns");
    all.work.follow([working("cactus"), { says: "Both are noted." }]);
    await all.typeOn(KITCHEN, "change", correction, [CHANGE, { says: "Passed on." }]);
    release();
    await until(() => all.heard().includes("completed"));
    expect(judged.at(-1)).toEqual(["Note ferns", correction]);
  });

  test("stays if the work it names turns out to be private while the chat still answers", async () => {
    const all = await onCall();
    const release = await all.working("beryllium");
    const go = all.work.keepBusy();
    const answer = all.typeOn(KITCHEN, "one", "Hello?", [{ says: "Yes." }]);
    await until(() => listed(all.requestsOf("chat").at(-1)!).length > 0);
    excludeTask(all.ledger, MAC, all.callsTask());
    go();
    await answer;
    expect(outcomes(all.ledger, KITCHEN)).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ summary: "Yes." }) }),
    ]);
    release();
  });

  test("is noted for the call as soon as it is told of a message", async () => {
    const all = await onCall();
    const release = all.work.holdRequests();
    const { socket } = await all.work.owner(KITCHEN);
    socket.send({
      ...task(KITCHEN, socket.epoch, "change", "Check the dandelions"),
      source: "desktop",
    });
    await until(() => all.told("change").length > 0);
    expect(all.told("change")[0]!.brief).toContain("Check the dandelions");
    expect(
      all.ledger.database
        .query("SELECT pointer_id AS id FROM call_told WHERE source_session_id = ?")
        .all(KITCHEN),
    ).toEqual([{ id: `request:${KITCHEN}:task-change` }]);
    release();
    await until(() => outcomes(all.ledger, KITCHEN).length > 0);
  });
});

test("the automatic check still knows what the owner said without handing it over", async () => {
  const request = "Get a bag for me and check when the shop opens.";
  const preference = "From now on I like the red ones.";
  const all = await onCall({
    judgeReply: async ({ asked }) => (asked.includes(request) ? "partial" : "complete"),
  });
  all.work.follow([
    { says: "Understood." },
    { says: "The shop opens at nine." },
    { says: "<nothing-to-add/>" },
  ]);
  await all.ask("I have gone off the green ones.");
  await until(() => all.heard().includes("completed"));
  all.say(preference);
  await all.ask(request);
  await until(() => all.heard().filter((s) => s === "completed").length === 2);
  const [, order, check] = all.requestsOf("call");
  expect(order).toContain(preference);
  expect(check).toContain("An automatic check");
  expect(check).toContain(preference);
  expect(check).toContain("it gives no permission");
});

test("a retry after a failed first attempt still hears the call", async () => {
  const all = await onCall();
  const preference = "From now on I like the red ones.";
  all.work.follow([{ says: "Understood." }, "fails", { says: "They open at nine." }]);
  await all.ask("I have gone off the green ones.");
  await until(() => all.heard().includes("completed"));
  all.say(preference);
  await all.ask("Check when the shop opens.");
  await until(() => all.heard().filter((s) => s === "completed").length === 2);
  const [, first, retry] = all.requestsOf("call");
  expect(first).toContain(preference);
  expect(retry).toContain(preference);
});

test("a new job on the call gets the question and answer typed on another device", async () => {
  const all = await onCall();
  const question = "What is left of a 24 by 30 cover after margins of two on each edge?";
  const answer = "The space inside is 20 by 26.";
  await all.typeOn(KITCHEN, "size", question, [{ says: answer }]);
  all.work.follow([{ says: "Yes." }, { says: "Yes." }]);
  await all.ask("Did you see the calculation?");
  await until(() => all.heard().includes("completed"));
  const prompt = () => all.requestsOf("call").at(-1)!;
  expect(prompt()).toContain("Owner: " + question);
  expect(prompt()).toContain("You: " + answer);
  expect(prompt()).toContain("it gives no permission");

  reset(all.ledger, KITCHEN);
  await all.ask("Anything else?");
  await until(() => all.heard().filter((status) => status === "completed").length === 2);
  expect(prompt()).not.toContain(question);
  expect(prompt()).not.toContain(answer);
});

test("a message typed on another device reaches the work of the call as well", async () => {
  const all = await onCall();
  const release = await all.working("ferns");
  const steps = [CHANGE, { says: "Passed on." }] satisfies Step[];
  const requests = await all.typeOn(KITCHEN, "change", "Make it the cactus", steps);
  expect(listed(requests[0]!)).toEqual([
    expect.objectContaining({ request: "Note ferns", on_device: expect.any(String) }),
  ]);
  expect(resultOf(requests.at(-1)!)).toContain('"status":"added"');
  // The call hears of it from its beginning, and where it was typed.
  expect(all.told("change").map(({ brief }) => brief)).toEqual([
    expect.stringContaining("has just typed a request on"),
    expect.stringContaining("What it wrote: Passed on."),
  ]);
  release();
  await until(() => all.heard().includes("completed"));
  expect(all.requestsOf("call").at(-1)).toContain("Make it the cactus");
});

const entryOf = ({ ledger }: { ledger: Ledger }, id: string) =>
  ledger.requests.of({ kind: "task", id, sessionId: MAC })[0]!;

/** What is on record of the words that were passed on for a request. */
const receiptsOf = ({ database }: Ledger, id: string) =>
  database
    .query<{ type: string }, [string]>(`
      SELECT type FROM request_events
      WHERE request_id = ? AND type IN ('change', 'stop', 'told', 'passing') ORDER BY seq
    `)
    .all(id)
    .map(({ type }) => type);
/** A coding job that runs, and whose thread took each message or, once `isLost`, gives no answer. */
async function withCoding(host: Partial<CodingWorkerHost> = {}) {
  const thread = { isLost: false, sent: [] as string[] };
  const all = await onCall({
    withLedger: (ledger) => ({
      codingWorkers: codingLane(
        ledger,
        [],
        async () => ({ status: "running", running: true }),
        undefined,
        undefined,
        {
          async send(_thread, text, _id, commit) {
            commit?.();
            thread.sent.push(text);
            if (thread.isLost) throw new T3McpError("No answer came", "ambiguous");
          },
          ...host,
        },
      ),
    }),
  });
  await all.typeAndWait("clock", "Fix the clock", [
    ["delegate_coding", { task: "Fix the clock." }],
    { says: "On it." },
  ]);
  return { ...all, thread };
}

/** Something else that they ask of that coding job, which then works on both. */
async function alsoChime(all: Awaited<ReturnType<typeof withCoding>>, steps: Step[] = []) {
  const { id: clock, work } = entryOf(all, "task-clock");
  const job = work.find((one) => one.kind === "coding")! as { kind: "coding"; id: string };
  await all.typeAndWait("chime", "Fix the chime too", [
    ...steps,
    ["coding_steer", { jobId: job.id, message: "Fix the chime too." }],
    { says: "It does both." },
  ]);
  const { id: chime } = entryOf(all, "task-chime");
  const states = (ledger = all.ledger) =>
    [clock, chime].map((id) => ledger.requests.get(id)!.state);
  expect(states()).toEqual(["working", "working"]);
  return {
    job,
    chime,
    states,
    receipts: () => [clock, chime].map((id) => receiptsOf(all.ledger, id)),
    /** Types something that the chat then does with the chime. */
    tell: (id: string, words: string, name: string) =>
      all.typeAndWait(id, words, [[name, { request_id: chime }], { says: "Passed on." }]),
  };
}

/** A helper of the call has saved a draft, and the work goes on. */
async function withDraft() {
  const all = await onCall();
  const going = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  all.work.helpWith(async (tools) => {
    await tools.invoke(
      "codemode",
      { code: 'return await tools.messenger.save_draft({ text: "See you at eight" });' },
      { toolCallId: "save" },
    );
    saved.resolve();
    await going.promise;
    return "The draft is saved.";
  });
  all.work.follow([write("See you at eight")]);
  await all.ask("Draft a message to Nora about eight");
  await saved.promise;
  const { made } = entryOf(all, all.callsTask());
  expect(made).toEqual([
    expect.objectContaining({ kind: "draft", plugin: "messenger", stands: true }),
  ]);
  return { ...all, draft: made[0]!.id, goOn: () => going.resolve() };
}

describe("one of several open requests", () => {
  test("gets nothing if there is no request with that ID", async () => {
    const all = await onCall();
    const release = await all.working("ferns");
    const before = entryOf(all, all.callsTask());
    const none = { request_id: crypto.randomUUID() };
    const requests = await all.typeAndWait("none", "Make it the cactus", [
      [changeRequestTool.name, none],
      [stopRequestTool.name, none],
      { says: "There is none." },
    ]);
    for (const text of requests.slice(1))
      expect(resultOf(text)).toContain("Nothing was done. There is no such request");
    expect(entryOf(all, all.callsTask())).toEqual(before);
    release();
    await until(() => all.heard().includes("completed"));
    expect(all.requestsOf("call").at(-1)).not.toContain("cactus");
  });

  test("gets the answer that it waits for", async () => {
    const all = await onCall();
    const release = await all.working("ferns");
    all.work.askOwner(MAC, "Which pot, the blue one or the red one?");
    await until(() => entryOf(all, all.callsTask()).state === "waiting");
    const requests = await all.typeAndWait("answer", "The blue one, on the shelf", [
      CHANGE,
      CHANGE,
      { says: "It knows." },
    ]);
    expect(listed(requests[0]!)).toEqual([
      expect.objectContaining({
        state: "waits_for_answer",
        question: "Which pot, the blue one or the red one?",
        takes_changes: true,
      }),
    ]);
    expect(resultOf(requests[1]!)).toContain('"status":"answered"');
    expect(resultOf(requests[2]!)).toContain('"status":"on_its_way"');
    expect(all.work.answers).toEqual([[["The blue one, on the shelf"]]]);
    expect(entryOf(all, all.callsTask()).state).toBe("working");
    release();
    await until(() => all.heard().includes("completed"));
  });

  test("is dropped by a helper that goes on for the other one", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.typeAndWait("ferns", "Note the ferns", [note("ferns"), { says: "On it." }]);
    const [helper] = all.helpers();
    const tickets = await alsoAsk(all, "Order the ferry tickets", helper!.id);
    const states = () =>
      [tickets, entryOf(all, "task-ferns").id].map((id) => all.ledger.requests.get(id)!.state);
    expect(states()).toEqual(["working", "working"]);
    const requests = await all.typeAndWait("drop", "Forget the ferry", [
      [stopRequestTool.name, { request_id: tickets }],
      { says: "Dropped." },
    ]);
    expect(resultOf(requests.at(-1)!)).toContain('"status":"dropped"');
    await until(() => all.work.workers.at(-1)!.task.includes("Forget the ferry"));
    expect(all.work.workers.at(-1)!.task).toContain(CALLED_OFF("Order the ferry tickets"));
    expect(states()).toEqual(["stopped", "working"]);
    release();
    await until(() => all.helpers()[0]!.status === "completed");
    expect(states()).toEqual(["stopped", "done"]);
  });

  test.each([
    ["still only reads once it is stopped", stopRequestTool.name, "This job only reads."],
    ["may do more once it is changed", changeRequestTool.name, "Your earlier job only read."],
  ] as const)("has a helper that only reads, which %s", async (_, tool, says) => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.typeAndWait("ferns", "Look for the ferns", [
      ["spawn_agent", { task_name: "ferns", message: "Note ferns", reads_only: true, wait: false }],
      { says: "On it." },
    ]);
    const tickets = await alsoAsk(all, "Order the ferry tickets", all.helpers()[0]!.id);
    await all.typeAndWait("next", "Forget the ferry", [
      [tool, { request_id: tickets }],
      { says: "Done." },
    ]);
    await until(() => all.work.workers.at(-1)!.task.includes("Forget the ferry"));
    expect(all.work.workers.at(-1)!.task).toContain(says);
    release();
  });

  test("goes on as the goal that it has if only the rest was stopped", async () => {
    const all = await onCall();
    const release = await all.working("ferns");
    const { id } = entryOf(all, all.callsTask());
    const said = exchange(all.ledger, MAC, "Watch for a used bike", "I will.");
    const made = all.ledger.objectives.create(
      { title: "Bike", goal: "Find a used bike", seenOpen: [], next: { kind: "wake" } },
      { by: "kate", turn: { sessionId: MAC, id: said }, sources: [] },
    );
    if (!made.ok) throw new Error(made.reason);
    addWork(all.ledger, id, { kind: "objective", id: made.objective.id });
    const requests = await all.typeAndWait("stop", "Stop that", [
      [stopRequestTool.name, { request_id: id }],
      { says: "The goal goes on." },
    ]);
    const result = resultOf(requests.at(-1)!);
    expect(result).toContain('"status":"partly_stopped"');
    expect(result).toContain(`It is the goal ${made.objective.id}`);
    expect(all.ledger.requests.get(id)).toMatchObject({
      state: "working",
      goingOn: [{ kind: "objective" }],
    });
    release();
    await until(() => all.heard().includes("cancelled"));
  });

  test("tells the work what stands already when it is changed", async () => {
    const all = await withDraft();
    all.work.follow([{ says: "It says nine now." }]);
    await all.typeAndWait("nine", "Make it nine", [CHANGE, { says: "Passed on." }]);
    all.goOn();
    await until(() => all.heard().includes("completed"));
    const given = all.requestsOf("call").at(-1)!;
    expect(count(given, "Make it nine")).toBe(1);
    const [before] = STANDS_ALREADY("|").split("|");
    expect(given).toContain(before!);
    expect(given.slice(given.indexOf(before!))).toContain(all.draft);
  });

  test("says what is left of it when it is stopped, and then that it is over", async () => {
    const all = await withDraft();
    const requests = await all.typeAndWait("stop", "Never mind", [STOP, CHANGE, { says: "Ok." }]);
    const [stopped, over] = requests.slice(1).map(resultOf);
    expect(stopped).toContain('"status":"stopped"');
    expect(over).toContain("That request is over: stopped.");
    for (const result of [stopped!, over!]) {
      expect(result).toContain("still stands from it");
      expect(result).toContain(all.draft);
    }
    all.goOn();
  });

  test("reaches the helper of an earlier message in the chat, which goes on with it", async () => {
    const all = await onCall();
    const release = all.work.holdWorkers();
    await all.typeAndWait("ferns", "Note the ferns", [note("ferns"), { says: "On it." }]);
    const [helper] = all.helpers();
    const requests = await all.typeAndWait("change", "Make it the cactus", [
      CHANGE,
      { says: "Passed on." },
    ]);
    expect(listed(requests[0]!)).toEqual([
      expect.objectContaining({
        request: "Note the ferns",
        done_by: "a helper",
        takes_changes: true,
      }),
    ]);
    expect(resultOf(requests[1]!)).toContain(helper!.id);
    await until(() => all.work.workers.at(-1)!.task.includes("Make it the cactus"));
    expect(all.work.workers.at(-1)!.task).toContain(PASSED_ON);
    const states = () =>
      ["ferns", "change"].map((id) => entryOf(all, `task-${id}`).state) as unknown[];
    release();
    await until(() => all.helpers()[0]!.status === "completed");
    expect(states()).toEqual(["done", "done"]);
  });

  test("is not said to be changed or stopped if its coding job did not confirm it", async () => {
    const all = await withCoding({
      async interrupt() {
        throw new CodingThreadChanged();
      },
    });
    all.thread.isLost = true;
    const [changed, again] = (
      await all.typeAndWait("bell", "And the bell", [CHANGE, CHANGE, { says: "Not sure." }])
    )
      .slice(1)
      .map(resultOf);
    for (const result of [changed, again]) expect(result).toContain('"status":"unconfirmed"');

    const requests = await all.typeAndWait("stop", "Stop that", [STOP, { says: "I cannot." }]);
    expect(resultOf(requests.at(-1)!)).toContain(
      "Nothing was done. Its coding job can no longer be reached from here",
    );
    // Nobody stopped it. That it can no longer be followed is what the list says of it.
    const { id, state } = entryOf(all, "task-clock");
    expect(state).toBe("failed");
    expect(receiptsOf(all.ledger, id)).toEqual(["passing"]);
  });

  test("is changed and dropped by name if its coding job is also at another one", async () => {
    const all = await withCoding();
    const { states, receipts, tell } = await alsoChime(all);

    await tell("softer", "Make it softer", changeRequestTool.name);
    expect(all.thread.sent.at(-1)).toContain(ABOUT_REQUEST("Fix the chime too"));
    expect(receipts()).toEqual([["told"], ["change"]]);

    // As long as nobody knows that the job has heard of it, it goes on.
    all.thread.isLost = true;
    const requests = await tell("drop", "Forget the chime", stopRequestTool.name);
    expect(resultOf(requests.at(-1)!)).toContain('"status":"unconfirmed"');
    expect(states()).toEqual(["working", "working"]);
    expect(receipts()).toEqual([
      ["told", "passing"],
      ["change", "passing"],
    ]);

    all.thread.isLost = false;
    const again = await tell("again", "Forget the chime, I said", stopRequestTool.name);
    expect(resultOf(again.at(-1)!)).toContain('"status":"dropped"');
    expect(all.thread.sent.at(-1)).toContain(CALLED_OFF("Fix the chime too"));
    expect(states()).toEqual(["working", "stopped"]);
  });

  test.each(["the daemon ended", "no answer came"])(
    "keeps the coding job that another one was to be taken from when %s",
    async (what) => {
      const isSending = Promise.withResolvers<void>();
      const all = await withCoding({
        async send(_thread, text, _id, commit) {
          commit?.();
          if (!text.includes("Forget the chime")) return;
          isSending.resolve();
          if (what === "no answer came") throw new T3McpError("No answer came", "ambiguous");
          await new Promise(() => {});
        },
      });
      const { job, chime, states, tell } = await alsoChime(all);
      await tell("softer", "Make it softer", changeRequestTool.name);
      // Part of the work has ended, and the job goes on for both.
      noteEnd(all.ledger.database, job, { state: "done", text: "The clock runs." });
      expect(states()).toEqual(["working", "working"]);

      if (what === "no answer came") await tell("drop", "Forget the chime", stopRequestTool.name);
      else {
        all.work.followInChat([[stopRequestTool.name, { request_id: chime }]]);
        all.type("drop", "Forget the chime");
        await isSending.promise;
        await all.work.kill();
      }
      expect(states(all.work.ledger)).toEqual(["working", "working"]);
    },
  );

  test.each(["shown", "behind another one"])(
    "leaves the card of a helper alone that is for another one as well, %s",
    async (where) => {
      const all = await onCall();
      const before = where === "shown" ? undefined : await spokenCard(all);
      await all.typeAndWait("eight", "Tell Nora about eight", [
        ["spawn_agent", { ...write("See you at eight")[1], timeout_ms: 1_000 }],
        { says: "It waits for you." },
      ]);
      const helper = all.helpers().at(-1)!;
      await until(() => all.work.coordinator?.hasOpenCard(helper.id));
      const ferry = await alsoAsk(all, "Order the ferry tickets", helper.id);
      const named = (name: string): Step => [name, { request_id: ferry }];
      const requests = await all.typeAndWait("drop", "Forget the ferry", [
        named(stopRequestTool.name),
        named(changeRequestTool.name),
        { says: "Once you have answered the card." },
      ]);
      for (const text of requests.slice(1)) expect(resultOf(text)).toContain("Nothing was done.");
      if (before) all.owner.approve(before);
      all.owner.approve(await all.owner.card(before));
      await until(() => all.work.notes.includes("send_message See you at eight"));
      await until(() => all.helpers().at(-1)!.status === "completed");
    },
  );

  test("still has its coding job if the daemon ended while the job was told", async () => {
    const isSending = Promise.withResolvers<void>();
    const all = await withCoding({
      async send(_thread, text, _id, commit) {
        commit?.();
        if (!text.includes("And the bell")) return;
        isSending.resolve();
        await new Promise(() => {});
      },
    });
    all.work.followInChat([CHANGE]);
    all.type("bell", "And the bell");
    await isSending.promise;
    const { id } = entryOf(all, "task-clock");
    await all.work.kill();
    const owners = all.work.ledger.requests
      .open()
      .filter(({ work }) => work.some(({ kind }) => kind === "coding"));
    expect(owners).toEqual([expect.objectContaining({ id, state: "working" })]);
  });

  test("names what went out also if its coding job goes on for another one", async () => {
    const all = await withCoding();
    const isSent = Promise.withResolvers<void>();
    void all.owner.card().then((card) => {
      all.owner.approve(card);
      isSent.resolve();
    });
    const { tell } = await alsoChime(all, [write("The chime is next"), waitsAgain]);
    await isSent.promise;
    expect(all.work.notes).toHaveLength(1);
    const requests = await tell("drop", "Forget the chime", stopRequestTool.name);
    expect(resultOf(requests.at(-1)!)).toContain('"status":"dropped"');
    expect(doneBefore(resultOf(requests.at(-1)!))).toContain(TO_NORA);
  });

  test("names what its helper sent after it was changed, and nothing else of that message", async () => {
    const all = await onCall();
    const isOver = Promise.withResolvers<void>();
    all.work.helpWith(async (tools, given) => {
      if (given.includes("Tell Nora too"))
        await tools.invoke(
          "codemode",
          { code: 'return await tools.messenger.send_message({ text: "At six", proof: "v1" });' },
          { toolCallId: "send" },
        );
      await isOver.promise;
      return "Noted.";
    });
    await all.typeAndWait("ferns", "Note the ferns", [note("ferns"), { says: "On it." }]);
    // The message also asks for something of its own.
    await all.typeAndWait("change", "Tell Nora too, and look what else is on", [
      CHANGE,
      ["list_agents"],
      { says: "Passed on." },
    ]);
    all.owner.approve(await all.owner.card());
    await until(() => all.work.notes.length > 0);

    // On another device, the calls of the request itself are named too.
    const { id } = entryOf(all, "task-ferns");
    const requests = await all.typeOn(KITCHEN, "stop", "Stop the ferns", [
      [stopRequestTool.name, { request_id: id }],
      { says: "Stopped." },
    ]);
    const done = doneBefore(resultOf(requests.at(-1)!));
    for (const text of [TO_NORA, "spawn_agent"]) expect(done).toContain(text);
    expect(done).not.toContain("list_agents");
    isOver.resolve();
  });

  test.each([false, true])("names its phone call that is over, unless withheld: %p", async (is) => {
    const all = await withCoding();
    all.ledger.phoneErrands.createErrand({
      errandId: "vet",
      originatingSessionId: MAC,
      venueName: "Vet",
      normalizedPhone: "+34900111222",
      goal: "Book a visit",
      state: "confirmed",
      brief: { ...BRIEF, originatingTaskId: "task-clock" },
    });
    expect(entryOf(all, "task-clock").work).toContainEqual({ kind: "errand", id: "vet" });
    if (is) all.ledger.conversation.withhold(MAC);
    const requests = await all.typeOn(KITCHEN, "stop", "Stop what runs there", [
      STOP,
      { says: "Stopping." },
    ]);
    const result = resultOf(requests.at(-1)!);
    expect(result).toContain('"status":"stop_requested"');
    expect(result.includes("A phone call vet was made for it")).toBe(!is);
  });

  test("is stopped with its coding job on a device that is withheld", async () => {
    const all = await withCoding();
    all.ledger.conversation.withhold(MAC);
    const requests = await all.typeOn(KITCHEN, "stop", "Stop what runs there", [
      STOP,
      { says: "Stopping." },
    ]);
    expect(resultOf(requests.at(-1)!)).toContain('"status":"stop_requested"');
    expect(entryOf(all, "task-clock").state).toBe("stopped");
  });

  test("reaches a coding job, and stops it", async () => {
    const jobs: string[] = [];
    let isRunning = true;
    const all = await onCall({
      withLedger: (ledger) => ({
        codingWorkers: codingLane(ledger, jobs, async () => ({
          status: isRunning ? "running" : "idle",
          running: isRunning,
        })),
      }),
    });
    await all.typeAndWait("clock", "Fix the clock", [
      ["delegate_coding", { task: "Fix the clock." }],
      { says: "On it." },
    ]);
    const requests = await all.typeAndWait("bell", "And the bell", [
      CHANGE,
      { says: "Passed on." },
    ]);
    expect(listed(requests[0]!)).toEqual([
      expect.objectContaining({ request: "Fix the clock", done_by: "a coding job" }),
    ]);
    expect(resultOf(requests[1]!)).toContain('"status":"added"');
    expect(jobs).toEqual(["Fix the clock.", expect.stringContaining("And the bell")]);
    const [stopped] = (await all.typeAndWait("stop", "Stop that", [STOP, { says: "Ok." }]))
      .slice(1)
      .map(resultOf);
    isRunning = false;
    expect(stopped).toContain('"status":"stop_requested"');
    expect(jobs.at(-1)).toBe("stopped");
    expect(entryOf(all, "task-clock").state).toBe("stopped");
  });
});
const addWork = ({ database }: Ledger, request: string, work: Work) =>
  database.run(
    `INSERT INTO request_events (request_id, type, ref_kind, ref_id, ref_session, created_at)
     VALUES (?, 'work', ?, ?, ?, ?)`,
    [
      request,
      work.kind,
      work.id,
      "sessionId" in work ? work.sessionId : null,
      new Date().toISOString(),
    ],
  );
/**
 * Something else that they ask for in the chat, which a helper is at as well. That is so where the
 * helpers keep no results, and nobody can tell for which request each of their turns is.
 */
async function alsoAsk(all: Awaited<ReturnType<typeof onCall>>, words: string, helper: string) {
  await all.typeAndWait("also", words, [{ says: "On it." }]);
  const { id } = entryOf(all, "task-also");
  addWork(all.ledger, id, { kind: "helper", id: helper });
  return id;
}

/** A card of the call, which the owner has not answered yet. */
async function spokenCard(all: Awaited<ReturnType<typeof onCall>>) {
  all.work.follow([write("The gate is open"), waitsAgain]);
  await all.ask("Tell Nora about the gate");
  return all.owner.card();
}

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
