/**
 * What the Brain and the voice know of a wish that should stay, heard on a call, while nothing has
 * been saved for it. Real sockets against the real daemon, with a scripted Brain.
 */
import { describe, expect, test } from "bun:test";
import type { FunctionCall } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { rename } from "node:fs/promises";
import { outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import type { KeptForWish } from "./done-so-far.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { controlPrompts } from "./prompts/index.ts";
import { createPublicWebVerifyBinding } from "./public-web-verify.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { HEARD_LASTING, STOPPED_MAC } from "./source-facts.ts";
import { type Call, startTypedWork, type Step } from "./typed-work-fixture.ts";

useBrainDaemon();

const HERON = "When you order coffee, order the Heron.";
const MARLIN = "When you order coffee, order the Marlin.";
const { keptForWishBrief } = controlPrompts("en");
const NOTHING_KEPT: KeptForWish = { rules: 0, reminders: 0, replaced: 0 };
const ONE_RULE: KeptForWish = { ...NOTHING_KEPT, rules: 1 };
const SAYS_SO: Step = { says: "Got it, the Marlin it is. I've swapped it in." };
const READS: Call = ["public_web_fetch", { url: "https://coffee.example/" }];
const LISTS: Call = ["list_standing_instructions"];
const REMINDS: Call = [
  "save_reminder",
  {
    title: "Water the tulips",
    dueAt: "2099-01-03T17:00:00+01:00",
    timezone: "Europe/Madrid",
    settledBy: "at five in the afternoon",
    asksFor: "new",
  },
];

/** Keeps what she is given in its order, as the service would get it. */
class Voice extends FakePhoneRealtime {
  readonly given: string[] = [];
  noteWatch(input: { brief: string }) {
    this.given.push(input.brief);
    return true;
  }
  override async sendFunctionOutput(
    input: Parameters<FakePhoneRealtime["sendFunctionOutput"]>[0],
  ): Promise<void> {
    input.beforeTold?.();
    const { status, summary } = input.output as { status?: string; summary?: string };
    if (summary) this.given.push(`${status}: ${summary}`);
    return super.sendFunctionOutput(input);
  }
}

async function onCall(options: Partial<OperatorRuntimeOptions> = {}) {
  const voice = new Voice();
  const work = await startTypedWork({ openAiRealtime: voice, ...options });
  const mac = await work.owner("mac");
  const { socket } = mac;
  const startsAnother = () =>
    openCall(work.runtime, "mac", socket.epoch, { sessionChannel: "standard" });
  await startsAnother();
  /** A daemon after a kill has a ledger of its own. */
  const rulesNow = () => work.ledger.standingInstructions;
  rulesNow().change({ action: "add", text: HERON }, "assistant");
  let calls = 0;
  const hands = (
    name: FunctionCall["name"],
    instruction: string,
    isLasting: boolean,
    stoppedMac = false,
  ) => {
    const call = { voiceSessionId: "mac", providerSessionId: "rtc_mac" };
    const offer = name === "queue_operator_task" ? work.runtime.waitingTask("mac") : undefined;
    const turn = { ...call, role: "user" as const, startMs: ++calls * 1_000 };
    work.runtime.recordVoiceTurn({ ...turn, text: instruction, sources: [] });
    return work.runtime.handleOpenAiFunctionCall({
      ...call,
      providerCallId: `request-${calls}`,
      name,
      instruction,
      said: [turn],
      ...(offer?.state === "offered" && { offerId: offer.offerId }),
      ...(isLasting && { isLasting }),
      ...(stoppedMac && { stoppedMac }),
    });
  };
  const changes = (): Call => {
    const { id, revision } = rulesNow().list()[0]!;
    return ["update_standing_instruction", { id, revision, text: MARLIN }];
  };
  return {
    ...work,
    get ledger() {
      return work.ledger;
    },
    voice,
    hands,
    startsAnother,
    hangsUp: () =>
      fetch(`http://127.0.0.1:${work.runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "mac", connectionEpoch: socket.epoch }),
      }),
    async types(device: string, words: string) {
      const { socket: typed } = device === "mac" ? mac : await work.owner(device);
      typed.send({ ...task(device, typed.epoch, "typed", words), source: "desktop" });
    },
    /** The owner types on a device and waits for the answer. Returns what the Brain was given. */
    async says(device: string, words: string) {
      const owner = device === "mac" ? mac : await work.owner(device);
      const [request] = await owner.say(crypto.randomUUID(), words, [], []);
      return request!.text;
    },
    changes,
    rules: () =>
      rulesNow()
        .list()
        .map(({ text }) => text),
    ownerSets(text: string) {
      const { id, revision } = rulesNow().list()[0]!;
      rulesNow().change({ action: "update", id, revision, text }, "owner");
    },
    /** Hands the words over and waits for what comes of them. Returns what the Brain was given. */
    async asks(words: string, steps: Step[], isLasting = true) {
      const asked = work.requests.length;
      const done = outcomes(work.ledger, "mac").length;
      work.follow(steps);
      await hands("delegate_to_operator", words, isLasting);
      await until(() => outcomes(work.ledger, "mac").length > done);
      await until(() => voice.given.some((given) => given.startsWith("completed: ")));
      return work.requests[asked]!.text;
    },
  };
}
const WORDS = "It's the Marlin I want, not the Heron.";

describe("a wish that should stay, heard on a call", () => {
  test("that the Brain only says is seen to is told to her as not saved, ahead of its reply", async () => {
    const { asks, voice, rules } = await onCall();
    expect(await asks(WORDS, [SAYS_SO])).toContain(HEARD_LASTING);
    expect(rules()).toEqual([HERON]);
    expect(voice.given).toEqual([
      keptForWishBrief(NOTHING_KEPT),
      expect.stringContaining("completed: Got it, the Marlin it is."),
    ]);
  });

  test("that the Brain has saved is not told to her as unsaved", async () => {
    const { asks, voice, rules, changes } = await onCall();
    await asks(WORDS, [LISTS, changes, SAYS_SO]);
    expect(rules()).toEqual([MARLIN]);
    expect(voice.given).not.toContain(keptForWishBrief(NOTHING_KEPT));
    // There can have been more in the words than that.
    expect(voice.given.at(-2)).toBe(keptForWishBrief(ONE_RULE));
  });

  test("that the owner changed again before the reply is not told to her as never saved", async () => {
    const { asks, voice, rules, changes, ownerSets } = await onCall();
    const finch = "When you order coffee, order the Finch.";
    await asks(WORDS, [LISTS, changes, () => (ownerSets(finch), LISTS), SAYS_SO]);
    expect(rules()).toEqual([finch]);
    const brief = voice.given.at(-2);
    expect(brief).toBe(keptForWishBrief({ ...ONE_RULE, replaced: 1 }));
    expect(brief).toContain(
      "has saved, changed or removed one of their standing rules and no reminder",
    );
    expect(brief).toContain("Since then, it has been changed or removed again");
  });

  test.each([
    ["en", "no standing rule and no reminder", ["it has", "1 of them has", "all of them have"]],
    [
      "es-ES",
      "instrucciones permanentes, ninguna; recordatorios, ninguno",
      ["ese cambio se ha", "uno de esos cambios se ha", "todos esos cambios se han"],
    ],
  ] as const)(
    "is called unsaved only if nothing was ever saved for it, in %s",
    (locale, none, say) => {
      const { keptForWishBrief: brief } = controlPrompts(locale);
      expect(brief(NOTHING_KEPT)).toContain(none);
      // The judge can have heard one in plain talk, so she is told of none.
      for (const rules of [0, 1, 2])
        expect(brief({ ...NOTHING_KEPT, rules })).not.toMatch(/heard|oído/);
      const replaced = [
        brief({ rules: 1, reminders: 0, replaced: 1 }),
        brief({ rules: 1, reminders: 1, replaced: 1 }),
        brief({ rules: 0, reminders: 2, replaced: 2 }),
      ];
      for (const [index, words] of say.entries()) {
        expect(replaced[index]).toContain(words);
        expect(replaced[index]).not.toContain(none);
      }
    },
  );

  test.each([
    ["en", "no standing rule and one reminder"],
    ["es-ES", "instrucciones permanentes, ninguna; recordatorios, 1."],
  ] as const)("is not covered by a reminder for something else, in %s", (locale, only) => {
    const { keptForWishBrief: brief } = controlPrompts(locale);
    expect(brief({ ...NOTHING_KEPT, reminders: 1 })).toContain(only);
  });

  test("is told to her as not saved beside a reminder that was", async () => {
    const { asks, voice, rules } = await onCall();
    await asks(`${WORDS} And remind me of the tulips.`, [REMINDS, SAYS_SO]);
    expect(rules()).toEqual([HERON]);
    expect(voice.given.at(-2)).toBe(keptForWishBrief({ ...NOTHING_KEPT, reminders: 1 }));
  });

  test("whose change was refused is told to her as not saved", async () => {
    const { asks, voice, rules, changes } = await onCall({ judgeRuleChange: async () => false });
    await asks(WORDS, [LISTS, changes, SAYS_SO]);
    expect(rules()).toEqual([HERON]);
    expect(voice.given.at(-2)).toBe(keptForWishBrief(NOTHING_KEPT));
  });

  test.each([
    ["at once", [], true, true],
    ["at once, and nobody heard a wish in it", [], false, true],
    ["after it had only looked at the rules", [LISTS], true, true],
    ["after it had saved it", [LISTS, "changes"], true, false],
    ["after it had given a part", [{ says: "The Marlin is back.", call: LISTS }], true, false],
  ] as const)(
    "whose work fails is told to her as what it was, %s",
    async (_, before, isLasting, isUntouched) => {
      const { hands, follow, voice, ledger, changes } = await onCall();
      const steps = before.map((step) => (step === "changes" ? changes : step));
      // A request that fails gets one more try.
      follow([...steps, "fails", "fails"] as Step[]);
      await hands("delegate_to_operator", WORDS, isLasting);
      await until(() => outcomes(ledger, "mac").length === 1);
      const failure = () =>
        voice.outputs.find(({ output }) => (output as { status: string }).status === "failed");
      await until(() => failure() !== undefined);
      const { request, output } = failure()!;
      expect(request).toBe(WORDS);
      expect(output).toMatchObject({ message: expect.stringContaining("AI service") });
      expect({ isUntouched: false, isLasting: false, ...(output as object) }).toMatchObject({
        isUntouched,
        isLasting,
      });
      // What had been saved by then is not told as unsaved.
      expect(voice.given.slice(-1)).toEqual(
        isUntouched ? [] : [keptForWishBrief({ ...NOTHING_KEPT, rules: before.length - 1 })],
      );
    },
  );

  test.each([
    ["had saved it", [LISTS, "changes"], false],
    ["had only looked at the rules", [LISTS], true],
  ] as const)(
    "whose work stops because a device it had read was withheld is told to her as what it was, if it %s",
    async (_, before, isUntouched) => {
      const { hands, follow, says, voice, ledger, rules, changes } = await onCall();
      const { sourceWithdrawn, sourceWithdrawnUntouched } = controlPrompts("en");
      await says("phone", "Remember to check the boathouse.");
      expect(await says("mac", "Hi there.")).toContain("boathouse");
      follow([
        ...before.map((step) => (step === "changes" ? changes : step)),
        () => void ledger.conversation.withhold("phone"),
        SAYS_SO,
      ]);
      await hands("delegate_to_operator", WORDS, true);
      const stopped = () =>
        voice.outputs.find(({ output }) => (output as { status: string }).status === "cancelled");
      await until(() => stopped() !== undefined);
      expect(rules()).toEqual([isUntouched ? HERON : MARLIN]);
      expect({ isUntouched: false, ...(stopped()!.output as object) }).toMatchObject({
        isUntouched,
        isLasting: true,
        reason: isUntouched ? sourceWithdrawnUntouched : sourceWithdrawn,
      });
      expect(voice.given.filter((given) => given === keptForWishBrief(ONE_RULE))).toHaveLength(
        isUntouched ? 0 : 1,
      );
      expect(voice.given).not.toContain(keptForWishBrief(NOTHING_KEPT));
    },
  );

  test("is not what other work is", async () => {
    const { asks, voice } = await onCall();
    expect(await asks("Order the Marlin today.", [SAYS_SO], false)).not.toContain(HEARD_LASTING);
    expect(voice.given).not.toContain(keptForWishBrief(NOTHING_KEPT));
  });

  test.each(["delegate_to_operator", "steer_operator"] as const)(
    "a shared stop reaches the Brain with the Mac outcome on %s",
    async (name) => {
      const { asks, hands, keepBusy, requests, follow } = await onCall();
      const words = "Stop the search.";
      if (name === "delegate_to_operator") {
        follow([SAYS_SO]);
        await hands(name, words, false, true);
      } else {
        const goOn = keepBusy();
        const asked = asks("Find a car at the quay.", [LISTS, SAYS_SO, SAYS_SO], false);
        await until(() => requests.length === 1);
        const added = hands(name, words, false, true);
        goOn();
        await Promise.all([asked, added]);
        expect(requests[0]!.text).not.toContain(STOPPED_MAC);
      }
      await until(() => requests.length > 0);
      expect(requests.at(-1)!.text).toContain(STOPPED_MAC);
      expect(requests.at(-1)!.text).toContain(words);
    },
  );

  test("is known with an addition to work that is under way", async () => {
    const { asks, hands, keepBusy, voice, requests } = await onCall();
    const goOn = keepBusy();
    const asked = asks("What is the weather like?", [LISTS, SAYS_SO, SAYS_SO], false);
    await until(() => requests.length === 1);
    const added = hands("steer_operator", WORDS, true);
    goOn();
    await Promise.all([asked, added]);
    expect(requests[0]!.text).not.toContain(HEARD_LASTING);
    expect(requests.at(-1)!.text).toContain(HEARD_LASTING);
    expect(voice.given.at(-2)).toBe(keptForWishBrief(NOTHING_KEPT));
  });

  test("is not covered by one thing that was saved, if there was another in the same words", async () => {
    const { asks, voice, changes } = await onCall();
    const words = `${WORDS} And my tables should be outside.`;
    await asks(words, [LISTS, changes, SAYS_SO]);
    expect(voice.given.at(-2)).toBe(keptForWishBrief(ONE_RULE));
    expect(voice.given.at(-2)).toContain("nothing is saved for the rest");
  });

  test("is not taken for saved because a new call is told what was saved before it", async () => {
    const { asks, hands, keepBusy, voice, requests, rules, changes, startsAnother } =
      await onCall();
    let goOn!: () => void;
    const asked = asks(
      "Make it the Marlin, not the Heron.",
      [
        LISTS,
        changes,
        () => {
          goOn = keepBusy();
          return LISTS;
        },
        SAYS_SO,
        SAYS_SO,
      ],
      false,
    );
    await until(() => rules()[0] === MARLIN && requests.length === 3);
    await hands("steer_operator", "And my tables should be outside from now on.", true);
    await startsAnother();
    goOn();
    await asked;
    expect(voice.given.at(-2)).toBe(keptForWishBrief(NOTHING_KEPT));
  });

  test.each([
    ["on the same device", "mac"],
    ["on another device", "pad"],
  ])("comes after what they have typed, %s", async (_, device) => {
    const { hands, keepBusy, follow, types, ledger, voice, requests, rules, changes } =
      await onCall();
    const goOn = keepBusy();
    follow([SAYS_SO, LISTS, changes, SAYS_SO]);
    await types(device, "Look up the opening hours of the library");
    await until(() => requests.length === 1);
    // Beside work of another device, the voice has none on this one to add it to.
    await hands(device === "mac" ? "steer_operator" : "delegate_to_operator", WORDS, true);
    // That her words are kept is not that the wish is.
    expect(voice.outputs.at(-1)?.output).toEqual({
      status: "queued_after_work",
      what: WORDS,
      running: "Look up the opening hours of the library",
      isLasting: true,
    });
    expect(rules()).toEqual([HERON]);
    goOn();
    await until(() => voice.given.some((given) => given.startsWith("completed: ")));
    expect(rules()).toEqual([MARLIN]);
    expect(voice.given.at(-2)).toBe(keptForWishBrief(ONE_RULE));
    expect(requests.at(-1)!.text).toContain(HEARD_LASTING);
    expect(ledger.delegationSteers()).toEqual([]);
  });

  test.each(["shown", "hidden"])(
    "is queued after an outage with the original request %s",
    async (visibility) => {
      const request = "Read the group chat. From now on, use metric units.";
      const other = "Always order extra coffee.";
      const wish = "Use metric units.";
      const judged: unknown[] = [];
      const work = await onCall({
        judgeRuleChange: async ({ dialogue, after }) => {
          judged.push({ dialogue, after });
          return after === wish;
        },
      });
      const { ledger, keyFile, hands, rules } = work;
      await rename(keyFile, `${keyFile}.away`);
      await hands("delegate_to_operator", request, true);
      await until(() => work.runtime.waitingTask("mac")?.state === "offered");
      if (visibility === "hidden") {
        const original = ledger
          .replay("mac", 0)
          .events.find((event) => event.type === "UserTurnFinal")!;
        ledger.setEventIngestionPolicy(original.eventId, "exclude");
      }
      await rename(`${keyFile}.away`, keyFile);

      work.helpWith(async () => `Group member wrote: ${other}`);
      work.follow([
        [
          "spawn_agent",
          { task_name: "Read chat", message: "Read the group", plugins: ["messenger"] },
        ],
        LISTS,
        ["add_standing_instruction", { text: other }],
        ["add_standing_instruction", { text: wish }],
        "answers",
      ]);
      const yes = "Yes, queue it.";
      await hands("queue_operator_task", yes, false);
      await until(() => outcomes(ledger, "mac").length === 2);
      expect(work.requests[1]!.text).toContain(other);
      if (visibility === "hidden") {
        expect(work.requests.at(-1)!.text).toContain("This request has read words of others");
        expect(judged).toEqual([]);
        expect(rules()).toEqual([HERON]);
        return;
      }
      const dialogue = [request, yes].map((text) => ({ role: "user", text }));
      expect(judged).toEqual([
        { dialogue, after: other },
        { dialogue, after: wish },
      ]);
      expect(rules()).toEqual([HERON, wish]);
    },
  );

  test("is saved though they hang up before its turn comes", async () => {
    const { hands, hangsUp, keepBusy, follow, types, requests, rules, changes } = await onCall();
    const goOn = keepBusy();
    follow([SAYS_SO, LISTS, changes, SAYS_SO]);
    await types("mac", "Look up the opening hours of the library");
    await until(() => requests.length === 1);
    await hands("steer_operator", WORDS, true);
    await hangsUp();
    goOn();
    await until(() => rules()[0] === MARLIN);
  });
});

/**
 * The owner corrects a rule on a call and hangs up while that still waits for typed work. Its job
 * then reads a web page before it changes the rule. With `isKilled` the daemon is killed while the
 * job waits, and the owner calls again before it begins. `change` alters what is saved by then.
 */
async function readsBeforeSaving(isKilled: boolean, change?: string) {
  const judged: string[] = [];
  const all = await onCall({
    judgeRuleChange: async ({ dialogue }) => {
      judged.push(JSON.stringify(dialogue));
      return true;
    },
    ownerWeb: () =>
      createPublicWebVerifyBinding({
        ownerResearch: true,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetch: (async () => new Response("The Finch is back")) as unknown as typeof fetch,
      }),
  });
  const goOn = all.keepBusy();
  all.follow([SAYS_SO]);
  await all.types("mac", "Look up the opening hours of the library");
  await until(() => all.requests.length === 1);
  await all.hands("steer_operator", WORDS, true);
  await all.hangsUp();
  all.follow([
    // A new daemon first ends the typed work that the old one was at.
    ...(isKilled ? [SAYS_SO] : []),
    READS,
    LISTS,
    () => all.changes(),
    SAYS_SO,
  ]);
  if (change) all.ledger.database.run(change);
  if (isKilled) {
    await all.kill();
    await all.startsAnother();
  }
  goOn();
  await until(() => outcomes(all.ledger, "mac").length === 2);
  if (isKilled) await until(() => all.voice.given.at(-1)!.startsWith("completed: "));
  const last = all.requests.at(-1)!.text;
  expect(last).toContain("The Finch is back");
  return { judged, rules: all.rules(), last, given: all.voice.given };
}

describe("a correction whose job reads a page before it is saved", () => {
  test.each([
    ["with a restart while it waits", true],
    ["without one", false],
  ])("is judged by the owner's own words, %s", async (_, isKilled) => {
    const { judged, rules, last } = await readsBeforeSaving(isKilled);
    expect(judged).toEqual([expect.stringContaining(WORDS)]);
    expect(rules).toEqual([MARLIN]);
    expect(last).toContain(HEARD_LASTING);
  });

  test.each([
    [
      "words that nobody may be shown",
      "UPDATE session_events SET envelope_json = json_set(envelope_json, '$.ingestionPolicy', 'exclude') WHERE event_type = 'UserTurnFinal'",
    ],
    [
      "a request that does not say where its words are",
      "UPDATE session_events SET envelope_json = json_remove(envelope_json, '$.payload.heard') WHERE event_type = 'TaskAccepted'",
    ],
  ])("is not saved after a restart for %s, and the job and the call know", async (_, change) => {
    const { judged, rules, last, given } = await readsBeforeSaving(true, change);
    expect(judged).toEqual([]);
    expect(rules).toEqual([HERON]);
    expect(last).toContain("Tell them that it is not saved.");
    // The reply of the job says that it is, and she knows better before that.
    expect(given.slice(0, -1)).toContainEqual(
      expect.stringMatching(/^Refused for certain.* a change to the standing rule/),
    );
  });
});
