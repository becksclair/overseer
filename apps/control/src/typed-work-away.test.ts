/**
 * Work the owner types on their phone goes on when they leave the app, lock the screen or lose the
 * connection, and an approval it needs waits for them. What ends it otherwise still does.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { HeldByApproval } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { enrollPhone, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { startSession } from "./main-conversation-fixture.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { type Card, send, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();
afterEach(() => void setSystemTime());

const PHONE = "phone";
const FILE = Buffer.from("Menu").toString("base64");
const HOUR = 60 * 60_000;

async function phoneWork(sessionId = "trip") {
  const work = await startTypedWork({
    judgeJob: async () => ({ told: false, stands: "done" }),
    jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
  });
  enrollPhone(work.ledger, PHONE);
  const { ledger } = work;
  const open = async () => work.owner(sessionId, PHONE);
  type Owner = Awaited<ReturnType<typeof open>>;
  const gone = async ({ socket }: Pick<Owner, "socket">) => {
    socket.close();
    await until(() => !work.runtime.appConnected(sessionId));
  };
  /**
   * Asks to send a file to Ana, which needs a card, and waits until the model has the request. The
   * model waits for its helper, for `waitMs` if that is given.
   */
  const ask = async (owner: Owner, waitMs?: number) => {
    const id = await owner.upload("menu.txt", "Menu");
    const [tool, input] = send("Ana", `overseer-file:${id}`);
    work.follow([[tool, { ...input, ...(waitMs && { timeout_ms: waitMs }) }]]);
    const asked = task(sessionId, owner.socket.epoch, "send", "Send this to Ana");
    asked.payload.attachmentIds.push(id);
    owner.socket.send({ ...asked, source: "android" });
    await until(() => work.requests.length > 0 || owner.socket.errors.length > 0);
    expect(owner.socket.errors).toEqual([]);
  };
  const alerts = () => ledger.phoneErrands.listInboxItems({ kind: "job_result" });
  const waiting = () =>
    work.runtime.waitingApproval(sessionId, "task-send", "send") as Card | undefined;
  const lastRequest = () => work.requests.at(-1)!.text;
  return { ...work, work, sessionId, open, gone, ask, alerts, waiting, lastRequest };
}

describe("typed work while the owner is away", () => {
  test("goes on without the app, and its result waits in the phone inbox", async () => {
    const { open, gone, keepBusy, ledger, sessionId, alerts, state } = await phoneWork();
    const owner = await open();
    const finish = keepBusy();
    owner.socket.send({
      ...task(sessionId, owner.socket.epoch, "plan", "Plan the week"),
      source: "android",
    });
    await until(() => state("plan") === "active");
    await gone(owner);
    finish();
    await until(() => alerts().length === 1);
    expect(outcomes(ledger, sessionId)).toMatchObject([
      { type: "TaskCompleted", payload: { summary: "Done" } },
    ]);
    expect(alerts()).toMatchObject([
      { title: "Plan the week", summary: "Done", state: "unread", job: { status: "finished" } },
    ]);
  });

  test("a card raised while they are away alerts once, waits, and is answered when they return", async () => {
    const away = await phoneWork();
    const owner = await away.open();
    const finish = away.keepBusy();
    await away.ask(owner);
    await away.gone(owner);
    finish();
    await until(() => away.alerts().length === 1);
    expect(away.alerts()).toMatchObject([
      { title: "Send this to Ana", state: "unread", job: { status: "needs_decision" } },
    ]);
    expect(away.received).toEqual([]);

    const back = await away.open();
    expect(back.socket.epoch).toBeGreaterThan(owner.socket.epoch);
    const card = await back.card();
    expect(card).toMatchObject({ approvalId: away.waiting()?.approvalId, taskId: "task-send" });
    back.approve(card);
    await until(() => away.state("send") === "completed");
    expect(away.received).toEqual([FILE]);
    expect(away.alerts().filter(({ job }) => job?.status === "needs_decision")).toMatchObject([
      { state: "acted" },
    ]);
  });

  test("what a helper asks for after its request has ended still waits for them", async () => {
    const away = await phoneWork();
    const goOn = away.holdWorkers();
    const owner = await away.open();
    await away.ask(owner, 1_000);
    await until(() => away.state("send") === "completed");
    const works = () =>
      away.runtime.openWork(away.sessionId)!.map(({ what, state }) => [what, state]);
    expect(works()).toEqual([["Send a file", "running"]]);
    goOn();
    const card = await owner.card();
    expect(works()).toEqual([
      ["Send this to Ana", "waits_for_approval"],
      ["Send a file", "waits_for_approval"],
    ]);
    // So it does for them on another device, although nobody runs it.
    startSession(away.ledger, "kitchen");
    const elsewhere = away.runtime.openWork("kitchen")!;
    expect(elsewhere.map(({ what, state }) => [what, state])).toEqual(works());
    expect(elsewhere[0]!.askedOn).toEqual({ name: "Fixture" });
    owner.approve(card, "deny");
    await until(() => works().length === 0);
    // Nothing of it is known on a call that may not be with them.
    await away.phoneCall(away.sessionId, owner.socket.epoch);
    expect(away.runtime.openWork(away.sessionId)).toBeUndefined();
  });

  test("an open card survives several lost connections, and Deny on return stops the send", async () => {
    const away = await phoneWork();
    let owner = await away.open();
    await away.ask(owner);
    const first = await owner.card();
    // A cue on a call would say that, and not that the work goes on.
    expect(away.runtime.activeWork(away.sessionId)?.waitsFor).toBe("approval");
    expect(away.runtime.openWork(away.sessionId)).toMatchObject([
      { what: "Send this to Ana", state: "waits_for_approval" },
      { what: "Send a file", by: "helper", state: "waits_for_approval" },
    ]);
    for (let round = 0; round < 3; round++) {
      await away.gone(owner);
      await Bun.sleep(250);
      owner = await away.open();
      expect((await owner.card()).approvalId).toBe(first.approvalId);
    }
    owner.approve(first, "deny");
    await until(() => away.state("send") === "completed");
    expect(away.received).toEqual([]);
    expect(away.lastRequest()).toContain("chose not to go ahead");
  });

  test("a card nobody came back to expires as unanswered, never as approved", async () => {
    const away = await phoneWork();
    const owner = await away.open();
    await away.ask(owner);
    await owner.card();
    await away.gone(owner);
    // Longer than a card waited before, and still short of its limit.
    setSystemTime(new Date(Date.now() + 0.9 * HOUR));
    await Bun.sleep(300);
    expect(away.waiting()).toBeDefined();
    setSystemTime(new Date(Date.now() + 0.2 * HOUR));
    await until(() => away.state("send") === "completed");
    expect(away.received).toEqual([]);
    expect(away.lastRequest()).toContain("The owner was away from the app");
    expect(away.lastRequest()).toContain("Nothing was done");
  });

  test("a card they had in front of them says that it was shown when it expires", async () => {
    const away = await phoneWork();
    const owner = await away.open();
    await away.ask(owner);
    await owner.card();
    setSystemTime(new Date(Date.now() + 1.1 * HOUR));
    await until(() => away.state("send") === "completed");
    expect(away.received).toEqual([]);
    expect(away.lastRequest()).toContain("was shown an approval card and it closed with no answer");
  });

  test.each(["while the daemon runs", "across a restart"])(
    "a waiting message starts in its turn without the app, once, %s",
    async (when) => {
      const away = await phoneWork();
      const owner = await away.open();
      const finish = away.keepBusy();
      owner.socket.send({
        ...task(away.sessionId, owner.socket.epoch, "first", "Plan the week"),
        source: "android",
      });
      await until(() => away.requests.length === 1);
      await owner.leave("next", "And book a table", []);
      await away.gone(owner);
      if (when === "across a restart") await away.restart(finish);
      else finish();
      await until(() => away.state("next") === "completed");
      const asked = away.requests.filter(({ text }) => text.includes("And book a table"));
      expect(asked).toHaveLength(1);
      expect(asked[0]?.tools).toEqual(expect.arrayContaining(["spawn_agent"]));

      const back = await away.open();
      await Bun.sleep(200);
      expect(back.socket.errors).toEqual([]);
      expect(away.requests.filter(({ text }) => text.includes("And book a table"))).toEqual(asked);
    },
  );
});

test("a phone action needed while the phone is away says so, and is not taken for a finished request", async () => {
  const away = await phoneWork();
  const actions = { phoneActions: 1, intentActions: 1 };
  const owner = await away.work.owner(away.sessionId, PHONE, actions);
  const finish = away.keepBusy();
  const say = (id: string, words: string) =>
    owner.socket.send({
      ...task(away.sessionId, owner.socket.epoch, id, words),
      source: "android",
    });
  say("first", "Plan the week");
  await until(() => away.requests.length === 1);
  await owner.leave("next", "Which clock apps do I have?", []);
  await away.gone(owner);
  away.follow([["find_android_intents", { app: "Clock" }]]);
  finish();
  await until(() => away.state("next") === "completed");
  expect(away.lastRequest()).toContain("Open this conversation in a supported Overseer app.");
  expect(away.lastRequest()).not.toContain("the request they belonged to has ended");
});

test("the card alerts when they leave, even if an older connection of theirs is still open", async () => {
  const away = await phoneWork();
  const older = await away.open();
  const owner = await away.open();
  await away.ask(owner);
  await owner.card();
  owner.socket.close();
  await until(() => away.alerts().length === 1);
  expect(away.alerts()).toMatchObject([{ job: { status: "needs_decision" } }]);
  expect(away.runtime.appConnected(away.sessionId)).toBe(true);
  older.socket.close();
});

test("a watch call in the same conversation shows no cards, and leaves the card waiting", async () => {
  const away = await leftWithCard();
  const watch = await away.work.owner(away.sessionId, PHONE, {
    callDevice: { kind: "watch", name: "Watch" },
  });
  await Bun.sleep(400);
  expect(away.waiting()).toMatchObject({ approvalId: away.card.approvalId });
  watch.socket.close();
  const back = await away.open();
  const card = await back.card();
  expect(card.approvalId).toBe(away.card.approvalId);
  back.approve(card);
  await until(() => away.state("send") === "completed");
  expect(away.received).toEqual([FILE]);
});

test("what is asked elsewhere meanwhile learns that the phone's approval holds it up", async () => {
  const away = await leftWithCard();
  const { runtime, ledger } = away;
  const desk = await away.work.owner("desk");
  await openCall(runtime, "desk", desk.socket.epoch);
  const say = (providerCallId: string) =>
    runtime.handleOpenAiFunctionCall({
      voiceSessionId: "desk",
      providerSessionId: "rtc_desk",
      providerCallId,
      name: "delegate_to_operator",
      instruction: "Plan the week",
    });
  await expect(say("held")).rejects.toBeInstanceOf(HeldByApproval);
  expect(ledger.delegationForProviderCall("desk", "rtc_desk", "held")).toBeNull();

  await desk.leave("typed", "Plan the month", []);
  const notice = ledger
    .replay("desk", 0)
    .events.find(({ type, taskId }) => type === "TaskProgress" && taskId === "task-typed");
  expect(notice?.payload).toEqual({
    message: "Waiting for its turn. Earlier work needs your approval.",
  });

  const back = await away.open();
  back.approve(away.card, "deny");
  await until(() => away.state("typed") === "completed");
  await say("free");
  expect(ledger.delegationForProviderCall("desk", "rtc_desk", "free")).not.toBeNull();
});

/** A card is open and the owner has left. */
async function leftWithCard() {
  const away = await phoneWork();
  const owner = await away.open();
  await away.ask(owner);
  const card = await owner.card();
  await away.gone(owner);
  expect(away.waiting()).toMatchObject({ approvalId: card.approvalId });
  return { ...away, card };
}

test("a card that a restart of the daemon ends sends nothing, and they are told why", async () => {
  const away = await leftWithCard();
  const asked = away.requests.length;
  await away.restart();
  const failed = () => away.alerts().filter(({ job }) => job?.status === "failed");
  await until(() => failed().length === 1);
  expect(failed()).toMatchObject([
    { title: "Send this to Ana", summary: expect.stringContaining("check before you ask again") },
  ]);
  const back = await away.open();
  await Bun.sleep(200);
  expect(back.socket.errors).toEqual([]);
  expect(away.waiting()).toBeUndefined();
  expect(away.requests).toHaveLength(asked);
  expect(away.received).toEqual([]);
});

describe("what still ends typed work or its card while the owner is away", () => {
  test("Cancel, after they return", async () => {
    const away = await leftWithCard();
    const back = await away.open();
    back.cancel("send");
    await until(() => away.state("send") === "cancelled");
    await until(() => away.waiting() === undefined);
    expect(
      away.ledger.replay(away.sessionId, 0).events.find(({ type }) => type === "TaskCancelled")
        ?.payload,
    ).toEqual({});
    back.approve(away.card);
    await until(() => back.socket.errors.length > 0);
    expect(away.received).toEqual([]);
  });

  test("removing the phone", async () => {
    const away = await leftWithCard();
    away.ledger.revokeAndroidDevice(PHONE);
    await until(() => away.waiting() === undefined);
    await until(() => away.state("send") !== "active");
    expect(away.received).toEqual([]);
  });

  test("handing the conversation over, also after it comes back", async () => {
    const away = await leftWithCard();
    const { ledger, sessionId, runtime } = away;
    const epoch = ledger.currentSessionConnection(sessionId)!.connectionEpoch;
    runtime.appendEvent(sessionId, epoch, {
      eventId: "handed-over",
      source: "system",
      ingestionPolicy: "eligible",
      type: "SessionOwnerChanged",
      payload: { owner: "none" },
    });
    await until(() => away.waiting() === undefined);
    const back = await away.open();
    await until(() => away.state("send") !== "active");
    back.approve(away.card);
    await until(() => back.socket.errors.length > 0);
    expect(away.received).toEqual([]);
  });

  test("a phone call in the same conversation neither sees nor answers it", async () => {
    const away = await phoneWork();
    const owner = await away.open();
    await away.ask(owner);
    const card = await owner.card();
    await away.phoneCall(away.sessionId, owner.socket.epoch);
    await until(() => away.waiting() === undefined);
    owner.approve(card);
    await until(() => owner.socket.errors.length > 0);
    expect(away.received).toEqual([]);
  });

  test("another enrolled phone cannot open the conversation or answer the card", async () => {
    const away = await leftWithCard();
    enrollPhone(away.ledger, "other", "b".repeat(43));
    expect(() =>
      away.ledger.resumeSessionConnection(away.sessionId, "openai", "android", "other"),
    ).toThrow("not authorized");
    const other = await away.owner("other-conversation", "other");
    other.socket.send({
      ...command(away.sessionId, other.socket.epoch, "steal"),
      source: "android",
      type: "ApprovalRespond",
      taskId: away.card.taskId,
      payload: { approvalId: away.card.approvalId, decision: "approve" },
    });
    await until(() => other.socket.errors.length > 0);
    expect(away.waiting()).toMatchObject({ approvalId: away.card.approvalId });
    expect(away.received).toEqual([]);
  });

  test("what the desktop app asked waits for its owner too", async () => {
    const away = await phoneWork();
    const desktop = await away.owner("desk");
    const id = await desktop.upload("menu.txt", "Menu");
    away.follow([send("Ana", `overseer-file:${id}`)]);
    const input = task("desk", desktop.socket.epoch, "send", "Send this to Ana");
    input.payload.attachmentIds.push(id);
    desktop.socket.send(input);
    const card = await desktop.card();
    desktop.socket.close();
    await until(() => !away.runtime.appConnected("desk"));

    const back = await away.owner("desk");
    expect((await back.card()).approvalId).toBe(card.approvalId);
    expect(away.received).toEqual([]);
    back.approve(card);
    await until(() => away.state("send") === "completed");
    expect(away.received).toEqual([FILE]);
  });
});
