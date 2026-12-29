/**
 * What a call starts with once a rule that she had saved from what the owner said was removed in
 * Settings, or changed, with the real runtime and ledger and a scripted Brain.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { append, reset } from "./main-conversation-fixture.ts";
import { clockIn, OwnerClock } from "./owner-clock.ts";
import { FakePhoneLines, openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const MAC = "mac";
const PHONE = "phone";
const RULE = "Sign with the boathouse.";
const ORDER = "From now on, always sign with the boathouse.";
const saves = (): Step[] => [
  ["list_standing_instructions"],
  ["add_standing_instruction", { text: RULE }],
  { says: "That is in your standing rules now." },
];

/** The words of the owner that a new call starts with, and how many removals each says. */
async function startsWith(
  { runtime }: Awaited<ReturnType<typeof startTypedWork>>,
  { created }: FakePhoneLines,
  epoch: number,
) {
  await openCall(runtime, MAC, epoch, { desktopAttemptId: crypto.randomUUID() });
  return created
    .at(-1)!
    .contextSnapshot!.dialogue.flatMap(({ role, text, rulesRemoved }) =>
      role === "user" ? [[text, rulesRemoved?.count ?? 0] as const] : [],
    )
    .toReversed();
}

test.each(["typed", "spoken"] as const)(
  "an order that was %s says that its rule was removed",
  async (way) => {
    const openAiRealtime = new FakePhoneLines();
    const ownerClock = new OwnerClock();
    ownerClock.seenIn("Europe/Madrid");
    const work = await startTypedWork({
      openAiRealtime,
      ownerClock,
      judgeRuleChange: async () => true,
    });
    const { ledger, runtime } = work;
    enrollPhone(ledger, "handset");
    const mac = await work.owner(MAC);
    const phone = await work.owner(PHONE, "handset");
    const line = { voiceSessionId: MAC, providerSessionId: "line-1" };
    let spoken = 0;
    const says = (text: string) => {
      const turn = {
        providerSessionId: "line-1",
        role: "user" as const,
        startMs: ++spoken * 1_000,
      };
      runtime.recordVoiceTurn({ ...line, ...turn, text, sources: [] });
      return turn;
    };
    if (way === "typed") {
      await mac.say("weather", "How is the weather?", [], [{ says: "Dry." }]);
      await mac.say("order", ORDER, [], saves());
      await mac.say("thanks", "Thanks.", [], [{ says: "Any time." }]);
    } else {
      await openCall(runtime, MAC, mac.socket.epoch);
      says("How is the weather?");
      const said = [says(ORDER)];
      work.follow(saves());
      await runtime.handleOpenAiFunctionCall({
        ...line,
        providerCallId: "order",
        instruction: ORDER,
        said,
        name: "delegate_to_operator",
      });
      says("Thanks.");
      await until(() => outcomes(ledger, MAC).length === 1);
    }
    const start = () => startsWith(work, openAiRealtime, mac.socket.epoch);
    expect(await start()).toContainEqual([ORDER, 0]);

    const store = ledger.standingInstructions;
    const { id, revision } = store.list()[0]!;
    store.change({ action: "delete", id, revision }, "owner");
    expect(await start()).toEqual([
      ["How is the weather?", 0],
      [ORDER, 1],
      ["Thanks.", 0],
    ]);
    const { text } = (await phone.say("news", "What did I say?", [], [{ says: "A lot." }])).at(-1)!;
    expect(text).toContain(ORDER);
    expect(text).toContain("A standing rule was saved here from what was said.");
    expect(
      JSON.stringify(ledger.database.query("SELECT * FROM standing_instruction_words").all()),
    ).not.toContain("boathouse");
  },
);

test.each([
  ["while the save waits for its judge", "judged", [0, 1, 0]],
  ["before she asked for the save", "asked", [0, 1, 1]],
] as const)(
  "an order that something was added to %s is marked, and nothing is once it is kept out",
  async (_, when, marks) => {
    const openAiRealtime = new FakePhoneLines();
    const judge = Promise.withResolvers<boolean>();
    let isJudging = false;
    const work = await startTypedWork({
      openAiRealtime,
      judgeRuleChange: () => {
        isJudging = true;
        return when === "judged" ? judge.promise : Promise.resolve(true);
      },
    });
    const { ledger, runtime } = work;
    const { socket } = await work.owner(MAC);
    await openCall(runtime, MAC, socket.epoch);
    const line = { voiceSessionId: MAC, providerSessionId: "line-1" };
    const says = (startMs: number, instruction: string) => {
      const turn = { providerSessionId: "line-1", role: "user" as const, startMs };
      runtime.recordVoiceTurn({ ...line, ...turn, text: instruction, sources: [] });
      return { ...line, providerCallId: `request-${startMs}`, instruction, said: [turn] };
    };
    says(1_000, "Good morning.");
    let goOn: (() => void) | undefined;
    const heldList: Step = () => {
      goOn = work.keepBusy();
      return ["list_standing_instructions"];
    };
    work.follow(when === "asked" ? [heldList, ...saves()] : saves());
    await runtime.handleOpenAiFunctionCall({ ...says(2_000, ORDER), name: "delegate_to_operator" });
    await until(() => (when === "asked" ? goOn !== undefined : isJudging));
    const added = says(3_000, "And how is the weather?");
    await runtime.handleOpenAiFunctionCall({ ...added, name: "steer_operator" });
    goOn?.();
    judge.resolve(true);
    await until(() => outcomes(ledger, MAC).length === 1);

    const store = ledger.standingInstructions;
    const { id, revision } = store.list()[0]!;
    store.change({ action: "delete", id, revision }, "owner");
    const start = async () =>
      (await startsWith(work, openAiRealtime, socket.epoch)).map(([, removed]) => removed);
    expect(await start()).toEqual([...marks]);
    ledger.setEventIngestionPolicy("voice:line-1:user:2000", "exclude");
    expect(await start()).toEqual([0, 0]);
  },
);

test("a rule that was saved and then changed for the same request counts once", async () => {
  const openAiRealtime = new FakePhoneLines();
  const work = await startTypedWork({ openAiRealtime, judgeRuleChange: async () => true });
  const store = work.ledger.standingInstructions;
  enrollPhone(work.ledger, "handset");
  const mac = await work.owner(MAC);
  const phone = await work.owner(PHONE, "handset");
  const [list, add, says] = saves();
  await mac.say(
    "order",
    ORDER,
    [],
    [
      list!,
      add!,
      () => {
        const { id, revision } = store.list()[0]!;
        return ["update_standing_instruction", { id, revision, text: "Sign with the pier." }];
      },
      says!,
    ],
  );
  const { id, revision } = store.list()[0]!;
  expect(revision).toBe(2);
  store.change({ action: "delete", id, revision }, "owner");
  expect(await startsWith(work, openAiRealtime, mac.socket.epoch)).toEqual([[ORDER, 1]]);
  const { text } = (await phone.say("news", "What did I say?", [], [{ says: "A lot." }])).at(-1)!;
  expect(text.split("standing rule was saved here")).toHaveLength(2);
});

test.each([
  ["changed", "on a call"],
  ["changed", "in the chat"],
  ["removed", "on a call"],
  ["removed", "in the chat"],
] as const)(
  "a call hears that a rule was %s %s at the words that it was first saved from",
  async (became, where) => {
    const openAiRealtime = new FakePhoneLines();
    const ownerClock = new OwnerClock();
    ownerClock.seenIn("Europe/Madrid");
    const work = await startTypedWork({
      openAiRealtime,
      ownerClock,
      judgeRuleChange: async () => true,
    });
    const { ledger, runtime } = work;
    const store = ledger.standingInstructions;
    enrollPhone(ledger, "handset");
    const mac = await work.owner(MAC);
    const phone = await work.owner(PHONE, "handset");
    await phone.say("order", ORDER, [], saves());
    const change =
      became === "changed" ? "I'd rather have the pier there now." : "Drop that rule, please.";
    const [list, , says] = saves();
    const steps: ReturnType<typeof saves> = [
      list!,
      () => {
        const { id, revision } = store.list()[0]!;
        return became === "changed"
          ? ["update_standing_instruction", { id, revision, text: "Sign with the pier." }]
          : ["delete_standing_instruction", { id, revision }];
      },
      says!,
    ];
    if (where === "in the chat") await mac.say("change", change, [], steps);
    else {
      await openCall(runtime, MAC, mac.socket.epoch);
      const line = { voiceSessionId: MAC, providerSessionId: "line-1" };
      const turn = { providerSessionId: "line-1", role: "user" as const, startMs: 1_000 };
      runtime.recordVoiceTurn({ ...line, ...turn, text: change, sources: [] });
      work.follow(steps);
      await runtime.handleOpenAiFunctionCall({
        ...line,
        providerCallId: "change",
        instruction: change,
        said: [turn],
        name: "delegate_to_operator",
      });
      await until(() => outcomes(ledger, MAC).length === 1);
    }
    const { at } = ledger.database
      .query<{ at: string }, []>("SELECT max(at) AS at FROM standing_instruction_words")
      .get()!;

    await openCall(runtime, MAC, mac.socket.epoch, { desktopAttemptId: crypto.randomUUID() });
    const { persona, contextSnapshot } = openAiRealtime.created.at(-1)!;
    const { full, dayAndTime } = clockIn("Europe/Madrid");
    const told = persona.effectiveLiveInstructions;
    const after = told.slice(told.indexOf(ORDER));
    if (became === "changed") {
      expect(told).toContain(`[{"text":"Sign with the pier.","saved":"${full(at)}"}]`);
      expect(after).toContain(
        `A standing rule was saved here from what was said. It was changed later: ${dayAndTime(at)}. The current list has it as it stands now.`,
      );
    } else {
      expect(told).not.toContain(RULE);
      expect(after).toContain(
        `A standing rule was saved here from what was said. That rule no longer holds, as it was removed later: ${dayAndTime(at)}.`,
      );
      expect(told).toContain(`The owner removed 1 standing rule: ${full(at)}.`);
    }
    // What they said last holds.
    for (const { rulesChanged, rulesRemoved } of contextSnapshot!.dialogue)
      expect([rulesChanged, rulesRemoved]).toEqual([undefined, undefined]);
  },
);

test("the opening dialogue marks the words of a rule that was changed later, and only those", async () => {
  const openAiRealtime = new FakePhoneLines();
  const work = await startTypedWork({ openAiRealtime, judgeRuleChange: async () => true });
  const store = work.ledger.standingInstructions;
  const mac = await work.owner(MAC);
  await mac.say("remark", "The boathouse is lovely in the rain.", [], [{ says: "It is." }]);
  await mac.say("order", ORDER, [], saves());
  const { id, revision } = store.list()[0]!;
  const marks = async () => {
    await openCall(work.runtime, MAC, mac.socket.epoch, { desktopAttemptId: crypto.randomUUID() });
    return openAiRealtime.created
      .at(-1)!
      .contextSnapshot!.dialogue.flatMap(({ role, rulesChanged }) =>
        role === "user" ? [rulesChanged?.count ?? 0] : [],
      )
      .toReversed();
  };
  expect(await marks()).toEqual([0, 0]);
  store.change({ action: "update", id, revision, text: "Sign with the pier." }, "owner");
  expect(await marks()).toEqual([0, 1]);
});

test("a call has every time by the clock of its own device, also if another was used last", async () => {
  const updates: string[] = [];
  const openAiRealtime = Object.assign(new FakePhoneLines(), {
    updateSessionInstructions: (_: string, text: string) => updates.push(text) > 0,
  });
  const ownerClock = new OwnerClock();
  const work = await startTypedWork({
    openAiRealtime,
    ownerClock,
    judgeRuleChange: async () => true,
  });
  const store = work.ledger.standingInstructions;
  enrollPhone(work.ledger, "handset");
  const mac = await work.owner(MAC, undefined, {
    callDevice: { kind: "desktop", timeZone: "Asia/Tokyo" },
  });
  const phone = await work.owner(PHONE, "handset", {
    callDevice: { kind: "phone", timeZone: "Europe/Madrid" },
  });
  await mac.say("here", ORDER, [], saves());
  store.change({ ...store.list()[0]!, action: "update", text: "Sign with the pier." }, "owner");
  const [list, , says] = saves();
  const adds = (text: string): Step[] => [list!, ["add_standing_instruction", { text }], says!];
  const oats = "Always get me oat milk.";
  await phone.say("there", oats, [], adds("Get oat milk."));
  store.change({ ...store.list()[1]!, action: "update", text: "Get almond milk." }, "owner");
  expect(ownerClock.timeZone).toBe("Europe/Madrid");

  await openCall(work.runtime, MAC, mac.socket.epoch);
  const { full, dayAndTime, time } = clockIn("Asia/Tokyo");
  const [pier, milk] = store.list().map(({ updatedAt }) => updatedAt);
  const { persona, contextSnapshot } = openAiRealtime.created.at(-1)!;
  const told = persona.effectiveLiveInstructions;
  expect(told).toContain(
    `[{"text":"Sign with the pier.","saved":"${full(pier!)}"},{"text":"Get almond milk.","saved":"${full(milk!)}"}]`,
  );
  expect(told).toContain(`Owner: ${oats}`);
  expect(told).toContain(`It was changed later: ${dayAndTime(milk!)}.`);
  expect(told).not.toContain("Europe/Madrid");
  expect(contextSnapshot!.dialogue.flatMap(({ rulesChanged }) => rulesChanged ?? [])).toEqual([
    { count: 1, at: dayAndTime(pier!) },
  ]);
  expect(time(pier!)).not.toBe(clockIn("Europe/Madrid").time(pier!));
  // The list did not change while the call started.
  expect(updates).toEqual([]);

  await phone.say("more", "Always get rye bread too.", [], adds("Get rye bread."));
  const bread = store.list().find(({ text }) => text === "Get rye bread.")!;
  expect(updates).toHaveLength(1);
  expect(updates[0]).toContain(`{"text":"Get rye bread.","saved":"${full(bread.updatedAt)}"}`);
  expect(updates[0]).not.toContain("Europe/Madrid");
  expect([ownerClock.timeZone, work.runtime.callZone(MAC)]).toEqual([
    "Europe/Madrid",
    "Asia/Tokyo",
  ]);
});

test("the Brain is told beside what was said on the call that a rule from it was removed or changed", async () => {
  const work = await startTypedWork({
    openAiRealtime: new FakePhoneLines(),
    judgeRuleChange: async () => true,
  });
  const { ledger, runtime, requests } = work;
  const mac = await work.owner(MAC);
  await openCall(runtime, MAC, mac.socket.epoch);
  const line = { voiceSessionId: MAC, providerSessionId: "line-1" };
  let asked = 0;
  /** Hands over what the owner says, and returns the first request that the Brain is sent for it. */
  const asks = async (text: string, steps: Step[]) => {
    const turn = { ...line, role: "user" as const, startMs: ++asked * 1_000 };
    runtime.recordVoiceTurn({ ...turn, text, sources: [] });
    work.follow(steps);
    const sent = requests.length;
    await runtime.handleOpenAiFunctionCall({
      ...line,
      providerCallId: `request-${asked}`,
      instruction: text,
      said: [turn],
      name: "delegate_to_operator",
    });
    await until(() => outcomes(ledger, MAC).length === asked);
    return requests[sent]!.text.replaceAll('\\"', '"');
  };
  const store = ledger.standingInstructions;
  const spoken = `"role":"user","text":${JSON.stringify(ORDER)}`;
  const none: Step[] = [{ says: "Fine." }];
  await asks(ORDER, saves());
  const before = await asks("Is the shop open?", none);
  expect(before).toContain(`${spoken}}`);
  expect(before).not.toContain("rulesRemoved");

  const { id, revision } = store.list()[0]!;
  store.change({ action: "update", id, revision, text: "Sign with the pier." }, "owner");
  const changed = await asks("Is it open tomorrow?", none);
  expect(changed).toContain(`${spoken},"rulesChanged":1}`);
  expect(changed).toContain("With `rulesChanged` they were changed later");

  store.change({ ...store.list()[0]!, action: "delete" }, "owner");
  const removed = await asks("Ask them, please.", none);
  expect(removed).toContain(`${spoken},"rulesRemoved":1}`);
  expect(removed).toContain("`rulesRemoved` marks words from which that many standing rules");
});

/** A call on which the owner asks for rules. Each `asks` returns the words that a rule is saved from. */
type OnCall = {
  ledger: Awaited<ReturnType<typeof startTypedWork>>["ledger"];
  says: (text: string) => string;
  /** Says it as the line closes, so it is recorded after the call has ended. */
  saysLast: (text: string) => string;
  types: (taskId: string, reply?: string) => string;
};

test.each<[string, number, (call: OnCall) => string]>([
  ["said on it", 1, ({ says }) => says(ORDER)],
  ["said as the line closed", 1, ({ saysLast }) => saysLast(ORDER)],
  ["typed and answered during it", 1, ({ types }) => types("order", "Saved.")],
  ["typed during it and still open", 0, ({ types }) => types("order")],
  [
    "typed during it, with an answer that is kept out",
    0,
    ({ ledger, types }) => {
      const words = types("order", "Saved.");
      recordTaskSources(ledger.database, MAC, "order", "kept-out");
      return words;
    },
  ],
  [
    "said on it and kept out",
    0,
    ({ ledger, says }) => {
      const words = says(ORDER);
      ledger.setEventIngestionPolicy(words, "exclude");
      return words;
    },
  ],
  [
    "said on it before a Reset",
    0,
    ({ ledger, says }) => {
      const words = says(ORDER);
      reset(ledger, MAC);
      return words;
    },
  ],
])("the recap of a call counts a removed rule that was %s: %i", async (_, count, asks) => {
  const last: (() => void)[] = [];
  const work = await startTypedWork({
    openAiRealtime: Object.assign(new FakePhoneLines(), {
      closeCall: async () => {
        const closedAt = Date.now();
        await until(() => Date.now() > closedAt);
        for (const say of last) say();
      },
    }),
  });
  const { ledger, runtime } = work;
  const store = ledger.standingInstructions;
  const { socket } = await work.owner(MAC);
  await openCall(runtime, MAC, socket.epoch);
  let spoken = 0;
  const turn = (text: string) => {
    const startMs = ++spoken * 1_000;
    const line = { voiceSessionId: MAC, providerSessionId: "line-1", role: "user" as const };
    return {
      eventId: `voice:line-1:user:${startMs}`,
      record: () => void runtime.recordVoiceTurn({ ...line, startMs, text, sources: [] }),
    };
  };
  const says = (text: string) => {
    const { eventId, record } = turn(text);
    record();
    return eventId;
  };
  const saveFrom = (text: string, eventId: string) =>
    store
      .change({ action: "add", text }, "assistant", undefined, [{ sessionId: MAC, eventId }])
      .instructions.find((rule) => rule.text === text)!;

  const saysLast = (text: string) => {
    const { eventId, record } = turn(text);
    last.push(record);
    return eventId;
  };
  const types = (taskId: string, reply?: string) => {
    const { eventId } = append(ledger, MAC, {
      type: "TaskAccepted",
      payload: { title: taskId },
      taskId,
    });
    if (reply) append(ledger, MAC, { type: "TaskCompleted", payload: { summary: reply }, taskId });
    return eventId;
  };

  const words = asks({ ledger, says, saysLast, types });
  const removed = saveFrom(RULE, words);
  // This one holds, and the recap has its words. After a Reset it has only those of typed requests.
  saveFrom("Get rye bread.", types("bread", "Rye bread from now on."));
  says("Thanks.");
  await openAiCall(runtime, "DELETE", { sessionId: MAC, connectionEpoch: socket.epoch });
  const recap = () => ledger.contextPointers.getLatestCompletedEpisode(MAC);
  await until(() => !!recap());
  expect(recap()!.summary).toContain("Rye bread");
  await until(() => new Date().toISOString() > recap()!.completedAt!);
  store.change({ ...removed, action: "delete" }, "owner");
  const rules = ledger.contextPointers.endedSince(recap()!).filter(({ isRule }) => isRule);
  expect(rules).toEqual(
    count > 0
      ? [
          {
            title: "1 standing rule that was saved on it",
            end: "removed, no longer holds",
            isRule: true,
          },
        ]
      : [],
  );
});
