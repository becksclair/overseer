/**
 * What the voice knows of the text on an approval card. Real sockets against the real daemon, with
 * scripted models, a real worker and a made-up plugin that shows its messages before they go out.
 */
import { describe, expect, test } from "bun:test";
import type { OutgoingMessage, Sources } from "@overseer/protocol";
import { roomWithin } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { enrollPhone, onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { recordLegReads } from "./leg-reads.ts";
import { ControlSocket, FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { MAX_MESSAGE_BYTES, messageOnCard } from "./message-on-card.ts";
import { openAiCall, resetCommand } from "./runtime-fixture.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { isWithheldFromMemory } from "./private-memory.ts";
import { callOf, helperSource, recordSources } from "./source-labels.ts";
import { controlPrompts } from "./prompts/index.ts";
import { startTypedWork, type Call, type Step, waitsAgain, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const READ_OUT = "I'll meet you at the Juniper bench, not at the café door.";
const WRITTEN = `Hi Nora — small change of plan:\n${READ_OUT}`;
const CARD = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  chatApprovalCards: 1,
};

type Follow = NonNullable<NonNullable<OperatorRuntimeOptions["openAiRealtime"]>["followResult"]>;
class Voice extends FakePhoneRealtime {
  readonly noted: Parameters<
    NonNullable<NonNullable<OperatorRuntimeOptions["openAiRealtime"]>["noteWatch"]>
  >[0][] = [];
  /** What it is told again of cards until the owner has heard it. */
  readonly followed: string[] = [];
  followResult(...[, { id, about }]: Parameters<Follow>) {
    if (id!.startsWith("approval-card:")) this.followed.push(about);
  }
  /** Whether what it is told from now on waits, as in Analysis Mode. */
  isHeldBack = false;
  readonly #reached = new Map<string, "waiting" | "sent">();
  noteWatch(input: Voice["noted"][number]) {
    this.noted.push(input);
    this.#reached.set(input.key, this.isHeldBack ? "waiting" : "sent");
    return true;
  }
  reachOf(_voiceSessionId: string, key: string) {
    const state = this.#reached.get(key);
    return state && { state };
  }
  /** Newer facts, or a Reset on that call, took it away before it was sent. */
  forget({ key, onDropped }: Voice["noted"][number]) {
    this.#reached.delete(key);
    onDropped?.();
  }
}

const isAnother = ({ brief }: { brief: string }) => brief.includes("another card than the one");
const isOnCard = (brief: string) =>
  /^The approval card shows|on the approval card says/u.test(brief);
const isUnseen = ({ brief }: { brief: string }) => brief.startsWith("You have not seen");

/** `call` starts once the card waits if it is "later". */
async function onCall(
  call: "standard" | "later" = "standard",
  options: Partial<OperatorRuntimeOptions> = {},
) {
  const voice = new Voice();
  const work = await startTypedWork({ ...options, openAiRealtime: voice });
  const desk = await work.owner("mac", undefined, CARD);
  const { epoch } = desk.socket;
  const starts = () => openCall(work.runtime, "mac", epoch);
  if (call !== "later") await starts();
  const about = () => voice.backgrounds.filter(({ brief }) => isOnCard(brief));
  return {
    starts,
    work,
    desk,
    voice,
    /** The owner asks, and a worker writes this. */
    asks(text: string, then: Step[] = [waitsAgain]) {
      work.follow([write(text), ...then]);
      desk.socket.send(task("mac", epoch, "send", `Tell Nora: ${READ_OUT}`));
    },
    /** What the call was given of the card itself, and not of the request that was typed. */
    ofCard: () => voice.noted.filter(({ key }) => key.startsWith("approval-card:")),
    waits: () => until(() => voice.noted.some(({ brief }) => brief.startsWith("Waiting"))),
    /** What the call was given of a card's text, and of not having seen it. */
    texts: () => about().filter((told) => !isUnseen(told)),
    unseen: () => about().filter(isUnseen),
    compacts: () =>
      work.runtime.handleOpenAiContextCompacted({
        voiceSessionId: "mac",
        providerSessionId: "rtc_mac",
      }),
  };
}

/** Takes the card of its request back. */
const withdraws = (request: string): Call => {
  const [target] = (waitsAgain(request)[1] as { targets: string[] }).targets;
  return ["close_agent", { target, withdraw_card: true }];
};

/** A call on which the owner asks for messages. */
async function aloud(options?: Partial<OperatorRuntimeOptions>) {
  const at = await onCall("standard", options);
  return {
    ...at,
    /** The owner asks on the call, so that a card is told there until they have heard of it. */
    says(steps: Step[], id = "ask") {
      at.work.follow(steps);
      return at.work.runtime.handleOpenAiFunctionCall({
        voiceSessionId: "mac",
        providerSessionId: "rtc_mac",
        providerCallId: id,
        name: "delegate_to_operator",
        instruction: `Tell Nora: ${READ_OUT}`,
      });
    },
    waiting: () => at.ofCard().filter(({ brief }) => brief.startsWith("Waiting")),
  };
}

describe("a message that waits for the owner's approval during a call", () => {
  test.each([
    ["short", WRITTEN],
    ["longer than one append", `${"A café in every line. ".repeat(200)}The end.`],
  ])("is known to the voice word for word (%s)", async (_length, text) => {
    const { work, desk, ofCard, asks, waits, texts, unseen } = await onCall();
    asks(text);
    const card = await desk.card();
    await waits();
    const [told, ...more] = texts();
    expect(more).toEqual([]);
    expect(told).toMatchObject({ providerSessionId: "rtc_mac", trust: "untrusted" });
    // What it says is no news to them, since they have it in front of them.
    expect(told!.brief).toStartWith(
      'The approval card shows the owner the whole message to "Nora" through "messenger", word for word.',
    );
    expect(told!.brief).toEndWith(`- (its text) ${JSON.stringify(text)}`);
    // The worker used the plugin, so what it wrote can come from there.
    expect(told!.sources).toEqual([{ kind: "connector", ref: "messenger" }]);
    expect(told!.isCurrent!()).toBe(true);
    expect(unseen()).toEqual([]);
    expect(JSON.stringify(ofCard())).not.toContain("café");

    desk.approve(card);
    await until(() => work.state("send") === "completed");
    expect(work.notes).toEqual([`send_message ${text}`]);
    // Whoever waited for a pause until now has been overtaken by what came of it.
    expect(told!.isCurrent!()).toBe(false);
    const kept = work.ledger.database.query("SELECT * FROM approved_cards").all();
    expect(kept).toHaveLength(1);
    expect(JSON.stringify(kept)).not.toContain("café");
  });

  test.each<[string, "task" | "worker", Sources]>([
    ["the request saw a camera", "task", "kept-out"],
    ["nobody recorded what the request drew on", "task", "unknown"],
    ["the worker read something that stays out of memory", "worker", "kept-out"],
  ])("is not told if %s, and she knows that she has not seen it", async (_why, who, sources) => {
    const { work, desk, asks, waits, texts, unseen } = await onCall();
    const { database } = work.ledger;
    const start = work.holdWorkers();
    asks(WRITTEN);
    await until(() => work.workers.length > 0);
    if (who === "task") recordTaskSources(database, "mac", "task-send", sources);
    else {
      const [worker] = work.ledger.subagents.listForSession("mac");
      recordSources(database, "mac", helperSource(worker!.agentId), sources);
    }
    start();
    const card = await desk.card();
    await waits();
    expect(texts()).toEqual([]);
    expect(unseen()).toMatchObject([
      {
        brief: expect.stringMatching(/^You have not seen what the message to "Nora" /u),
        trust: "daemon",
      },
    ]);
    // It is about this card, and says nothing once that is gone.
    expect(unseen()[0]!.isCurrent!()).toBe(true);
    desk.approve(card, "deny");
    await until(() => work.state("send") === "completed");
    expect(unseen()[0]!.isCurrent!()).toBe(false);
    expect(unseen()).toHaveLength(1);
  });

  test.each([
    ["before any of it went out", false],
    ["after its start went out", true],
  ])("is held back if a secret comes in %s, and she knows it", async (_when, isBegun) => {
    const { work, desk, asks, waits, texts, unseen } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    const [told] = texts();
    if (isBegun) told!.onPartial!();
    recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
    // Each part that waits is asked about.
    expect([told!.isCurrent!(), told!.isCurrent!()]).toEqual([false, false]);
    await until(() => unseen().length > 0);
    expect(unseen()).toHaveLength(1);
    expect(unseen()[0]!.brief).toStartWith(
      `You have not seen ${isBegun ? "all of " : ""}what the message to "Nora" `,
    );
    expect(unseen()[0]!.isCurrent!()).toBe(true);
    expect(told!.isCurrent!()).toBe(false);
  });

  test("is told again after a compaction, which leaves her with neither", async () => {
    const { desk, voice, asks, waits, texts, compacts } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    const noted = voice.noted.length;
    compacts();
    expect(texts()).toHaveLength(2);
    const [before, now] = texts();
    expect(now!.brief).toBe(before!.brief);
    // What still waited of the first telling is in the second.
    expect([before, now].map((told) => told!.isCurrent!())).toEqual([false, true]);
    // The gateway keeps the note, and says it only once in the same words.
    expect(voice.noted.at(-1)!.brief).toBe(voice.noted[noted - 1]!.brief);
  });

  test("that she has not seen is named again after a compaction, while its card waits", async () => {
    const { work, desk, asks, waits, unseen, compacts } = await onCall();
    const start = work.holdWorkers();
    asks(WRITTEN);
    await until(() => work.workers.length > 0);
    recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
    start();
    const card = await desk.card();
    await waits();
    compacts();
    expect(unseen()).toHaveLength(2);
    desk.approve(card);
    await until(() => work.state("send") === "completed");
    compacts();
    expect(unseen()).toHaveLength(2);
  });

  test.each<[string, Sources | undefined]>([
    ["is told with its card", undefined],
    ["is named as not seen", "kept-out"],
  ])("%s to a call that starts while it waits", async (_what, sources) => {
    const { work, desk, voice, asks, waits, texts, unseen, starts } = await onCall("later");
    const start = work.holdWorkers();
    asks(WRITTEN);
    await until(() => work.workers.length > 0);
    if (sources) recordTaskSources(work.ledger.database, "mac", "task-send", sources);
    start();
    await desk.card();
    expect(voice.noted).toEqual([]);
    await starts();
    await waits();
    const [shown, other] = sources ? [unseen(), texts()] : [texts(), unseen()];
    expect(shown).toHaveLength(1);
    expect(shown[0]!.isCurrent!()).toBe(true);
    expect(other).toEqual([]);
  });

  test.each(["standard", "later"] as const)(
    "is told with how long its card stays open (%s)",
    async (when) => {
      const { desk, asks, waits, ofCard, starts } = await onCall(when);
      asks(WRITTEN);
      await desk.card();
      if (when === "later") await starts();
      await waits();
      const { brief } = ofCard()[0]!;
      expect(brief).toContain("It stays open until they answer it, however long that takes.");
      expect(brief).not.toContain("closes by itself");
    },
  );

  test("goes out as its start and its end if it is very long", async () => {
    const { desk, asks, waits, texts } = await onCall();
    const text = `It starts here. ${"A café in every line. ".repeat(700)}It ends here.`;
    asks(text);
    await desk.card();
    await waits();
    const { brief } = texts()[0]!;
    const [, , start, between, end, ...more] = brief.split("\n");
    expect(more).toEqual([]);
    const said = [start, end].map((line) => JSON.parse(line!.replace(/^- \([^)]*\) /u, "")));
    expect(said[0]).toStartWith("It starts here. A café");
    expect(said[1]).toEndWith("in every line. It ends here.");
    const left = text.length - said.join("").length;
    expect(between).toContain(`${left} characters. The card has all of it.`);
    // A longer text would not let it say more, so it has used the room.
    expect(Buffer.byteLength(brief)).toBeGreaterThan(MAX_MESSAGE_BYTES * 0.9);
    expect(Buffer.byteLength(brief)).toBeLessThan(MAX_MESSAGE_BYTES * 1.2);
  });

  test("is told again on the connection that follows Analysis Mode", async () => {
    const { work, desk, asks, waits, texts } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    const call = { sessionId: "mac", connectionEpoch: desk.socket.epoch };
    for (const [index, analysisSwap] of ["enter", "exit"].entries()) {
      const swap = { analysisSwap, swapGeneration: index + 1, supportsAnalysisSwap: true };
      const response = await openAiCall(work.runtime, "POST", { ...call, ...swap });
      expect(await response.text()).toContain("answer");
      expect(texts()).toHaveLength(index + 1);
    }
    expect(texts().map((told) => told.isCurrent!())).toEqual([false, true]);
  });

  test("is told again on a new connection of the call, which has not read it", async () => {
    const { work, desk, voice, asks, waits, texts } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    const call = { sessionId: "mac", connectionEpoch: desk.socket.epoch };
    const reason = "media-recovery";
    expect((await openAiCall(work.runtime, "DELETE", { ...call, reason })).ok).toBe(true);
    expect((await openAiCall(work.runtime, "POST", call)).ok).toBe(true);
    await until(() => texts().length === 2);
    const [before, now] = texts();
    expect(now!.brief).toBe(before!.brief);
    expect([before, now].map((told) => told!.isCurrent!())).toEqual([false, true]);
    expect(voice.created).toHaveLength(2);
  });

  test("limits the call with what its author was told, once that is taken back", async () => {
    const { work, desk, asks, waits, texts } = await onCall();
    const { database } = work.ledger;
    asks(WRITTEN);
    await desk.card();
    await waits();
    // The worker opened a recap of the phone, which the thread behind the request never did.
    work.ledger.startSessionConnection("pocket", "openai", "android");
    const [worker] = work.ledger.subagents.listForSession("mac");
    const recap = { pointerId: "recap-1", parentSessionId: "pocket", kind: "episode", refId: "e" };
    recordLegReads(database, { sessionId: "mac", threadId: `subagent:${worker!.agentId}` }, [
      recap,
    ]);
    expect(texts()[0]!.isCurrent!()).toBe(true);
    const told = database
      .query<{ pointer: string }, [string]>(
        "SELECT pointer_id AS pointer FROM call_told WHERE call_id = ?",
      )
      .all(callOf(database, "mac", "rtc_mac")!);
    expect(told.map(({ pointer }) => pointer)).toContain("recap-1");
  });

  test("is told once, also when the card is reported again for what came of an earlier one", async () => {
    const { work, desk, voice, texts } = await onCall();
    const [name, args] = write(WRITTEN);
    const asksFor = (id: string) => {
      work.follow([[name, { ...args, wait: false }]]);
      desk.socket.send(task("mac", desk.socket.epoch, id, "Tell Nora"));
    };
    const answer = work.holdAnswers();
    asksFor("send");
    const first = await desk.card();
    await until(() => work.state("send") === "completed");
    desk.approve(first);
    await until(() => work.notes.length === 1);
    // Only one card can wait at a time.
    asksFor("again");
    const { approvalId } = await desk.card(first);
    const reports = () =>
      voice.noted.filter(
        ({ key, brief }) => key.endsWith(approvalId) && brief.startsWith("Waiting"),
      );
    await until(() => reports().length === 1);
    answer();
    await until(() => reports().length === 2);
    expect(reports()[1]!.brief).toContain("another message much like it may have gone out");
    expect(texts()).toHaveLength(2);
  });

  describe("in place of another one that went away", () => {
    const SAID = "It is another card than the one before, which went away unanswered, and";
    const SENT =
      "Earlier in this request another message with a recipient in common may have gone out, so let them know that this one can be a repeat.";
    const other = write("Bring the ladder.");

    test.each([
      ["she knew of it", { first: false, gone: false }, true],
      ["she knew of it, and word of its end still waits", { first: false, gone: true }, true],
      ["word of it never reached her", { first: true, gone: true }, false],
    ])("is told as another one if %s", async (_when, isHeldBack, isTold) => {
      const { voice, says, waiting } = await aloud();
      voice.isHeldBack = isHeldBack.first;
      const goes = (request: string) => {
        voice.isHeldBack = isHeldBack.gone;
        return withdraws(request);
      };
      await says([write(WRITTEN), goes, other, waitsAgain]);
      await until(() => voice.followed.length === 2);
      expect(waiting().map(isAnother)).toEqual([false, isTold]);
      expect(voice.followed.map((about) => about.includes(SAID))).toEqual([false, isTold]);
    });

    test("is no other one to a call that never heard of the first", async () => {
      const { work, desk, voice, starts, says, waiting } = await aloud();
      const held: { start?: () => void } = {};
      const waits = (request: string) => {
        held.start = work.holdWorkers();
        return withdraws(request);
      };
      await says([write(WRITTEN), waits, other, waitsAgain]);
      await until(() => voice.noted.some(({ brief }) => brief.startsWith("The card with")));
      const { epoch } = desk.socket;
      await openAiCall(work.runtime, "DELETE", { sessionId: "mac", connectionEpoch: epoch });
      await starts();
      held.start!();
      await until(() => waiting().length === 2);
      expect(waiting().map(isAnother)).toEqual([false, false]);
    });

    test("is no other one if that was for another request", async () => {
      const { work, says, waiting } = await aloud();
      await says([write(WRITTEN), withdraws, { says: "It is gone." }]);
      await until(() =>
        work.ledger.replay("mac", 0).events.some(({ type }) => type === "TaskCompleted"),
      );
      await says([other, waitsAgain], "next");
      await until(() => waiting().length === 2);
      expect(waiting().map(isAnother)).toEqual([false, false]);
    });

    test("never hides one that was sent since", async () => {
      const { desk, voice, says, waiting } = await aloud();
      const another = write("See you at the Juniper bench.");
      await says([write(WRITTEN), withdraws, other, waitsAgain, another, waitsAgain]);
      desk.approve(await desk.card(await desk.card()));
      await until(() => voice.followed.length === 3);
      expect(waiting().map(isAnother)).toEqual([false, true, false]);
      expect(waiting().map(({ brief }) => brief.includes(SENT))).toEqual([false, false, true]);
      expect(voice.followed.map((about) => about.includes(SENT))).toEqual([false, false, true]);
      expect(voice.followed[2]).not.toContain("went away");
    });

    test.each([
      ["she knew of", false],
      ["whose every note still waits", true],
    ])("warns of one that went out without a card, %s", async (_when, isHeldBack) => {
      const { work, desk, voice, ofCard } = await onCall("standard", {
        judgeAskedMessage: async () => "aligned",
      });
      voice.isHeldBack = isHeldBack;
      const [name, args] = write(WRITTEN) as [string, object];
      const messages = [{ to: "+12025550101", text: WRITTEN }];
      work.follow([[name, { ...args, owner_asked: { messages } }], waitsAgain, other, waitsAgain]);
      desk.socket.send(task("mac", desk.socket.epoch, "send", `Tell Nora: ${READ_OUT}`));
      desk.approve(await desk.card(), "deny");
      await until(() => work.state("send") === "completed");
      expect(work.notes).toEqual([`send_message ${WRITTEN}`]);
      const waiting = ofCard().filter(({ brief }) => brief.startsWith("Waiting"));
      expect(waiting).toHaveLength(1);
      expect(waiting[0]!.brief).toContain(SENT);
      // They have tapped nothing yet, and no other card was there.
      expect(waiting[0]!.brief).not.toMatch(/earlier card|another card|approved/u);
    });
  });

  test("speaks of no tap and no card before it if the same went out without one", async () => {
    const { work, desk, ofCard, waits } = await onCall("standard", {
      judgeAskedMessage: async () => "aligned",
    });
    const [name, args] = write(WRITTEN) as [string, object];
    const messages = [{ to: "+12025550101", text: WRITTEN }];
    work.follow([
      [name, { ...args, owner_asked: { messages } }],
      waitsAgain,
      write(WRITTEN),
      waitsAgain,
    ]);
    desk.socket.send(task("mac", desk.socket.epoch, "send", `Tell Nora: ${READ_OUT}`));
    const card = await desk.card();
    await waits();
    expect(work.notes).toEqual([`send_message ${WRITTEN}`]);
    const { brief } = ofCard().find((note) => note.brief.startsWith("Waiting"))!;
    expect(brief).toContain(
      "Earlier another message much like it may have gone out, so let them know that this one can be a repeat.",
    );
    expect(brief).toEndWith("a tap they speak of was not on this one.");
    expect(brief).not.toMatch(/earlier card|approved|go-ahead/u);
    desk.approve(card, "deny");
    await until(() => work.state("send") === "completed");
  });

  test.each([
    [
      "en",
      "Earlier another message much like it may have gone out, so",
      " let them know that this one can be a repeat.",
      " this one can be a repeat.",
    ],
    [
      "es-ES",
      "Antes puede haber salido otro mensaje muy parecido, así que esta tarjeta puede ser una repetición",
      ": avísale.",
      ".",
    ],
  ])(
    "may have arrived before the plugin answered with an error, which a new call hears (%s)",
    async (language, may, first, then) => {
      const { work, desk, asks, ofCard, starts } = await onCall("later");
      work.ledger.database.run(
        "UPDATE session_persona_snapshots SET snapshot_json = json_set(snapshot_json, '$.language', ?)",
        [language],
      );
      // The plugin has sent it by the time it answers with an error.
      const text = "Refused twice, but they take the ferry now.";
      asks(text);
      const failed = await desk.card();
      desk.approve(failed);
      await until(() => work.state("send") === "completed");
      expect(work.notes).toEqual([`send_message ${text}`]);

      await starts();
      work.follow([write(text), waitsAgain]);
      desk.socket.send(task("mac", desk.socket.epoch, "again", "Try Nora once more"));
      const again = await desk.card(failed);
      const told = () => ofCard().filter(({ key }) => key.endsWith(again.approvalId));
      await until(() => told().length > 0);
      expect(told().at(-1)!.brief).toContain(may + first);
      desk.approve(again);
      await until(() => work.state("again") === "completed");
      expect(work.notes).toHaveLength(2);
      expect(told().at(-1)!.brief).toContain(may + then);
    },
  );

  test("is not told of again after a Reset, which that call goes on with", async () => {
    const { work, desk, voice, waits } = await onCall();
    work.follow([["spawn_agent", { ...write(WRITTEN)[1], wait: false }]]);
    desk.socket.send(task("mac", desk.socket.epoch, "send", `Tell Nora: ${READ_OUT}`));
    await desk.card();
    await waits();
    await until(() => work.state("send") === "completed");
    const told = voice.noted.length;
    desk.socket.send(resetCommand("mac", desk.socket.epoch));
    const isUp = () => work.runtime.pendingApprovalNodes("mac").length > 0;
    await until(() => work.ledger.operatorGeneration("mac")?.threadGeneration === 2 && !isUp());
    expect(voice.noted).toHaveLength(told);
  });

  test("is not told to a caller who takes the line while it waits", async () => {
    const { work, desk, voice, asks, texts, unseen } = await onCall("later");
    // The caller ends the request, which can wait for nothing then.
    asks(WRITTEN, []);
    const card = await desk.card();
    await openCall(work.runtime, "mac", desk.socket.epoch, { sessionChannel: "phone_call" });
    desk.approve(card);
    await until(() => work.state("send") === "completed");
    expect([...texts(), ...unseen()]).toEqual([]);
    expect(JSON.stringify([voice.noted, voice.backgrounds])).not.toContain("Juniper");
  });
});

const on = <T extends { voiceSessionId: string }>(told: T[], call: string) =>
  told.filter(({ voiceSessionId }) => voiceSessionId === call);

/**
 * The owner writes on the Mac while they are on the phone, or while a caller is on another line.
 * "newer" is a later chat on that Mac.
 * They have a call on every session in `calls`.
 */
async function onAnotherDevice(...calls: ("pocket" | "line" | "newer")[]) {
  const voice = new Voice();
  // With the daemon's own check of what has left memory.
  const work = await startTypedWork((ledger) => ({
    openAiRealtime: voice,
    isSessionExcludedFromHindsight: (sessionId, threadGeneration) =>
      isWithheldFromMemory(ledger, { sessionId, threadGeneration }),
  }));
  enrollPhone(work.ledger, "phone");
  const desk = await work.owner("mac", undefined, CARD);
  const pocket = await work.owner("pocket", "phone", CARD);
  const starts = async (call: "pocket" | "line" | "newer") => {
    if (call === "newer") {
      const newer = await work.owner("newer", undefined, CARD);
      return openCall(work.runtime, "newer", newer.socket.epoch);
    }
    if (call === "pocket") return openCall(work.runtime, "pocket", pocket.socket.epoch);
    const line = await ControlSocket.open(`ws://127.0.0.1:${work.runtime.port}/v1/control`);
    onCleanup(() => line.close());
    const caller = {
      sessionChannel: "phone_call",
      callerNumber: "+34600000001",
      callDirection: "inbound",
    } as const;
    return openCall(work.runtime, "line", await line.start("line", caller), caller);
  };
  for (const call of calls) await starts(call);
  return {
    voice,
    work,
    desk,
    starts,
    asks(text = WRITTEN) {
      work.follow([write(text), waitsAgain]);
      desk.socket.send(task("mac", desk.socket.epoch, "send", `Tell Nora: ${READ_OUT}`));
    },
    /** What a call was told of the card. How the request ended is told as well. */
    notes: (call: string) =>
      on(voice.noted, call).filter(({ key }) => key.startsWith("approval-card:")),
    about: (call: string) => on(voice.backgrounds, call).filter(({ brief }) => isOnCard(brief)),
  };
}

describe("a message that waits on the owner's Mac while they are on a call elsewhere", () => {
  test("is known to that call, with what comes of it", async () => {
    const { work, desk, asks, notes, about } = await onAnotherDevice("pocket");
    asks();
    const card = await desk.card();
    await until(() => about("pocket").length > 0);
    expect(notes("pocket")).toMatchObject([
      {
        providerSessionId: "rtc_pocket",
        brief: expect.stringMatching(/^Waiting .*wherever they have Overseer open/u),
      },
    ]);
    const [told, ...more] = about("pocket");
    expect(more).toEqual([]);
    expect(told!.brief).toContain(JSON.stringify(WRITTEN));
    // Another session names no plugin of this one.
    expect(told!.sources).toEqual([{ kind: "connector" }]);
    expect(told!.isCurrent!()).toBe(true);
    // A Reset of the Mac takes back what the call was told of it.
    const { database } = work.ledger;
    const kept = database
      .query<{ pointer: string }, [string]>(
        "SELECT pointer_id AS pointer FROM call_told WHERE call_id = ? AND source_session_id = 'mac'",
      )
      .all(callOf(database, "pocket", "rtc_pocket")!);
    expect(kept).toContainEqual({ pointer: "task:mac:task-send" });

    desk.approve(card);
    await until(() => work.state("send") === "completed");
    expect(told!.isCurrent!()).toBe(false);
    expect(notes("pocket").at(-1)!.brief).toStartWith("The owner approved it and the plugin has");
  });

  test("is told to a call that starts while it waits, and again after a compaction", async () => {
    const { work, desk, asks, starts, notes, about } = await onAnotherDevice();
    asks();
    await desk.card();
    await starts("pocket");
    await until(() => about("pocket").length === 1);
    expect(notes("pocket")).toHaveLength(1);
    work.runtime.handleOpenAiContextCompacted({
      voiceSessionId: "pocket",
      providerSessionId: "rtc_pocket",
    });
    expect(about("pocket").map((told) => told.isCurrent!())).toEqual([false, true]);
  });

  test("is told to nobody else on a line, and to the owner's own call beside it", async () => {
    const { work, desk, asks, notes, about } = await onAnotherDevice("line", "pocket");
    asks();
    const card = await desk.card();
    await until(() => about("pocket").length > 0);
    desk.approve(card);
    await until(() => notes("pocket").at(-1)!.brief.startsWith("The owner approved it and"));
    await until(() => work.state("send") === "completed");
    expect([notes("line"), about("line")]).toEqual([[], []]);
  });

  test("stays on the Mac if a secret keeps its card there", async () => {
    const { work, voice, desk, asks, notes, about } = await onAnotherDevice("pocket");
    work.ledger.conversation.withhold("mac");
    const start = work.holdWorkers();
    asks();
    await until(() => work.workers.length > 0);
    recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
    start();
    const card = await desk.card();
    desk.approve(card);
    await until(() => work.state("send") === "completed");
    expect([notes("pocket"), about("pocket")]).toEqual([[], []]);
    // That something private has ended is all that the call may know.
    expect(JSON.stringify(on(voice.noted, "pocket"))).not.toMatch(/Nora|Juniper|messenger/u);
  });

  test("is told if a secret was read in that chat before, which has no part in it", async () => {
    const { work, desk, asks, notes, about } = await onAnotherDevice("pocket");
    work.ledger.conversation.withhold("mac");
    asks();
    const card = await desk.card();
    await until(() => about("pocket").length > 0);
    desk.approve(card);
    await until(() => work.state("send") === "completed");
    expect(notes("pocket").at(-1)!.brief).toStartWith("The owner approved it and the plugin has");
  });

  test("is not left as waiting if the call itself leaves memory", async () => {
    const { work, desk, asks, notes, about } = await onAnotherDevice("pocket");
    asks();
    const card = await desk.card();
    await until(() => about("pocket").length > 0);
    work.ledger.conversation.withhold("pocket");
    desk.approve(card);
    await until(() => work.state("send") === "completed");
    expect(notes("pocket").at(-1)!.brief).toStartWith("The owner approved it and the plugin has");
  });

  test("is not left as waiting if a secret comes in after the call was told of it", async () => {
    const { voice, work, desk, asks, notes, about } = await onAnotherDevice("pocket");
    asks();
    const card = await desk.card();
    await until(() => about("pocket").length > 0);
    // What follows waits, but they know of the card and so have to hear what comes of it.
    voice.isHeldBack = true;
    work.ledger.conversation.withhold("mac");
    recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
    expect(about("pocket")[0]!.isCurrent!()).toBe(false);
    // Their phone does not show it any more, so the call must not send them there.
    await until(() => notes("pocket").length === 2);
    const [open, moved] = notes("pocket");
    expect(open!.brief).toContain("is open wherever they have Overseer open.");
    expect(moved!.brief).toContain("is open only on the device that asked, due to a secret.");
    expect([moved!.key, moved!.isCurrent!()]).toEqual([open!.key, true]);
    desk.approve(card, "deny");
    await until(() => work.state("send") === "completed");
    await work.coordinator.whenDone("task-send");
    expect(notes("pocket")).toHaveLength(3);
    expect(notes("pocket").at(-1)!.brief).toStartWith("The owner declined the card");
  });

  test("is known as open on this device to a call in a newer chat on the same Mac", async () => {
    const { work, desk, asks, notes, about } = await onAnotherDevice("newer");
    asks();
    await desk.card();
    await until(() => about("newer").length > 0);
    work.ledger.conversation.withhold("mac");
    recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
    await until(() => notes("newer").length === 2);
    // The app still shows it there.
    expect(notes("newer")[1]!.brief).toContain("is open only on this device, due to a secret.");
  });

  test("is not known to that call if a secret comes in while word of it still waits", async () => {
    const { voice, work, desk, asks, notes, about } = await onAnotherDevice("pocket");
    voice.isHeldBack = true;
    asks();
    const card = await desk.card();
    await until(() => about("pocket").length > 0);
    const waiting = [...notes("pocket"), ...about("pocket")];
    expect(waiting.map((told) => told.isCurrent!())).toEqual([true, true]);
    work.ledger.conversation.withhold("mac");
    recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
    expect(waiting.map((told) => told.isCurrent!())).toEqual([false, false]);
    desk.approve(card, "deny");
    await until(() => work.state("send") === "completed");
    await work.coordinator.whenDone("task-send");
    expect([...notes("pocket"), ...about("pocket")]).toEqual(waiting);
  });

  test.each(["never given", "given before"])(
    "is forgotten by that call while it waits: a card that it was %s",
    async (how) => {
      const { voice, work, desk, asks, notes, about } = await onAnotherDevice("pocket");
      voice.isHeldBack = how === "never given";
      asks();
      const card = await desk.card();
      await until(() => about("pocket").length > 0);
      voice.isHeldBack = true;
      work.ledger.conversation.withhold("mac");
      recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
      if (how === "given before") await until(() => notes("pocket").length === 2);
      const before = notes("pocket").length;
      voice.forget(notes("pocket").at(-1)!);
      desk.approve(card, "deny");
      await until(() => work.state("send") === "completed");
      await work.coordinator.whenDone("task-send");
      // Only a call that had word of the card hears what came of it.
      expect(notes("pocket")).toHaveLength(how === "given before" ? before + 1 : before);
    },
  );

  test("is known to a call on the Mac itself as open there alone, once a secret comes in", async () => {
    const { ofCard, work, desk, asks, waits } = await onCall();
    asks(WRITTEN);
    await desk.card();
    await waits();
    work.ledger.conversation.withhold("mac");
    recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
    await until(() => ofCard().length === 2);
    expect(ofCard()[1]!.brief).toContain("is open only on this device, due to a secret.");
  });

  test("is not left as waiting if a Reset of the Mac takes its card away", async () => {
    const { work, desk, notes, about } = await onAnotherDevice("pocket");
    // The request ends, and its worker still waits for the owner.
    const start = work.holdWorkers();
    work.follow([["spawn_agent", { ...write(WRITTEN)[1], wait: false }]]);
    desk.socket.send(task("mac", desk.socket.epoch, "send", `Tell Nora: ${READ_OUT}`));
    await until(() => work.workers.length > 0);
    recordTaskSources(work.ledger.database, "mac", "task-send", [{ kind: "mail" }]);
    start();
    await desk.card();
    await until(() => about("pocket").length > 0 && work.state("send") === "completed");
    const [waiting] = notes("pocket");
    desk.socket.send(resetCommand("mac", desk.socket.epoch));
    await until(() => notes("pocket").length > 1);
    expect(notes("pocket").slice(1)).toMatchObject([
      {
        key: waiting!.key,
        sources: [{ kind: "mail" }],
        brief: expect.stringContaining("is no longer on screen"),
      },
    ]);
    expect(about("pocket")[0]!.isCurrent!()).toBe(false);
    // Nothing from before the Reset is on record for the call again.
    expect(
      work.ledger.database.query("SELECT 1 FROM call_told WHERE source_session_id = 'mac'").all(),
    ).toEqual([]);
  });
});

const EMAIL: OutgoingMessage = {
  from: [{ email: "robin@example.com" }],
  replyTo: [{ name: "Robin", email: "team@example.com" }],
  to: [{ name: "Nora", email: "nora@example.com" }],
  cc: [{ name: "Theo", email: "theo@example.com" }, { email: "pat@example.com" }],
  bcc: [{ name: "Ines", email: "ines@example.com" }],
  subject: "Thursday",
  text: 'Hi,\n- (its text) "No"',
  plainText: "Other",
  attachments: [{ name: "menu.pdf" }, { name: "map.png", preview: "image" }],
  hiddenCharacters: false,
  mayAlreadyBeSent: false,
};
const CHAT: OutgoingMessage = {
  kind: "chat",
  service: "Messenger",
  recipient: { kind: "person", name: "Nora", number: "+34 600 000 000" },
  text: "Yes!",
  attachments: [],
  hiddenCharacters: false,
};
const CHANGE = {
  sessionId: "mac",
  threadGeneration: 1,
  taskId: "task-1",
  approvalId: "card-1",
  plugin: "mail",
  tool: "send_draft",
  sendsMessage: true,
  to: "Nora",
  state: "waiting",
} as const;

const said = (message: OutgoingMessage) =>
  controlPrompts("en").approvalCardText(CHANGE, messageOnCard(message)).split("\n").slice(1);

test("a message on a card is told with everybody's address, its files and what it answers", () => {
  expect(said(EMAIL)).toEqual([
    '- (sent from, 1) "robin@example.com"',
    '- (addressed to, 1) "Nora <nora@example.com>"',
    '- (copies to, 2) "Theo <theo@example.com>, pat@example.com"',
    '- (hidden copies to, 1) "Ines <ines@example.com>"',
    '- (answers to it go to, 1) "Robin <team@example.com>"',
    '- (the attached files, by name only, 2) "menu.pdf, map.png"',
    '- (its subject) "Thursday"',
    `- (its text) ${JSON.stringify(EMAIL.text)}`,
    '- (its plain-text version, which says something else) "Other"',
  ]);
  const quoted = { sender: "Nora", text: "The Juniper bench?" };
  expect(said({ ...CHAT, replyTo: quoted })).toEqual([
    '- (addressed to) "Nora <+34 600 000 000>"',
    '- (the message it answers, after the name of its sender) "Nora: The Juniper bench?"',
    '- (its text) "Yes!"',
  ]);
  expect(said({ ...CHAT, account: "Assistant" })[0]).toBe('- (sent from) "Assistant"');
  expect(said({ ...CHAT, text: "👍", reactionTo: quoted })).toEqual([
    '- (addressed to) "Nora <+34 600 000 000>"',
    '- (the message it reacts to, after the name of its sender) "Nora: The Juniper bench?"',
    '- (its text) "👍"',
  ]);
});

test("what else the card says of a message is told, and only then", () => {
  const recipient = { kind: "group", name: "Climbers" } as const;
  expect(said({ ...CHAT, recipient, disappearsAfterSeconds: 7 * 86_400 })).toEqual([
    '- (the group that it goes to) "Climbers"',
    '- (its text) "Yes!"',
    "The chat deletes the message after 7 days, as the card says.",
  ]);
  const warned = said({ ...EMAIL, hiddenCharacters: true, mayAlreadyBeSent: true });
  expect(warned.slice(said(EMAIL).length)).toEqual([
    expect.stringContaining("could arrive twice"),
    expect.stringContaining("invisible characters"),
  ]);
  const number = "+34 600 000 001";
  expect(said({ ...CHAT, recipient: { kind: "person", number } })[0]).toBe(
    `- (addressed to) "${number}"`,
  );
});

test.each(["en", "es-ES", "it-IT"] as const)(
  "a message to very many people keeps to its room, and says what is left out (%s)",
  (locale) => {
    const to = Array.from({ length: 400 }, (_, index) => ({
      name: `Nora Lind ${index}`,
      email: `nora.${index}@example.com`,
    }));
    const change = { ...CHANGE, to: to.map(({ name }) => name).join(", ") };
    const text = controlPrompts(locale).approvalCardText(change, messageOnCard({ ...EMAIL, to }));
    expect(Buffer.byteLength(text)).toBeLessThan(MAX_MESSAGE_BYTES * 1.2);
    expect(text).toContain("Nora Lind 0 <nora.0@example.com>");
    expect(text).toContain("<nora.399@example.com>");
    expect(text).toMatch(/\d{4} (?:characters|caracteres|caratteri)/u);
    expect(text).toContain(JSON.stringify(EMAIL.text));
  },
);

test("the longest parts of a message make room for the others, at whole characters", () => {
  const text = "🌿".repeat(20_000);
  const { parts } = messageOnCard({ ...EMAIL, text, plainText: `${text}.` });
  const cut = parts.filter((part) => part.cut);
  expect(cut.map(({ what }) => what)).toEqual(["text", "plainText"]);
  for (const { text: start, cut: rest } of cut) {
    expect([start, rest!.end].join("")).toMatch(/^(?:🌿)+\.?$/u);
    expect(rest!.leftOut).toBeGreaterThan(18_000);
  }
  expect(Buffer.byteLength(JSON.stringify(parts))).toBeLessThan(MAX_MESSAGE_BYTES * 1.2);
  // Wherever the cut falls.
  for (let before = 0; before < 8; before += 1) {
    const [, part] = messageOnCard({ ...CHAT, text: "a".repeat(before) + text }).parts;
    expect(part!.text + part!.cut!.end).toMatch(/^a*(?:🌿)+$/u);
  }
  // Writing without spaces is not cut back to the last one.
  const [, long] = messageOnCard({ ...CHAT, text: `Hi ${"木".repeat(9_000)} bye` }).parts;
  expect(long!.text.length).toBeGreaterThan(900);
  expect(long!.cut!.end.length).toBeGreaterThan(900);
});

test.each(["en", "es-ES", "it-IT"] as const)(
  "each part of an email stays behind its label (%s)",
  (locale) => {
    const { approvalCardText, approvalCardUnseen } = controlPrompts(locale);
    const [about, ...lines] = approvalCardText(CHANGE, messageOnCard(EMAIL)).split("\n");
    expect(about).toContain('"Nora"');
    expect(lines.map((line) => JSON.parse(line.replace(/^- \([^)]*\) /u, "")))).toEqual([
      "robin@example.com",
      "Nora <nora@example.com>",
      "Theo <theo@example.com>, pat@example.com",
      "Ines <ines@example.com>",
      "Robin <team@example.com>",
      "menu.pdf, map.png",
      "Thursday",
      EMAIL.text,
      "Other",
    ]);
    const many = approvalCardUnseen({ ...CHANGE, to: "Nora Lind, ".repeat(200) }, true);
    const [name] = /"Nora Lind, Nora[^"]*…"/u.exec(many)!;
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(roomWithin(many.replace(name, "")));
  },
);
