import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { onCleanup, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import type { Ledger } from "./ledger.ts";
import type { PluginManager } from "./plugin-manager.ts";
import { controlPrompts } from "./prompts/index.ts";
import { incoming, passphrase, setup } from "./owner-line-fixture.ts";
import { NO_GOODBYE } from "./spoken-conversation-fixture.ts";
import { isHiddenTask, recordedSources } from "./source-labels.ts";
import { type Step, write } from "./typed-work-fixture.ts";
import { READ_FILE_TOOL_NAME } from "./worker-files.ts";

useBrainDaemon();
afterEach(() => setSystemTime());

/** The jobs of which it is not settled yet whether the owner knows how they ended. */
const openAlerts = (ledger: Ledger) =>
  ledger.database.query<{ n: number }, []>("SELECT count(*) AS n FROM job_alerts").get()!.n;

/** The inbox does not wait for an app to show the outcome. */
const SOON = { seenWaitMs: 1, reconnectWaitMs: 1, startDelayMs: 0 };
const HOUR = 3_600_000;
const WATER = {
  title: "Water the tulips",
  dueAt: "2099-01-03T18:00:00+01:00",
  timezone: "Europe/Madrid",
  settledBy: "at six in the evening",
  asksFor: "new",
};
const TEXT = "The proofs come on Thursday";
/** The unlocked line is held to what the same call from the owner's app does. */
const WHERE = [
  ["in the app", true],
  ["on the unlocked line", false],
] as const;

/** How the inbox stands with a job: what its items say, and whether they still ask for a look. */
const inbox = ({ ledger }: { ledger: Ledger }) =>
  ledger.phoneErrands
    .listInboxItems({ limit: 50 })
    .map(({ kind, state, priority, summary }) => ({ kind, state, priority, summary }));

/** What the inbox says of the card. */
const cardNote = (at: { ledger: Ledger }) =>
  inbox(at).flatMap(({ state, summary }) => (summary.includes("to Nora is ready") ? state : []));

/** How a call ends: with a goodbye, or because either side of it is gone. */
const ENDINGS = ["hang-up", "the provider goes first", "the bridge goes first"] as const;
type Ending = (typeof ENDINGS)[number];

describe.each(WHERE)("after a call %s", (_where, onApp) => {
  /** A call that has ended with a card up, on a connection that the caller's side has closed. */
  async function left(ending: Ending = "hang-up", text = TEXT) {
    const at = await setup({ onApp, extra: { jobAlertTiming: SOON } });
    const { ask, calls, finished, hang, phone, screen, sessionId, work } = at;
    await ask("Write to Nora.", [write(text)]);
    const card = await screen.sees();
    // Nothing of the job itself keeps the card up, as it has said what it had to say.
    await until(() => finished() === 1);
    if (ending === "hang-up") await hang();
    if (ending === "the provider goes first") calls.endLine(sessionId);
    phone.close();
    await until(() => !work.runtime.appConnected(sessionId));
    if (ending === "the bridge goes first") calls.endLine(sessionId);
    // The app can come back to a call that lost its line. Nobody comes back to one of the phone line.
    if (!onApp) await until(() => work.runtime.openCall(sessionId) === undefined);
    // A card finds out within a tenth of a second that its owner is gone. One that is slower to do so
    // can only let this pass.
    await Bun.sleep(300);
    expect(screen.shown()).toMatchObject({ open: [{ cardId: card.cardId }], decided: [] });
    return { ...at, card };
  }

  test.each(ENDINGS)("a card waits for the owner (%s)", async (ending) => {
    const { card, ledger, screen, work } = await left(ending);
    const { expiresAt } = card.card as { expiresAt: number };
    expect(expiresAt - Date.now()).toBeGreaterThan(0.9 * HOUR);
    expect(cardNote({ ledger })).toEqual(["unread"]);

    const answer = screen.approval(card);
    screen.elsewhere(answer);
    expect(await screen.reply(answer)).toMatchObject({ type: "command" });
    await until(() => work.notes.length > 0);
    expect(work.notes).toEqual([`send_message ${TEXT}`]);
    expect(screen.shown().decided).toMatchObject([{ cardId: card.cardId, outcome: "approved" }]);
    expect(cardNote({ ledger })).toEqual(["acted"]);
  });

  test("she hears whether a screen can show the card of a message", async () => {
    const senders = [{ name: "WhatsApp", draftsFreely: false }];
    let changed!: (snapshot: object, brief: string) => void;
    const at = await setup({
      onApp,
      personaId: onApp ? "sky" : "marta",
      extra: {
        plugins: {
          approvedSenders: async () => senders,
          enabledVoiceBrief: async () => ({ hasEnabled: true, brief: "WhatsApp is enabled" }),
          onChange(listener: typeof changed) {
            changed = listener;
            return () => {};
          },
        } as unknown as PluginManager,
      },
    });
    const { sendApprovalBrief } = controlPrompts(onApp ? "en" : "es-ES");
    const hears = (screen: "ready" | "later") => {
      const brief = sendApprovalBrief(senders, screen, onApp);
      return until(() => at.noted.at(-1)?.brief === brief, `the note that it is ${screen}`);
    };
    changed({ fingerprint: "fixture" }, "WhatsApp is enabled");
    await hears("ready");
    // Without the app a card waits until it is open again. On its own call, the app is there.
    if (onApp) return;
    at.socket.close();
    await until(() => !at.work.runtime.appConnected("chat"));
    await hears("later");
  });

  test("a message that then fails to go out is in the inbox", async () => {
    const at = await left("hang-up", "Refused by the chat");
    at.screen.elsewhere(at.screen.approval(at.card));
    await until(() => inbox(at).some(({ summary }) => summary.includes("No such chat")));
    expect(inbox(at).find(({ summary }) => summary.includes("No such chat"))).toMatchObject({
      state: "unread",
      priority: "high",
    });
    expect(cardNote(at)).toEqual(["acted"]);
  });

  test("a worker reads the owner's files, also once they have hung up", async () => {
    const at = await setup({ onApp, extra: { jobAlertTiming: SOON } });
    const folder = mkdtempSync(join(tmpdir(), "overseer-line-"));
    onCleanup(() => rmSync(folder, { recursive: true }));
    writeFileSync(join(folder, "tides.txt"), "High water at nine");
    const hasHungUp = Promise.withResolvers<void>();
    const read: string[] = [];
    const found = "The tide is highest at nine";
    at.work.helpWith(async (tools) => {
      const look = async () => {
        const args = { path: join(folder, "tides.txt") };
        read.push(
          JSON.stringify(await tools.invoke(READ_FILE_TOOL_NAME, args, { toolCallId: "read" })),
        );
      };
      await look();
      await hasHungUp.promise;
      await look();
      return found;
    });
    await at.ask("When is high water?", [
      ["spawn_agent", { task_name: "Read the tides", message: "Read them", wait: false }],
    ]);
    await until(() => read.length === 1 && at.finished() === 1);
    await at.hang();
    at.phone.close();
    hasHungUp.resolve();
    await until(() => openAlerts(at.ledger) === 0);
    expect(read).toEqual([
      expect.stringContaining("High water at nine"),
      expect.stringContaining("High water at nine"),
    ]);
    expect(inbox(at)).toMatchObject([{ state: "unread", summary: expect.stringContaining(found) }]);
  });

  test("a card that they decline sends nothing", async () => {
    const { card, ledger, screen, work } = await left();
    const answer = screen.approval(card, "deny");
    screen.elsewhere(answer);
    expect(await screen.reply(answer)).toMatchObject({ type: "command" });
    await screen.noneOpen();
    expect(screen.shown().decided).toMatchObject([{ cardId: card.cardId, outcome: "declined" }]);
    expect(cardNote({ ledger })).toEqual(["acted"]);
    expect(work.notes).toEqual([]);
  });

  /** That of a call in the app stays open for as long as they need. */
  const testOnLine = test.skipIf(onApp);
  test.skipIf(!onApp).each(["after its hour", "through a restart"])(
    "a card that they leave stays open %s",
    async (when) => {
      const { card, ledger, screen, work } = await left();
      let pocket = screen;
      if (when === "after its hour") {
        setSystemTime(new Date(Date.now() + 1.1 * HOUR));
        await until(() => ledger.subagents.listForSession("mac")[0]!.status === "completed");
      } else {
        await work.restart();
        const { socket } = await work.owner("chat", "pocket", { conversationCards: 1 });
        pocket = cardScreen(socket, "chat", "android");
      }
      const again = await pocket.sees(card.cardId);
      expect(cardNote(work)).toEqual(["unread"]);
      expect(work.notes).toEqual([]);

      pocket.elsewhere(pocket.approval(again));
      await until(() => work.notes.length > 0);
      expect(work.notes).toEqual([`send_message ${TEXT}`]);
      expect(cardNote(work)).toEqual(["acted"]);
    },
  );

  testOnLine("a card that they leave is over when it expires", async () => {
    const { card, ledger, screen, work } = await left();
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await screen.noneOpen();
    const answer = screen.approval(card);
    screen.elsewhere(answer);
    expect((await screen.reply(answer)).type).toBe("conversation.decided");
    expect(cardNote({ ledger })).toEqual(["acted"]);
    expect(work.notes).toEqual([]);
  });

  /** A job that ends during a call, of which she tells them, or which they hang up on. */
  test.each([
    ["a result", "told them", [], true],
    ["a result", "never got to", [], false],
    ["a saved reminder", "told them", [["save_reminder", WATER]], true],
    ["a saved reminder", "never got to", [["save_reminder", WATER]], false],
  ] as [string, string, Step[], boolean][])(
    "%s that she %s",
    async (_what, _how, steps, isTold) => {
      const at = await incoming(
        {
          judgeJob: async ({ said }) => ({ told: said.length > 0, stands: "done" }),
          judgeEntry: NO_GOODBYE,
          jobAlertTiming: SOON,
        },
        onApp,
      );
      const { errors, finished, hang, hear, ledger, phone, say, says, sessionId, work } = at;
      if (!onApp) await say(passphrase);
      const result = "The tulips are on the balcony";
      work.follow([...steps, { says: result }]);
      hear("What about the tulips?", 3_000);
      await until(() => finished() === 1 || errors.length > 0);
      expect(errors).toEqual([]);
      // It is the last thing said, so the record of it is only complete once the call is over.
      if (isTold) says(result, 6_000);
      await hang();
      phone.close();
      await until(() => openAlerts(ledger) === 0);
      expect(inbox(at)).toEqual(
        isTold ? [] : [{ kind: "job_result", state: "unread", priority: "high", summary: result }],
      );
      const { taskId } = outcomes(ledger, sessionId)[0]!;
      expect(isHiddenTask(ledger.database, sessionId, taskId!)).toBe(false);
    },
  );

  test("a reminder that the follow-up saves again, in other words, is kept once", async () => {
    const verdicts = ["partial" as const];
    const at = await setup({
      onApp,
      extra: { judgeReply: async () => verdicts.shift() ?? "complete" },
    });
    const again = { ...WATER, title: "Tulips need water", dueAt: "2099-01-03T18:01:00+01:00" };
    await at.ask("Remind me to water the tulips.", [
      ["save_reminder", WATER],
      "answers",
      ["save_reminder", again],
    ]);
    await until(() => at.finished() === 1);
    expect(at.work.requests.at(-1)!.text).toContain("already saved");
    expect(at.ledger.reminders.scheduled().map(({ title }) => title)).toEqual([WATER.title]);
  });

  testOnLine("a card is over when the daemon restarts", async () => {
    const { card, screen, work } = await left();
    const answer = screen.approval(card);
    await work.restart();
    const { socket } = await work.owner("chat", "pocket", { conversationCards: 1 });
    const pocket = cardScreen(socket, "chat", "android");
    await until(() => pocket.received("conversation.cards").length > 0);
    pocket.elsewhere(answer);
    expect((await pocket.reply(answer)).type).not.toBe("command");
    expect(pocket.shown().open).toEqual([]);
    expect(work.notes).toEqual([]);
    expect(cardNote(work)).toEqual(["acted"]);
  });
});

/** The turns of a call, with what other models may be given of them. */
const turns = (ledger: Ledger, sessionId: string) =>
  ledger.replay(sessionId, 0).events.flatMap(({ type, payload, ingestionPolicy, eventId }) =>
    type === "UserTurnFinal" || type === "AssistantTurnFinal"
      ? {
          text: (payload as { text: string }).text,
          isKept: ingestionPolicy === "eligible",
          sources: recordedSources(ledger.database, sessionId, eventId),
        }
      : [],
  );
const limits = (ledger: Ledger) =>
  ledger.database.query<{ cause: string }, []>("SELECT cause FROM hindsight_call_limits").all();

/** Without what an operator wrote, which nobody heard. */
const spoken = ({ ledger, sessionId }: { ledger: Ledger; sessionId: string }) =>
  turns(ledger, sessionId).filter(({ text }) => text !== "Done");

type Spoken = ReturnType<typeof spoken>[number];
/** Whoever said it on the locked line, its words are in no record. */
const REDACTED: Spoken = { text: "[REDACTED_PASSPHRASE]", isKept: false, sources: "unknown" };
const theirs = (text: string): Spoken => ({ text, isKept: true, sources: [] });

/** Ends the call, and gives what is kept of what was said on it, and what is not. */
async function wordsOf(at: Awaited<ReturnType<typeof incoming>>, count: number) {
  await at.hang();
  await until(() => spoken(at).length === count);
  expect(at.errors).toEqual([]);
  expect(limits(at.ledger)).toEqual([]);
  // Whose turn is saved first depends on when each of them is taken to have finished.
  const all = spoken(at).toSorted((one, other) => one.text.localeCompare(other.text));
  return { kept: all.filter(({ isKept }) => isKept), left: all.filter(({ isKept }) => !isKept) };
}

describe("the passphrase comes while she speaks", () => {
  test("the sentence that she ends after it stays out, and her next one is theirs", async () => {
    const at = await incoming();
    at.says("Who is calling", 500, 1_000);
    at.hear(passphrase, 700, 900);
    await at.unlocks();
    at.says(", please?", 1_000, 1_500);
    at.hear("It's me.", 3_000, 3_500);
    at.says("Hello, you.", 6_000, 6_500);
    expect(await wordsOf(at, 4)).toEqual({
      kept: [theirs("Hello, you."), theirs("It's me.")],
      left: [REDACTED, REDACTED],
    });
  });

  test("what she tells once it is taken is theirs, also if she had gone on before that", async () => {
    const at = await incoming();
    at.says("Who is calling", 500, 800);
    at.hear(passphrase, 900, 1_500);
    at.says(", please?", 1_600, 1_900);
    await at.unlocks();
    at.hear("It's me.", 2_100, 2_500);
    at.says("The tulips are on the balcony.", 3_000, 3_500);
    expect(await wordsOf(at, 4)).toEqual({
      kept: [theirs("It's me."), theirs("The tulips are on the balcony.")],
      left: [REDACTED, REDACTED],
    });
  });

  test("words that took no time by the clock stay out as well", async () => {
    const at = await incoming();
    at.says("Who is calling?", 500, 500);
    at.hear(passphrase, 700, 900);
    await at.unlocks();
    expect(await wordsOf(at, 2)).toEqual({ kept: [], left: [REDACTED, REDACTED] });
  });
});

/** The call has ended, and with it all that it left. Only the report of it is in the inbox. */
async function over(
  at: Awaited<ReturnType<typeof incoming>>,
  report: object,
  { workers = 0 } = {},
) {
  // What a worker of the call found is held until the call is over.
  expect(at.work.runtime.canHoldWorkerResults(at.sessionId)).toBe(workers > 0);
  at.hear("The proofs come on Thursday.", 3_000);
  at.says("I'll note that.", 6_000);
  await at.hang();
  at.phone.close();
  await until(() => spoken(at).length === 3 && inbox(at).length === 1);
  // Whatever were to come of it can only be missed here, never made up.
  await Bun.sleep(300);
  expect(spoken(at).filter(({ isKept }) => isKept)).toEqual([]);
  expect(limits(at.ledger)).toEqual([{ cause: "context" }]);
  expect(inbox(at)).toMatchObject([{ kind: "call_summary", state: "unread", ...report }]);
  expect(at.screen.shown()).toEqual({ open: [], withheld: [], decided: [] });
  expect(at.work.notes).toEqual([]);
  expect(at.work.workers).toHaveLength(workers);
}

describe("a call that nobody unlocked", () => {
  test("from their own number", async () => {
    const at = await incoming({ jobAlertTiming: SOON });
    await expect(at.ask("Write to Nora.", [write(TEXT)])).rejects.toThrow("locked");
    await over(at, {
      priority: "normal",
      summary: expect.stringContaining("did not give the passphrase"),
    });
    expect(at.work.requests).toEqual([]);
  });

  test("from a stranger", async () => {
    const at = await incoming({ jobAlertTiming: SOON }, false, "+12025550177");
    await at.ask("Write to Nora.", [write(TEXT)]);
    await until(() => at.finished() === 1);
    await over(
      at,
      {
        priority: "high",
        summary: expect.stringContaining("Caller: The proofs come on Thursday."),
      },
      // She may start one there too. It shows and sends nothing here.
      { workers: 1 },
    );
  });
});
