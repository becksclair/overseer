/**
 * Work the owner types on their phone goes on when they leave the app, lock the screen or lose the
 * connection, and an approval it needs waits for them. What ends it otherwise still does.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeldByApproval } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { AndroidHandoffs } from "./android-handoffs.ts";
import { enrollPhone, onCleanup, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { startSession } from "./main-conversation-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { phoneFileReference, PhoneFiles } from "./phone-files.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { type Card, send, startTypedWork, type Step, waitsAgain } from "./typed-work-fixture.ts";

useBrainDaemon();
afterEach(() => void setSystemTime());

const PHONE = "00000000-0000-4000-8000-00000000000f";
const FILE = Buffer.from("Menu").toString("base64");
const CANDIDATE = "00000000-0000-4000-8000-000000000001";
const HOUR = 60 * 60_000;

type PhoneQuery = NonNullable<ReturnType<PhoneFiles["accept"]>>[number];

async function phoneWork(
  sessionId = "trip",
  phoneFiles: (ledger: Ledger) => PhoneFiles | undefined = () => undefined,
) {
  const work = await startTypedWork((ledger) => {
    const files = phoneFiles(ledger);
    return {
      judgeJob: async () => ({ told: false, stands: "done" }),
      jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
      ...(files && { phoneFiles: files }),
    };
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
   * model waits for its helper, for `waitMs` if that is given, and then does what is in `more`.
   */
  const ask = async (owner: Owner, waitMs?: number, more: Step[] = []) => {
    const id = await owner.upload("menu.txt", "Menu");
    const [tool, input] = send("Ana", `overseer-file:${id}`);
    work.follow([[tool, { ...input, ...(waitMs && { timeout_ms: waitMs }) }], ...more]);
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
    await until(() => away.received.length > 0);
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
    await away.ask(owner, undefined, [waitsAgain]);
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

  test.each(["away", "in the app"])(
    "a card that they leave alone %s stays after its hour, and is never taken for approved",
    async (where) => {
      const away = await phoneWork();
      const owner = await away.open();
      await away.ask(owner);
      const first = await owner.card();
      if (where === "away") await away.gone(owner);
      setSystemTime(new Date(Date.now() + 1.1 * HOUR));
      await until(() => away.state("send") === "completed");
      await until(() => away.waiting() === undefined);
      expect(away.received).toEqual([]);
      const back = where === "away" ? await away.open() : owner;
      expect((await back.card()).approvalId).toBe(first.approvalId);
    },
  );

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

const OTHER_PHONE = PHONE.replace(/f$/u, "e");

/** A request that waits until another app covers Overseer. The phone still answers when it is woken. */
async function covered(
  instruction: string,
  answer: (query: PhoneQuery) => object,
  /**
   * They ask from a device that cannot run commands, and have a phone that can. Its app is from
   * before, or it has not told the daemon anything about itself yet.
   */
  from?: { kind: "phone" | "watch" | "ipad"; isNew: boolean },
) {
  const other = from && OTHER_PHONE;
  let files!: PhoneFiles;
  const access = { photos: "on", files: "on" } as const;
  const share = (device: string) =>
    files.accept(device, { revision: Date.now(), ...access }, !other || device === other) ?? [];
  const away = await phoneWork("trip", (ledger) => {
    files = new PhoneFiles(ledger.database, undefined, async (device) => {
      for (const query of share(device))
        files.answer(device, { id: query.id, ...answer(query) } as never);
    });
    return files;
  });
  if (other) enrollPhone(away.ledger, other, "b".repeat(43));
  const known = from?.isNew ? [] : [PHONE];
  for (const phone of other ? [...known, other] : known) {
    new AndroidHandoffs(away.ledger.database).register(phone, phone);
    share(phone);
  }
  const owner = await away.work.owner(away.sessionId, PHONE, {
    ...(from?.kind !== "ipad" && { phoneActions: 1, intentActions: 1 }),
    ...(from && { callDevice: { kind: from.kind, name: "Device" } }),
  });
  const finish = away.keepBusy();
  owner.socket.send({
    ...task(away.sessionId, owner.socket.epoch, "first", "Plan the week"),
    source: "android",
  });
  await until(() => away.requests.length === 1);
  await owner.leave("next", instruction, []);
  await away.gone(owner);
  /** What she was told in the end. */
  const uses = async (tools: Parameters<typeof away.follow>[0]) => {
    away.follow(tools);
    finish();
    await until(() => away.state("next") === "completed");
    return away.lastRequest();
  };
  return { uses };
}

test("an app opens for the owner while another one covers Overseer", async () => {
  const asked: object[] = [];
  const url = "https://example.org/clip";
  const { uses } = await covered(`Open my clock app and then ${url}`, (query) => {
    if (query.kind !== "act") throw new Error(`The phone was asked to ${query.kind}`);
    const { action } = query;
    asked.push(action);
    const candidates = [
      { id: CANDIDATE, app: "Clock", label: "Clock", action: "launch", description: "Open it" },
    ];
    const accepts = [{ actions: ["SET_TIMER"] }];
    const result =
      action.kind === "find_intents"
        ? { status: "intents", candidates, accepts, acceptsNotShown: 0 }
        : { status: action.kind === "open_link" ? "awaiting_tap" : "opened" };
    return { kind: "acted", result };
  });
  const told = await uses([
    ["find_android_intents", { app: "Clock" }],
    ["run_android_intent", { candidateId: CANDIDATE }],
    ["open_link", { url }],
  ]);
  expect(asked).toEqual([
    { kind: "find_intents", app: "Clock" },
    { kind: "run_intent", candidateId: CANDIDATE },
    { kind: "open_link", url },
  ]);
  for (const part of ["opened", "awaiting_tap", "SET_TIMER"]) expect(told).toContain(part);
  expect(told).not.toContain("paired_phone");
});

test("a script runs on the phone while the app is away, and its job is looked at later", async () => {
  const asked: PhoneQuery[] = [];
  const out = Buffer.from("IMG_1.jpg\n").toString("base64");
  const { uses } = await covered("Which photos are there twice?", (query) => {
    asked.push(query);
    const state = asked.length === 1 ? "running" : "finished 0";
    return {
      kind: "acted",
      result: { status: "ran", stdout: `${state}\n71 9\n10 0\n${out}\n0 0\n\n` },
    };
  });
  const job = `phone-job:${PHONE}/0a1b2c3d`;
  const told = await uses([
    ["run_on_phone", { script: "find /sdcard/DCIM", wait: 5 }],
    ["run_on_phone", { job }],
  ]);
  expect(asked).toMatchObject([
    {
      kind: "act",
      action: { kind: "run_command", start: { stdin: "find /sdcard/DCIM" }, seconds: 5 },
    },
    { kind: "act", action: { kind: "run_command", look: expect.stringContaining("0a1b2c3d") } },
  ]);
  for (const part of ["running", "kill -- -71", "exitCode", "IMG_1.jpg", job])
    expect(told).toContain(part);
});

test.each([
  { kind: "phone", isNew: false, runs: false },
  { kind: "phone", isNew: true, runs: false },
  { kind: "watch", isNew: false, runs: false },
  { kind: "ipad", isNew: true, runs: true },
] as const)("a script runs on another phone only if they ask from none: %p", async (from) => {
  const asked: PhoneQuery[] = [];
  const { uses } = await covered(
    "Delete the duplicates on my phone",
    (query) => {
      asked.push(query);
      return {
        kind: "acted",
        result: { status: "ran", stdout: "finished 0\n1 0\n0 0\n\n0 0\n\n" },
      };
    },
    from,
  );
  const told = await uses([["run_on_phone", { script: "rm /sdcard/DCIM/2.jpg" }]]);
  expect(asked).toHaveLength(from.runs ? 1 : 0);
  expect(told).toContain(from.runs ? `phone-job:${OTHER_PHONE}/` : "updated and opened");
});

test("a script whose phone gave up waiting is looked at before it runs again", async () => {
  const asked: PhoneQuery[] = [];
  const { uses } = await covered("Shrink my holiday video", (query) => {
    asked.push(query);
    return { kind: "failed", why: "failed" };
  });
  const told = await uses([["run_on_phone", { script: "ffmpeg -i trip.mp4 small.mp4" }]]);
  expect(asked).toHaveLength(1);
  for (const part of ["not known whether it started", `phone-job:${PHONE}/`])
    expect(told).toContain(part);
});

test("a file of this computer is put on the phone and opens there, in one step", async () => {
  const folder = mkdtempSync(join(tmpdir(), "opens-file-"));
  onCleanup(() => rmSync(folder, { recursive: true }));
  const path = join(folder, "Ticket.pdf");
  writeFileSync(path, "%PDF-1.4");
  const saved = {
    id: 5,
    name: "Ticket.pdf",
    folder: "Download",
    type: "application/pdf",
    bytes: 8,
  };
  const asked: object[] = [];
  const { uses } = await covered("Open my ticket in Drive", (query) => {
    asked.push(query);
    if (query.kind === "save") return { kind: "saved", file: saved };
    const result = {
      status: "unavailable",
      message: "Clock does not take this.",
      apps: [{ app: "example.drive", label: "Drive" }],
    };
    return { kind: "acted", result };
  });
  const told = await uses([
    ["run_android_intent", { action: "VIEW", file: path, app: "Clock" }],
    ["run_android_intent", { action: "VIEW", file: join(folder, "Other.pdf") }],
  ]);
  const file = phoneFileReference(PHONE, saved);
  expect(asked).toMatchObject([
    { kind: "save", name: "Ticket.pdf" },
    { kind: "act", action: { kind: "run_intent", action: "VIEW", file, app: "Clock" } },
  ]);
  // She can use it again, and hears who could take it.
  for (const part of [file, "example.drive", "Nothing was saved."]) expect(told).toContain(part);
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
  expect(away.lastRequest()).toContain("Their phone is not connected.");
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
  await until(() => away.received.length > 0);
  expect(away.received).toEqual([FILE]);
});

test("what is asked elsewhere meanwhile learns that the phone's approval holds it up", async () => {
  const away = await leftWithCard([waitsAgain]);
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
async function leftWithCard(more: Step[] = []) {
  const away = await phoneWork();
  const owner = await away.open();
  await away.ask(owner, undefined, more);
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
    // The file card can outlive the request. Keep the request waiting so there is work to cancel.
    const away = await leftWithCard([waitsAgain]);
    await until(
      () => away.requests.some(({ got }) => got.startsWith("wait_agent ")),
      "the second wait",
    );
    const back = await away.open();
    expect(away.state("send")).toBe("active");
    back.cancel("send");
    await until(() => away.state("send") === "cancelled", "the request to be cancelled");
    await until(() => away.waiting() === undefined, "the card to be withdrawn");
    expect(back.socket.errors).toEqual([]);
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
    await until(() => away.received.length > 0);
    expect(away.received).toEqual([FILE]);
  });
});
