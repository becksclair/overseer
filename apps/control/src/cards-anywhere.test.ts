/**
 * A card of one part of the conversation, on the owner's other devices. Real sockets against the
 * real daemon, with scripted models and a made-up plugin that counts what reached it.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  inboxRef,
  type PhoneInboxItem,
  type ConversationCard,
  type DraftMessage,
  type PhoneInboxSnapshot,
} from "@overseer/protocol";
import { HeldByApproval } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import {
  connect,
  enrollPhone,
  onCleanup,
  outcomes,
  reset,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { REQUEST_OVER } from "./brain-subagents.ts";
import { cardAnswer, type CardAnswer, type RetiredCardKind } from "./card-answers.ts";
import { cardWaitOf } from "./card-waits.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { saveJobItem, taskOfItem } from "./job-items.ts";
import { noteGone, noteMade } from "./requests.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { recordSources } from "./source-labels.ts";
import {
  deleteHistory,
  type Call,
  type Card,
  codingLane,
  openRequestsIn,
  lastBlock,
  waitsAgain,
  writes,
  send,
  startTypedWork,
  type Step,
} from "./typed-work-fixture.ts";
import { WatchRulesBroker } from "./watch-rules.ts";
import { WatchRuleStore } from "./watch-rule-store.ts";

useBrainDaemon();
afterEach(() => void setSystemTime());

const FILE = Buffer.from("Menu").toString("base64");
const HOUR = 60 * 60_000;
const ALL_CARDS = {
  actionApprovalCards: 1,
  pluginApprovalCards: 1,
  messageApprovalCards: 1,
  draftCards: 1,
  reminderPauseCards: 1,
  reminderCreateCards: 1,
  reminderMoveCards: 1,
  conversationCards: 1,
};
type Work = Awaited<ReturnType<typeof startTypedWork>>;

/** One of the owner's devices, with its own part of the conversation. */
async function device(work: Work, sessionId: string, deviceId?: string, cards: object = ALL_CARDS) {
  const owner = await work.owner(sessionId, deviceId, cards);
  return {
    ...owner,
    ...cardScreen(owner.socket, sessionId, deviceId ? "android" : "desktop"),
    async left() {
      owner.socket.close();
      await until(() => !work.runtime.appConnected(sessionId));
    },
  };
}
type Device = Awaited<ReturnType<typeof device>>;

async function devices(options: Partial<OperatorRuntimeOptions> = {}) {
  const sentDrafts: DraftMessage[] = [];
  /** The coding jobs that were started. */
  const jobs: string[] = [];
  const work = await startTypedWork((ledger) => ({
    watchRules: new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) }),
    codingWorkers: codingLane(ledger, jobs),
    revokeAndroidDevice: (deviceId) => ledger.revokeAndroidDevice(deviceId),
    exchangeAndroidEnrollment: (request) => ledger.enrollAndroidDevice(request),
    judgeJob: async () => ({ told: false, stands: "done" }),
    jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
    draftTransport: {
      channel: "Post",
      async send(draft) {
        sentDrafts.push(draft);
        return { status: "sent", messageRef: `post-${sentDrafts.length}` };
      },
    },
    ...options,
  }));
  enrollPhone(work.ledger, "phone");
  enrollPhone(work.ledger, "tablet", "b".repeat(43));
  return {
    work,
    sentDrafts,
    jobs,
    watchRules: new WatchRulesBroker({ store: new WatchRuleStore(work.ledger.database) }),
    mac: (cards?: object) => device(work, "mac", undefined, cards),
    phone: (cards?: object) => device(work, "pocket", "phone", cards),
    tablet: (cards?: object) => device(work, "table", "tablet", cards),
  };
}

/**
 * Asks for something that a plugin only does with approval, and waits for its card. A helper that
 * is not waited for asks after the turn that started it.
 */
async function ask(
  work: Work,
  on: Device,
  wait: "spawn" | "answer" | "neither" = "spawn",
  to = "Ana",
) {
  const id = await on.upload("menu.txt", "Menu");
  const [name, args] = send(to, `overseer-file:${id}`);
  work.follow([
    [name, { ...args, ...(wait === "neither" && { wait: false }) }],
    ...(wait === "answer" ? [waitsAgain] : []),
  ]);
  const input = task(on.sessionId, on.socket.epoch, "send", `Order the menu for ${to}`);
  input.payload.attachmentIds.push(id);
  on.socket.send({ ...input, source: on.sessionId === "mac" ? "desktop" : "android" });
  return (await on.card()) as Card;
}
/** The fixture has received the next request, even if its answer is held. */
const nextStep = (work: Work, step: "wait_agent" | "peek_context" | "Done") =>
  until(() => work.requests.at(-1)?.got.split(" ")[0] === step, step);
const requestEnded = (work: Work, id = "send") => until(() => work.state(id) === "completed");
/** A spawn can return with the card still up. Its request ending says nothing about the action. */
async function isDone(work: Work, id = "send") {
  await requestEnded(work, id);
  await work.coordinator.whenDone(`task-${id}`);
}
const quiet = () => Bun.sleep(150);

const attachmentOutcomes = [
  ["approve", "Ana", "The plugin answered the call.", "The menu went out."],
  ["approve", "Nobody", "The plugin answered the call with an error.", "The attachment failed."],
  ["deny", "Ana", "declined it.", "You declined the attachment."],
] as const;

test.each(attachmentOutcomes)(
  "restart during wait_agent, then %s for %s",
  async (decision, to, outcome, message) => {
    const { work, mac, tablet } = await devices();
    const { approvalId } = await ask(work, await mac(), "answer", to);
    const wait = () => cardWaitOf(work.ledger.database, "send")?.state;
    const answers = () =>
      work.ledger
        .replay("mac", 0)
        .events.flatMap((event) =>
          event.type === "AssistantTurnFinal" ? [event.payload.text] : [],
        );

    await nextStep(work, "wait_agent");
    await until(() => wait() === "waiting", "the request to wait for the helper");
    await work.restart();
    await until(() => wait() === "parked", "the request to park");

    const other = await tablet();
    const card = await other.sees(approvalId);
    expect(answers()).toEqual([]);
    expect(work.attachmentAttempts).toEqual([]);

    const before = work.requests.length;
    work.follow([waitsAgain, { says: message }]);
    other.elsewhere(other.approval(card, decision));
    await isDone(work);
    await until(
      () =>
        !work.ledger.database.query("SELECT 1 FROM job_alerts WHERE task_id = 'task-send'").get(),
      "the job to settle",
    );
    expect(work.requests[before]!.text).toContain("is settled");
    expect(work.requests[before]!.text).toContain(outcome);
    expect(wait()).toBeUndefined();
    expect(answers()).toEqual([message]);

    await work.restart();
    await (await mac()).say("next", "What time is it?", [], [{ says: "Noon." }]);
    expect(answers()).toEqual([message, "Noon."]);
    expect(work.requests.filter((r) => r.tools.includes("write_to_owner"))).toHaveLength(0);
    expect(work.attachmentAttempts).toEqual(decision === "approve" ? [to] : []);
    expect(work.received).toEqual(decision === "approve" && to === "Ana" ? [FILE] : []);
  },
);

describe("a helper whose request ended with its card still up", () => {
  for (const restart of [false, true]) {
    test.each(attachmentOutcomes)(
      `%s for %s, ${restart ? "restart before the report" : "without a restart"}`,
      async (decision, to, outcome, message) => {
        const { work, mac, tablet } = await devices();
        const other = await tablet();
        const { approvalId } = await ask(work, await mac(), "spawn", to);
        await requestEnded(work);
        expect(work.received).toEqual([]);
        const posts = () =>
          work.ledger
            .replay("mac", 0)
            .events.filter(({ eventId }) => eventId.startsWith("own-post:"))
            .map(({ payload }) => (payload as { text: string }).text);
        const pending = () =>
          work.ledger.database.query("SELECT 1 FROM job_alerts WHERE task_id = 'task-send'").get();
        if (restart) work.holdReports();
        work.follow([writes(message)]);
        other.elsewhere(other.approval(await other.sees(approvalId), decision));
        if (restart) {
          await until(
            () =>
              work.ledger.database
                .query(
                  "SELECT 1 FROM brain_subagent_events WHERE event_type = 'owner_card' AND detail_json ->> 'state' = ?",
                )
                .get(decision === "deny" ? "declined" : to === "Nobody" ? "refused" : "done"),
            "the recorded card outcome",
          );
          expect(posts()).toEqual([]);
          await work.restart();
        }
        await until(() => !pending(), "the job to settle");
        const turns = () => work.requests.filter((r) => r.tools.includes("write_to_owner"));
        expect(turns()).toHaveLength(1);
        expect(lastBlock(turns()[0]!.text)).toContain(outcome);
        expect(posts()).toEqual([message]);
        await work.restart();
        await (await mac()).say("next", "What time is it?", [], []);
        expect(turns()).toHaveLength(1);
        expect(posts()).toEqual([message]);
        expect(work.received).toEqual(decision === "approve" && to === "Ana" ? [FILE] : []);
      },
    );
  }
});

async function pairAgain(work: Work) {
  const phoneKey = "a".repeat(64);
  work.ledger.database
    .query("INSERT INTO phone_pairings(device_id,phone_key,can_call) VALUES ('phone',?,1)")
    .run(phoneKey);
  const { payload } = work.ledger.createAndroidEnrollmentTicket({
    displayName: "New",
    origin: "https://fixture.invalid",
  });
  const deviceId = crypto.randomUUID();
  const response = await fetch(`http://127.0.0.1:${work.runtime.port}/v1/android/enroll`, {
    method: "POST",
    body: JSON.stringify({
      ticket: JSON.parse(payload).ticket,
      displayName: "New",
      credential: "c".repeat(43),
      deviceId,
      phoneKey,
      canCall: true,
    }),
  });
  expect(response.status).toBe(201);
  expect(work.ledger.sessionDeviceId("pocket")).toBe(deviceId);
  return deviceId;
}

test("a pending approval can still run exactly once after the phone pairs again", async () => {
  const { work, phone, mac } = await devices();
  const pocket = await phone();
  const desk = await mac();
  const { approvalId } = await ask(work, pocket);
  const answer = desk.approval(await desk.sees(approvalId));
  await pairAgain(work);
  expect(desk.shown().open.map((c) => c.cardId)).toContain(approvalId);
  desk.elsewhere(answer);
  expect(await desk.reply(answer)).toMatchObject({ outcome: { status: "succeeded" } });
  await isDone(work);
  desk.elsewhere(answer);
  await desk.reply(answer, 2);
  expect(work.received).toEqual([FILE]);
});

test("the re-paired phone can answer its own outstanding card", async () => {
  const { work, phone } = await devices();
  const original = await phone();
  const { approvalId } = await ask(work, original);
  const next = await pairAgain(work);
  const back = await device(work, "pocket", next);
  const card = await back.card();
  expect(card.approvalId).toBe(approvalId);
  back.approve(card);
  await isDone(work);
  expect(work.received).toEqual([FILE]);
});

describe("a card is answered on whichever device the owner has", () => {
  test("asked on the Mac, which is gone, and approved on the phone", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const { approvalId } = await ask(work, desk);
    await desk.left();

    const card = await pocket.sees(approvalId);
    expect(card).toMatchObject({
      sessionId: "mac",
      taskId: "task-send",
      device: { kind: "desktop" },
      kind: "action",
      card: { state: "pending", args: { plugin: "messenger", summary: expect.any(String) } },
    });
    const answer = pocket.approval(card);
    pocket.elsewhere(answer);
    expect(await pocket.reply(answer)).toMatchObject({
      type: "command",
      duplicate: false,
      outcome: { status: "succeeded" },
    });
    await isDone(work);
    expect(work.received).toEqual([FILE]);
    expect(outcomes(work.ledger, "mac")).toMatchObject([{ type: "TaskCompleted" }]);
    await pocket.noneOpen();
    expect(pocket.shown().decided).toMatchObject([
      { sessionId: "mac", cardId: approvalId, outcome: "approved", device: { name: "Fixture" } },
    ]);
  });

  test("asked on the phone, which is gone, and approved on the Mac", async () => {
    const { work, mac, phone } = await devices();
    const pocket = await phone();
    const { approvalId } = await ask(work, pocket);
    await pocket.left();
    // A device that comes later gets what waits as well.
    const desk = await mac();
    const card = await desk.sees(approvalId);
    expect(card).toMatchObject({ sessionId: "pocket", device: { name: "Fixture" } });
    desk.elsewhere(desk.approval(card));
    await isDone(work);
    expect(work.received).toEqual([FILE]);
    expect(outcomes(work.ledger, "pocket")).toMatchObject([{ type: "TaskCompleted" }]);
    expect(desk.shown().decided).toMatchObject([
      { outcome: "approved", device: { kind: "desktop" } },
    ]);
  });

  test("a card goes up while its device is gone", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const id = await desk.upload("menu.txt", "Menu");
    const finish = work.keepBusy();
    work.follow([send("Ana", `overseer-file:${id}`)]);
    const input = task("mac", desk.socket.epoch, "send", "Order the menu for Ana");
    input.payload.attachmentIds.push(id);
    desk.socket.send(input);
    await until(() => work.requests.length > 0);
    await desk.left();
    finish();
    pocket.elsewhere(pocket.approval(await pocket.sees()));
    await isDone(work);
    expect(work.received).toEqual([FILE]);
  });

  test("a helper asks after its turn, the Mac goes, and the phone approves", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const { approvalId } = await ask(work, desk, "neither");
    await requestEnded(work);
    await desk.left();
    const answer = pocket.approval(await pocket.sees(approvalId));
    pocket.elsewhere(answer);
    expect(await pocket.reply(answer)).toMatchObject({ outcome: { status: "succeeded" } });
    await until(() => work.received.length > 0, "the approved action");
    await pocket.noneOpen();
    expect(work.received).toEqual([FILE]);
  });

  test("the phone answers while it is connected to an earlier part of its own", async () => {
    const { work, mac } = await devices();
    const desk = await mac();
    const visiting = await device(work, "earlier", "phone", { ...ALL_CARDS, visit: true });
    const { approvalId } = await ask(work, desk);
    const answer = visiting.approval(await visiting.sees(approvalId));
    visiting.elsewhere(answer);
    expect(await visiting.reply(answer)).toMatchObject({ type: "command" });
    await isDone(work);
    expect(work.received).toEqual([FILE]);
  });

  test.each(["left", "paired again"])(
    "a reminder typed on the phone needs no card, also once the phone has %s",
    async (change) => {
      const { work, mac, phone } = await devices();
      const desk = await mac();
      const pocket = await phone();
      const finish = work.keepBusy();
      const reminder = {
        title: "Water the tulips",
        dueAt: "2099-01-03T18:00:00+01:00",
        timezone: "Europe/Madrid",
        settledBy: "at six in the evening",
        asksFor: "new",
      };
      work.follow([["save_reminder", reminder]]);
      pocket.socket.send({
        ...task("pocket", pocket.socket.epoch, "remind", "Remind me of the tulips at six"),
        source: "android",
      });
      await until(() => work.requests.length > 0);
      if (change === "paired again") await pairAgain(work);
      else await pocket.left();
      finish();
      await isDone(work, "remind");
      expect(work.ledger.reminders.scheduled()).toMatchObject([
        { title: "Water the tulips", dueAt: "2099-01-03T17:00:00.000Z" },
      ]);
      expect(desk.shown()).toEqual({ open: [], withheld: [], decided: [] });
    },
  );

  test("an attachment does not make coding work wait on either device", async () => {
    const { work, jobs, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const note = await desk.upload("notes.txt", "Fix the formatter");
    work.follow([["delegate_coding", { task: "Fix the formatter." }]]);
    const input = task("mac", desk.socket.epoch, "code", "Do what the notes say");
    input.payload.attachmentIds.push(note);
    desk.socket.send(input);
    await isDone(work, "code");
    expect(jobs).toEqual(["Fix the formatter."]);
    for (const app of [desk, pocket]) expect(app.shown().open).toEqual([]);
    // Or she would say that it was not started, and start it again when asked.
    expect(work.requests.at(-1)!.text).toContain("jobId");
    expect(work.requests.at(-1)!.text).not.toContain(REQUEST_OVER.reason);
  });

  test("another computer takes over: the approved call is made, and nothing more is read", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const id = await desk.upload("menu.txt", "Menu");
    work.follow([send("Ana", `overseer-file:${id}`), waitsAgain, ["get_daemon_health"]]);
    const input = task(
      "mac",
      desk.socket.epoch,
      "send",
      "Send Ana the menu, then look at the daemon",
    );
    input.payload.attachmentIds.push(id);
    desk.socket.send(input);
    const card = await pocket.sees();
    await nextStep(work, "wait_agent");
    const init = { type: "resume", owner: "desktop", ...ALL_CARDS };
    const other = await connect(work.runtime.port!, "mac", init, "other-computer");
    onCleanup(() => other.close());

    expect(await pocket.sees(card.cardId)).toMatchObject({ card: { state: "pending" } });
    const now = await pocket.sees();
    pocket.elsewhere(pocket.approval(now));
    await isDone(work);
    expect(work.received).toEqual([FILE]);
    const [sent, health] = work.requests.slice(-2).map(({ text }) => text);
    expect(sent).not.toContain(REQUEST_OVER.reason);
    expect(health).toContain(REQUEST_OVER.reason);
  });

  test.each([
    ["another computer took over", "other-computer"],
    ["the Mac reconnected", "client-mac"],
    ["the Mac left", undefined],
  ])("coding work without a card after %s", async (_, client) => {
    const { work, jobs, mac } = await devices();
    const desk = await mac();
    const release = work.keepBusy();
    work.follow([["delegate_coding", { task: "Fix the formatter." }], ["coding_status"]]);
    const input = task("mac", desk.socket.epoch, "code", "Fix the formatter.");
    input.payload.attachmentIds.push(await desk.upload("notes.txt", "Formatting notes"));
    desk.socket.send(input);
    await until(() => work.requests.length > 0);
    if (client) {
      const init = { type: "resume", owner: "desktop", ...ALL_CARDS };
      const next = await connect(work.runtime.port!, "mac", init, client);
      onCleanup(() => next.close());
    } else await desk.left();
    release();

    await isDone(work, "code");
    expect(jobs).toEqual(["Fix the formatter."]);
    const [started, status] = work.requests.slice(-2).map(({ text }) => text.includes("jobId"));
    expect([started, status]).toEqual([true, true]);
  });

  test("a call that runs on one device goes on while the card is answered on another", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const card = await ask(work, pocket);
    await openCall(work.runtime, "pocket", pocket.socket.epoch);
    desk.elsewhere(desk.approval(await desk.sees(card.approvalId)));
    await isDone(work);
    expect(work.received).toEqual([FILE]);
    // The call's own device hears it as well.
    await until(() => {
      const cards = pocket.received<{ type: "action.approval"; approval: unknown }>(
        "action.approval",
      );
      return cards.at(-1)?.approval === null;
    });
    expect(pocket.shown().decided).toMatchObject([
      { sessionId: "pocket", outcome: "approved", device: { kind: "desktop" } },
    ]);
  });
});

describe("one card has one answer", () => {
  test("both answer at the same moment, and the second learns what the first decided", async () => {
    const { work, mac, phone, tablet } = await devices();
    const desk = await mac();
    const [pocket, table] = [await phone(), await tablet()];
    const { approvalId } = await ask(work, desk);
    const [onPhone, onTablet] = [await pocket.sees(approvalId), await table.sees(approvalId)];
    const [yes, no] = [pocket.approval(onPhone), table.approval(onTablet, "deny")];
    pocket.elsewhere(yes);
    table.elsewhere(no);
    const replies = [await pocket.reply(yes), await table.reply(no)];
    expect(replies.map(({ type }) => type).toSorted()).toEqual(["command", "conversation.decided"]);
    await isDone(work);

    const wasApproved = replies[0]!.type === "command";
    expect(work.received).toEqual(wasApproved ? [FILE] : []);
    const outcome = wasApproved ? "approved" : "declined";
    expect(replies.find(({ decision }) => decision)?.decision).toMatchObject({
      cardId: approvalId,
      outcome,
      device: { name: "Fixture" },
    });
    for (const each of [desk, pocket, table]) {
      await each.noneOpen();
      expect(each.shown().decided).toMatchObject([{ cardId: approvalId, outcome }]);
    }
  });

  test("two approve it at the same moment, and it is done once", async () => {
    const { work, mac, phone, tablet } = await devices();
    const desk = await mac();
    const [pocket, table] = [await phone(), await tablet()];
    const { approvalId } = await ask(work, desk);
    const yes = [
      [pocket, pocket.approval(await pocket.sees(approvalId))],
      [table, table.approval(await table.sees(approvalId))],
    ] as const;
    for (const [from, answer] of yes) from.elsewhere(answer);
    const replies = await Promise.all(yes.map(([from, answer]) => from.reply(answer)));
    expect(replies.map(({ type }) => type).toSorted()).toEqual(["command", "conversation.decided"]);
    expect(replies.find(({ decision }) => decision)?.decision).toMatchObject({
      cardId: approvalId,
      outcome: "approved",
    });
    await isDone(work);
    expect(work.received).toEqual([FILE]);
  });

  test("the device that asked is told as well when it answers too late", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const card = await ask(work, desk);
    pocket.elsewhere(pocket.approval(await pocket.sees(card.approvalId), "deny"));
    await isDone(work);
    desk.approve(card);
    expect(await desk.reply({ commandId: `approve-${card.approvalId}` })).toMatchObject({
      type: "conversation.decided",
      decision: { outcome: "declined", device: { name: "Fixture" } },
    });
    expect(desk.socket.errors).toEqual([]);
    expect(work.received).toEqual([]);
  });

  test("an answer sent again after a lost connection gets the first receipt", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const { approvalId } = await ask(work, desk);
    const answer = pocket.approval(await pocket.sees(approvalId));
    pocket.elsewhere(answer);
    await pocket.left();
    await isDone(work);

    const back = await phone();
    back.elsewhere(answer);
    expect(await back.reply(answer)).toMatchObject({
      type: "command",
      duplicate: true,
      outcome: { status: "succeeded" },
    });
    back.elsewhere(answer, true);
    expect(await back.reply(answer, 2)).toMatchObject({ duplicate: true });
    expect(work.received).toEqual([FILE]);
  });

  test("a lookup answers nothing", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const { approvalId } = await ask(work, desk);
    const answer = pocket.approval(await pocket.sees(approvalId));
    pocket.elsewhere(answer, true);
    expect(await pocket.reply(answer)).toMatchObject({ type: "error" });
    expect(pocket.shown().open).toHaveLength(1);
    expect(work.received).toEqual([]);
  });
});

/** A card that waits on the phone's screen, and an answer to it that was not sent yet. */
async function waiting(kind: "unsaved" | "cancellable" = "cancellable") {
  const { work, mac, phone } = await devices();
  const desk = await mac();
  const pocket = await phone();
  // Only a call that could not be saved expires with its run or a restart.
  if (kind === "unsaved")
    work.ledger.database.run(`
      CREATE TRIGGER no_room BEFORE INSERT ON brain_subagent_entries
      WHEN NEW.kind = 'noted_call' BEGIN SELECT RAISE(ABORT, 'no room'); END
    `);
  const { approvalId } = await ask(work, desk, kind === "unsaved" ? "spawn" : "answer");
  return { work, desk, pocket, answer: pocket.approval(await pocket.sees(approvalId)) };
}

describe("an answer that comes after the card is over does nothing", () => {
  test("the unsaved call expired", async () => {
    const { work, pocket, answer } = await waiting("unsaved");
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await pocket.noneOpen();
    pocket.elsewhere(answer);
    const { type, decision } = await pocket.reply(answer);
    expect([type, decision?.outcome]).toEqual(["conversation.decided", "closed"]);
    expect(decision).not.toHaveProperty("device");
    await isDone(work);
    expect(work.received).toEqual([]);
  });

  test("the owner reset that part", async () => {
    const { work, desk, pocket, answer } = await waiting();
    // Work that still runs refuses a Reset, so it is stopped first.
    desk.cancel("send");
    await until(() => work.state("send") === "cancelled");
    desk.socket.send(reset("mac", desk.socket.epoch, "reset", 1));
    await until(() => work.ledger.operatorGeneration("mac")?.threadGeneration === 2);
    await pocket.noneOpen();
    pocket.elsewhere(answer);
    expect((await pocket.reply(answer)).type).not.toBe("command");
    await quiet();
    expect(work.received).toEqual([]);
  });

  test("the owner deleted that part", async () => {
    const { work, desk, pocket, answer } = await waiting();
    desk.cancel("send");
    await until(() => work.state("send") === "cancelled");
    await deleteHistory(work, desk);
    pocket.elsewhere(answer);
    expect(await pocket.reply(answer)).toMatchObject({ type: "error" });
    await quiet();
    expect(work.received).toEqual([]);
    const later = await phoneAgain(work);
    expect(later.shown()).toEqual({ open: [], withheld: [], decided: [] });
  });

  test("the request was cancelled", async () => {
    const { work, desk, pocket, answer } = await waiting();
    desk.cancel("send");
    await pocket.noneOpen();
    pocket.elsewhere(answer);
    expect((await pocket.reply(answer)).type).not.toBe("command");
    expect(work.received).toEqual([]);
  });

  test("the daemon restarted while the unsaved call waited", async () => {
    const { work, answer } = await waiting("unsaved");
    await work.restart();
    const pocket = await phoneAgain(work);
    pocket.elsewhere(answer);
    expect((await pocket.reply(answer)).type).not.toBe("command");
    await quiet();
    expect(pocket.shown().open).toEqual([]);
    expect(work.received).toEqual([]);
  });
});
const phoneAgain = async (work: Work) => {
  const pocket = await device(work, "pocket", "phone");
  await until(() => pocket.received("conversation.cards").length > 0);
  return pocket;
};

describe("every kind of card that can open", () => {
  type Kind = CardAnswer["kind"];
  // A kind without an entry fails the type check. One that no other device shows needs a reason.
  const OPENED_BY: Record<Exclude<Kind, RetiredCardKind>, (file: string) => Call> = {
    plugin: (file) => send("Ana", `overseer-file:${file}`),
    draft: () => [
      "draft_message",
      { recipient: { name: "Ana", address: "ana@example.test" }, subject: "Hi", body: "At six?" },
    ],
  };
  const NEVER_OPENED: Record<RetiredCardKind, (reminderId: string, ruleId: string) => Call> = {
    create: () => [
      "create_reminder",
      { title: "Tulips", dueAt: "2099-01-03T18:00:00+01:00", timezone: "Europe/Madrid" },
    ],
    pause: (reminderId) => ["pause_reminder", { reminderId }],
    move: (reminderId) => ["move_reminder", { reminderId, dueAt: "2099-02-03T18:00:00+01:00" }],
    coding: () => ["delegate_coding", { task: "Fix the formatter." }],
    watch: (_, ruleId) => ["remove_watch_rule", { ruleId }],
  };

  test.each(Object.entries(OPENED_BY))("shows on another device: %s", async (kind, call) => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const file = await desk.upload("menu.txt", "Menu");
    work.follow([call(file)]);
    const input = task("mac", desk.socket.epoch, "first", "Do it");
    input.payload.attachmentIds.push(file);
    desk.socket.send(input);
    const card = await pocket.sees();
    const answer =
      card.kind === "draft"
        ? pocket.respond(card, "DraftRespond", { action: "send" }, "send")
        : pocket.approval(card);
    expect(cardAnswer(answer as never)?.kind).toBe(kind as Kind);
  });

  test.each(Object.entries(NEVER_OPENED))("is not this one: %s", async (_, call) => {
    const { work, watchRules, mac } = await devices();
    const desk = await mac();
    const { reminder } = work.ledger.reminders.create(
      {
        title: "Water the tulips",
        dueAt: "2099-01-03T18:00:00+01:00",
        timezone: "Europe/Madrid",
        clientRequestId: "tulips",
      },
      Date.now(),
    );
    work.follow([call(reminder.id, watchRules.addRule({ name: "Parcels", action: "badge" }).id)]);
    desk.socket.send(task("mac", desk.socket.epoch, "change", "Change the tulips"));
    const opened = () => /"state":"pending"/u.test(JSON.stringify(desk.socket.messages));
    await until(() => outcomes(work.ledger, "mac").length > 0 || opened());
    expect(opened()).toBe(false);
  });
});

describe("work whose card waits", () => {
  const draft: Call = [
    "draft_message",
    { recipient: { name: "Ana", address: "ana@example.test" }, subject: "Hi", body: "At six?" },
  ];

  test("says what holds up later requests while a message waits after its device left", async () => {
    const call = draft;
    const briefs: string[] = [];
    const realtime = Object.assign(new FakePhoneRealtime(), {
      noteWatch: ({ brief }: { brief: string }) => briefs.push(brief) > 0,
    });
    const { work, mac, phone } = await devices({ openAiRealtime: realtime });
    const desk = await mac();
    const pocket = await phone();
    const note = await desk.upload("notes.txt", "Notes");
    work.follow([call]);
    const input = task("mac", desk.socket.epoch, "first", "Do what the notes say");
    input.payload.attachmentIds.push(note);
    desk.socket.send(input);
    await pocket.sees();
    await desk.left();

    await pocket.leave("later", "Plan the month", []);
    const { events } = work.ledger.replay("pocket", 0);
    expect(events.find(({ type }) => type === "TaskProgress")?.payload).toEqual({
      message: "Waiting for its turn. Earlier work needs your approval.",
    });
    await openCall(work.runtime, "pocket", pocket.socket.epoch);
    const speak = (providerCallId: string, isLasting?: true) =>
      work.runtime
        .handleOpenAiFunctionCall({
          voiceSessionId: "pocket",
          providerSessionId: "rtc_pocket",
          providerCallId,
          name: "delegate_to_operator",
          instruction: "Plan the week",
          ...(isLasting && { isLasting }),
        })
        .catch((error: unknown) => error);
    const held = await speak("spoken");
    expect(held).toBeInstanceOf(HeldByApproval);
    expect(held).toMatchObject({ isElsewhere: false });
    // A lasting wish is kept for later, and says why it has not started.
    await speak("lasting", true);
    expect(realtime.outputs.at(-1)?.output).toEqual({ status: "queued_behind_card" });
    // So does what is typed meanwhile.
    pocket.socket.send({
      ...task("pocket", pocket.socket.epoch, "typed", "Plan the year"),
      source: "android",
    });
    await until(() => briefs.length > 0);
    expect(briefs.at(-1)).toContain(
      `"Plan the year". It was not said to you on this call. The chat has not started on it, because earlier work is waiting for the owner's approval on a card.`,
    );

    work.ledger.conversation.withhold("mac");
    recordTaskSources(work.ledger.database, "mac", "task-first", "kept-out");
    expect(await speak("spoken again")).toMatchObject({ isElsewhere: true });
    await speak("lasting again", true);
    expect(realtime.outputs.at(-1)?.output).toEqual({ status: "queued_behind_card_elsewhere" });
  });

  test("ends at once when its part becomes a phone call", async () => {
    const { work, sentDrafts, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    work.follow([draft]);
    pocket.socket.send({
      ...task("pocket", pocket.socket.epoch, "tidy", "Tidy up"),
      source: "android",
    });
    await desk.sees();
    await work.phoneCall("pocket", pocket.socket.epoch);
    await desk.noneOpen();
    await until(() => work.state("tidy") !== "active");
    expect(sentDrafts).toEqual([]);
  });
});

/** What came with the owner's latest words. */
const latest = ({ requests }: Work) =>
  (JSON.parse(requests.at(-1)!.text) as { role: string; content: { text: string }[] }[])
    .findLast(({ role }) => role === "user")!
    .content.map(({ text }) => text)
    .join("\n");

/** She opens what was said around now on the other devices. */
const opens = (): Call => {
  const [first, last] = [-HOUR, HOUR].map((ms) => (Date.now() + ms).toString(36));
  return ["peek_context", { pointerId: `said_${first}_${last}` }];
};

/** The owner has a file sent from the Mac, and approves the card. The work ends without an answer. */
async function sendThatEnds(
  how: "fails" | "restart" | "withdrawn" | "withdrawn, read by her alone",
  to = "Ana",
  options: Partial<OperatorRuntimeOptions> = {},
) {
  const all = await devices(options);
  const { work } = all;
  let desk = await all.mac();
  /** What she is told with the owner's next words there. */
  const say = async (on: Device, words: string) => {
    const request = crypto.randomUUID();
    work.follow([]);
    on.socket.send({
      ...task(on.sessionId, on.socket.epoch, request, words),
      source: on.sessionId === "mac" ? "desktop" : "android",
    });
    await isDone(work, request);
    return latest(work);
  };
  // The worker never sees what she opens.
  const readsAlone = how === "withdrawn, read by her alone";
  const pocket = how.startsWith("withdrawn") ? await all.phone() : undefined;
  if (pocket && !readsAlone) await say(pocket, "The picnic is on Saturday");

  const id = await desk.upload("menu.txt", "Menu");
  const then: Step[] = how === "fails" ? ["fails", "fails"] : readsAlone ? [opens()] : [];
  work.follow([send(to, `overseer-file:${id}`), waitsAgain, ...then]);
  const input = task("mac", desk.socket.epoch, "send", `Send this file to ${to}`);
  input.payload.attachmentIds.push(id);
  desk.socket.send({ ...input, source: "desktop" });
  const card = await desk.card();
  await nextStep(work, "wait_agent");
  let finish = how === "fails" ? undefined : work.keepBusy();
  desk.approve(card);
  if (finish) {
    await until(() => /"state":"done"/u.test(work.stored()));
    if (pocket && readsAlone) {
      await pocket.leave("picnic", "The picnic is on Saturday", []);
      // Her next step is asked for once she has the worker's result.
      await nextStep(work, "peek_context");
      finish();
      finish = work.keepBusy();
      await until(() => work.stored().includes("picnic is on"));
    }
    if (pocket) work.ledger.conversation.withhold(pocket.sessionId);
    else {
      // Interrupt the reply after the worker has finished. An outstanding wait can resume.
      await nextStep(work, "Done");
      await work.restart();
    }
  }
  await until(() => ["failed", "cancelled"].includes(work.state("send") ?? ""));
  finish?.();
  if (how === "restart") desk = await all.mac();
  const table = await all.tablet();
  return {
    ...all,
    table,
    next: (where: "mac" | "tablet", words = "Did that work?") =>
      say(where === "mac" ? desk : table, words),
  };
}

/** A request on the Mac starts a helper for each of these. It fails while the last one goes on. */
async function failsWhile(...names: string[]) {
  const { work, mac, tablet } = await devices();
  const [desk, table] = [await mac(), await tablet()];
  const file = `overseer-file:${await desk.upload("menu.txt", "Menu")}`;
  const [spawn, last] = send(names.pop()!, file);
  work.follow([
    ...names.flatMap((name) => [send(name, file), waitsAgain]),
    [spawn, { ...last, wait: false }],
    "fails",
    "fails",
  ]);
  const input = task("mac", desk.socket.epoch, "send", "Send this file");
  input.payload.attachmentIds.push(file.split(":")[1]!);
  desk.socket.send({ ...input, source: "desktop" });
  let card: Card | undefined;
  for (const _ of names) {
    card = await desk.card(card);
    desk.approve(card);
  }
  card = await desk.card(card);
  await until(() => work.state("send") === "failed");
  return {
    work,
    desk,
    table,
    card,
    /** Until the last helper has ended. */
    ended: () =>
      until(
        () =>
          !work.ledger.database
            .query("SELECT 1 FROM brain_worker_runs WHERE finished_at IS NULL")
            .get(),
      ),
    async tell(on: Device, words = "Did that work?") {
      await on.say(crypto.randomUUID(), words, [], []);
      return latest(work);
    },
  };
}

describe("a request that ended after its worker had sent a file", () => {
  const SENT =
    /was shown a card with the "messenger" action "attach" and approved it there\. The plugin answered the call\./gu;
  /** The same, also if the record of the worker is gone. */
  const APPROVED = / approved (?:it there|the "messenger" action "attach")\. The plugin answered/gu;
  for (const where of ["tablet", "mac"] as const) {
    test(`that failed: she is told once on the ${where} that it went out`, async () => {
      const { next, work } = await sendThatEnds("fails");
      expect(work.received).toEqual([FILE]);
      const told = await next(where);
      expect(told.match(SENT)).toHaveLength(1);
      expect(told).toContain("What was done by then stays done.");
      expect(told).toContain("The AI service that was doing it reported an error");
      expect(told.includes("spawn_agent (ended)")).toBe(where === "tablet");
      expect(await next(where, "Thanks")).not.toMatch(SENT);
    });

    test(`that a restart stopped: the same on the ${where}, and not that the owner cancelled it`, async () => {
      const { next } = await sendThatEnds("restart");
      const told = await next(where);
      expect(told.match(SENT)).toHaveLength(1);
      expect(told).toContain(
        "Overseer stopped the work before you had finished it, not the owner.",
      );
      expect(told).toContain("because Overseer restarted");
      expect(told).not.toContain("cancelled");
      expect(await next(where, "Thanks")).not.toMatch(SENT);
    });

    test(`that failed after the plugin refused: that once on the ${where} as well`, async () => {
      const { next, work } = await sendThatEnds("fails", "Nobody");
      expect(work.received).toEqual([]);
      const told = await next(where);
      expect(told.match(/ approved /gu)).toHaveLength(1);
      expect(told).toContain("The plugin answered the call with an error.");
    });
  }

  test.each(["withdrawn", "withdrawn, read by her alone"] as const)(
    "that stopped because something it was using was removed (%s): once elsewhere",
    async (how) => {
      const { next } = await sendThatEnds(how);
      const told = await next("tablet");
      expect(told).toContain("something it was using was removed");
      expect(told.match(APPROVED)).toHaveLength(1);
      expect(await next("tablet", "Thanks")).not.toContain("attach");
    },
  );

  test.each(["tablet, then the Mac", "the Mac, then the tablet"])(
    "that stopped because something one of its two workers was given was removed: both once (%s)",
    async (order) => {
      const all = await devices();
      const { work } = all;
      const [desk, pocket] = [await all.mac(), await all.phone()];
      const id = await desk.upload("menu.txt", "Menu");
      const file = `overseer-file:${id}`;
      // Only the second worker is there after she has opened what is taken back.
      work.follow([send("Ana", file), waitsAgain, opens(), send("Ben", file), waitsAgain]);
      const input = task("mac", desk.socket.epoch, "send", "Send this file to both");
      input.payload.attachmentIds.push(id);
      desk.socket.send({ ...input, source: "desktop" });

      const first = await desk.card();
      await nextStep(work, "wait_agent");
      let finish = work.keepBusy();
      desk.approve(first);
      await until(() => /"state":"done"/u.test(work.stored()));
      await pocket.leave("picnic", "The picnic is on Saturday", []);
      await nextStep(work, "peek_context");
      finish();
      const second = await desk.card(first);
      await nextStep(work, "wait_agent");
      finish = work.keepBusy();
      desk.approve(second);
      const workers = () =>
        work.ledger.database.query("SELECT agent_id FROM brain_subagents").all().length;
      await until(() => work.received.length === 2 && workers() === 2);
      await nextStep(work, "Done");
      work.ledger.conversation.withhold(pocket.sessionId);
      await until(() => work.state("send") === "cancelled");
      finish();
      expect(workers()).toBe(1);

      const table = await all.tablet();
      const devicesInOrder = order.startsWith("tablet") ? [table, desk] : [desk, table];
      const tell = async (on: Device, words: string) => {
        await on.say(crypto.randomUUID(), words, [], []);
        return latest(work);
      };
      for (const on of devicesInOrder) {
        const told = await tell(on, "Did that work?");
        expect(told).toContain("something it was using was removed");
        expect(told.match(APPROVED)).toHaveLength(2);
        expect(await tell(on, "Thanks")).not.toContain("attach");
      }
    },
  );

  test("that failed: a call on another device and what she opens there say that it went out", async () => {
    const openAiRealtime = new FakePhoneRealtime();
    const { work, table } = await sendThatEnds("fails", "Ana", { openAiRealtime });
    await openCall(work.runtime, "table", table.socket.epoch);
    const { effectiveLiveInstructions: told } = openAiRealtime.created.at(-1)!.persona;
    expect(told.match(SENT)).toHaveLength(1);
    expect(told).toContain("What was done by then stays done.");

    await table.say("look", "What went out?", [], [opens()]);
    const { text } = work.requests.at(-1)!;
    const opened = text.slice(text.lastIndexOf('"role":"tool"')).replaceAll("\\", "");
    expect(opened.match(SENT)).toHaveLength(1);
    expect(opened).toContain("The AI service that was doing it reported an error");
  });

  test("that failed: a phone call with somebody else hears nothing of it", async () => {
    const openAiRealtime = new FakePhoneRealtime();
    const { work, table } = await sendThatEnds("fails", "Ana", { openAiRealtime });
    await openCall(work.runtime, "table", table.socket.epoch, { sessionChannel: "phone_call" });
    const told = JSON.stringify(openAiRealtime.created.at(-1));
    for (const secret of ["Send this file", "messenger", "stays done"])
      expect(told).not.toContain(secret);
  });

  test("that failed while another card waits: both are told", async () => {
    const { tell, desk } = await failsWhile("Ana", "Ben");
    const told = await tell(desk);
    expect(told.match(SENT)).toHaveLength(1);
    expect(told.match(/has waited for the owner/gu)).toHaveLength(1);
    expect(await tell(desk, "Thanks")).not.toContain("attach");
  });

  test.each(["the card waits", "the call is under way"])(
    "that failed while %s: elsewhere she hears what became of it, each thing once",
    async (when) => {
      const { tell, ended, work, desk, table, card } = await failsWhile("Ana");
      const answer = work.holdAnswers();
      if (when === "the card waits") {
        const told = await tell(table);
        expect(told).toContain("The work ended before you had finished it.");
        expect(told).not.toContain(" approved ");
        expect(told).toContain("A worker of it is still at work");
        expect(told).toContain("has waited for the owner");
        expect(openRequestsIn(told)).toMatchObject([{ state: "waits_for_approval" }]);
      }
      desk.approve(card);
      await until(() => work.received.length > 0);
      const then = await tell(table, "And then?");
      expect(then).toContain("The call is under way.");
      expect(then).toContain("A worker of it is still at work");
      expect(then).not.toContain("has waited for the owner");
      const now = await tell(table, "And now?");
      // It is still open, so that she can stop it, which says nothing of what became of it.
      expect(openRequestsIn(now)).toEqual([
        {
          request_id: expect.any(String),
          request: "Send this file",
          on_device: "desktop",
          state: "running",
          done_by: "a helper",
          takes_changes: false,
        } as never,
      ]);
      expect(now.match(/Send this file/gu)).toHaveLength(1);
      expect(now).not.toMatch(/ approved |under way|still at work|had finished it/u);
      answer();
      await ended();
      expect((await tell(table, "Now?")).match(SENT)).toHaveLength(1);
      expect(await tell(table, "Thanks")).not.toMatch(/attach|Send this file/u);
    },
  );

  test("that failed while a card waits, which is then declined: elsewhere she hears it once", async () => {
    const { tell, ended, desk, table, card } = await failsWhile("Ana");
    expect(await tell(table)).toContain("Send this file");
    desk.approve(card, "deny");
    await ended();
    // She was told that the card waits and that a worker is still at it.
    const now = await tell(table, "And now?");
    expect(now).toContain("Send this file");
    expect(now).not.toMatch(/has waited for the owner|still at work/u);
    expect(await tell(table, "Thanks")).not.toContain("Send this file");
  });
});

describe("a draft of another device", () => {
  const message = {
    recipient: { name: "Ana", address: "ana@example.test" },
    subject: "Saturday",
    body: "Shall we meet at six?",
  };
  type Draft = Extract<ConversationCard, { kind: "draft" }>;
  type Pending = Extract<Draft["card"], { state: "pending" }>;

  async function drafted() {
    const { work, sentDrafts, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    work.follow([["draft_message", message]]);
    desk.socket.send(task("mac", desk.socket.epoch, "write", "Write to Ana"));
    const waits = (await pocket.sees()) as Draft;
    return { work, sentDrafts, desk, pocket, waits, card: waits.card as Pending };
  }
  const sending = (from: Device, waits: Draft, { draftId, revision, revisionHash }: Pending) =>
    from.respond(
      waits,
      "DraftRespond",
      { draftId, revision, revisionHash, action: "send" },
      `send-${revision}`,
    );

  test("is changed and sent from the phone as it stands there", async () => {
    const { work, sentDrafts, desk, pocket, waits, card } = await drafted();
    expect(card).toMatchObject({ ...message, revision: 1 });
    const { draftId, revision, revisionHash } = card;
    const edit = pocket.respond(
      waits,
      "DraftEdit",
      { draftId, baseRevision: revision, revisionHash, subject: "Sunday", body: "At seven?" },
      "edit",
    );
    pocket.elsewhere(edit);
    expect(await pocket.reply(edit)).toMatchObject({ type: "command" });
    const edited = () => pocket.shown().open[0]?.card as Pending | undefined;
    await until(() => edited()?.revision === 2);
    // The Mac still has the first text on its screen, and approves that one.
    const stale = desk.respond(
      waits,
      "DraftRespond",
      { draftId, revision, revisionHash, action: "send" },
      "stale",
    );
    desk.socket.send(stale);
    expect(await desk.reply(stale)).toMatchObject({ type: "error" });
    expect(sentDrafts).toEqual([]);

    const approve = sending(pocket, waits, edited()!);
    pocket.elsewhere(approve);
    expect(await pocket.reply(approve)).toMatchObject({ outcome: { status: "succeeded" } });
    await isDone(work, "write");
    expect(sentDrafts).toMatchObject([{ subject: "Sunday", body: "At seven?" }]);
  });

  test("changed on the Mac, it refuses an approval of what the phone showed before", async () => {
    const { work, sentDrafts, desk, pocket, waits, card } = await drafted();
    const { draftId, revision, revisionHash } = card;
    desk.socket.send(
      desk.respond(
        waits,
        "DraftEdit",
        { draftId, baseRevision: revision, revisionHash, body: "Another text" },
        "edit",
      ),
    );
    await until(() => (pocket.shown().open[0]?.card as Pending | undefined)?.revision === 2);
    const approve = sending(pocket, waits, card);
    pocket.elsewhere(approve);
    expect(await pocket.reply(approve)).toMatchObject({ type: "error" });
    expect(work.state("write")).toBe("active");
    expect(sentDrafts).toEqual([]);
  });
});

describe("who sees and answers nothing", () => {
  test("a phone that was removed between the card and the answer", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const { approvalId } = await ask(work, desk);
    const answer = pocket.approval(await pocket.sees(approvalId));
    // Its connection is still up.
    work.ledger.revokeAndroidDevice("phone");
    pocket.elsewhere(answer);
    expect(await pocket.reply(answer)).toMatchObject({ type: "error" });
    const before = pocket.received("conversation.cards").length;
    desk.approve({ approvalId, taskId: "task-send", state: "pending" }, "deny");
    await isDone(work);
    await quiet();
    expect(pocket.received("conversation.cards")).toHaveLength(before);
    expect(work.received).toEqual([]);
  });

  test("the cards of a device that was removed close, and nobody can answer them", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const { approvalId } = await ask(work, pocket);
    const answer = desk.approval(await desk.sees(approvalId));
    const { port } = work.runtime;
    const removed = await fetch(`http://127.0.0.1:${port}/v1/android/devices/phone`, {
      method: "DELETE",
    });
    expect(removed.status).toBe(200);
    await desk.noneOpen();
    desk.elsewhere(answer);
    expect((await desk.reply(answer)).type).not.toBe("command");
    await until(() => work.state("send") !== "active");
    expect(work.received).toEqual([]);
  });

  test("an older app gets no cards of others, and cannot answer them", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const { conversationCards: _none, ...older } = ALL_CARDS;
    const [pocket, table] = [await phone(older), await device(work, "table", "tablet")];
    const { approvalId } = await ask(work, desk);
    const answer = pocket.approval(await table.sees(approvalId));
    pocket.elsewhere(answer);
    expect(await pocket.reply(answer)).toMatchObject({ type: "error" });
    expect(pocket.received("conversation.cards")).toEqual([]);
    expect(work.received).toEqual([]);
  });

  test("a phone call, which someone else speaks on", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    await work.phoneCall("pocket", pocket.socket.epoch);
    const { approvalId } = await ask(work, desk);
    await quiet();
    expect(pocket.shown().open).toEqual([]);
    const { connectionEpoch } = work.ledger.currentSessionConnection("mac")!;
    const answer = pocket.approval({
      sessionId: "mac",
      cardId: approvalId,
      taskId: "task-send",
      connectionEpoch,
    } as ConversationCard);
    pocket.elsewhere(answer);
    expect(await pocket.reply(answer)).toMatchObject({ type: "error" });
    expect(work.received).toEqual([]);
  });

  test("a persona that others talk to", async () => {
    const { work, mac, tablet } = await devices();
    const desk = await mac();
    const settings = work.ledger.defaultSettings().settings;
    const guest = { ...settings, persona_id: "kate-public" };
    work.ledger.startSessionConnection("table", "openai", "android", guest, "tablet");
    const table = await tablet();
    const { approvalId } = await ask(work, desk);
    await quiet();
    expect(table.shown()).toEqual({ open: [], withheld: [], decided: [] });
    const { connectionEpoch } = work.ledger.currentSessionConnection("mac")!;
    const answer = table.approval({
      sessionId: "mac",
      cardId: approvalId,
      taskId: "task-send",
      connectionEpoch,
    } as ConversationCard);
    table.elsewhere(answer);
    expect(await table.reply(answer)).toMatchObject({ type: "error" });
    expect(work.received).toEqual([]);
  });

  test("an answer that names another kind of sender, or another task", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    const { approvalId } = await ask(work, desk);
    const answer = pocket.approval(await pocket.sees(approvalId));
    for (const [commandId, change] of [
      ["as-desktop", { source: "desktop" }],
      ["as-operator", { source: "operator" }],
      ["other-task", { taskId: "task-other" }],
    ] as const) {
      pocket.elsewhere({ ...answer, ...change, commandId, eventId: commandId });
      expect(await pocket.reply({ commandId })).toMatchObject({ type: "error" });
    }
    expect(pocket.shown().open.map((c) => c.cardId)).toContain(approvalId);
    expect(work.received).toEqual([]);
  });
});

const MAC_APP = "0b0f6f0e-5a55-4d0c-9d0f-2f7a5f4f1c11";
/** The notifications of the Mac's app, which its owner touched this many seconds ago or locked. */
async function onMac({ runtime }: Work, idle: number | "locked", cards = "1") {
  const query = new URLSearchParams({
    desktop: MAC_APP,
    cards,
    ...(idle === "locked" ? { locked: "1" } : { idle: String(idle) }),
  });
  const { current } = await (
    await fetch(`http://127.0.0.1:${runtime.port}/v1/alerts?${query}`)
  ).json();
  return current as string[];
}

describe("a card alerts the owner", () => {
  test("on the Mac they are using, until they see it there", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    expect(await onMac(work, 1)).toEqual([]);
    // Wait for the answer so a separate alert for the finished request cannot arrive here.
    const { approvalId } = await ask(work, pocket, "answer");
    await desk.sees(approvalId);
    await until(async () => (await onMac(work, 1)).length === 1);
    // The older app on another Mac could not open it.
    expect(await onMac(work, 1, "0")).toEqual([]);

    desk.socket.send({ type: "conversation.attention", here: true, cards: [approvalId] });
    await until(async () => (await onMac(work, 1)).length === 0);
    expect(desk.shown().open.map((c) => c.cardId)).toContain(approvalId);
    expect(work.received).toEqual([]);
  });
});

type InboxResponse = {
  type: string;
  requestId: string;
  ok: boolean;
  snapshot?: PhoneInboxSnapshot;
};
async function askInbox(
  { socket, received }: Device,
  request: { action: string; itemId?: string },
) {
  const requestId = crypto.randomUUID();
  socket.send({ type: "phone_inbox.request", requestId, ...request });
  const found = () =>
    received<InboxResponse>("phone_inbox.response").find((one) => one.requestId === requestId);
  await until(() => found() !== undefined, "the inbox");
  return found()!;
}

/** Phones that a push can wake, once they have a token. */
async function phones(options: Parameters<typeof devices>[0] = {}) {
  const pushes: string[] = [];
  const all = await devices({
    phoneInboxPush: async (token) => void pushes.push(token),
    ...options,
  });
  const call = (deviceId: string | undefined, path: string, method = "GET", body?: object) =>
    fetch(`http://127.0.0.1:${all.work.runtime.port}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(deviceId && { "x-client-id": `android:${deviceId}` }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  const own = "/v1/android/devices/self";
  return {
    ...all,
    pushes,
    call,
    /** What the phone's app gets when a push wakes it. */
    async alerts(deviceId: string) {
      const response = await call(deviceId, `${own}/inbox-notifications?cards=1`);
      return response.ok
        ? ((await response.json()) as {
            current: string[];
            items: { itemId: string }[];
            reminders: unknown[];
          })
        : response.status;
    },
    async canBeWoken(deviceId: string) {
      const token = { token: `${deviceId}-token` };
      expect((await call(deviceId, `${own}/handoff-token`, "PUT", token)).status).toBe(204);
    },
    async setRoles(roles: object) {
      const path = "/v1/settings/phone-line";
      const {
        revision,
        hasOwnerPassphrase: _,
        updatedAt: __,
        ...rest
      } = await (await call(undefined, path)).json();
      const saved = await call(undefined, path, "PUT", {
        ...rest,
        ...roles,
        expectedRevision: revision,
      });
      expect(saved.status).toBe(200);
    },
    askInbox,
    /** The inbox as the app reads it to find what a notification is about. */
    inbox: async (on: Device) => JSON.stringify(await askInbox(on, { action: "get" })),
  };
}

describe("the owner's phones", () => {
  test("each alert them to a card, and one without the errands gets nothing else", async () => {
    const { work, mac, tablet, pushes, alerts, canBeWoken, setRoles, inbox } = await phones();
    await setRoles({ outboundCompanionDeviceId: "phone" });
    await canBeWoken("phone");
    await canBeWoken("tablet");
    const at = new Date().toISOString();
    work.ledger.phoneErrands.upsertInboxItem({
      itemId: "ferns",
      dedupeKey: "health:ferns",
      kind: "device_health",
      priority: "high",
      state: "unread",
      title: "The ferns are watered",
      summary: "The ferns are watered",
      lockScreenSummary: "A result is ready",
      agreements: [],
      openItems: [],
      actions: [],
      deepLink: "overseer://phone-inbox/ferns",
      createdAt: at,
      updatedAt: at,
      expiresAt: new Date(Date.now() + HOUR).toISOString(),
    });

    const { approvalId } = await ask(work, await mac());
    await until(() => pushes.includes("tablet-token"), "a push to the other phone");
    const other = await alerts("tablet");
    expect(other).toMatchObject({ items: [expect.anything()], reminders: [] });
    expect(JSON.stringify(await alerts("phone"))).toContain("ferns");
    expect(JSON.stringify(other)).not.toContain("ferns");

    // The app finds the card by the item that its notification names, and it can be answered there.
    const second = await tablet();
    const { itemId } = (other as { items: { itemId: string }[] }).items[0]!;
    const read = await inbox(second);
    expect(read).toContain(itemId);
    expect(read).toContain(approvalId);
    expect(read).not.toContain("ferns");
    second.elsewhere(second.approval(await second.sees(approvalId)));
    await isDone(work);
    expect(work.received).toEqual([FILE]);
    expect(await alerts("tablet")).toMatchObject({ current: [], items: [] });
    // The phone with errands can already have an alert for the result, too.
    const phone = await alerts("phone");
    expect(phone).toMatchObject({ current: expect.arrayContaining(["item:ferns"]) });
    expect(JSON.stringify(phone)).not.toContain(itemId);
  });

  test("a phone that a notification opens has the card before the inbox says what it was about", async () => {
    const { work, mac, tablet, pushes, canBeWoken, inbox } = await phones();
    await canBeWoken("tablet");
    const { approvalId } = await ask(work, await mac());
    await until(() => pushes.length > 0, "a push to the phone");
    const opened = await tablet();
    expect(await inbox(opened)).toContain(approvalId);
    const at = (isIt: (message: Record<string, unknown>) => boolean) =>
      opened.socket.messages.findIndex(isIt);
    const order = [
      at(({ type }) => type === "session"),
      at(({ event }) => (event as { type?: string })?.type === "SessionReady"),
      at((one) => one.type === "conversation.cards" && JSON.stringify(one).includes(approvalId)),
      at(({ type }) => type === "phone_inbox.response"),
    ];
    expect(order).not.toContain(-1);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
  });

  test("do not alert them if one carries the assistant's line, cannot be woken or was removed", async () => {
    const { work, mac, phone, pushes, alerts, canBeWoken, setRoles } = await phones();
    expect(await alerts("tablet")).toBe(403);
    await canBeWoken("phone");
    await canBeWoken("tablet");
    await setRoles({ fullLineDeviceId: "tablet" });
    const { approvalId } = await ask(work, await mac());
    await until(() => pushes.length > 0, "a push to the phone");
    expect(new Set(pushes)).toEqual(new Set(["phone-token"]));
    expect(await alerts("tablet")).toBe(403);
    expect(await alerts("phone")).toMatchObject({ items: [expect.anything()] });

    await (await phone()).sees(approvalId);
    work.ledger.revokeAndroidDevice("phone");
    expect(await alerts("phone")).toBe(403);
  });
});

/** Two phones, of which one gets results, and a job typed on the Mac or on that phone. */
async function finished(
  where: "mac" | "phone",
  idle: number | "locked",
  firstWaitMs?: number,
  phoneIs?: "has no push token" | "is not theirs to get results",
) {
  const all = await phones({ jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0, firstWaitMs } });
  const { work, canBeWoken, setRoles } = all;
  if (phoneIs !== "is not theirs to get results")
    await setRoles({ outboundCompanionDeviceId: "phone" });
  if (phoneIs !== "has no push token") await canBeWoken("phone");
  await canBeWoken("tablet");
  if (idle === "locked") await onMac(work, 0);
  await onMac(work, idle);
  const on = await all[where]();
  work.follow([]);
  on.socket.send({
    ...task(on.sessionId, on.socket.epoch, "plan", "Plan the week"),
    source: where === "mac" ? "desktop" : "android",
  });
  await until(() => work.ledger.phoneErrands.listInboxItems({}).length === 1, "the result");
  const phone = async () => ((await all.alerts("phone")) as { current: string[] }).current;
  return { ...all, on, phone };
}

describe("the result of a job alerts the owner", () => {
  for (const where of ["mac", "phone"] as const)
    test(`on the Mac they are using first, if they typed it on the ${where}`, async () => {
      const { work, on, phone, pushes, inbox } = await finished(where, 1);
      const [item] = await onMac(work, 1);
      expect(item).toStartWith("item:");
      expect(await phone()).toEqual([]);
      expect(pushes).toEqual([]);
      // The phone's own inbox still lists it.
      if (where === "phone") expect(await inbox(on)).toContain(item!.slice("item:".length));
    });

  test("then on the phone that gets results, until they read it anywhere", async () => {
    const { work, on, phone, pushes, alerts } = await finished("mac", 1, 60);
    await until(() => pushes.length > 0, "a push to the phone");
    expect(new Set(pushes)).toEqual(new Set(["phone-token"]));
    const current = await onMac(work, 1);
    expect(current).toHaveLength(1);
    expect(await phone()).toEqual(current);
    expect(await alerts("tablet")).toMatchObject({ current: [] });
    on.socket.send({
      ...command("mac", on.socket.epoch, "seen"),
      source: "desktop",
      type: "ClientAck",
      payload: {
        throughSequence: work.ledger.replay("mac", 0).events.at(-1)!.sequence,
        seen: true,
      },
    });
    await until(async () => (await phone()).length === 0);
    expect(await onMac(work, 1)).toEqual([]);
  });

  test("once for a request, on no other device again after a restart", async () => {
    const { work, phone, call } = await finished("mac", 1, 60);
    const store = work.ledger.phoneErrands;
    const [first] = store.listInboxItems({});
    const id = taskOfItem(first!.dedupeKey)!;
    const save = (key: string) => {
      const about = { sessionId: "mac", title: "Plan the week", text: `Found for ${key}` };
      const { itemId } = saveJobItem(work.ledger, { ...about, dedupeKey: key, status: "finished" });
      return `item:${itemId}`;
    };
    const later = save(`job:${id}:workers`);
    await work.restart();
    await until(async () => Bun.deepEquals(await phone(), [later]), "only the newest on the phone");
    const own = "/v1/android/devices/self/inbox-notifications/ack";
    await call("phone", own, "POST", { keys: [later] });

    // Nobody ever showed the first one, and nothing of the later one is on the Mac.
    const other = save("job:another:workers");
    await work.restart();
    await until(async () => (await onMac(work, 1)).includes(other), "the other one on the Mac");
    expect(await onMac(work, 1)).toEqual([other]);
  });

  test("on the phone at once if they left the Mac", async () => {
    const { work, phone, pushes } = await finished("mac", 90);
    await until(() => pushes.length > 0, "a push to the phone");
    expect(await phone()).toHaveLength(1);
    expect(await onMac(work, 90)).toEqual([]);
  });

  for (const isOn of [true, false])
    test(`on the Mac once they are back there, ${isOn ? "but not if" : "if"} the phone ${isOn ? "showed" : "never showed"} it`, async () => {
      const { work, phone, call } = await finished("mac", 90, 60);
      const current = await phone();
      expect(current).toHaveLength(1);
      if (isOn)
        await call("phone", "/v1/android/devices/self/inbox-notifications/ack", "POST", {
          keys: current,
        });
      if (!isOn) return until(async () => Bun.deepEquals(await onMac(work, 1), current));
      // The phone had its time by then.
      await Bun.sleep(100);
      expect(await onMac(work, 1)).toEqual([]);
    });

  /** What each device is to show anew once Overseer has started again, as after an update. */
  test.each<[string, { mac: number; phone: number }]>([
    ["nothing is open", { mac: 0, phone: 0 }],
    ["the owner had read it", { mac: 0, phone: 0 }],
    ["the phone had shown it", { mac: 0, phone: 0 }],
    ["the Mac had shown it", { mac: 0, phone: 0 }],
    ["no device had shown it", { mac: 0, phone: 1 }],
  ])("after an update only if no device had shown it: %s", async (what, rings) => {
    const { work, phone, call, pushes } = await finished("mac", 90);
    const keys = await phone();
    expect(keys).toHaveLength(1);
    const own = "/v1/android/devices/self/inbox-notifications";
    if (what === "the phone had shown it") await call("phone", `${own}/ack`, "POST", { keys });
    if (what === "the Mac had shown it")
      await call(undefined, `/v1/alerts/ack?desktop=${MAC_APP}`, "POST", { keys });
    const [item] = work.ledger.phoneErrands.listInboxItems({});
    if (what === "nothing is open") work.ledger.phoneErrands.removeInboxItem(item!.itemId);
    if (what === "the owner had read it")
      work.ledger.phoneErrands.markInboxItemReviewed(item!.itemId, "read");
    pushes.length = 0;
    await work.restart();
    let mac = 0;
    for (let turn = 0; turn < 20; turn += 1) {
      const response = await call(undefined, `/v1/alerts?desktop=${MAC_APP}&cards=1&idle=90`);
      mac = Math.max(mac, ((await response.json()) as { items: [] }).items.length);
      await Bun.sleep(5);
    }
    await until(() => pushes.length >= rings.phone);
    expect({ mac, phone: pushes.length }).toEqual(rings);
  });

  test.each(["has no push token", "is not theirs to get results"] as const)(
    "on a phone that %s until after a restart, if only the Mac had shown it",
    async (phoneIs) => {
      const all = await finished("mac", 1, 60, phoneIs);
      const { work, phone, pushes, call, canBeWoken, setRoles } = all;
      const keys = await onMac(work, 1);
      await call(undefined, `/v1/alerts/ack?desktop=${MAC_APP}`, "POST", { keys });
      await work.restart();
      await onMac(work, 1);
      await Bun.sleep(100);
      expect(pushes).toEqual([]);
      if (phoneIs === "has no push token") await canBeWoken("phone");
      else await setRoles({ outboundCompanionDeviceId: "phone" });
      await until(() => pushes.length > 0, "a push to the phone");
      expect(await phone()).toEqual(keys);
      expect(pushes).toEqual(["phone-token"]);
    },
  );

  test("on the phone at once if they have just locked the Mac", async () => {
    const { work, phone, pushes } = await finished("mac", "locked");
    await until(() => pushes.length > 0, "a push to the phone");
    expect(await phone()).toHaveLength(1);
    expect(await onMac(work, "locked")).toEqual([]);
  });

  test("on no other device after a restart if the Mac shows it, which keeps it", async () => {
    const { work, phone, call } = await finished("mac", 1);
    const current = await onMac(work, 1);
    await call(undefined, `/v1/alerts/ack?desktop=${MAC_APP}`, "POST", { keys: current });
    await work.restart();
    expect(await onMac(work, 1)).toEqual(current);
    expect(await phone()).toEqual([]);
  });
});

/** A request typed on the Mac, and the inbox on the Mac and on the phone that gets results. */
async function answered(idle = 1) {
  const all = await finished("mac", idle);
  const { work, call } = all;
  const store = work.ledger.phoneErrands;
  const [first] = store.listInboxItems({}) as [PhoneInboxItem];
  const id = taskOfItem(first.dedupeKey)!;
  const pocket = await device(work, "pocket", "phone");
  return {
    ...all,
    pocket,
    store,
    first,
    id,
    save: (part: string, text: string, status: "finished" | "needs_decision" = "finished") =>
      saveJobItem(all.work.ledger, {
        sessionId: "mac",
        dedupeKey: `job:${id}:${part}`,
        title: "Plan the week",
        text,
        status,
      }),
    onMac: async () =>
      (await (await call(undefined, "/v1/phone-inbox")).json()) as PhoneInboxSnapshot,
    onPhone: async () => (await askInbox(pocket, { action: "get" })).snapshot!,
  };
}

describe("the inbox shows what came of a request as one", () => {
  test.each(["the Mac", "the phone"])(
    "on each device, and handles it as one on %s",
    async (where) => {
      const { pocket, call, store, first, save, onMac: mac, onPhone } = await answered();
      const states = () => new Set(store.listInboxItems({}).map(({ state }) => state));
      // So many that no ID of a single item is as long as what names them all.
      for (let part = 0; part < 12; part += 1) save(`${900 + part}`, `Part ${part}`);
      const [row, ...others] = (await onPhone()).items;
      expect(others).toEqual([]);
      expect(row!.summary).toContain(first.summary);
      expect((await mac()).items).toEqual([row!]);

      const handle = async (action: "review" | "remove", itemId: string) => {
        if (where === "the phone") return (await askInbox(pocket, { action, itemId })).ok;
        return (await call(undefined, `/v1/phone-inbox/${action}`, "POST", { itemId })).ok;
      };
      expect(await handle("review", inboxRef(row!))).toBeTrue();
      expect(states()).toEqual(new Set(["read"]));
      expect(await handle("remove", inboxRef(row!))).toBeTrue();
      expect(store.listInboxItems({})).toEqual([]);
      expect(await handle("review", inboxRef(row!))).toBeFalse();
    },
  );

  test("with a question of it, which counts as one and alerts only where it is asked", async () => {
    const { first, save, onMac: mac, onPhone } = await answered();
    const { itemId } = save("card:lamps", "Which lamp?", "needs_decision");
    const onDesk = await mac();
    expect(onDesk.items.map((item) => item.itemId).toSorted()).toEqual(
      [itemId, first.itemId].toSorted(),
    );
    expect(onDesk.unreadCount).toBe(1);
    // An open app posts a notification of what is unread, and no card of this kind waits for them.
    expect((await onPhone()).items.map((item) => item.itemId)).toEqual([first.itemId]);
  });

  test("and leaves out on a device what it may not see of that", async () => {
    const { work, store, id, first, save, onMac: mac, onPhone, phone } = await answered(90);
    const { conversation, database } = work.ledger;
    conversation.withhold("mac");
    recordTaskSources(database, "mac", id, [{ kind: "web" }]);
    await until(async () => (await phone()).length === 1, "the alert for the answer");
    const secret = save("workers", "The code is 1234.");
    recordSources(database, "mac", secret.dedupeKey, "kept-out");
    const card = save("card:lamps", "Is it 1234?", "needs_decision");
    store.markInboxItemReviewed(card.itemId, "read");

    expect((await mac()).items.map(({ summary }) => summary)).toEqual(
      expect.arrayContaining(["Is it 1234?", expect.stringContaining(first.summary)]),
    );
    expect(await onPhone()).toMatchObject({ items: [{ summary: first.summary }], unreadCount: 1 });
    // What it may not see does not take the alert for the rest of it away.
    expect(await phone()).toEqual([`item:${first.itemId}`]);
  });

  test("and says anew how something is that it left, also in an app that has it open", async () => {
    const { work, id, pocket, onPhone } = await answered();
    const { database } = work.ledger;
    const draft = { kind: "draft", plugin: "mail", id: "1" } as const;
    const { messages } = pocket.socket;
    const isTold = () => messages.some(({ type }) => type === "phone_inbox.changed");
    const change = async (noted: () => void) => {
      messages.length = 0;
      noted();
      await until(isTold, "that the inbox has changed");
      return (await onPhone()).items.map(({ summary }) => summary);
    };
    const made = () => noteMade(database, { kind: "task", id, sessionId: "mac" }, draft);
    expect(await change(made)).toEqual([
      expect.stringContaining("A draft was saved in mail and left unsent."),
    ]);
    expect(await change(() => noteGone(database, draft))).toEqual([
      expect.stringContaining("The draft in mail is no longer there."),
    ]);
  });
});

describe("a card that is longer than an older app shows", () => {
  const NEWER = { ...ALL_CARDS, longApprovalCards: 1 };
  const note = `Note ${"every word of it. ".repeat(300)}end`;
  async function start(macShows: object, phoneShows: object) {
    const at = await devices();
    at.work.ledger.plugins.upsertInstallation({
      plugin: "messenger",
      enabled: true,
      permissionTier: "ask",
    });
    const [desk, pocket] = [await at.mac(macShows), await at.phone(phoneShows)];
    const id = await desk.upload("menu.txt", "Menu");
    at.work.follow([send(note, `overseer-file:${id}`)]);
    const input = task("mac", desk.socket.epoch, "send", "Keep this");
    input.payload.attachmentIds.push(id);
    desk.socket.send(input);
    return { ...at, desk, pocket };
  }

  test("is whole on a newer one, and says elsewhere where to answer it", async () => {
    const { work, desk, pocket } = await start(NEWER, ALL_CARDS);
    const card = await desk.card();
    expect(JSON.stringify(card)).toContain(note);
    await until(() => pocket.shown().withheld.length > 0);
    expect(pocket.shown()).toMatchObject({ open: [], withheld: [{ cardId: card.approvalId }] });
    expect(JSON.stringify(pocket.received("conversation.cards"))).not.toContain("every word");
    desk.approve(card);
    await isDone(work);
    expect(work.notes).toEqual([`remember ${note}`]);
  });

  test("is answered on the newer one when the older one asked", async () => {
    const { work, desk, pocket } = await start(ALL_CARDS, NEWER);
    await until(() => pocket.shown().open.length > 0);
    const card = pocket.shown().open[0]!;
    expect(JSON.stringify(card)).toContain(note);
    expect(JSON.stringify(desk.received("action.approval"))).not.toContain("every word");
    pocket.elsewhere(pocket.approval(card));
    await isDone(work);
    expect(work.notes).toEqual([`remember ${note}`]);
  });

  test("is not asked with older ones alone", async () => {
    const { work, desk, pocket } = await start(ALL_CARDS, ALL_CARDS);
    await isDone(work);
    expect(work.notes).toEqual([]);
    expect(work.stored()).toContain("cannot show all of what they would approve");
    for (const { received } of [desk, pocket])
      expect(
        JSON.stringify([received("action.approval"), received("conversation.cards")]),
      ).not.toContain("every word");
  });
});

describe("a card of a part where a secret was opened", () => {
  test("is not repeated elsewhere once it may tell the secret, says where it can be answered, and is answered there", async () => {
    const { work, mac, phone } = await devices();
    const desk = await mac();
    const pocket = await phone();
    work.ledger.conversation.withhold("mac");
    const card = await ask(work, desk);
    // Nothing it was made from is secret, so it is whole here, until its work reads something that is.
    await pocket.sees(card.approvalId);
    recordTaskSources(work.ledger.database, "mac", "task-send", "kept-out");
    await until(() => pocket.shown().withheld.length > 0);
    const { cardId } = pocket.shown().withheld[0]!;
    expect(pocket.shown()).toEqual({
      open: [],
      withheld: [
        {
          sessionId: "mac",
          cardId: card.approvalId,
          isConnected: true,
          device: expect.anything(),
          language: "en",
        },
      ],
      decided: [],
    });
    expect(JSON.stringify(pocket.received("conversation.cards").at(-1))).not.toContain("messenger");

    const { connectionEpoch } = work.ledger.currentSessionConnection("mac")!;
    const answer = pocket.approval({
      sessionId: "mac",
      cardId,
      taskId: "task-send",
      connectionEpoch,
    } as ConversationCard);
    pocket.elsewhere(answer);
    expect(await pocket.reply(answer)).toMatchObject({ type: "error" });
    expect(work.received).toEqual([]);

    await desk.left();
    await until(() => pocket.shown().withheld[0]?.isConnected === false);
    const back = await mac();
    back.approve(await back.card());
    await isDone(work);
    expect(work.received).toEqual([FILE]);
  });

  test.each([
    ["wherever they have Overseer open", undefined],
    ["only on this device, due to a secret", "kept-out"],
  ] as const)("she says on a call that a card is open %s", async (where, sources) => {
    const briefs: string[] = [];
    const openAiRealtime = Object.assign(new FakePhoneRealtime(), {
      noteWatch: ({ brief }: { brief: string }) => briefs.push(brief) > 0,
    });
    const { work, mac, phone } = await devices({ openAiRealtime });
    const desk = await mac();
    await phone();
    work.ledger.conversation.withhold("mac");
    await openCall(work.runtime, "mac", desk.socket.epoch);
    if (sources) recordTaskSources(work.ledger.database, "mac", "task-send", sources);
    await ask(work, desk);
    await until(() => briefs.some((brief) => brief.startsWith("Waiting for an answer")));
    expect(briefs.find((brief) => brief.startsWith("Waiting"))).toContain(where);
  });
});
