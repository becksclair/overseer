/**
 * The chat and the work of calls go on at once, and nothing that happens to one touches the other.
 * On the real daemon runtime with scripted models.
 */
import { describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { task } from "./brain-driver-fixture.ts";
import { MAC, note, session, working } from "./chat-lane-fixture.ts";
import { reset } from "./main-conversation-fixture.ts";
import { write } from "./typed-work-fixture.ts";

useBrainDaemon();

async function both() {
  const all = await session();
  const { work } = all;
  /** The requests that have not ended, by lane. */
  const open = () =>
    Object.fromEntries(
      work.ledger.database
        .query<{ lane: string; state: string }, []>(
          "SELECT lane, state FROM task_dispatches WHERE completed_at IS NULL ORDER BY lane",
        )
        .all()
        .map(({ lane, state }) => [lane, state]),
    );
  const ENDS = new Set(["TaskCompleted", "TaskFailed", "TaskCancelled"]);
  const ends = () =>
    work.ledger
      .replay(MAC, 0)
      .events.map(({ type }) => type)
      .filter((type) => ENDS.has(type));
  /** Types something that a helper of the chat then works on. */
  const typeWorking = async (id: string, what: string) => {
    const owner = await all.owner();
    const before = all.helpers().length;
    work.follow([working(what)]);
    owner.socket.send({ ...task(MAC, owner.socket.epoch, id, `Note ${what}`), source: "desktop" });
    await until(() => all.helpers().length > before);
    return owner;
  };
  const states = () => Object.fromEntries(all.helpers().map(({ name, status }) => [name, status]));
  return { ...all, work, open, ends, typeWorking, states };
}

test("a typed question is answered while a job that a call left is at work", async () => {
  const { leaveWorking, typed, open, ends, states } = await both();
  const release = await leaveWorking("Cat");
  expect(open()).toEqual({ work: "active" });

  await typed("Do the ferns need water?", "They do.");
  await typed("And the cactus?", "It does not.");
  expect(open()).toEqual({ work: "active" });
  expect(ends()).toEqual(["TaskCompleted", "TaskCompleted"]);
  expect(states()).toEqual({ Cat: "running" });

  release();
  await until(() => ends().length === 3);
  expect(open()).toEqual({});
  expect(states()).toEqual({ Cat: "completed" });
});

describe("a Cancel", () => {
  test("of the chat leaves the job of a call and its helper alone", async () => {
    const { leaveWorking, typeWorking, open, ends, states } = await both();
    const release = await leaveWorking("Cat");
    const owner = await typeWorking("ferns", "Ferns");
    expect(open()).toEqual({ chat: "active", work: "active" });

    owner.cancel("ferns");
    await until(() => ends().length === 1);
    expect(ends()).toEqual(["TaskCancelled"]);
    expect(open()).toEqual({ work: "active" });
    await until(() => states().Ferns === "cancelled");
    expect(states().Cat).toBe("running");

    release();
    await until(() => ends().length === 2);
    expect(ends()).toEqual(["TaskCancelled", "TaskCompleted"]);
  });

  test("of the job leaves the chat and its helper alone", async () => {
    const { work, leaveWorking, typeWorking, open, ends, states } = await both();
    const release = await leaveWorking("Cat");
    const owner = await typeWorking("ferns", "Ferns");
    const job = work.ledger.database
      .query<{ id: string }, []>("SELECT task_id AS id FROM task_dispatches WHERE lane = 'work'")
      .get()!.id;

    owner.cancel("job", job);
    await until(() => ends().length === 1);
    expect(ends()).toEqual(["TaskCancelled"]);
    expect(open()).toEqual({ chat: "active" });
    await until(() => states().Cat === "cancelled");
    expect(states().Ferns).toBe("running");

    release();
    await until(() => ends().length === 2);
    expect(ends()).toEqual(["TaskCancelled", "TaskCompleted"]);
  });

  test("stops the helper of its own request, and not one that an earlier request left", async () => {
    const { work, typed, typeWorking, ends, states } = await both();
    const release = work.holdWorkers();
    await typed("Note the cat", "On it.", [note("Cat")]);
    const owner = await typeWorking("ferns", "Ferns");
    owner.cancel("ferns");
    await until(() => ends().length === 2);
    await until(() => states().Ferns === "cancelled");
    expect(states().Cat).toBe("running");
    release();
    await until(() => states().Cat === "completed");
  });
});

test("each goes on by itself after a kill, and none is done twice", async () => {
  const { work, leaveWorking, typeWorking, open, ends } = await both();
  await leaveWorking("Cat");
  await typeWorking("ferns", "Ferns");
  expect(open()).toEqual({ chat: "active", work: "active" });

  await work.kill();
  await until(() => ends().length === 2);
  expect(ends()).toEqual(["TaskCompleted", "TaskCompleted"]);
  expect(open()).toEqual({});
});

test("a job that waits for an approval does not hold up the chat, and the cards take turns", async () => {
  const { work, owner: device, begin, open, ends, typed } = await both();
  const { hangUp } = await begin();
  work.follow([write("See you at eight")]);
  await work.runtime.handleOpenAiFunctionCall({
    voiceSessionId: MAC,
    providerSessionId: `rtc_${MAC}`,
    providerCallId: "write",
    name: "delegate_to_operator",
    instruction: "Tell Nora that we meet at eight",
  });
  await until(() => open().work === "active");
  await hangUp();
  const first = await (await device()).card();
  await typed("Do the ferns need water?", "They do.");
  expect(open()).toEqual({ work: "active" });

  const owner = await device();
  work.follow([write("Bring the ferns")]);
  owner.socket.send({ ...task(MAC, owner.socket.epoch, "ferns", "Ask her"), source: "desktop" });
  // Both helpers have asked by now, and the owner sees one card.
  const asking = () =>
    work.runtime
      .openWork(MAC)!
      .filter(({ by, state }) => by === "helper" && state === "waits_for_approval");
  await until(() => asking().length === 2);
  const shown = await owner.card();
  expect(shown.approvalId).toBe(first.approvalId);
  owner.approve(shown);
  owner.approve(await owner.card(shown));
  await until(() => ends().length === 3);
  expect(work.notes.toSorted()).toEqual([
    "send_message Bring the ferns",
    "send_message See you at eight",
  ]);
});

test("a Reset waits until neither has anything open", async () => {
  const { work, leaveWorking, typeWorking, ends } = await both();
  const release = await leaveWorking("Cat");
  await typeWorking("ferns", "Ferns");
  expect(() => reset(work.ledger, MAC)).toThrow();
  release();
  await until(() => ends().length === 2);
  await until(() => !work.ledger.operatorSettling());
  expect(() => reset(work.ledger, MAC)).not.toThrow();
});
