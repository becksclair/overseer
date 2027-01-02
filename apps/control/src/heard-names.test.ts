/** What is known of a name that was only heard on a call: as it is written down, and afterwards. */
import { expect, spyOn, test } from "bun:test";
import type { OperatorAction, OperatorContract } from "@overseer/operator-contract";
import {
  HIDDEN_QUESTION,
  type FunctionCall,
  type OpenAiLiveGateway,
} from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { connect, daemonParts, outcomes, SETTINGS, useBrainDaemon } from "./brain-driver-daemon.ts";
import { developmentCollective, task } from "./brain-driver-fixture.ts";
import { buildDeterministicCallEpisode, refineCallEpisodeWithBrain } from "./call-episodes.ts";
import type { HindsightBackgroundItem } from "./hindsight-capture.ts";
import { configureHindsight } from "./hindsight-daemon.ts";
import type { HindsightMemory } from "./hindsight-memory.ts";
import { RecallPages } from "./hindsight-recall.ts";
import { runningTask, SESSION } from "./interrupted-task-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { formatHindsightMemories, noteTold, type ToldTimes } from "./live-context-briefing.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { AFTER_HIDDEN_QUESTION, HEARD, HEARD_IN_PUBLIC, HEARD_TOO } from "./source-facts.ts";
import { REPLY_IS_FOR_VOICE } from "./voice-note.ts";

useBrainDaemon();

const scope = { sessionId: SESSION, threadGeneration: 1 };
const isCurrent = () => true;

/** A daemon with a call that is up, where the owner can speak or type. */
async function conversation(persona?: string) {
  const { fixture, openLedger, start } = await daemonParts(() => ({ kind: "admin" }));
  const ledger = openLedger("brain");
  if (persona)
    ledger.startSessionConnection(SESSION, "openai", "desktop", {
      ...SETTINGS,
      persona_id: persona,
    });
  let lastHiddenReply: ReturnType<OpenAiLiveGateway["lastHiddenReply"]>;
  const { runtime } = await start(ledger, undefined, true, undefined, undefined, {
    openAiRealtime: Object.assign(new FakePhoneRealtime(), {
      lastHiddenReply: (sessionId: string) => (sessionId === SESSION ? lastHiddenReply : undefined),
    }),
  });
  const type = persona ? "resume" : "start";
  const owner = await connect(runtime.port!, SESSION, { type, owner: "desktop" });
  await openCall(runtime, SESSION, owner.epoch, { sessionChannel: "standard" });
  let asked = 0;
  /** What the operator was told with the words. */
  const told = async (words: string) => {
    asked++;
    await until(() => outcomes(ledger, SESSION).length === asked);
    return fixture.requests.find(({ lastUserText }) => lastUserText === words)!.deviceContext;
  };
  return {
    fixture,
    ledger,
    async says(words: string, of: Pick<FunctionCall, "afterHiddenQuestion"> = {}) {
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: SESSION,
        providerSessionId: `rtc_${SESSION}`,
        providerCallId: words,
        name: "delegate_to_operator",
        instruction: words,
        ...of,
      });
      return told(words);
    },
    /** What was said on the call before. */
    turn: (role: "user" | "assistant", text: string, startMs: number, of = {}) =>
      runtime.recordVoiceTurn({
        voiceSessionId: SESSION,
        providerSessionId: `rtc_${SESSION}`,
        role,
        text,
        startMs,
        sources: [],
        ...of,
      }),
    /** The voice says something private. The assistant's turn at `nextMs` is the first one after. */
    saysInPrivate(nextMs?: number) {
      const next = { providerSessionId: `rtc_${SESSION}`, role: "assistant" as const };
      lastHiddenReply = nextMs === undefined ? {} : { next: { ...next, startMs: nextMs } };
    },
    types(words: string) {
      owner.send(task(SESSION, owner.epoch, `typed-${asked}`, words));
      return told(words);
    },
    async [Symbol.asyncDispose]() {
      owner.close();
      await runtime.close();
      ledger.close();
    },
  };
}

test("what is spoken is marked as heard, request and addition, and what is typed meanwhile is not", async () => {
  const typed = "Tell Odile that the frame is ready";
  const running = await runningTask();
  try {
    await running.add("Also remind me to call Andre");
    running.owner.send(task(SESSION, running.owner.epoch, "typed", typed));
    running.fixture.resume();
    await until(() => outcomes(running.ledger, SESSION).length === 2);
    const told = (words: string) =>
      running.fixture.requests.find(({ lastUserText }) => lastUserText === words)!.deviceContext;
    expect(running.fixture.requests[0]!.deviceContext).toEndWith(HEARD);
    // Said in full once. After that only that it holds for these words too.
    expect(told("Also remind me to call Andre")).toEndWith(HEARD_TOO);
    expect(told("Also remind me to call Andre")).not.toContain(HEARD);
    expect(told(typed)).not.toContain(HEARD);
    expect(told(typed)).not.toContain(HEARD_TOO);
  } finally {
    await running.close();
  }
});

test("a request from a call says who gets the reply, also when it is sent back for an empty one", async () => {
  await using talk = await conversation();
  expect(await talk.says("(no reply)")).toContain(REPLY_IS_FOR_VOICE);
  const [asked, sentBack] = talk.fixture.requests;
  expect(talk.fixture.requests).toHaveLength(2);
  expect(sentBack!.lastUserText).not.toBe(asked!.lastUserText);
  expect(sentBack!.deviceContext).toContain(REPLY_IS_FOR_VOICE);
  expect(outcomes(talk.ledger, SESSION)).toMatchObject([{ type: "TaskCompleted" }]);
  expect(await talk.types("Where is the ferry now?")).not.toContain(REPLY_IS_FOR_VOICE);
});

test("the operator learns that a yes may be to a question it is not shown", async () => {
  await using talk = await conversation();
  const isYes = { afterHiddenQuestion: true } as const;
  talk.turn("assistant", "Shall I send Nora that you are coming on Friday?", 100);
  talk.turn("user", "Yes, please.", 200, isYes);
  expect(await talk.says("Yes, please.", isYes)).toEndWith(AFTER_HIDDEN_QUESTION);
  const { userBlocks } = talk.fixture.requests.find(
    ({ lastUserText }) => lastUserText === "Yes, please.",
  )!;
  const places = ["Shall I send Nora", HIDDEN_QUESTION, "Yes, please."].map((part) =>
    userBlocks.join().lastIndexOf(part),
  );
  expect(userBlocks.join()).toContain("spoken sentences");
  expect(places).not.toContain(-1);
  expect(places).toEqual(places.toSorted((a, b) => a - b));
  expect(await talk.says("Book the ferry")).not.toContain(AFTER_HIDDEN_QUESTION);
});

test("the operator is shown where the voice said something private, however long ago", async () => {
  await using talk = await conversation();
  talk.turn("user", "Do you like the colour?", 300, { afterHiddenQuestion: true });
  talk.turn("assistant", "I do. Shall I delete the old shopping list?", 400);
  talk.turn("user", "Yes, please.", 500, {
    afterHiddenQuestion: true,
    hiddenBefore: { providerSessionId: `rtc_${SESSION}`, role: "user", startMs: 300 },
  });
  // Known by now to be to what the voice asked last.
  expect(await talk.says("Yes, please.")).not.toContain(AFTER_HIDDEN_QUESTION);
  const sent = talk.fixture.requests.at(-1)!.userBlocks.join();
  expect(sent.split(HIDDEN_QUESTION)).toHaveLength(2);
  expect(sent.indexOf(HIDDEN_QUESTION)).toBeLessThan(sent.indexOf("Do you like the colour?"));
});

test("a yes typed during the call comes with what was said there, if part of it was private", async () => {
  await using talk = await conversation();
  talk.turn("assistant", "Shall I send Nora that you are coming on Friday?", 100);
  talk.turn("user", "What does that say?", 200, { visual: true });
  const typed = async (words: string) => {
    const known = await talk.types(words);
    const { userBlocks } = talk.fixture.requests.findLast(
      ({ lastUserText }) => lastUserText === words,
    )!;
    return { known, said: userBlocks.join() };
  };
  const plain = await typed("Book the ferry");
  expect(plain.known).not.toContain(AFTER_HIDDEN_QUESTION);
  expect(plain.said).not.toContain("Shall I send Nora");
  // Nothing was said after it, so it stands last, also if an earlier one has its own place.
  talk.saysInPrivate();
  const { known, said } = await typed("Yes, please");
  expect(known).toEndWith(AFTER_HIDDEN_QUESTION);
  // They read the answer in the chat, so it is not asked for in the style of the call.
  expect(said).not.toContain("spoken sentences");
  expect(said).not.toContain("What does that say?");
  expect(said.indexOf("Shall I send Nora")).toBeGreaterThan(-1);
  expect(said.indexOf("Shall I send Nora")).toBeLessThan(said.indexOf(HIDDEN_QUESTION));

  // What the voice has asked since stands after it, so the operator can tell what the yes is to.
  talk.turn("assistant", "Shall I order the lamp?", 300);
  talk.saysInPrivate(300);
  const later = await typed("Yes, do");
  expect(later.known).toEndWith(AFTER_HIDDEN_QUESTION);
  expect(later.said.split(HIDDEN_QUESTION)).toHaveLength(2);
  expect(later.said.indexOf(HIDDEN_QUESTION)).toBeLessThan(later.said.indexOf("the lamp"));
});

test("an addition that may answer something private comes with what was said on the call", async () => {
  const running = await runningTask();
  const afterHiddenQuestion = true;
  const turn = (role: "user" | "assistant", text: string, startMs: number, of = {}) =>
    running.runtime.recordVoiceTurn({
      voiceSessionId: SESSION,
      providerSessionId: `rtc_${SESSION}`,
      role,
      text,
      startMs,
      sources: [],
      ...of,
    });
  try {
    turn("assistant", "Shall I read you the small print?", 50);
    turn("user", "Let me think.", 100, { afterHiddenQuestion });
    turn("assistant", "Shall I delete the old shopping list?", 200);
    await running.add("Yes, please.", { afterHiddenQuestion });
    running.fixture.resume();
    await until(() => outcomes(running.ledger, SESSION).length === 1);
    const sent = (words: string) =>
      running.fixture.requests.find(({ lastUserText }) => lastUserText === words)!;
    const said = sent("Yes, please.").userBlocks.join();
    expect(sent("Yes, please.").deviceContext).toEndWith(AFTER_HIDDEN_QUESTION);
    expect(said.indexOf(HIDDEN_QUESTION)).toBeGreaterThan(-1);
    expect(said.indexOf(HIDDEN_QUESTION)).toBeLessThan(said.indexOf("Shall I delete the old"));
    expect(said).not.toContain("small print");
  } finally {
    await running.close();
  }
});

test.each(["kate-public", "marta-public"])(
  "%s hears that a spoken request was heard, and nothing of where the owner keeps names",
  async (persona) => {
    await using talk = await conversation(persona);
    expect(talk.ledger.personaSnapshot(SESSION).id).toBe(persona);
    const told = await talk.says("Tell me a story about Andre");
    expect(told).toEndWith(HEARD_IN_PUBLIC);
    expect(told).not.toMatch(/contact|chat|note/u);
    expect(await talk.types("And one about Odile")).not.toContain(HEARD_IN_PUBLIC);
  },
);

test("a new name can be saved as heard, and the owner's correction reaches the reminder, spoken or typed", async () => {
  await using talk = await conversation();
  const { fixture, ledger } = talk;
  const titles = () => ledger.reminders.scheduled().map(({ title }) => title);
  const reword = (title: string) => {
    const { id: reminderId, revision } = ledger.reminders.scheduled()[0]!;
    return { reminderId, revision, title };
  };

  fixture.callToolFor("Remind me tomorrow at 18:00 to call Andre", "save_reminder", {
    title: "Call Andre (name as heard)",
    dueAt: new Date(Math.ceil(Date.now() / 1000) * 1000 + 86_400_000).toISOString(),
    timezone: "UTC",
    asksFor: "new",
    settledBy: "18:00",
  });
  expect(await talk.says("Remind me tomorrow at 18:00 to call Andre")).toEndWith(HEARD);
  expect(titles()).toEqual(["Call Andre (name as heard)"]);

  fixture.callToolFor("No, Andra", "change_reminder", reword("Call Andra (name as heard)"));
  await talk.says("No, Andra");
  expect(titles()).toEqual(["Call Andra (name as heard)"]);

  fixture.callToolFor("It is spelled Ondra", "change_reminder", reword("Call Ondra"));
  expect(await talk.types("It is spelled Ondra")).not.toContain(HEARD);
  expect(titles()).toEqual(["Call Ondra"]);
});

type Saved = { text: string; event_time: string };
/** Memory that gives back whatever was saved, in the order that the test asks for. */
function remembering(ledger: Ledger) {
  const { environment, records, transport, ...peer } = developmentCollective();
  const bank_id = environment.OVERSEER_HINDSIGHT_DEV_BANK_ID;
  let best: string[] = [];
  /** How the service writes the time of a record. */
  let writtenAs: ((time: string) => string) | undefined;
  const saved = { ...peer, environment, records, transport };
  const memory = configureHindsight(
    ledger.database,
    environment,
    () => {
      throw new Error("Unexpected capture error");
    },
    "development",
    async (url, init) => {
      if (!url.endsWith("/recall")) return saved.transport(url, init);
      const domain = "private:kate-dev";
      const rest = records.map(({ text }) => text).filter((text) => !best.includes(text));
      const items = [...best, ...rest].map((text) => {
        const found = records.find((one) => one.text === text)! as unknown as Saved;
        const time = found.event_time;
        const record = JSON.stringify({ ...found, event_time: writtenAs?.(time) ?? time });
        return {
          text: `SOURCE PROVENANCE\n${record}\nSynthetic byline.\nORIGINAL CONTENT\n${text}`,
          domain,
          owner: "kate-dev",
        };
      });
      return Response.json({ bank_id, viewer: "kate-dev", domains: [domain], items });
    },
  )!;
  return {
    memory,
    writeTime: (written?: (time: string) => string) => void (writtenAs = written),
    async save() {
      await memory.capture(
        scope,
        ({ sessionId: voiceSessionId, threadGeneration }, after, limit) =>
          ledger.brainTranscripts.readPage({ voiceSessionId, threadGeneration }, after, limit),
        isCurrent,
      );
      await memory.captureSpeech(scope, isCurrent, () => undefined);
    },
    /** What the operator gets for a query, with the best match first. */
    async recall(...matches: string[]) {
      best = matches;
      const bound = memory.bind({
        scope,
        trigger: "read-only",
        isCurrent,
        claimRetain: () => false,
      });
      const reply = await bound.invoke("memory_recall", { query: "Who is it?" });
      if (reply.kind !== "recall") throw new Error(JSON.stringify(reply));
      return reply.value.results.map(({ text, heard, eventTime }) => ({ text, heard, eventTime }));
    },
  };
}

test("a memory says that it was heard, the later correction comes with it, and it is silent once the call is gone", async () => {
  await using talk = await conversation();
  const { ledger } = talk;
  const { memory, save, recall, writeTime } = remembering(ledger);
  // Two people with similar names: one was typed, one only heard. Memory gives both as they are.
  await talk.types("Marthe has the studio above mine");
  await talk.says("Marta wants the blue print");
  const spoken = "voice:synthetic-call:user:1";
  ledger.appendEvent(SESSION, ledger.currentSessionConnection(SESSION)!.connectionEpoch, {
    eventId: spoken,
    source: "openai",
    ingestionPolicy: "eligible",
    createdAt: "2026-03-04T10:00:00.000Z",
    type: "UserTurnFinal",
    payload: { turnId: spoken, text: "Oh, and Andre rang" },
  });
  await talk.types("It was Ondra who rang, not Andre");
  await save();

  const found = await recall("Oh, and Andre rang", "Marthe has the studio above mine");
  // The search decides the order. Which of the two is right is for the model to see.
  expect(found.slice(0, 2)).toMatchObject([
    { text: "Oh, and Andre rang", heard: true },
    { text: "Marthe has the studio above mine", heard: undefined },
  ]);
  expect(found).toContainEqual(
    expect.objectContaining({ text: "Marta wants the blue print", heard: true }),
  );
  const correction = found.find(({ text }) => text === "It was Ondra who rang, not Andre")!;
  expect(correction.heard).toBeUndefined();
  expect(Date.parse(correction.eventTime!)).toBeGreaterThan(Date.parse(found[0]!.eventTime!));

  // The mark holds however the memory service writes the time.
  for (const [at, isHeard] of [
    ["2026-03-04T10:00:00Z", true],
    ["2026-03-04T11:00:00.000+01:00", true],
    ["2026-03-04T10:00:01.000Z", undefined],
    ["yesterday", undefined],
  ] as const) {
    writeTime((time) => (time === "2026-03-04T10:00:00.000Z" ? at : time));
    expect((await recall("Oh, and Andre rang"))[0]!.heard).toBe(isHeard);
  }
  writeTime();

  ledger.database.query("DELETE FROM session_events WHERE event_id = ?").run(spoken);
  const later = (await recall()).find(({ text }) => text === "Oh, and Andre rang")!;
  expect(later.heard).toBeUndefined();
  await memory.close();
});

const said = (text: string, minute: number, heard?: true): HindsightBackgroundItem => ({
  text,
  domain: "private:kate",
  sourceRole: "user",
  eventTime: `2026-03-04T10:${minute}:00.000Z`,
  ...(heard && { heard }),
});

const memories = [
  said("Andre rang", 20, true),
  said("The frame is blue", 10),
  said("It was Ondra who rang", 30),
  said("The lamp is green", 10),
];

test("on a call, memories keep their order and dates, and an older one says what did not fit", () => {
  const lines = (maxBytes: number, locale?: "es-ES") =>
    formatHindsightMemories(memories, { maxBytes, locale, timeZone: "Europe/Madrid" }).map(
      ({ text }) => text,
    );
  const isLeft = "something Bex said later did not fit here";
  const heard = "(memory; the owner said; heard on a call, spelled by ear; 2026-03-04 11:20:00";
  expect(lines(100)).toEqual([
    `${heard}) Andre rang`,
    "(memory; 2026-03-04 11:10:00) The frame is blue",
    "(memory; 2026-03-04 11:30:00) It was Ondra who rang",
  ]);
  expect(lines(60)).toEqual([
    `${heard}; ${isLeft}) Andre rang`,
    `(memory; 2026-03-04 11:10:00; ${isLeft}) The frame is blue`,
  ]);
  expect(lines(30, "es-ES")).toEqual([
    "(recuerdo; lo dijo la persona propietaria; oído en una llamada, escrito como sonó; 2026-03-04 11:20:00; algo que Bex dijo después no cabía aquí) Andre rang",
  ]);
  // It is the same memory in another place, and with or without room for the rest.
  const [short, long] = [30, 1_800].map(
    (maxBytes) => formatHindsightMemories(memories, { maxBytes })[0]!,
  );
  expect(short!.version).toBe(
    `(memory; the owner said; heard on a call, spelled by ear) Andre rang ${Date.parse(memories[0]!.eventTime!)}`,
  );
  expect(short!.version).toBe(long!.version);
  expect(short!.key).toBe(long!.key);
  const exclude = toldBy([short!]);
  expect(formatHindsightMemories([memories[0]!], { exclude })).toEqual([]);
});

/** What a call knows that was told these. */
const toldBy = (items: Parameters<typeof noteTold>[1]) => {
  const told: ToldTimes = new Map();
  noteTold(told, items);
  return told;
};

const texts = (
  items: HindsightBackgroundItem[],
  options: Parameters<typeof formatHindsightMemories>[1],
) => formatHindsightMemories(items, { timeZone: "UTC", ...options }).map(({ text }) => text);

test("a full call brief keeps a claim with its correction or skips both for the next hit", () => {
  const first = { entry: 1, text: "The studio is open." };
  const old = { entry: 2, text: "Class on Monday.", later: [4] };
  const next = { entry: 3, text: "Take clay." };
  const correction = { entry: 4, text: "No, Thursday instead.", sourceRole: "user" as const };
  const items = [first, old, next, correction];
  const withRoomFor = (...rows: { text: string }[]) => {
    const maxBytes = Buffer.byteLength(rows.map(({ text }) => `- (memory) ${text}`).join("\n"));
    return texts(items, { maxItems: 3, maxBytes });
  };
  expect(withRoomFor(...items)).toEqual([
    "(memory) The studio is open.",
    "(memory) Class on Monday.",
    "(memory) No, Thursday instead.",
    "(memory) Take clay.",
  ]);
  expect(withRoomFor(first, old, next)).toEqual([
    "(memory) The studio is open.",
    "(memory) Take clay.",
  ]);
});

test("on a call, only the best matches count, and what was told before is not replaced by a worse one", () => {
  const items = [...memories, { text: "Bex likes tea", domain: "relationship:kate" }];
  const [first] = texts(items, { maxItems: 1 });
  // Something always ranks further down, so it is neither told nor mentioned.
  expect(first).toBe(
    "(memory; the owner said; heard on a call, spelled by ear; 2026-03-04 10:20:00) Andre rang",
  );
  const exclude = toldBy([{ text: first! }]);
  expect(texts(items, { maxItems: 2, exclude })).toEqual([
    "(memory; 2026-03-04 10:10:00) The frame is blue",
  ]);
});

test("on a call, what the owner said again has the date of the last time", () => {
  const [tuesday, friday] = ["The flight is on Tuesday", "The flight is on Friday"] as const;
  const again = [said(tuesday, 10), said(friday, 20), said(tuesday, 30)];
  expect(texts(again, { maxItems: 2 })).toEqual([
    `(memory; 2026-03-04 10:30:00) ${tuesday}`,
    `(memory; 2026-03-04 10:20:00) ${friday}`,
  ]);
  // Repeated by someone else, it is no newer.
  const repeated = { ...said(tuesday, 30), sourceRole: "assistant" as const };
  expect(texts([said(tuesday, 10), repeated], {})).toEqual([
    `(memory; 2026-03-04 10:10:00) ${tuesday}`,
  ]);
});

test("on a call, memories that differ only at the end are two memories", () => {
  const start = "We talked about the shelves, the lamp and the garden for a while. ".repeat(4);
  const items = ["Thursday", "Tuesday"].map((day) => ({
    text: `${start}The flight is on ${day}.`,
    domain: "private:kate",
  }));
  const told = formatHindsightMemories(items);
  expect(told.map(({ text }) => text)).toEqual(items.map(({ text }) => `(memory) ${text}`));
  expect(new Set(told.map(({ key }) => key)).size).toBe(2);
  const exclude = toldBy([told[0]!]);
  expect(formatHindsightMemories(items, { exclude })).toMatchObject([{ text: told[1]!.text }]);
  // In any script, and with any sign.
  const others = ["Полёт в четверг", "Полёт во вторник", "It cost 9 €", "It cost 9 $"];
  expect(
    texts(
      others.map((text) => ({ text })),
      {},
    ),
  ).toHaveLength(4);
});

test("on a call, a memory that was cut comes back whole, once, beside what is new", () => {
  const chat = "We talked about the shelves, the lamp and the garden for a while. ".repeat(24);
  const long = (id: string) => ({ text: `${id}. ${chat}The flight moved to ${id}.` });
  const items = ["Thursday", "Friday", "Monday"].map(long);
  const told: ToldTimes = new Map();
  const tell = (found: HindsightBackgroundItem[]) => {
    const lines = formatHindsightMemories(found, { exclude: told });
    noteTold(told, lines);
    return lines.map(({ text }) => text);
  };
  expect(tell(items).every((text) => text.startsWith("(memory; cut short"))).toBe(true);

  // Two do not fit at once, and what is new keeps its own room.
  const fresh = long("Sunday");
  expect(tell([...items, fresh])).toEqual([`(memory) ${items[0]!.text}`, `(memory) ${fresh.text}`]);
  expect(tell([...items, fresh])).toEqual([`(memory) ${items[1]!.text}`]);
  expect(tell([items[2]!])).toEqual([`(memory) ${items[2]!.text}`]);
  expect(tell([...items, fresh])).toEqual([]);

  // However long it is, the best match comes.
  const longest = { text: `${chat}${chat}The flight moved to Saturday.` };
  expect(tell([longest])).toMatchObject([expect.stringContaining("; cut short")]);
  expect(tell([longest])).toEqual([`(memory) ${longest.text}`]);
});

/** What each look-up of one call is told. */
const teller = () => {
  const told: ToldTimes = new Map();
  return (found: HindsightBackgroundItem[]) => {
    const lines = formatHindsightMemories(found, { exclude: told, timeZone: "UTC" });
    noteTold(told, lines);
    return lines.map(({ text }) => text);
  };
};

test("on a call, an older memory that is told whole says that something later did not fit", () => {
  const chat = "We talked about the shelves, the lamp and the garden for a while. ".repeat(24);
  const items = [1, 3, 5].map((day) =>
    Object.assign(said(`${chat}The flight is on the ${day}th.`, 0), {
      eventTime: `2026-03-0${day}T10:00:00Z`,
    }),
  );
  const tell = teller();
  expect(tell(items)).toHaveLength(3);
  const [first] = tell(items);
  expect(first).toBe(
    `(memory; 2026-03-01 10:00:00; something Bex said later did not fit here) ${items[0]!.text}`,
  );
  expect(tell(items)).toEqual([
    `(memory; 2026-03-03 10:00:00; something Bex said later did not fit here) ${items[1]!.text}`,
  ]);
  expect(tell(items)).toEqual([`(memory; 2026-03-05 10:00:00) ${items[2]!.text}`]);
});

const at = (text: string, minute: number): HindsightBackgroundItem =>
  Object.assign(said(text, 0), { eventTime: `2026-03-01T10:0${minute}:00Z` });

test("on a call, what the owner said again is told again, after what held in between", () => {
  const [onTime, delayed] = ["The flight is on time.", "The flight is delayed."];
  const tell = teller();
  expect(tell([at(onTime, 0)])).toEqual([`(memory; 2026-03-01 10:00:00) ${onTime}`]);
  expect(tell([at(delayed, 1), at(onTime, 0)])).toEqual([
    `(memory; 2026-03-01 10:01:00) ${delayed}`,
  ]);
  const again = [at(onTime, 0), at(delayed, 1), at(onTime, 2)];
  expect(tell(again)).toEqual([`(memory; 2026-03-01 10:02:00) ${onTime}`]);
  expect(tell(again)).toEqual([]);
  expect(tell([at(onTime, 0)])).toEqual([]);

  // What was told whole once is not told in parts for that.
  const long = "The flight is on time, and the kayak is packed. ".repeat(100).trim();
  while (tell([at(long, 3)]).length);
  expect(tell([at(long, 4)])).toEqual([expect.stringContaining("10:04:00; cut short")]);
  expect(tell([at(long, 4)])).toEqual([]);
});

const summary = (minute: number): HindsightBackgroundItem => ({
  ...at("Bex likes the early ferry.", minute),
  derived: true,
});

test("on a call, a summary is told once, however often the date of its sources moves", () => {
  const tell = teller();
  expect(tell([summary(0)])).toHaveLength(1);
  expect([1, 2, 3].flatMap((minute) => tell([summary(minute)]))).toEqual([]);
  // The date alone is no change of what she was told at the start either.
  const [first, later] = [0, 1].map((minute) => formatHindsightMemories([summary(minute)])[0]!);
  expect(later!.version).toBe(first!.version);
  expect(later!.text).not.toBe(first!.text);
});

test.each(["- [x] ", "- (Friday) ", "* (a) ", "• [1] "])(
  "on a call, a memory that begins with %p is told once, and is another one than without it",
  (start) => {
    const items = [`${start}Book the kayak`, "- [ ] Book the kayak"].map((text) => ({ text }));
    const tell = teller();
    expect(tell(items)).toEqual(items.map(({ text }) => `(memory) ${text}`));
    expect(tell(items)).toEqual([]);

    // Cut at first, it comes back once as well.
    const long = { text: start + "Book the kayak for the lake. ".repeat(100) };
    expect(tell([long])[0]).toContain("cut short");
    expect(tell([long])).toEqual([`(memory) ${long.text.trim()}`]);
    expect(tell([long])).toEqual([]);
  },
);

test("on a call, a sign before or after a number makes it another number", () => {
  const items = ["It is -5 degrees", "It is 5 degrees", "It is 5%", "It is 5"].map((text) => ({
    text,
  }));
  expect(texts(items, {})).toHaveLength(4);
  // Written with either sign, and between two numbers it is none.
  expect(texts([{ text: "It is −5 degrees" }, items[0]!], {})).toHaveLength(1);
  expect(texts([{ text: "Pages 2-5" }, { text: "Pages 2 5" }], {})).toHaveLength(1);
});

test("on a call, a very long memory is told in parts, and says so until the last one", () => {
  const long = Array.from({ length: 900 }, (_, id) => `Sentence ${id} is about the garden.`);
  const item = { speaker: "Renata", listener: "Bex", text: long.join(" ") };
  const other = { text: "The lamp is green. ".repeat(130).trim() };
  const tell = teller();
  expect(tell([item])).toEqual([
    expect.stringContaining("(memory; Renata → Bex; cut short, there is more) "),
  ]);
  // Beside a better match it waits, however little that one is.
  expect(tell([{ text: "Bex likes tea" }, item])).toEqual(["(memory) Bex likes tea"]);

  const parts: string[] = [];
  for (let told = tell([item, other]); told.length; told = tell([item])) {
    expect(told[0]).toStartWith(`(memory; Renata → Bex; part ${parts.length + 1} of `);
    parts.push(told[0]!);
  }
  expect(parts.length).toBeGreaterThan(5);
  for (const [index, part] of parts.entries()) {
    expect(part).toStartWith(
      `(memory; Renata → Bex; part ${index + 1} of ${parts.length}) Sentence `,
    );
    expect(Buffer.byteLength(part)).toBeLessThan(4_100);
  }
  expect(parts.map((part) => part.slice(part.indexOf(") ") + 2)).join(" ")).toBe(item.text);
  expect(texts([item], { locale: "es-ES", exclude: new Map() })[0]).toContain("recortado, sigue");
});

test("on a call, a long memory comes back although a better match was told before", () => {
  const items = ["Bex likes tea.", "We talked about the shelves. ".repeat(75).trim()].map(
    (text) => ({ text }),
  );
  const tell = teller();
  expect(tell(items)).toEqual([
    "(memory) Bex likes tea.",
    expect.stringContaining("(memory; cut short, there is more) "),
  ]);
  expect(tell(items)).toEqual([`(memory) ${items[1]!.text}`]);
  expect(tell(items)).toEqual([]);
});

test("on a call, an older memory says so while what was said later is only partly told", () => {
  const chat = "We talked about the shelves, the lamp and the garden for a while. ".repeat(200);
  const items = [
    { ...said("The flight is on Friday.", 0), eventTime: "2026-03-01T10:00:00Z" },
    { ...said(`${chat}The flight moved to Monday.`, 0), eventTime: "2026-03-05T10:00:00Z" },
  ];
  const [older, later] = items as [HindsightBackgroundItem, HindsightBackgroundItem];
  const warned =
    "(memory; 2026-03-01 10:00:00; something Bex said later did not fit here) The flight is on Friday.";
  // Beside the beginning of it, and beside a part from the middle.
  const [first, cut] = teller()(items);
  expect(first).toBe(warned);
  expect(cut).toContain("cut short");
  const tell = teller();
  tell([later]);
  tell([later]);
  expect(tell([later, older])).toEqual([expect.stringContaining("part 2 of 4"), warned]);
  // Beside its last part, nothing is missing.
  tell([later]);
  const same = { ...older, text: "The flight leaves on Friday." };
  expect(tell([later, same])).toEqual([
    expect.stringContaining("part 4 of 4"),
    "(memory; 2026-03-01 10:00:00) The flight leaves on Friday.",
  ]);
});

test("on a call, a memory in parts starts again when its signs change", () => {
  const sentences = Array.from({ length: 300 }, (_, id) => `Sentence ${id} is about the garden`);
  const before = { text: `${sentences.join(" ... ... ... ")}.` };
  const after = { text: `${sentences.join(". ")}.` };
  const tell = teller();
  tell([before]);
  const parts = Number(/part 1 of (\d+)/.exec(tell([before])[0]!)![1]);
  for (let part = 2; part < parts; part++) tell([before]);

  const again: string[] = [];
  for (let told = tell([after]); told.length; told = tell([after])) again.push(told[0]!);
  expect(again.length).toBeLessThan(parts);
  expect(again.map((part) => part.slice(part.indexOf(") ") + 2)).join(" ")).toBe(after.text);
});

const readPage = async (results: HindsightBackgroundItem[]) => {
  const memory = { recall: async () => ({ results }) } as unknown as HindsightMemory;
  return (await new RecallPages(memory).read({ query: "Who rang?" }, isCurrent))!;
};

test("a page of memories says that the owner said something later that is still to come", async () => {
  const long = said("The frame is blue. ".repeat(4_000), 10);

  const first = await readPage([memories[0]!, long, memories[2]!]);
  expect(first.results).toEqual([memories[0]!]);
  expect(first.page).toMatchObject({ more: true, ownerSaidLater: true });
  // What was typed can be out of date as well.
  const typed = { ...memories[0]!, heard: undefined };
  expect((await readPage([typed, long, memories[2]!])).page).toMatchObject({
    ownerSaidLater: true,
  });
  // What is left is older here, and there the later words are on the page.
  expect((await readPage([memories[0]!, long])).page).not.toHaveProperty("ownerSaidLater");
  expect((await readPage([memories[0]!, memories[2]!, long])).page).not.toHaveProperty(
    "ownerSaidLater",
  );
});

/** Writes the brief of a call with two jobs. Each attempt gets the next answer. */
async function writeBrief(
  locale: "en" | "es-ES",
  answers: ("fails" | "never ends" | "takes a minute" | "unreadable" | "brief" | object)[],
  {
    result = "Found. The contact is written Ilse.",
    isGone = false,
    areResultsTold = undefined as (() => Promise<boolean>) | undefined,
  } = {},
) {
  const turns = [
    { role: "user" as const, text: "Could you find what Ilsa wrote me about the key" },
    { role: "assistant" as const, text: "Ilsa says that it is at the kiosk." },
  ];
  const tasks = [
    { status: "completed", title: turns[0]!.text, summary: result },
    { status: "completed", title: "What did the camera show", isHidden: true },
  ];
  const instructions: string[] = [];
  const prompts: string[] = [];
  // Time runs out for an attempt when the test says so.
  const limits: (AbortController & { ms?: number })[] = [];
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    limits.push(Object.assign(new AbortController(), { ms }));
    return limits.at(-1)!.signal;
  });
  try {
    const written = await refineCallEpisodeWithBrain({
      brain: {
        async createEphemeral(_id, _model, systemPrompt) {
          instructions.push(systemPrompt);
          const answer = answers[instructions.length - 1];
          return {
            threadId: "brief",
            async events(signal: AbortSignal) {
              return (async function* () {
                const limit = limits.at(-1)!;
                if (answer === "never ends" || (answer === "takes a minute" && limit.ms! < 60_000))
                  limit.abort();
                signal.throwIfAborted();
                if (answer === "fails") yield { kind: "failed", message: "Too long" };
                const reply = { summary: "They looked for a key.", ownerBrief: "I found the key." };
                const more = typeof answer === "object" ? answer : {};
                const text =
                  answer === "brief" || answer === "takes a minute" || typeof answer === "object"
                    ? JSON.stringify({ ...reply, ...more })
                    : "No JSON";
                yield { kind: "assistant-text", text };
                yield { kind: "completed" };
              })();
            },
            async dispatch(action: OperatorAction) {
              if (action.kind === "prompt") prompts.push(action.text);
              return { kind: "accepted" as const, commandId: action.commandId };
            },
          } as unknown as OperatorContract;
        },
        async discard() {},
      },
      model: { instanceId: "brain", model: "test", options: [] },
      baseline: buildDeterministicCallEpisode({
        voiceSessionId: "call",
        providerSessionId: "live",
        startedAt: "2026-03-04T10:00:00.000Z",
        endedAt: "2026-03-04T10:05:00.000Z",
        turns,
        tasks,
      })!,
      locale,
      turns,
      tasks,
      areResultsTold,
      mayAsk: () => !(prompts.length && isGone),
    });
    return { written, instructions, prompts, title: turns[0]!.text };
  } finally {
    timeout.mockRestore();
  }
}

for (const [locale, label, sound, left] of [
  ["en", "Result", "a name there is spelled by its sound", "Details may be missing here"],
  ["es-ES", "Resultado", "un nombre va escrito como sonó", "Aquí pueden faltar detalles"],
] as const) {
  test(`the brief of a call gets how a name is written from the result of the job (${locale})`, async () => {
    // Far longer than any line of the call, and still given whole.
    const result = `Found. The contact is written Ilse. ${"Nothing else is in that chat. ".repeat(60)}The key is at the kiosk.`;
    const { written, instructions, prompts, title } = await writeBrief(locale, ["brief"], {
      result,
    });
    expect(instructions[0]).toContain(sound);
    expect(instructions[0]).not.toContain('"leftOut"');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`- [completed] ${title}\n  ${label}: ${result}\n`);
    expect(prompts[0]).toContain("- [completed] What did the camera show\n</");
    expect(written!.ownerBrief).toBe("I found the key.");
  });

  test.each(["fails", "never ends", "unreadable"] as const)(
    `an attempt with the results that comes to nothing (${"%s"}) leaves a brief from the titles that says so (${locale})`,
    async (first) => {
      const { written, prompts, title } = await writeBrief(locale, [first, "brief"]);
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain("Ilse");
      expect(prompts[1]).not.toContain("Ilse");
      expect(prompts[1]).toContain(`- [completed] ${title}\n- [completed] What did`);
      expect(written!.ownerBrief).toStartWith(`I found the key. ${left}`);
      expect(written!.episode!.summary).toStartWith("They looked for a key.");
    },
  );

  test(`a brief without the results says so only if the call lacks one of them (${locale})`, async () => {
    const told = await writeBrief(locale, ["fails", "brief"], { areResultsTold: async () => true });
    expect(told.prompts).toHaveLength(2);
    expect(told.instructions[1]).not.toContain('"leftOut"');
    expect(told.written!.ownerBrief).toBe("I found the key.");
    const untold = await writeBrief(locale, ["fails", "brief"], {
      areResultsTold: async () => false,
    });
    expect(untold.written!.ownerBrief).toStartWith(`I found the key. ${left}`);
  });
}

test("a brief that takes the model a minute to write keeps the results", async () => {
  const { written, prompts } = await writeBrief("en", ["takes a minute"]);
  expect(prompts).toHaveLength(1);
  expect(written!.ownerBrief).toBe("I found the key.");
});

test("what a brief says of missing details is in the language of the brief", async () => {
  const [ownerBrief, leftOut] = ["He encontrado la llave.", "Pueden faltar detalles."];
  const { written, instructions } = await writeBrief("en", ["fails", { ownerBrief, leftOut }]);
  expect(instructions[1]).toContain('- "leftOut": this sentence, in the language of "ownerBrief"');
  expect(written!.ownerBrief).toBe(`${ownerBrief} ${leftOut}`);
  // Nothing to say where the first attempt has the results.
  expect((await writeBrief("en", [{ leftOut }])).written!.ownerBrief).toBe("I found the key.");
});

test("a first attempt with a recap but no brief keeps the recap and is asked for the brief again", async () => {
  const recap = { summary: "Ilse wrote where the key is.", ownerBrief: "" };
  const again = await writeBrief("en", [recap, "brief"]);
  expect(again.prompts).toHaveLength(2);
  expect(again.written!.episode!.summary).toStartWith(recap.summary);
  expect(again.written!.ownerBrief).toStartWith("I found the key. Details may be missing here");
  // Nothing better came, or the call may no longer be read.
  for (const { written } of [
    await writeBrief("en", [recap, "fails"]),
    await writeBrief("en", [recap, "brief"], { isGone: true }),
  ]) {
    expect(written!.episode!.summary).toStartWith(recap.summary);
    expect(written!.ownerBrief).toBeUndefined();
  }
});

test("a brief is tried again only where leaving out results can help, and while it may be written", async () => {
  expect((await writeBrief("en", ["fails", "fails"])).written).toBeUndefined();
  expect((await writeBrief("en", ["fails", "brief"], { result: "" })).prompts).toHaveLength(1);
  const gone = await writeBrief("en", ["fails", "brief"], { isGone: true });
  expect(gone.written).toBeUndefined();
  expect(gone.instructions).toHaveLength(1);
});
