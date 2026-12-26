/**
 * What her voice knows of a job that goes on: what its tools have verifiably done so far. Real
 * sockets against the real daemon, with scripted models, a real worker and a made-up plugin.
 */
import { describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { type DoneThing, watchForDone } from "./done-so-far.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { controlPrompts } from "./prompts/index.ts";
import { openAiCall } from "./runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { type Call, startTypedWork, type Step, write } from "./typed-work-fixture.ts";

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

class Voice extends FakePhoneRealtime {
  readonly noted: Parameters<
    NonNullable<NonNullable<OperatorRuntimeOptions["openAiRealtime"]>["noteWatch"]>
  >[0][] = [];
  noteWatch(input: Voice["noted"][number]) {
    this.noted.push(input);
    return true;
  }
}

async function onCall(voice = new Voice()) {
  const work = await startTypedWork({ openAiRealtime: voice });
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
    hangUp: () => openAiCall(work.runtime, "DELETE", { sessionId: "mac", connectionEpoch: epoch }),
  };
}

describe("a job that goes on after one part of it is done", () => {
  test("has her voice know of a saved reminder while a card of the same job waits", async () => {
    const { work, desk, voice, asks, done, waits, results } = await onCall();
    await asks([SAVE, MESSAGE]);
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
    await asks([SAVE, MESSAGE]);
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
      reminders: { list: () => ({ reminders: [], pausedReminders: [], items: [] }) },
      rules: { list: () => (now.rules ?? []) as never },
      watcher: { listWatches: () => (now.watches ?? []) as never },
    },
    name,
    args,
  );
  now = after;
  return read?.(result);
};
const saved = (action: string) => ({ action, saved: true });
const has = { rules: [RULE], watches: [THREAD] };
const thread = (isWatched: boolean) => ({ kind: "untrusted", data: { isWatched } });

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
      { id: RULE.id, revision: 2 },
      { kind: "denied", reason: "The instruction changed." },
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

  test("names a thread without a title by its ID", () => {
    const { workDoneBrief } = controlPrompts("en");
    expect(workDoneBrief({ kind: "thread", did: "unwatched", id: "thread-1" })).toContain(
      'the coding thread "thread-1" is no longer watched',
    );
  });
});
