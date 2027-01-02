/**
 * What her voice knows of a job that goes on, as what its tools have verifiably done so far, and of
 * one from another device that ends during the call. Real
 * sockets against the real daemon, with scripted models, a real worker and a made-up plugin.
 */
import { describe, expect, onTestFinished, setSystemTime, spyOn, test } from "bun:test";
import { PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { enrollPhone, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { addDiagnosticSink } from "./diagnostic-note.ts";
import { type DoneThing, stillHolds, watchForDone } from "./done-so-far.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { controlPrompts } from "./prompts/index.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { recordedSources } from "./source-labels.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import * as typedElsewhere from "./said-elsewhere.ts";
import type { T3ReadOnlyInspector } from "@overseer/t3-operator";
import { T3ThreadWatcher } from "./t3-thread-watcher.ts";
import { type Call, startTypedWork, type Step, waitsAgain, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const CARDS = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  chatApprovalCards: 1,
  conversationCards: 1,
};
const TULIPS = {
  title: "Water the tulips",
  dueAt: "2099-01-03T17:00:00+01:00",
  timezone: "Europe/Madrid",
};
const SAVE: Call = [
  "save_reminder",
  { ...TULIPS, settledBy: "at five in the afternoon", asksFor: "new" },
];
const MESSAGE = write("The tulips are fine.");
const ORDER = {
  shop: "Tulip Hall",
  items: [{ name: "Bulbs", quantity: 2 }],
  total: 4,
  currency: "EUR",
  delivery: "By post on Tuesday",
  pay_with: "the saved card",
};

type Follow = NonNullable<NonNullable<OperatorRuntimeOptions["openAiRealtime"]>["followResult"]>;
class Voice extends FakePhoneRealtime {
  readonly noted: Parameters<
    NonNullable<NonNullable<OperatorRuntimeOptions["openAiRealtime"]>["noteWatch"]>
  >[0][] = [];
  noteWatch(input: Voice["noted"][number]) {
    this.noted.push(input);
    return true;
  }
  /** What is followed until the owner has heard it, and since when she has had it. */
  readonly followed: {
    result: Parameters<Follow>[1];
    givenAtMs: number | undefined;
    on: string;
  }[] = [];
  /** The same of cards that wait for them, and on which call. */
  readonly cards: (Parameters<Follow>[1] & { on: string })[] = [];
  followResult(...[call, result, givenAtMs]: Parameters<Follow>) {
    const { voiceSessionId, providerSessionId: on } = call;
    if (result.id!.startsWith("approval-card:")) this.cards.push({ ...result, on: voiceSessionId });
    // A connection follows each once.
    else if (!this.followed.some((one) => one.on === on && one.result.id === result.id))
      this.followed.push({ result, givenAtMs, on });
  }
  /** Keys whose notes still wait to go out. */
  readonly waiting = new Set<string>();
  /** Every other note has reached her. */
  reachOf(_voiceSessionId: string, key: string) {
    if (!this.noted.some((note) => note.key === key)) return;
    return this.waiting.has(key)
      ? ({ state: "waiting" } as const)
      : ({ state: "given", at: 1 } as const);
  }
}

/** Each connection has an ID of its own, as with the provider. The first is `rtc_mac`. */
class Lines extends Voice {
  override async createCall(input: Parameters<Voice["createCall"]>[0]) {
    const made = await super.createCall(input);
    const earlier = this.created.length - 1;
    return earlier ? { ...made, providerSessionId: `${made.providerSessionId}:${earlier}` } : made;
  }
  override isCallActive({ voiceSessionId }: Parameters<Voice["isCallActive"]>[0]) {
    return this.active.has(voiceSessionId);
  }
}

async function onCall(voice = new Voice(), options: Partial<OperatorRuntimeOptions> = {}) {
  const work = await startTypedWork({ openAiRealtime: voice, ...options });
  const desk = await work.owner("mac", undefined, CARDS);
  const { epoch } = desk.socket;
  const { reminders } = work.ledger;
  const starts = () => openCall(work.runtime, "mac", epoch, { sessionChannel: "standard" });
  await starts();
  return {
    work,
    desk,
    voice,
    starts,
    /** The owner asks for it on the call. */
    async asks(steps: Step[], id = "ask") {
      work.follow(steps);
      await work.runtime.handleOpenAiFunctionCall({
        voiceSessionId: "mac",
        providerSessionId: "rtc_mac",
        providerCallId: id,
        name: "delegate_to_operator",
        instruction: "Remind me of the tulips at five, and tell Nora that they are fine",
      });
    },
    types: (steps: Step[], id = "typed") => {
      work.follow(steps);
      desk.socket.send(task("mac", epoch, id, "Move the tulips to seven, and tell Nora"));
    },
    saveTulips() {
      const runAt = Date.parse(TULIPS.dueAt);
      reminders.saveOnce({ ...TULIPS, runAt, requestId: "earlier" }, Date.now());
      const { id, revision } = reminders.scheduled()[0]!;
      return { reminderId: id, revision };
    },
    done: () => voice.noted.filter(({ key }) => key.startsWith("done:")),
    waits: () => until(() => voice.noted.some(({ brief }) => brief.startsWith("Waiting"))),
    results: () =>
      voice.outputs.filter(
        ({ output }) => (output as { status?: string } | undefined)?.status === "completed",
      ),
    hangUp: (extra: { reason?: string } = {}) =>
      openAiCall(work.runtime, "DELETE", { sessionId: "mac", connectionEpoch: epoch, ...extra }),
  };
}

const hasEnded = ({ work }: Awaited<ReturnType<typeof onCall>>) =>
  until(() => outcomes(work.ledger, "mac").length > 0);

const taskOf = ({ work }: Awaited<ReturnType<typeof onCall>>) =>
  work.ledger.replay("mac", 0).events.findLast(({ type }) => type === "TaskAccepted")!.taskId!;

const RECOVERY = { reason: "media-recovery" };

/** A call on which the owner has a rule changed. */
async function changing() {
  const at = await onCall();
  const { standingInstructions } = at.work.ledger;
  return {
    ...at,
    changesTo: (text: string) => (): Call => {
      const { id, revision } = standingInstructions.list()[0]!;
      return ["update_standing_instruction", { id, revision, text: `Order the ${text}` }];
    },
    open: () =>
      at.voice.followed.flatMap(({ result }) => (result.isPending!() ? [result.about] : [])),
  };
}

describe("what a job that was asked for on the call has done", () => {
  test("is followed by itself from when it was done, whatever the result says", async () => {
    const at = await onCall();
    const { work, desk, voice, asks, waits, results, starts } = at;
    const before = Date.now();
    await asks([SAVE, MESSAGE, waitsAgain, { says: "Nora has her answer." }]);
    const card = await desk.card();
    await waits();
    // The rest can take long, and they may wait to hear of this.
    expect(voice.followed).toHaveLength(1);
    const saved = Date.now();
    await until(() => Date.now() > saved);
    // Being told once more on a new connection does not make it any later.
    await starts();

    desk.approve(card);
    await until(() => results().length > 0);
    expect(results()).toMatchObject([{ output: { summary: "Nora has her answer." } }]);
    // The end of the job is no other news of it.
    const [{ result, givenAtMs }, ...more] = voice.followed as [Voice["followed"][number]];
    expect(more).toEqual([]);
    expect(result.changesRule).toBeUndefined();
    expect(result).toMatchObject({
      // The judge is told the day of the call beside it.
      hasDate: true,
      about:
        'Done: the reminder "Water the tulips" was saved, and now it is due Saturday, 3 January 2099 at 17:00 (Europe/Madrid).',
      sources: recordedSources(work.ledger.database, "mac", taskOf(at)),
      request: "Remind me of the tulips at five, and tell Nora that they are fine",
      states: [],
    });
    // She has had it since it was saved, and can have told them in between.
    expect(givenAtMs).toBeGreaterThanOrEqual(before);
    expect(givenAtMs).toBeLessThanOrEqual(saved);
    // They can take it back in the app before they have heard of it.
    expect(result.isPending!()).toBe(true);
    work.ledger.reminders.cancel(work.ledger.reminders.scheduled()[0]!.id, Date.now());
    expect(result.isPending!()).toBe(false);
  });

  test("is followed without a date if it is a reminder that is gone", async () => {
    const { desk, saveTulips, asks, voice } = await onCall();
    await asks([["delete_reminder", saveTulips()], MESSAGE]);
    await desk.card();
    const [{ result }] = voice.followed as [Voice["followed"][number]];
    expect(result.about).toBe('Done: the reminder "Water the tulips" was deleted.');
    expect(result.hasDate).toBeUndefined();
  });

  test("so it is if the reminder repeats and is paused, and has no next time", async () => {
    const { work, desk, asks, voice } = await onCall();
    const { id: reminderId, revision } = work.ledger.reminders.create(
      { title: TULIPS.title, cron: "0 9 * * *", timezone: TULIPS.timezone },
      Date.now(),
    ).reminder;
    await asks([["change_reminder", { reminderId, revision, paused: true }], MESSAGE]);
    await desk.card();
    const [{ result }] = voice.followed as [Voice["followed"][number]];
    expect(result.about).toBe(
      'Done: the reminder "Water the tulips" was changed, and now it repeats on the cron schedule 0 9 * * * and it is paused (Europe/Madrid).',
    );
    expect(result.hasDate).toBeUndefined();
  });

  test("is followed as it stands at the end, and as private as the result", async () => {
    const at = await onCall();
    const { work, voice, saveTulips, asks, results } = at;
    const listed = saveTulips();
    await asks([
      ["change_reminder", { ...listed, dueAt: "2099-01-03T19:00:00+01:00" }],
      () => {
        recordTaskSources(work.ledger.database, "mac", taskOf(at), "kept-out");
        return ["change_reminder", { ...listed, revision: 2, paused: true }];
      },
      { says: "All set." },
    ]);
    await until(() => results().length > 0);
    expect(results()).toMatchObject([{ sources: "kept-out" }]);
    // How it stood in between is open no longer.
    expect(voice.followed.map(({ result }) => result.isPending!())).toEqual([false, true]);
    expect(voice.followed.at(-1)!.result).toMatchObject({
      about:
        'Done: the reminder "Water the tulips" was changed, and now it is due Saturday, 3 January 2099 at 19:00 and it is paused (Europe/Madrid).',
      sources: "kept-out",
    });
  });

  test("is told in the chat if they typed it, and nowhere once the call is over", async () => {
    const typed = await onCall();
    typed.types([SAVE, { says: "It is saved." }]);
    await hasEnded(typed);
    expect(typed.voice.followed).toEqual([]);

    const left = await onCall();
    await left.asks([SAVE, MESSAGE, waitsAgain]);
    const card = await left.desk.card();
    await left.waits();
    await left.hangUp();
    const { length } = left.voice.followed;
    left.desk.approve(card);
    await hasEnded(left);
    expect(left.voice.followed).toHaveLength(length);
  });

  test.each([
    ["not on a new call after they hung up", {}, [], []],
    ["again on the same call after it lost its connection", RECOVERY, [], ["rtc_mac:1"]],
    ["with how far they had heard it", RECOVERY, ["raised"] as const, ["rtc_mac:1"]],
    ["not once they have heard it", RECOVERY, ["settled"] as const, []],
  ])("is followed only on the call that they asked on: %s", async (_, end, heard, later) => {
    const at = await onCall(new Lines());
    const { desk, voice, asks, waits, hangUp, starts } = at;
    await asks([SAVE, MESSAGE, waitsAgain]);
    const card = await desk.card();
    await waits();
    voice.followed[0]!.result.onHeard!(heard);
    await hangUp(end);
    await starts();
    expect(voice.created).toHaveLength(2);

    desk.approve(card);
    await hasEnded(at);
    expect(voice.followed.map(({ on }) => on)).toEqual(["rtc_mac", ...later]);
    for (const { result } of voice.followed.slice(1)) expect(result.states).toEqual(heard);
  });

  test("comes with the coding threads as a source if it is about one", async () => {
    const thread = { threadId: "harbour", title: "Harbour map", status: "running" };
    const inspector: T3ReadOnlyInspector = {
      listThreads: async () => ({ threads: [thread], nextCursor: null }),
      readThreadActivity: async () => ({ thread, items: [] }),
      listPendingQuestions: async () => ({ requestIds: [] }),
      readPendingQuestion: async (_, prompt) => ({ prompt }),
    };
    const t3Watcher = new T3ThreadWatcher({ inspector, now: () => 0 });
    t3Watcher.watch("harbour");
    const { voice, asks, done, results } = await onCall(undefined, { t3Watcher });
    await asks([["stop_watching_t3_thread", { threadId: "harbour" }], { says: "All set." }]);
    await until(() => results().length > 0);
    const [{ result }] = voice.followed as [Voice["followed"][number]];
    expect(result.about).toContain("no longer watched");
    expect(result.sources).toContainEqual(expect.objectContaining({ kind: "coding" }));
    expect(result.sources).toEqual(done()[0]!.sources!);
  });

  test("is tried for each thing if one cannot be followed", async () => {
    class Deaf extends Voice {
      override followResult(...input: Parameters<Follow>) {
        super.followResult(...input);
        throw new Error("No such call");
      }
    }
    const at = await onCall(new Deaf());
    const [tool, input] = SAVE;
    await at.asks([SAVE, [tool, { ...input, title: "Feed the cat" }], { says: "It is saved." }]);
    await until(() => at.results().length > 0);
    expect(at.voice.followed.map(({ result }) => /"([^"]+)"/u.exec(result.about)?.[1])).toEqual([
      "Water the tulips",
      "Feed the cat",
    ]);
  });
});

type Saved = {
  step: Call;
  /** Stands in all that tells of it. */
  name: string;
  /** What the judge gets of it, and what the owner reads. */
  kept: string;
  shown: string;
  removeFrom(ledger: Ledger): void;
};
type Ledger = Awaited<ReturnType<typeof onCall>>["work"]["ledger"];
const MARLIN = "Order the Marlin";
const A_RULE: Saved = {
  step: ["add_standing_instruction", { text: MARLIN }],
  name: "Marlin",
  kept: `Done: added to their standing rules, which now have "${MARLIN}".`,
  shown: `Your standing instructions now say: “${MARLIN}”`,
  removeFrom({ standingInstructions: rules }) {
    for (const { id, revision } of rules.list())
      rules.change({ action: "delete", id, revision }, "owner");
  },
};
const A_REMINDER: Saved = {
  step: SAVE,
  name: "tulips",
  kept: 'Done: the reminder "Water the tulips" was saved, and now it is due Saturday, 3 January 2099 at 17:00 (Europe/Madrid).',
  shown:
    "Your reminder “Water the tulips” is set for Saturday, 3 January 2099 at 17:00 (Europe/Madrid).",
  removeFrom({ reminders }) {
    for (const { id } of reminders.scheduled()) reminders.cancel(id, Date.now());
  },
};
const comesUp = ({ reminders }: Ledger) =>
  void reminders.fireDue(Date.parse(TULIPS.dueAt), Date.now());

/** Finds that they were told a part if she named what it is about: `name`, or else Nora. */
function judging(name: string) {
  const judged: Parameters<NonNullable<OperatorRuntimeOptions["judgeJob"]>>[0][] = [];
  const options: Partial<OperatorRuntimeOptions> = {
    judgeJob: async (input) => {
      judged.push(input);
      const parts = input.parts ?? [input.result];
      const said = input.said.join(" ");
      const open = [...parts.keys()].filter(
        (index) => !said.includes(parts[index]!.includes(name) ? name : "Nora"),
      );
      return { told: !open.length, open, stands: "done" };
    },
    jobAlertTiming: { seenWaitMs: 0, startDelayMs: 0 },
  };
  return { judged, options };
}
const says = (
  { work }: Pick<Awaited<ReturnType<typeof onCall>>, "work">,
  text: string,
  how: { spokenOver?: true } = {},
) =>
  work.runtime.recordVoiceTurn({
    voiceSessionId: "mac",
    providerSessionId: "rtc_mac",
    role: "assistant",
    text,
    startMs: 1_000,
    sources: [],
    ...how,
  });
const inInbox = (ledger: Ledger) =>
  ledger.phoneErrands.listInboxItems({ kind: "job_result" }).map(({ summary }) => summary);
const allChecked = ({ work }: Pick<Awaited<ReturnType<typeof onCall>>, "work">) =>
  until(() => !work.ledger.database.query("SELECT 1 FROM job_alerts").get());

describe.each([
  ["a standing rule", A_RULE],
  ["a reminder", A_REMINDER],
])("%s that the result leaves out", (_, thing) => {
  const NORA = "Nora has her answer.";

  /** She says this on the call. */
  async function saved(
    said: string,
    {
      ends = NORA,
      isHeard = false,
      since,
      ...how
    }: {
      ends?: string;
      isHeard?: boolean;
      since?: (ledger: Ledger) => void;
      spokenOver?: true;
    } = {},
  ) {
    const { judged, options } = judging(thing.name);
    const at = await onCall(undefined, options);
    const { work, voice, asks, results, hangUp } = at;
    await asks([thing.step, { says: ends }]);
    await until(() => results().length > 0);
    says(at, said, how);
    if (isHeard) voice.followed[0]!.result.onTold!();
    since?.(work.ledger);
    expect((await hangUp()).status).toBe(200);
    await allChecked(at);
    const inbox = work.ledger.phoneErrands.listInboxItems({ kind: "job_result" });
    const isLoud = inbox.some(({ priority }) => priority !== "normal");
    return { judged, items: inInbox(work.ledger), isLoud };
  }

  test("is in the inbox after the call if nobody spoke of it", async () => {
    const { judged, items, isLoud } = await saved(NORA);
    expect(items).toEqual([thing.shown]);
    expect(isLoud).toBeTrue();
    expect(judged.map(({ result }) => result)).toEqual([NORA, thing.kept]);
  });

  test("is not if she said it", async () => {
    expect((await saved(`${NORA} And that is done for the ${thing.name}.`)).items).toEqual([]);
  });

  test("is there if they talked over her as she said it and nothing shows that they heard", async () => {
    const { judged, items, isLoud } = await saved(
      `${NORA} And that is done for the ${thing.name}.`,
      { spokenOver: true },
    );
    // They have perhaps heard all of it, so it waits for them there and alerts nobody.
    expect(items).toEqual([`${thing.shown}\n\n${NORA}`]);
    expect(isLoud).toBeFalse();
    // What they said next can show it, so the judge gets those words of hers, marked as such.
    const call = [
      { role: "assistant", text: expect.stringContaining(thing.name), isTalkedOver: true },
    ];
    const whole = [expect.stringContaining(thing.name)];
    expect(judged).toMatchObject([
      { result: NORA, said: [], call },
      { result: NORA, said: whole },
      { result: thing.kept, said: [], call },
      { result: thing.kept, said: whole },
    ]);
  });

  test("is there if only the call took it for told, and not if she said it as well", async () => {
    expect((await saved(NORA, { isHeard: true })).items).toEqual([thing.shown]);
    const told = `${NORA} And that is done for the ${thing.name}.`;
    expect((await saved(told, { isHeard: true })).items).toEqual([]);
  });

  test("is there once if the result that they missed says it too", async () => {
    const ends = `Nora has her answer, and the ${thing.name} is seen to.`;
    expect((await saved("One moment.", { ends })).items).toEqual([ends]);
  });

  test("comes with a result that they missed as well", async () => {
    expect((await saved("One moment.")).items).toEqual([`${thing.shown}\n\n${NORA}`]);
  });

  test("is not if it is no longer kept", async () => {
    expect((await saved(NORA, { since: thing.removeFrom })).items).toEqual([]);
  });

  if (thing === A_REMINDER)
    test("is not if it has come up, which told them", async () => {
      expect((await saved(NORA, { since: comesUp })).items).toEqual([]);
    });
});

describe("a reminder that nobody spoke of on the call", () => {
  const AT_SEVEN = "2099-01-03T19:00:00+01:00";
  test.each<[string, (listed: { reminderId: string; revision: number }) => Step[], string]>([
    [
      "as it is after all changes",
      (listed) => [
        ["change_reminder", { ...listed, dueAt: "2099-01-03T18:00:00+01:00" }],
        ["change_reminder", { ...listed, revision: 2, dueAt: AT_SEVEN }],
      ],
      "Your reminder “Water the tulips” is set for Saturday, 3 January 2099 at 19:00 (Europe/Madrid).",
    ],
    [
      "that it is paused, and the time it was moved to",
      (listed) => [
        ["change_reminder", { ...listed, paused: true }],
        ["change_reminder", { ...listed, revision: 2, dueAt: AT_SEVEN }],
      ],
      "Your reminder “Water the tulips” is paused. Once resumed, it is set for Saturday, 3 January 2099 at 19:00 (Europe/Madrid).",
    ],
    [
      "that it is deleted",
      (listed) => [["delete_reminder", listed]],
      "Your reminder “Water the tulips” is deleted.",
    ],
  ])("is told in the inbox %s", async (_, steps, shown) => {
    const at = await onCall(undefined, judging("tulips").options);
    await at.asks([...steps(at.saveTulips()), { says: "All set." }]);
    await until(() => at.results().length > 0);
    says(at, "Nora, too.");
    await at.hangUp();
    await allChecked(at);
    expect(inInbox(at.work.ledger).join("\n\n")).toContain(shown);
    expect(inInbox(at.work.ledger).join("").split("Your reminder")).toHaveLength(2);
  });

  test.each([
    ["once, although a card waited as they left", undefined, 1],
    ["once, also after a restart in the meantime", "restart", 1],
    ["not if it came up while the daemon was down", "comes up", 0],
  ] as const)("is told %s", async (_, meanwhile, times) => {
    const at = await onCall(undefined, judging("tulips").options);
    const { work, desk } = at;
    await at.asks([SAVE, MESSAGE, waitsAgain, { says: "Nora has her answer." }]);
    const card = await desk.card();
    await at.waits();
    // They talked over her, which nobody but the ledger knows after a restart.
    says(at, "And the tulips are saved.", { spokenOver: true });
    await at.hangUp();
    const told = () => inInbox(work.ledger).filter((text) => text.includes("Water the tulips"));
    // The request goes on, so what it says at its end can still tell them.
    expect(told()).toEqual([]);
    if (meanwhile)
      await work.restart(() => {
        work.follow([{ says: "Nora has no answer yet." }]);
        if (meanwhile === "comes up") comesUp(work.ledger);
      });
    else desk.approve(card);
    await allChecked(at);
    // One more start finds nothing that is left to tell.
    await work.restart();
    await allChecked(at);
    expect(told()).toHaveLength(times);
  });

  test("is left to the answer in the chat if they typed it", async () => {
    const at = await onCall(undefined, judging("tulips").options);
    await at.hangUp();
    at.types([SAVE, { says: "All set." }]);
    await hasEnded(at);
    await allChecked(at);
    expect(inInbox(at.work.ledger)).toEqual(["All set."]);
  });

  test("is told to them, and to no model, if the conversation is kept out", async () => {
    const { judged, options } = judging("tulips");
    const at = await onCall(undefined, options);
    await at.asks([
      () => {
        recordTaskSources(at.work.ledger.database, "mac", taskOf(at), "kept-out");
        return SAVE;
      },
      { says: "All set." },
    ]);
    await until(() => at.results().length > 0);
    says(at, "Nora, too.");
    await at.hangUp();
    await allChecked(at);
    expect(inInbox(at.work.ledger)).toEqual([`${A_REMINDER.shown}\n\nAll set.`]);
    expect(judged).toEqual([]);
  });
});

/** They asked for a message, `how` they did, and hung up while its card waits. */
async function cardIsUp(how: "typed" | "said" = "typed") {
  const at = await onCall(new Lines());
  const { voice, desk, asks, waits, types, hangUp, starts } = at;
  if (how === "typed") {
    await hangUp();
    types([MESSAGE]);
  } else await asks([MESSAGE]);
  const card = await desk.card();
  if (how === "said") {
    await waits();
    await hangUp();
  }
  const before = voice.cards.length;
  return {
    ...at,
    card,
    /** What the next call follows, once it has word of all the cards that are up. */
    async next() {
      const notes = voice.noted.length;
      await starts();
      await until(() => voice.noted.length > notes);
      return voice.cards.slice(before);
    },
  };
}

describe("a card that waits for what was asked for on the call", () => {
  const TO_NORA =
    'Not sent yet: the message to "Nora" through "messenger". It waits for their tap on an approval card that is open. Nothing was sent through this card.';

  test("is followed for as long as it waits, whatever became of the card before it", async () => {
    const at = await onCall();
    const { work, desk, voice, asks } = at;
    await asks([
      MESSAGE,
      waitsAgain,
      write("The roses are not."),
      waitsAgain,
      { says: "Nora has one of them." },
    ]);
    const first = await desk.card();
    await until(() => voice.cards.length === 1);
    expect(voice.cards[0]!.isPending!()).toBe(true);

    desk.approve(first);
    const second = await desk.card(first);
    await until(() => voice.cards.length === 2);
    const [one, other] = voice.cards;
    expect(one!.isPending!()).toBe(false);
    expect(other!.isPending!()).toBe(true);
    expect(other).toMatchObject({
      about: `${TO_NORA} Earlier in this request another message with a recipient in common may have gone out, so let them know that this one can be a repeat.`,
      sources: recordedSources(work.ledger.database, "mac", taskOf(at)),
      request: "Remind me of the tulips at five, and tell Nora that they are fine",
      states: [],
    });

    desk.approve(second, "deny");
    await hasEnded(at);
    expect(other!.isPending!()).toBe(false);
    expect(voice.cards).toHaveLength(2);
  });

  test("is no longer followed once they tapped it, although the plugin has not answered", async () => {
    const at = await onCall();
    const { work, desk, voice, asks, results } = at;
    const release = work.holdAnswers();
    await asks([MESSAGE, waitsAgain, { says: "Nora has her answer." }]);
    const card = await desk.card();
    await until(() => voice.cards.length === 1);
    desk.approve(card);
    await until(() => work.notes.length === 1);
    const isWaiting = voice.cards[0]!.isPending!();
    const notes = () => voice.noted.filter(({ key }) => key.startsWith("approval-card:"));
    const underWay = notes().at(-1)!.brief;
    release();
    expect(isWaiting).toBe(false);
    expect(underWay).toStartWith("The owner approved the card");

    // What came of it reaches her as with any other card.
    await until(() => results().length > 0);
    expect(notes().at(-1)!.brief).toStartWith("The owner approved it and the plugin has answered");
    expect(results()).toMatchObject([{ output: { summary: "Nora has her answer." } }]);
    expect(voice.cards).toHaveLength(1);
  });

  test("is left to the chat if they typed it during the call", async () => {
    const { voice, types, desk, waits } = await onCall();
    types([MESSAGE]);
    await desk.card();
    await waits();
    expect(voice.cards).toEqual([]);
  });

  test.each([
    ["they have heard some of it", ["unclear"], 2],
    ["they have heard it", ["settled"], 1],
  ] as const)("goes on after a lost connection as it stood: %s", async (_, heard, times) => {
    const { desk, voice, asks, waits, hangUp, starts } = await onCall(new Lines());
    await asks([MESSAGE]);
    await desk.card();
    await waits();
    voice.cards[0]!.onHeard!(heard);
    const notes = voice.noted.length;
    await hangUp({ reason: "media-recovery" });
    await starts();
    await until(() => voice.noted.length > notes);
    expect(voice.cards).toHaveLength(times);
    if (times === 2) expect(voice.cards[1]).toMatchObject({ about: TO_NORA, states: heard });
  });

  describe("from before the call", () => {
    const NORA = "Move the tulips to seven, and tell Nora";
    test.each([
      ["typed", "approve", NORA],
      ["said", "deny", "Remind me of the tulips at five, and tell Nora that they are fine"],
    ] as const)(
      "is followed until they answer it, if it holds a message (%s, %s)",
      async (how, answer, request) => {
        const { desk, card, voice, next } = await cardIsUp(how);
        const followed = await next();
        expect(followed).toMatchObject([
          { on: "mac", about: TO_NORA, request, states: [], waitsForUser: true },
        ]);
        expect(followed[0]!.isPending!()).toBe(true);
        const times = voice.cards.length;
        desk.approve(card, answer);
        await until(() => !followed[0]!.isPending!());
        expect(voice.cards).toHaveLength(times);
      },
    );

    test("names their request also if Overseer's own check of its reply put the card up", async () => {
      const verdicts = ["partial" as const];
      const { voice, desk, types, hangUp, starts, work } = await onCall(new Lines(), {
        judgeReply: async () => verdicts.pop() ?? "complete",
      });
      await hangUp();
      types([{ says: "The tulips are moved." }, MESSAGE]);
      const card = await desk.card();
      expect(work.requests.map(({ text }) => text).join()).toContain("The tulips are moved.");
      await starts();
      await until(() => voice.cards.length === 1);
      expect(voice.cards).toMatchObject([{ about: TO_NORA, request: NORA }]);
      desk.approve(card, "deny");
    });

    test("is not followed on a later call once they know that it waits", async () => {
      const { hangUp, next, voice } = await cardIsUp("said");
      // The end of a call lets go of what is open on it, which tells nobody anything.
      voice.cards[0]!.onHeard!(["settled"]);
      const [second] = await next();
      expect(second!.isPending!()).toBe(true);
      // Her last words can be read after the hang-up, when the next call is up already.
      await hangUp();
      expect(await next()).toHaveLength(2);
      const third = voice.cards.at(-1)!;
      second!.onTold!();
      expect(third.isPending!()).toBe(false);
      await hangUp();
      expect(await next()).toHaveLength(2);
    });

    test("is known to the call a day later, and is not followed", async () => {
      const { work, starts, voice } = await cardIsUp();
      onTestFinished(() => void setSystemTime());
      setSystemTime(new Date(Date.now() + 25 * 60 * 60_000));
      // Its worker goes on once the card is put aside.
      const { database } = work.ledger;
      await until(
        () => !!database.query("SELECT 1 FROM brain_subagents WHERE status = 'completed'").get(),
      );
      await starts();
      await until(() => voice.created.length === 2);
      await until(() => voice.noted.some(({ brief }) => brief.startsWith("Waiting")));
      expect(voice.cards).toEqual([]);
    });

    test("is followed as well if another one was up before it", async () => {
      const { work, desk, card, types, next, voice } = await cardIsUp();
      let queued = 0;
      addDiagnosticSink({
        record: (type) => void (queued += Number(type === "approval.queued")),
        protect: () => {},
      });
      await until(() => work.state("typed") === "completed");
      types([write("The roses are not.")], "roses");
      await until(() => queued === 1);
      const [first] = await next();
      expect(voice.cards).toHaveLength(1);
      desk.approve(card);
      await desk.card(card);
      await until(() => voice.cards.length === 2);
      const [, second] = voice.cards;
      expect(second!.id).not.toBe(first!.id);
      expect([first, second].map((one) => one!.isPending!())).toEqual([false, true]);
    });

    test.each([
      ["is followed on their call on another device", false],
      ["is not followed on another device if a secret came in", true],
    ])("%s", async (_what, isSecret) => {
      const { work, desk, card, voice } = await cardIsUp();
      const keepHere = () => {
        work.ledger.conversation.withhold("mac");
        recordTaskSources(work.ledger.database, "mac", "task-typed", "kept-out");
      };
      if (isSecret) keepHere();
      enrollPhone(work.ledger, "phone");
      const pocket = await work.owner("pocket", "phone", CARDS);
      await openCall(work.runtime, "pocket", pocket.socket.epoch, { sessionChannel: "standard" });
      await until(() => voice.created.length === 2);
      if (isSecret) {
        expect(voice.cards).toEqual([]);
        return;
      }
      const [followed] = voice.cards;
      expect(voice.cards).toMatchObject([{ on: "pocket", about: TO_NORA, request: NORA }]);
      expect(followed!.isPending!()).toBe(true);
      keepHere();
      expect(followed!.isPending!()).toBe(false);
      desk.approve(card, "deny");
    });

    test("is left to the call that it was asked on if it holds something else", async () => {
      const at = await onCall(new Lines());
      const { work, voice, asks, waits, hangUp, starts } = at;
      work.helpWith(async (tools) =>
        JSON.stringify(await tools.invoke(PURCHASE_CARD_TOOL, ORDER, { toolCallId: "buy" })),
      );
      await asks([MESSAGE]);
      await waits();
      expect(voice.cards.map(({ waitsForUser }) => waitsForUser)).toEqual([undefined]);
      await hangUp();
      const notes = voice.noted.length;
      await starts();
      // The new call has word of the card all the same.
      await until(() => voice.noted.length > notes);
      expect(voice.cards).toHaveLength(1);
    });
  });

  test.each([
    [
      { sendsMessage: true, to: "Nora", tool: "send_message" },
      TO_NORA,
      'Aún sin enviar: el mensaje para "Nora" por "messenger". Espera a que le dé un toque en una tarjeta que está abierta. Con esta tarjeta no se ha enviado nada.',
    ],
    [
      {
        sendsMessage: true,
        to: "Nora",
        tool: "send_message",
        last: "unanswered",
      },
      `${TO_NORA} It is another card than the one before, which went away unanswered, and it can say something else.`,
      'Aún sin enviar: el mensaje para "Nora" por "messenger". Espera a que le dé un toque en una tarjeta que está abierta. Con esta tarjeta no se ha enviado nada. No es la tarjeta de antes, que se fue sin respuesta, y puede decir otra cosa.',
    ],
    [
      { sendsMessage: false, isPurchase: true, to: "EUR 4.00 at Tulip Hall", tool: "ask_to_buy" },
      'Not ordered yet: the last click of a purchase, "EUR 4.00 at Tulip Hall". It waits for their yes, in their own words or on an approval card that is open. Nothing was ordered through this card.',
      'Aún sin pedir: el último clic de una compra, "EUR 4.00 at Tulip Hall". Espera a que diga que sí, con sus palabras o en una tarjeta que está abierta. Con esta tarjeta no se ha pedido nada.',
    ],
    [
      { sendsMessage: false, tool: "archive_chat" },
      'Not done yet: the "messenger" action "archive_chat". It waits for their tap on an approval card that is open. Nothing was done through this card.',
      'Aún sin hacer: la acción "archive_chat" de "messenger". Espera a que le dé un toque en una tarjeta que está abierta. Con esta tarjeta no se ha hecho nada.',
    ],
  ] as const)("is worded for what it holds: %p", (card, en, es) => {
    const change = {
      sessionId: "mac",
      threadGeneration: 1,
      taskId: "task",
      approvalId: "card",
      plugin: "messenger",
      state: "waiting" as const,
      ...card,
    };
    expect(controlPrompts("en").cardStillWaits(change)).toBe(en);
    expect(controlPrompts("es-ES").cardStillWaits(change)).toBe(es);
    // Its first note says until when, in the same words of what the card does.
    const openUntil = "Mon, 8 Jun 2026, 12:58 (Europe/Madrid)";
    const [did, hecho] =
      "isPurchase" in card
        ? ["ordered", "pedido"]
        : card.sendsMessage
          ? ["sent", "enviado"]
          : ["done", "hecho"];
    expect(controlPrompts("en").approvalCardBrief({ ...change, openUntil })).toContain(
      ` Left alone, it stays open until ${openUntil} and then closes by itself, with nothing ${did} through it.`,
    );
    expect(controlPrompts("es-ES").approvalCardBrief({ ...change, openUntil })).toContain(
      ` Si no le da, sigue abierta hasta el ${openUntil} y luego se cierra sola, sin que se haya ${hecho} nada con ella.`,
    );
    const lasting = { ...change, staysOpen: true as const };
    expect(controlPrompts("en").approvalCardBrief(lasting)).toContain(
      " It stays open until they answer it, however long that takes.",
    );
    expect(controlPrompts("es-ES").approvalCardBrief(lasting)).toContain(
      " Sigue abierta hasta que responda, tarde lo que tarde.",
    );
  });
});

test.each([
  [
    "en",
    "earlier work is waiting for the owner's approval on a card",
    "The chat is writing its answer there.",
  ],
  [
    "es-ES",
    "un trabajo anterior espera la aprobación de la usuaria en una tarjeta",
    "El chat está escribiendo allí su respuesta.",
  ],
] as const)("a typed request says whether it waits behind a card (%s)", (locale, why, writing) => {
  const { typedBrief } = controlPrompts(locale);
  expect(typedBrief({ request: "Is there a ferry?" })).toContain(writing);
  expect(typedBrief({ request: "Is there a ferry?" })).not.toContain(why);
  expect(typedBrief({ request: "Is there a ferry?", isBehindCard: true })).toContain(why);
  expect(typedBrief({ request: "Is there a ferry?", isBehindCard: true })).not.toContain(writing);
});

/** A job that saves a rule and is refused a change of it. */
async function refusedChange(voice?: Voice) {
  const at = await onCall(voice);
  at.work.runtime.recordVoiceTurn({
    voiceSessionId: "mac",
    providerSessionId: "rtc_mac",
    role: "user",
    text: "When you order my coffee, I want the Marlin.",
    startMs: 1_000,
    sources: [],
  });
  const steps: Step[] = [
    ["add_standing_instruction", { text: "Order the Marlin" }],
    () => {
      const { id, revision } = at.work.ledger.standingInstructions.list()[0]!;
      const outdated = { id, revision: revision + 1, text: "Order the Heron" };
      return ["update_standing_instruction", outdated];
    },
  ];
  return { ...at, steps };
}

describe("a job that goes on after one part of it is done", () => {
  test("has her voice know of a saved reminder while a card of the same job waits", async () => {
    const { work, desk, voice, asks, done, waits, results } = await onCall();
    await asks([SAVE, MESSAGE, waitsAgain]);
    const card = await desk.card();
    await waits();
    // The owner can ask now, and the job has no result yet.
    expect(outcomes(work.ledger, "mac")).toEqual([]);
    expect(results()).toEqual([]);
    const [note, ...more] = done();
    expect(more).toEqual([]);
    expect(note).toMatchObject({
      voiceSessionId: "mac",
      providerSessionId: "rtc_mac",
      bare: true,
      isMinor: true,
    });
    expect(note!.brief).toContain(
      'the reminder "Water the tulips" was saved, and now it is due Saturday, 3 January 2099 at 17:00 (Europe/Madrid)',
    );
    // It never makes her speak.
    expect(note!.toSay).toBeUndefined();
    expect(voice.outputs).toEqual([]);

    desk.approve(card);
    await until(() => results().length > 0);
    expect(done()).toHaveLength(1);
    // What was sent through the card is told with the card.
    expect(voice.noted.at(-1)!.key).toStartWith("approval-card:");
  });

  test("has her know at once what became of a reminder, and only how it is now", async () => {
    const { work, desk, saveTulips, types, done } = await onCall();
    const listed = saveTulips();
    types([
      ["change_reminder", { ...listed, dueAt: "2099-01-03T19:00:00+01:00" }],
      ["change_reminder", { ...listed, revision: 2, paused: true }],
      ["delete_reminder", { ...listed, revision: 3 }],
      MESSAGE,
    ]);
    await desk.card();
    expect(work.ledger.reminders.scheduled()).toEqual([]);
    expect(done().map(({ brief }) => /tulips" was (.*)\. This/u.exec(brief)?.[1])).toEqual([
      "changed, and now it is due Saturday, 3 January 2099 at 19:00 (Europe/Madrid)",
      "changed, and now it is due Saturday, 3 January 2099 at 19:00 and it is paused (Europe/Madrid)",
      "deleted",
    ]);
    expect(new Set(done().map(({ key }) => key)).size).toBe(1);
  });

  test("tells nothing of a refusal or of what was only read", async () => {
    const { desk, saveTulips, asks, done } = await onCall();
    const listed = saveTulips();
    // Spoken, since a typed request that read the rules counts as private and tells nothing anyway.
    await asks([
      ["list_reminders"],
      ["list_standing_instructions"],
      ["change_reminder", { ...listed, revision: 7, paused: true }],
      ["delete_reminder", { ...listed, revision: 7 }],
      MESSAGE,
    ]);
    await desk.card();
    expect(done()).toEqual([]);
  });

  test("is known on a call that starts later, but not once the job is over", async () => {
    const { work, desk, starts, asks, done, waits, hangUp } = await onCall();
    await asks([SAVE, MESSAGE, waitsAgain]);
    const card = await desk.card();
    await waits();
    await hangUp();
    await starts();
    expect(done()).toHaveLength(2);
    expect(done()[1]!.brief).toBe(done()[0]!.brief);
    desk.approve(card);
    await until(() => outcomes(work.ledger, "mac").length > 0);
    await hangUp();
    await starts();
    expect(done()).toHaveLength(2);
  });

  test("is not told to a later call if the owner has undone it in the app since", async () => {
    const { work, desk, starts, asks, done, hangUp } = await onCall();
    await asks([SAVE, MESSAGE, waitsAgain]);
    await desk.card();
    await hangUp();
    expect(done()[0]!.isCurrent!()).toBe(true);
    work.ledger.reminders.cancel(work.ledger.reminders.scheduled()[0]!.id, Date.now());
    // Nor does a note go out that still waited.
    expect(done()[0]!.isCurrent!()).toBe(false);
    await starts();
    expect(done()).toHaveLength(1);
  });

  test.each([
    ["is told that it no longer holds, without a name", false, 2],
    ["is not told of it if the first note never reached her", true, 1],
  ])("a private step after a note: she %s", async (_what, isWaiting, times) => {
    const { work, desk, voice, saveTulips, types, done } = await onCall();
    const listed = saveTulips();
    types([
      ["change_reminder", { ...listed, dueAt: "2099-01-03T19:00:00+01:00" }],
      () => {
        if (isWaiting) voice.waiting.add(done()[0]!.key);
        recordTaskSources(work.ledger.database, "mac", "task-typed", "kept-out");
        return ["delete_reminder", { ...listed, revision: 2 }];
      },
      MESSAGE,
    ]);
    await desk.card();
    expect(done()).toHaveLength(times);
    expect(done()[0]!.brief).toContain("Water the tulips");
    expect(done()[0]!.isCurrent!()).toBe(false);
    if (isWaiting) return;
    expect(done()[1]).toMatchObject({
      key: done()[0]!.key,
      brief: controlPrompts("en").doneNoLongerHolds,
      sources: [],
    });
  });

  test("a true note that has become private since is left as it is when a call starts", async () => {
    const { work, desk, saveTulips, types, done, hangUp, starts } = await onCall();
    types([
      ["change_reminder", { ...saveTulips(), dueAt: "2099-01-03T19:00:00+01:00" }],
      () => {
        recordTaskSources(work.ledger.database, "mac", "task-typed", "kept-out");
        return MESSAGE;
      },
    ]);
    await desk.card();
    await hangUp();
    await starts();
    expect(done()).toHaveLength(1);
  });

  test("every change of a rule is told, however private the request has become", async () => {
    const { work, desk, types, done } = await onCall();
    types([
      ["add_standing_instruction", { text: "Always ask before sending" }],
      () => {
        recordTaskSources(work.ledger.database, "mac", "task-typed", "kept-out");
        return ["add_standing_instruction", { text: "Use the metric system" }];
      },
      MESSAGE,
    ]);
    await desk.card();
    expect(work.ledger.standingInstructions.list()).toHaveLength(2);
    expect(recordedSources(work.ledger.database, "mac", "task-typed")).toBe("kept-out");
    expect(done().map(({ brief }) => /added .* now have "(Always|Use)/u.test(brief))).toEqual([
      true,
      true,
    ]);
    for (const note of done()) {
      expect(note.sources).toEqual([]);
      expect(note.isCurrent!()).toBe(true);
    }
  });

  test("has her know that a rule was refused before she is given an answer that says it is saved", async () => {
    const CLAIM = "Saved your Heron preference.";
    const { work, voice, asks, done, results } = await onCall();
    work.ledger.standingInstructions.change({ action: "add", text: "Use metric." }, "assistant");
    work.runtime.recordVoiceTurn({
      voiceSessionId: "mac",
      providerSessionId: "rtc_mac",
      role: "user",
      text: "When you order my coffee, I want the Heron.",
      startMs: 1_000,
      sources: [],
    });
    let known: string[] = [];
    await asks([
      ["add_standing_instruction", { text: "Order the Heron" }],
      () => {
        // The answer is not written yet.
        known = done().map(({ brief }) => brief);
        return ["list_standing_instructions"];
      },
      ["add_standing_instruction", { text: "Order the Marlin" }],
      { says: CLAIM },
    ]);
    await until(() => results().length > 0);
    expect(JSON.stringify(voice.outputs)).toContain(CLAIM);
    expect(known).toEqual([expect.stringContaining("a new standing rule, which is not saved")]);
    // What was refused can be what others wrote, and this is told as Overseer's own word.
    expect(known[0]).not.toContain("Heron");
    expect(done()).toHaveLength(2);
    expect(done()[1]!.brief).toContain(
      'added to their standing rules, which now have "Order the Marlin".',
    );
    for (const note of done()) expect(note.isCurrent!()).toBe(true);
    // Only what was saved is still to be heard.
    expect(voice.followed.map(({ result }) => result)).toMatchObject([
      {
        about: 'Done: added to their standing rules, which now have "Order the Marlin".',
        changesRule: true,
      },
    ]);
  });

  describe("a rule that ends as it had been in between", () => {
    const [ADDED, CHANGED] = ["added to", "changed among"].map(
      (how) => `Done: ${how} their standing rules, which now have "Order the Marlin".`,
    ) as [string, string];
    test("is to be heard once, while the request goes on and once it has ended", async () => {
      const { asks, results, changesTo, open } = await changing();
      let meanwhile: string[] = [];
      await asks([
        ["add_standing_instruction", { text: "Order the Starling" }],
        changesTo("Marlin"),
        changesTo("Heron"),
        changesTo("Marlin"),
        () => {
          meanwhile = open();
          return ["list_standing_instructions"];
        },
        { says: "All set." },
      ]);
      await until(() => results().length > 0);
      expect(meanwhile).toEqual([CHANGED]);
      expect(open()).toEqual([CHANGED]);
    });

    test("is to be heard of the request that did it last", async () => {
      const { asks, results, changesTo, open } = await changing();
      await asks([["add_standing_instruction", { text: "Order the Marlin" }], { says: "Saved." }]);
      await until(() => results().length === 1);
      expect(open()).toEqual([ADDED]);
      await asks(
        [
          ["list_standing_instructions"],
          changesTo("Heron"),
          changesTo("Marlin"),
          { says: "As before." },
        ],
        "back",
      );
      await until(() => results().length === 2);
      expect(open()).toEqual([CHANGED]);
    });
  });

  describe("a rule that was saved, and then not changed", () => {
    const SAVED = 'added to their standing rules, which now have "Order the Marlin"';
    const STAYS = 'the standing rule "Order the Marlin", which stays as it is';

    test("is still to be heard", async () => {
      const { voice, asks, done, results, steps } = await refusedChange();
      await asks([...steps, { says: "All set." }]);
      await until(() => results().length > 0);
      expect(done().map(({ brief }) => brief)).toEqual([
        expect.stringContaining(SAVED),
        expect.stringContaining(STAYS),
      ]);
      expect(voice.followed.map(({ result }) => result.about)).toEqual([`Done: ${SAVED}.`]);
    });

    const KESTREL = "Order the Kestrel";
    test.each([
      ["both, the refusal last", undefined, [SAVED, STAYS]],
      [
        "a later change alone",
        KESTREL,
        [`changed among their standing rules, which now have "${KESTREL}"`],
      ],
    ])("tells a call that starts meanwhile of %s", async (_, text, told) => {
      const at = await refusedChange(new Lines());
      const { work, desk, asks, waits, done, hangUp, starts, steps } = at;
      const change = (): Call => {
        const { id, revision } = work.ledger.standingInstructions.list()[0]!;
        return ["update_standing_instruction", { id, revision, text }];
      };
      await asks([...steps, ...(text ? [change] : []), MESSAGE, waitsAgain]);
      await desk.card();
      await waits();
      const { length } = done();
      await hangUp();
      await starts();
      expect(
        done()
          .slice(length)
          .map(({ brief }) => brief),
      ).toEqual(told.map((words) => expect.stringContaining(words)));
    });
  });

  test("tells a call that starts meanwhile last of the last refusal", async () => {
    const at = await refusedChange(new Lines());
    const { work, desk, asks, waits, done, hangUp, starts, steps } = at;
    const [, isRefused] = steps;
    const { standingInstructions } = work.ledger;
    standingInstructions.change({ action: "add", text: "Order the Marlin" }, "assistant");
    await asks([
      ["list_standing_instructions"],
      isRefused!,
      () => {
        const { id, revision } = standingInstructions.list()[0]!;
        return ["update_standing_instruction", { id, revision, text: "Order the Kestrel" }];
      },
      isRefused!,
      MESSAGE,
      waitsAgain,
    ]);
    await desk.card();
    await waits();
    const known = done().map(({ brief }) => brief);
    expect(known).toEqual([
      expect.stringContaining('"Order the Marlin", which stays as it is'),
      expect.stringContaining(
        'changed among their standing rules, which now have "Order the Kestrel"',
      ),
      expect.stringContaining('"Order the Kestrel", which stays as it is'),
    ]);
    await hangUp();
    await starts();
    const later = done().slice(known.length);
    expect(later.map(({ brief }) => brief)).toEqual(known.slice(1));
  });

  test("keeps to itself what was typed about something private", async () => {
    const { work, desk, saveTulips, types, done } = await onCall();
    const listed = saveTulips();
    types([
      () => {
        recordTaskSources(work.ledger.database, "mac", "task-typed", "kept-out");
        return ["delete_reminder", listed];
      },
      MESSAGE,
    ]);
    await desk.card();
    expect(work.ledger.reminders.scheduled()).toEqual([]);
    expect(done()).toEqual([]);
  });

  test.each([
    ["is known on their call on another device", false, 1],
    ["is not told on another device if a secret came in", true, 0],
  ])("asked for on the phone, %s", async (_what, isSecret, times) => {
    const { work, saveTulips, done } = await onCall();
    enrollPhone(work.ledger, "phone");
    const pocket = await work.owner("pocket", "phone", CARDS);
    const listed = saveTulips();
    work.follow([
      () => {
        if (isSecret) recordTaskSources(work.ledger.database, "pocket", "task-far", "kept-out");
        return ["delete_reminder", listed];
      },
      MESSAGE,
    ]);
    const { epoch } = pocket.socket;
    pocket.socket.send({ ...task("pocket", epoch, "far", "Forget it"), source: "android" });
    await pocket.card();
    expect(work.ledger.reminders.scheduled()).toEqual([]);
    expect(done().map(({ voiceSessionId }) => voiceSessionId)).toEqual(Array(times).fill("mac"));
    // A secret can come in while the note waits to go out.
    if (times) {
      expect(done()[0]!.isCurrent!()).toBe(true);
      recordTaskSources(work.ledger.database, "pocket", "task-far", "kept-out");
      expect(done()[0]!.isCurrent!()).toBe(false);
    }
  });

  test("goes on if the call cannot be told", async () => {
    class Deaf extends Voice {
      override noteWatch(input: Voice["noted"][number]) {
        if (input.key.startsWith("done:")) throw new Error("No such call");
        return super.noteWatch(input);
      }
    }
    const { work, desk, saveTulips, types } = await onCall(new Deaf());
    types([["delete_reminder", saveTulips()], MESSAGE]);
    desk.approve(await desk.card());
    await until(() => work.state("typed") === "completed");
    expect(work.requests.map(({ text }) => text).join()).toContain('\\"deleted\\":true');
  });
});

const RULE = {
  id: "b7a1f0de-52b4-4c0e-9d3f-0d8a5f1f6f10",
  text: "Always ask before sending",
  revision: 1,
  createdBy: "assistant" as const,
  updatedAt: "2099-01-01T00:00:00.000Z",
};
const THREAD = { threadId: "thread-1", title: "Tidy the shed", once: true, addedAt: "" };
/** Runs a call that leaves the records as `after`. */
const doing = (
  name: string,
  args: unknown,
  result: unknown,
  { before = {}, after = {} }: Record<string, { rules?: object[]; watches?: object[] }> = {},
) => {
  let now = before;
  const read = watchForDone(
    {
      reminders: { scheduled: () => [], paused: () => [] },
      rules: { list: () => (now.rules ?? []) as never },
      watcher: { listWatches: () => (now.watches ?? []) as never },
    },
    name,
    args,
  );
  now = after;
  return read?.(result);
};
const recordsOf = (paused: object[], rules: object[], watches: object[]) =>
  ({
    reminders: { scheduled: () => [], paused: () => paused },
    rules: { list: () => rules },
    watcher: { listWatches: () => watches },
  }) as unknown as Parameters<typeof stillHolds>[0];
const saved = (action: string) => ({ action, saved: true });
const has = { rules: [RULE], watches: [THREAD] };
const thread = (isWatched: boolean) => ({ kind: "untrusted", data: { isWatched } });

describe("a request from another device that ends during a call", () => {
  const FERRY = "Find the ferry";
  const ANSWER = "The ferry leaves at nine.";

  /** The owner is on a call at the Mac, unless it `starts` later, and has a phone as well. */
  async function withPhone(...on: Parameters<typeof onCall>) {
    const at = await onCall(...on);
    enrollPhone(at.work.ledger, "phone");
    const pocket = await at.work.owner("pocket", "phone", CARDS);
    const { epoch } = pocket.socket;
    const spokenThere = () =>
      at.work.runtime.handleOpenAiFunctionCall({
        voiceSessionId: "pocket",
        providerSessionId: "rtc_pocket",
        providerCallId: "far",
        name: "delegate_to_operator",
        instruction: FERRY,
      });
    return {
      ...at,
      pocket,
      spokenThere,
      typesThere: () =>
        pocket.socket.send({ ...task("pocket", epoch, "far", FERRY), source: "android" }),
      isAccepted: () =>
        at.work.ledger.replay("pocket", 0).events.some(({ type }) => type === "TaskAccepted"),
      over: () => until(() => outcomes(at.work.ledger, "pocket").length > 0),
      told: () => at.voice.noted.filter(({ key }) => /^(typed|ended):/u.test(key)),
      /** The same without what she was given as something came in. */
      endings: () =>
        at.voice.noted.filter(
          ({ key, brief }) =>
            /^(typed|ended):/u.test(key) && !brief.includes("has just typed a request"),
        ),
    };
  }

  test("is known to her silently, as it comes in and with its answer", async () => {
    const { work, voice, typesThere, over, told, endings } = await withPhone();
    work.follow([{ says: ANSWER }]);
    typesThere();
    await over();
    expect(told().map(({ key }) => key)).toEqual(["typed:far", "typed:far"]);
    expect(told()[0]!.brief).toBe(
      `This is only for you to know, for when they come to it. The owner has just typed a request on "Fixture": "${FERRY}". It was not said to you on this call. The chat is writing its answer there. It does not have all that you were given for this call. What it writes is told to you here.`,
    );
    expect(endings()).toMatchObject([
      { voiceSessionId: "mac", providerSessionId: "rtc_mac", bare: true, isMinor: true },
    ]);
    const [{ brief, toSay }] = endings() as [Voice["noted"][number]];
    expect(brief).toBe(
      `This is only for you to know, for when they come to it. The request "${FERRY}", typed by the owner on "Fixture", is no longer being worked on. The chat has written back there, where they can read it. They know the chat and you as one assistant, but it does not have all that you were given for this call. If it left something open that you know, only you can tell them. What it wrote: ${ANSWER}`,
    );
    expect(toSay).toBeUndefined();
    expect(voice.outputs).toEqual([]);
    // The chat can be withheld while the note waits to go out.
    expect(endings()[0]!.isCurrent!()).toBe(true);
    recordTaskSources(work.ledger.database, "pocket", "task-far", "kept-out");
    expect(endings()[0]!.isCurrent!()).toBe(false);
  });

  /** As recorded: she was told of the tap, said that it had failed, and then got this. */
  test.each(["approve", "deny"] as const)(
    "says that she has not known how it went only if they approved its card (%s)",
    async (answer) => {
      const { work, voice, pocket, typesThere, over, endings } = await withPhone();
      work.follow([MESSAGE, waitsAgain, { says: "Nora has it." }]);
      typesThere();
      const card = await pocket.card();
      const isTold = (words: string) => () =>
        voice.noted.some(
          ({ key, brief }) => key.startsWith("approval-card:") && brief.includes(words),
        );
      await until(isTold("Waiting for an answer"));
      pocket.approve(card, answer);
      await over();
      const isApproved = answer === "approve";
      expect(isTold("The owner approved")()).toBe(isApproved);
      const [{ brief }] = endings() as [Voice["noted"][number]];
      expect(brief).toContain("Nora has it.");
      expect(brief.includes("until now not how that went")).toBe(isApproved);
      expect(brief.startsWith("This is only for you to know")).toBe(!isApproved);
    },
  );

  const ONLY_YOU = "If it left something open that you know, only you can tell them.";

  /** The note of a card waits here, as in Analysis Mode. */
  class HeldCards extends Voice {
    override noteWatch(input: Voice["noted"][number]) {
      if (input.key.startsWith("approval-card:")) this.waiting.add(input.key);
      return super.noteWatch(input);
    }
  }

  test.each(["is open", "is open and not told of yet", "has been answered"] as const)(
    "leaves what is open to her unless it is a card of its own that %s",
    async (card) => {
      const { work, voice, pocket, typesThere, over, endings } = await withPhone(
        card === "is open and not told of yet" ? new HeldCards() : new Voice(),
      );
      const isOpen = card !== "has been answered";
      // The answer comes while the card waits, or once its worker has read the tap.
      work.follow([MESSAGE, ...(isOpen ? [] : [waitsAgain]), { says: "It waits on a card." }]);
      typesThere();
      const shown = await pocket.card();
      await until(() => voice.noted.some(({ brief }) => brief.startsWith("Waiting for an answer")));
      if (!isOpen) pocket.approve(shown, "deny");
      await over();
      const [{ brief }] = endings() as [Voice["noted"][number]];
      expect(brief).toContain("What it wrote: It waits on a card.");
      expect(brief.includes(ONLY_YOU)).toBe(!isOpen);
      if (isOpen) pocket.approve(shown, "deny");
    },
  );

  test.each([
    ["en", ONLY_YOU],
    ["es-ES", "Si ha dejado algo sin resolver que tú sabes, solo tú puedes decírselo."],
  ] as const)("leaves that out with an open card only, in %s", (locale, words) => {
    const ending = { request: FERRY, status: "completed", summary: ANSWER } as const;
    const { endingBrief } = controlPrompts(locale);
    const whole = endingBrief(ending);
    expect(whole).toContain(` ${words} `);
    expect(endingBrief({ ...ending, isCardOpen: true })).toBe(whole.replace(` ${words}`, ""));
  });

  /** Notes of cards that say this are only left for the call, as while she speaks. */
  class Busy extends Voice {
    constructor(readonly leaves: RegExp) {
      super();
    }
    override noteWatch(input: Voice["noted"][number]) {
      if (this.leaves.test(input.brief)) this.waiting.add(input.key);
      else this.waiting.delete(input.key);
      return super.noteWatch(input);
    }
  }
  test.each([
    ["neither word of their tap has reached her", /^The owner approved/u, false],
    ["the first word of it has reached her", /the plugin has answered/u, true],
  ])("says so only of what she was given: %s", async (_, waits, isKnown) => {
    const { work, voice, pocket, typesThere, over, endings } = await withPhone(new Busy(waits));
    work.follow([MESSAGE, waitsAgain, { says: "Nora has it." }]);
    typesThere();
    pocket.approve(await pocket.card());
    await over();
    expect(voice.waiting.size).toBe(1);
    const [{ brief }] = endings() as [Voice["noted"][number]];
    expect(brief.includes("until now not how that went")).toBe(isKnown);
    expect(brief.startsWith("This is only for you to know")).toBe(!isKnown);
  });

  test("says nothing of a tap if it went without a card", async () => {
    const { work, voice, typesThere, over, endings } = await withPhone(new Voice(), {
      judgeAskedMessage: async () => "aligned",
    });
    const [name, args] = MESSAGE as [string, object];
    const messages = [{ to: "+12025550101", text: "The tulips are fine." }];
    work.follow([[name, { ...args, owner_asked: { messages } }], { says: "Nora has it." }]);
    typesThere();
    await over();
    const cards = voice.noted.filter(({ key }) => key.startsWith("approval-card:"));
    expect(cards.at(-1)!.brief).toContain("It went without a card");
    const [{ brief }] = endings() as [Voice["noted"][number]];
    expect(brief).toStartWith("This is only for you to know");
    expect(brief).not.toContain("approved");
  });

  test.each([
    [
      "en",
      `The request "${FERRY}", typed by the owner on their computer, has failed. On this call you were told that they approved its card, and until now not how that went. So whatever you have said of that, you said without knowing. The chat`,
    ],
    [
      "es-ES",
      "ha fallado. En esta llamada se te dijo que aprobó su tarjeta, y hasta ahora no cómo fue. Así que lo que hayas dicho de eso, lo dijiste sin saberlo. ",
    ],
  ] as const)("words that in %s", (locale, words) => {
    const brief = controlPrompts(locale).endingBrief({
      askedOn: { kind: "desktop", isSpoken: false },
      request: FERRY,
      status: "failed",
      wasApproved: true,
    });
    expect(brief).toContain(words);
    if (locale === "en") expect(brief).toStartWith(words);
  });

  /** It is asked for on a call there, which is over when it ends. */
  async function saidThere(isCaller = false) {
    const at = await withPhone();
    const { work, pocket, spokenThere, isAccepted, over, told } = at;
    const { epoch } = pocket.socket;
    await openCall(work.runtime, "pocket", epoch, { sessionChannel: "standard" });
    const release = work.holdRequests();
    work.follow([{ says: ANSWER }]);
    const handedOver = spokenThere();
    await until(isAccepted);
    // Whose request it was outlasts the call, which leaves the session to the owner again.
    if (isCaller) work.ledger.isAskedByCaller = () => true;
    await openAiCall(work.runtime, "DELETE", { sessionId: "pocket", connectionEpoch: epoch });
    release();
    await handedOver;
    await over();
    return told().map(({ brief }) => brief);
  }

  test("is known if it was said on a call there that is over", async () => {
    expect(await saidThere()).toEqual([
      `This is only for you to know, for when they come to it. The request "${FERRY}", said by the owner on a call on "Fixture", is no longer being worked on. Nobody knows whether they have heard what came of it. What came of it: ${ANSWER}`,
    ]);
  });

  test("is not told if somebody else asked for it on that call", async () => {
    expect(await saidThere(true)).toEqual([]);
  });

  test("is told without its words if it is private", async () => {
    const { work, typesThere, over, endings } = await withPhone();
    work.follow([
      () => {
        recordTaskSources(work.ledger.database, "pocket", "task-far", "kept-out");
        return ["list_reminders"];
      },
      { says: ANSWER },
    ]);
    typesThere();
    await over();
    expect(endings()).toMatchObject([{ sources: [] }]);
    expect(endings()[0]!.isCurrent!()).toBe(true);
    expect(endings()[0]!.brief).toEndWith(
      'A request, typed by the owner on "Fixture", about something private, is no longer being worked on. The chat has written back there, where they can read it.',
    );
  });

  test("tells nobody else who is on a call", async () => {
    const { work, desk, typesThere, over, told, hangUp } = await withPhone();
    await hangUp();
    await work.phoneCall("mac", desk.socket.epoch);
    work.follow([{ says: ANSWER }]);
    typesThere();
    await over();
    expect(told()).toEqual([]);
  });

  // What the call starts with can be read again right before the offer.
  test.each([
    ["and she has it once", "after its context was read"],
    ["and is in what the call starts with", "before its context is read again"],
    ["and she has it once if the chats cannot be read", "before, but that fails"],
    ["and she has it once if that chat is left out for a secret", "before, but it is withheld"],
  ])("can end while the call is starting, %s", async (_how, when) => {
    const { work, voice, starts, typesThere, over, told, hangUp } = await withPhone();
    await hangUp();
    const connected = Promise.withResolvers<void>();
    const createCall = voice.createCall.bind(voice);
    let isStarting = false;
    let read: string | undefined;
    const isUnread = when.includes("but");
    if (when.endsWith("withheld")) work.ledger.conversation.withhold("pocket");
    voice.createCall = async (input) => {
      isStarting = true;
      await connected.promise;
      if (when.endsWith("fails"))
        spyOn(typedElsewhere, "readTypedElsewhere").mockImplementationOnce(() => {
          throw new Error("Unreadable");
        });
      if (when.startsWith("before")) read = JSON.stringify(input.current?.());
      return createCall(input);
    };
    const release = work.holdRequests();
    work.follow([{ says: ANSWER }]);
    typesThere();
    // The call begins with the request already open.
    await until(() => work.state("far"));
    const started = starts();
    await until(() => isStarting);
    release();
    await over();
    expect(told()).toEqual([]);
    connected.resolve();
    await started;
    const isInStart = read !== undefined && !isUnread;
    if (read) expect(read.includes(ANSWER)).toBe(isInStart);
    else expect(when).toStartWith("after");
    expect(told().map(({ brief }) => brief.includes(ANSWER))).toEqual(isInStart ? [] : [true]);
  });

  test.each([
    ["en", { kind: "desktop" }, "typed by the owner on their computer, was cancelled. The chat"],
    ["en", {}, "typed by the owner on another device, was cancelled. The chat"],
    ["es-ES", { kind: "watch" }, 'por escrito en su reloj, "Find the ferry", se ha cancelado.'],
  ] as const)("names the device it came from (%s, %j)", (locale, device, words) => {
    const askedOn = { ...device, isSpoken: false };
    expect(
      controlPrompts(locale).endingBrief({ askedOn, request: FERRY, status: "cancelled" }),
    ).toContain(words);
  });
});

describe("what a tool has done", () => {
  test.each<[string, object, object, Parameters<typeof doing>[3], DoneThing | undefined]>([
    [
      "add_standing_instruction",
      { text: ` ${RULE.text} ` },
      saved("add"),
      { after: has },
      { kind: "rule", did: "saved", id: RULE.id, text: RULE.text },
    ],
    [
      "update_standing_instruction",
      { id: RULE.id, revision: 1, text: "Ask first" },
      saved("update"),
      { before: has, after: { rules: [{ ...RULE, text: "Ask first" }] } },
      { kind: "rule", did: "changed", id: RULE.id, text: "Ask first" },
    ],
    [
      "delete_standing_instruction",
      { id: RULE.id, revision: 1 },
      saved("delete"),
      { before: has },
      { kind: "rule", did: "deleted", id: RULE.id, text: RULE.text },
    ],
    [
      "watch_t3_thread",
      { threadId: " thread-1 " },
      thread(true),
      { after: has },
      { kind: "thread", did: "watched", id: "thread-1", title: "Tidy the shed" },
    ],
    [
      "stop_watching_t3_thread",
      { threadId: "thread-1" },
      { stopped: true },
      { before: has },
      { kind: "thread", did: "unwatched", id: "thread-1", title: "Tidy the shed" },
    ],
    // A refusal of one is told, without the words of a new one.
    [
      "add_standing_instruction",
      { text: "Order the Kestrel" },
      { kind: "denied", reason: "They did not ask for this." },
      { before: has, after: has },
      { kind: "rule", did: "refused", id: expect.any(String) },
    ],
    [
      "update_standing_instruction",
      { id: RULE.id, revision: 1, text: "Order the Kestrel" },
      { kind: "denied", reason: "They did not ask for this." },
      { before: has, after: has },
      { kind: "rule", did: "refused", id: RULE.id, text: RULE.text },
    ],
    [
      "delete_standing_instruction",
      { id: RULE.id, revision: 1 },
      { kind: "denied", reason: "They did not ask for this." },
      { before: has, after: has },
      { kind: "rule", did: "refused", id: RULE.id, text: RULE.text },
    ],
    // None of these changed anything.
    [
      "add_standing_instruction",
      { text: RULE.text },
      { alreadySaved: true },
      { before: has, after: has },
      undefined,
    ],
    [
      "delete_standing_instruction",
      { id: "gone", revision: 2 },
      { kind: "denied", reason: "There is no such instruction." },
      { before: has, after: has },
      undefined,
    ],
    ["watch_t3_thread", { threadId: "thread-1" }, thread(false), {}, undefined],
    ["stop_watching_t3_thread", { threadId: "thread-1" }, { stopped: false }, {}, undefined],
    ["save_reminder", TULIPS, { saved: true, title: TULIPS.title }, {}, undefined],
    ["list_reminders", {}, { reminders: [] }, {}, undefined],
  ])("%s with %j", (name, args, result, records, expected) => {
    expect(doing(name, args, result, records)).toEqual(expected);
  });

  const reminder = {
    id: "r",
    kind: "recurring" as const,
    title: "Pay the «rent»",
    dueAt: "2099-01-05T08:00:00.000Z",
    timezone: "Europe/Madrid",
    cron: "0 9 * * 1",
    createdAt: "",
    revision: 1,
    runCount: 0,
  };
  test.each([
    [
      "en",
      'the reminder "Pay the \\u00abrent\\u00bb" was saved, and now it repeats on the cron schedule 0 9 * * 1 and it is next due Monday, 5 January 2099 at 09:00 (Europe/Madrid)',
    ],
    [
      "es-ES",
      'el recordatorio "Pay the \\u00abrent\\u00bb" se ha guardado, y ahora se repite según el horario cron 0 9 * * 1 y la próxima vez es el lunes, 5 de enero de 2099, 9:00 (Europe/Madrid)',
    ],
  ] as const)("names a repeating reminder in %s", (locale, words) => {
    const { workDoneBrief } = controlPrompts(locale);
    expect(workDoneBrief({ kind: "reminder", did: "saved", reminder })).toContain(words);
  });

  test("goes by the records on whether something still holds", () => {
    const there = recordsOf([reminder], [RULE], [THREAD]);
    const gone = recordsOf([], [], []);
    const changed = recordsOf([{ ...reminder, cron: "0 9 * * 2" }], [{ ...RULE, text: "Go" }], []);
    const { id, text } = RULE;
    const things: [now: DoneThing, over: DoneThing][] = [
      [
        { kind: "reminder", did: "saved", reminder },
        { kind: "reminder", did: "deleted", reminder },
      ],
      [
        { kind: "rule", did: "changed", id, text },
        { kind: "rule", did: "deleted", id, text },
      ],
      [
        { kind: "thread", did: "watched", id: THREAD.threadId },
        { kind: "thread", did: "unwatched", id: THREAD.threadId },
      ],
    ];
    for (const [now, over] of things) {
      expect([there, changed, gone].map((at) => stillHolds(at, now))).toEqual([true, false, false]);
      expect(stillHolds(there, over)).toBe(false);
      expect(stillHolds(gone, over)).toBe(true);
    }
  });

  test.each([
    [
      "en",
      [
        'Done: added to their standing rules, which now have "Go".',
        'Done: changed among their standing rules, which now have "Go".',
        'Done: the standing rule "Go" was deleted.',
      ],
    ],
    [
      "es-ES",
      [
        'Hecho: añadido a sus instrucciones permanentes, que ahora dicen "Go".',
        'Hecho: cambiado entre sus instrucciones permanentes, que ahora dicen "Go".',
        'Hecho: la instrucción permanente "Go" se ha borrado.',
      ],
    ],
  ] as const)("says in %s what became of a rule", (locale, told) => {
    const { doneFact } = controlPrompts(locale);
    const became = (["saved", "changed", "deleted"] as const).map((did) =>
      doneFact({ kind: "rule", did, id: "r", text: "Go" }),
    );
    expect(became).toEqual([...told]);
  });

  test.each([
    [
      "en",
      [
        "Your reminder “Water the tulips” is set for Saturday, 3 January 2099 at 17:00 (Europe/Madrid).",
        "Your reminder “Water the tulips” repeats, next on Saturday, 3 January 2099 at 17:00 (Europe/Madrid).",
        "Your reminder “Water the tulips” is paused. Once resumed, it is set for Saturday, 3 January 2099 at 17:00 (Europe/Madrid).",
        "Your reminder “Water the tulips” is paused.",
        "Your reminder “Water the tulips” is deleted.",
      ],
    ],
    [
      "es-ES",
      [
        "Tu recordatorio «Water the tulips» está puesto para el sábado, 3 de enero de 2099, 17:00 (Europe/Madrid).",
        "Tu recordatorio «Water the tulips» se repite, la próxima vez el sábado, 3 de enero de 2099, 17:00 (Europe/Madrid).",
        "Tu recordatorio «Water the tulips» está en pausa. Cuando lo reanudes, quedará puesto para el sábado, 3 de enero de 2099, 17:00 (Europe/Madrid).",
        "Tu recordatorio «Water the tulips» está en pausa.",
        "Tu recordatorio «Water the tulips» está borrado.",
      ],
    ],
  ] as const)("tells the owner in %s how a reminder stands", (locale, told) => {
    const { savedForOwner } = controlPrompts(locale);
    const once = {
      ...TULIPS,
      id: "tulips",
      kind: "once",
      createdAt: "2099-01-01T09:00:00.000Z",
      revision: 1,
      runCount: 0,
    } as const;
    const { dueAt: _next, ...every } = { ...once, kind: "recurring", cron: "0 17 * * *" } as const;
    const stands = [
      { did: "saved", reminder: once },
      { did: "changed", reminder: { ...every, dueAt: once.dueAt } },
      { did: "changed", reminder: { ...once, pausedAt: once.createdAt } },
      { did: "changed", reminder: { ...every, pausedAt: once.createdAt } },
      { did: "deleted", reminder: once },
    ] as const;
    expect(stands.map((one) => savedForOwner({ kind: "reminder", ...one }))).toEqual([...told]);
  });

  test.each([
    [
      "en",
      "a new standing rule, which is not saved",
      'the standing rule "Go", which stays as it is',
    ],
    [
      "es-ES",
      "una instrucción permanente nueva, que no está guardada",
      'la instrucción permanente "Go", que sigue como estaba',
    ],
  ] as const)("says in %s what a refusal left as it was", (locale, added, changed) => {
    const { workDoneBrief } = controlPrompts(locale);
    const refused = { kind: "rule", did: "refused", id: "r" } as const;
    expect(workDoneBrief(refused)).toContain(added);
    expect(workDoneBrief({ ...refused, text: "Go" })).toContain(changed);
    const now = recordsOf([], [{ ...RULE, id: "r", text: "Go" }], []);
    expect(stillHolds(now, refused)).toBe(true);
    expect(stillHolds(now, { ...refused, text: "Go" })).toBe(true);
    expect(stillHolds(now, { ...refused, text: "Stop" })).toBe(false);
  });

  test.each([
    ["en", "ordered and sent nothing"],
    ["es-ES", "no ha pedido ni enviado nada"],
  ] as const)("says in %s that a rule for later has set nothing going", (locale, words) => {
    const { workDoneBrief } = controlPrompts(locale);
    const { id, text } = RULE;
    const about = (did: "saved" | "changed" | "deleted") =>
      workDoneBrief({ kind: "rule", did, id, text });
    expect(about("saved")).toContain(words);
    expect(about("changed")).toContain(words);
    expect(about("deleted")).not.toContain(words);
    expect(workDoneBrief({ kind: "reminder", did: "saved", reminder })).not.toContain(words);
  });

  test("names a thread without a title by its ID", () => {
    const { workDoneBrief } = controlPrompts("en");
    expect(workDoneBrief({ kind: "thread", did: "unwatched", id: "thread-1" })).toContain(
      'the coding thread "thread-1" is no longer watched',
    );
  });
});
