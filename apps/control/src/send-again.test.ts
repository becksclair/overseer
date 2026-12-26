import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { CARDS, deleteHistory, startTypedWork, write } from "./typed-work-fixture.ts";

useBrainDaemon();

async function onTheMac() {
  const work = await startTypedWork();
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
