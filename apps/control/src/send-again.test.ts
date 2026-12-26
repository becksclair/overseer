import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { daemonParts, onCleanup, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { startBoundSession } from "./test-support.ts";
import { CARDS, deleteHistory, startTypedWork, write } from "./typed-work-fixture.ts";

useBrainDaemon();

async function onTheMac(options?: Parameters<typeof startTypedWork>[0]) {
  const work = await startTypedWork(options);
  const mac = await work.owner("mac", undefined, { ...CARDS, chatApprovalCards: 1 });
  const ended = () => outcomes(work.ledger, "mac");
  /** Sends words from the chat, and more requests to send them again. */
  function type(id: string, instruction: string, more: object = {}, uploads: string[] = []) {
    const input = task("mac", mac.socket.epoch, id, instruction);
    input.payload.attachmentIds.push(...uploads);
    mac.socket.send({ ...input, payload: { ...input.payload, ...more } });
  }
  async function end(count: number) {
    await until(() => ended().length >= count || mac.socket.errors.length > 0);
    return ended().at(-1)!;
  }
  const accepted = (id: string) =>
    work.ledger
      .replay("mac", 0)
      .events.find((event) => event.type === "TaskAccepted" && event.taskId === `task-${id}`)!
      .payload as {
      repeats?: string;
      submission: { text: string; attachments: { id: string; filename: string }[] };
    };
  async function refusal() {
    await until(() => mac.socket.errors.length > 0);
    return mac.socket.errors.shift();
  }
  return { work, mac, type, end, accepted, refusal };
}

test("a typed message that failed is sent again with the same words and files, and only once", async () => {
  const { work, mac, type, end, accepted, refusal } = await onTheMac();
  const file = await mac.upload("menu.txt", "Soup and bread");
  work.follow(["fails", "fails"]);
  type("first", "Read the menu", {}, [file]);
  expect(await end(1)).toMatchObject({ type: "TaskFailed", payload: { sendAgain: "safe" } });

  type("other", "Read another menu", { repeats: "task-first" });
  expect(await refusal()).toBe("A message sent again keeps its words and files");

  const asked = work.requests.length;
  work.follow(["answers"]);
  type("again", "Read the menu", { repeats: "task-first" });
  expect((await end(2)).type).toBe("TaskCompleted");
  expect(accepted("again").repeats).toBe("task-first");
  const [before, after] = [accepted("first").submission, accepted("again").submission];
  expect(after.text).toBe(before.text);
  expect(after.attachments.map(({ filename }) => filename)).toEqual(["menu.txt"]);
  // Files belong to the request that brought them, so this one has a copy of its own.
  expect(after.attachments[0]!.id).not.toBe(before.attachments[0]!.id);
  expect(work.requests[asked]!.text).toContain("menu.txt");

  type("twice", "Read the menu", { repeats: "task-first" });
  expect(await refusal()).toBe("This message was already sent again");
  // Nothing failed there.
  type("done", "Read the menu", { repeats: "task-again" });
  expect(await refusal()).toBe("This message cannot be sent again");

  // Its answer was lost, so the device asks again with the same command after it reconnected.
  const epoch = mac.socket.epoch;
  const back = await work.owner("mac");
  const again = task("mac", epoch, "again", "Read the menu");
  back.socket.send({ ...again, payload: { ...again.payload, repeats: "task-first" } });
  const heard = () => back.socket.messages.find((message) => message.type === "command");
  await until(() => heard() || back.socket.errors.length > 0);
  expect([back.socket.errors, heard()]).toMatchObject([[], { duplicate: true }]);
});

test("a message sent again waits its turn if another one came while its files were copied", async () => {
  const { work, mac, type, end, accepted } = await onTheMac();
  const file = await mac.upload("menu.txt", "Soup and bread");
  work.follow(["fails", "fails"]);
  type("first", "Read the menu", {}, [file]);
  await end(1);

  type("again", "Read the menu", { repeats: "task-first" });
  type("other", "And water the ferns");
  await end(3);
  expect(mac.socket.errors).toEqual([]);
  expect(outcomes(work.ledger, "mac").map((outcome) => outcome.type)).toEqual([
    "TaskFailed",
    "TaskCompleted",
    "TaskCompleted",
  ]);
  expect(accepted("again").submission.attachments.map(({ filename }) => filename)).toEqual([
    "menu.txt",
  ]);
});

test.each([
  ["t3", "sent", "check-first"],
  ["t3", "never sent", "safe"],
  ["brain", "sent", "safe"],
] as const)(
  "without a record of what it did, a request to %s that was %s says %s",
  async (driver, how, sendAgain) => {
    const { openLedger } = await daemonParts();
    const ledger = openLedger(driver);
    onCleanup(() => ledger.close());
    const epoch = startBoundSession(ledger, "mac", "openai", "desktop", {
      voiceSessionId: "mac",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "thread",
      directory: "/project",
      agent: driver,
      providerId: "codex",
      modelId: "gpt-6.1-terra",
      variant: "[]",
    });
    const typed = { ...task("mac", epoch, "first", "Water the ferns"), source: "desktop" } as const;
    ledger.commitCommand(typed, () => [
      {
        type: "TaskAccepted",
        source: "operator",
        eventId: "accepted",
        taskId: typed.taskId,
        ingestionPolicy: "eligible",
        payload: { title: "Water the ferns" },
      },
    ]);
    if (how === "sent") {
      ledger.claimTaskDispatch("first");
      ledger.transitionTaskDispatch("first", "dispatching", "active");
    }
    const failed = ledger.appendTaskEvent("first", {
      type: "TaskFailed",
      source: "operator",
      eventId: "failed",
      ingestionPolicy: "eligible",
      payload: { code: "failed", message: "It failed", retryable: true },
    });
    expect(failed.payload).toMatchObject({ sendAgain });
  },
);

test("a request that sent a message before it failed asks the owner to check first", async () => {
  const { work, mac, type, end } = await onTheMac();
  work.follow([write("The kettle is here"), "fails", "fails"]);
  type("tell", "Tell Nora that the kettle is here");
  mac.approve(await mac.card());
  expect(await end(1)).toMatchObject({
    type: "TaskFailed",
    payload: { sendAgain: "check-first" },
  });
  expect(work.notes).toEqual(["send_message The kettle is here"]);
});

test.each([
  ["was at its job", "Note the kettle"],
  ["had filed its result", "Filed the kettle"],
])("a call cut off before its answer, by a worker that %s, asks to check first", async (_, job) => {
  const { work, type, end } = await onTheMac();
  work.holdAnswers();
  work.follow([["spawn_agent", { task_name: "Note", message: job, plugins: ["messenger"] }]]);
  type("note", "Note that the kettle is here");
  await until(() => work.notes.length > 0);

  // Killed there, the daemon has no record of the call, which did go out.
  work.follow(["fails", "fails"]);
  await work.kill();
  expect(await end(1)).toMatchObject({
    type: "TaskFailed",
    payload: { sendAgain: "check-first" },
  });
  expect(work.notes).toEqual([`remember ${job}`]);
});

test("a worker that filed its result and is still at its job asks to check first", async () => {
  // The wait for the worker runs out only once its call has gone out.
  using time = stoppedClock();
  const { work, type, end } = await onTheMac();
  work.holdAnswers();
  const job = "Filed the kettle";
  const worker = () =>
    work.ledger.database
      .query<{ agent_id: string }, []>("SELECT agent_id FROM brain_subagents")
      .get()!.agent_id;
  work.follow([
    ["spawn_agent", { task_name: "Note", message: job, plugins: ["messenger"], wait: false }],
    () => ["wait_agent", { targets: [worker()], timeout_ms: 1_000 }],
    "fails",
    "fails",
  ]);
  type("note", "Note that the kettle is here");
  await until(() => work.notes.length > 0);
  // Little more time passes than that wait takes, so the call stays unanswered.
  await time.until(() => outcomes(work.ledger, "mac").length > 0);
  expect(await end(1)).toMatchObject({
    type: "TaskFailed",
    payload: { sendAgain: "check-first" },
  });
  expect(work.notes).toEqual([`remember ${job}`]);
});

test("a worker whose turns are not on record asks to check first", async () => {
  // Such a session keeps no results, so nothing tells which tools its workers called.
  const { work, type, end } = await onTheMac({ isSessionExcludedFromHindsight: () => true });
  const job = "Note the kettle";
  work.follow([
    ["spawn_agent", { task_name: "Note", message: job, plugins: ["messenger"] }],
    "fails",
    "fails",
  ]);
  type("note", "Note that the kettle is here");
  expect(await end(1)).toMatchObject({
    type: "TaskFailed",
    payload: { sendAgain: "check-first" },
  });
  expect(work.notes).toEqual([`remember ${job}`]);
});

test("a worker whose turn failed asks to check first", async () => {
  const { work, type, end } = await onTheMac();
  work.follow([
    ["spawn_agent", { task_name: "Note", message: "Break off", plugins: ["messenger"] }],
    "fails",
    "fails",
  ]);
  type("note", "Note that the kettle is here");
  expect(await end(1)).toMatchObject({
    type: "TaskFailed",
    payload: { sendAgain: "check-first" },
  });
});

test("deleting the part with the second attempt does not let the first be sent once more", async () => {
  const { work, type, end, refusal } = await onTheMac();
  work.follow(["fails", "fails"]);
  type("first", "Read the menu");
  await end(1);

  const other = await work.owner("studio");
  const again = task("studio", other.socket.epoch, "again", "Read the menu");
  work.follow(["answers"]);
  other.socket.send({ ...again, payload: { ...again.payload, repeats: "task-first" } });
  await until(() => outcomes(work.ledger, "studio").length > 0);
  await deleteHistory(work, { sessionId: "studio", socket: other.socket });
  const parts = () => work.ledger.database.query("SELECT 1 FROM sessions").all().length;
  await until(() => parts() === 1);

  type("once-more", "Read the menu", { repeats: "task-first" });
  expect(await refusal()).toBe("This message cannot be sent again");
});

test("nor does deleting all history on the phone, which leaves the Mac its own part", async () => {
  const { work, type, end, refusal } = await onTheMac();
  work.follow(["fails", "fails"]);
  type("first", "Read the menu");
  await end(1);

  const phone = await work.owner("pocket", "phone-1");
  const again = task("pocket", phone.socket.epoch, "again", "Read the menu");
  work.follow(["answers"]);
  phone.socket.send({
    ...again,
    source: "android",
    payload: { ...again.payload, repeats: "task-first" },
  });
  await until(() => outcomes(work.ledger, "pocket").length > 0);
  expect(outcomes(work.ledger, "pocket").at(-1)?.type).toBe("TaskCompleted");
  await deleteHistory(work, { sessionId: "pocket", ...phone, deviceId: "phone-1" }, "all");
  const parts = () => work.ledger.database.query("SELECT 1 FROM sessions").all().length;
  await until(() => parts() === 1);

  type("once-more", "Read the menu", { repeats: "task-first" });
  expect(await refusal()).toBe("This message cannot be sent again");
});
