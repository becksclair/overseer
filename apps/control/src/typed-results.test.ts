/**
 * What becomes of work that the owner typed: a result reaches them wherever they are, and she knows
 * when it failed. Real sockets against the real daemon, with scripted models.
 */
import { describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { type Step, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

/** An app that is open gets `seenWaitMs` to say that it showed a result. From a second on, for ever. */
async function conversation(seenWaitMs = 1_000) {
  const work = await startTypedWork({
    judgeJob: async () => ({ told: false, stands: "done" }),
    jobAlertTiming: { seenWaitMs, startDelayMs: 0 },
  });
  const { ledger } = work;
  enrollPhone(ledger, "phone");
  const from = { mac: "desktop", pocket: "android" } as const;
  type Where = keyof typeof from;
  const open = (where: Where) => work.owner(where, where === "pocket" ? "phone" : undefined);
  type Owner = Awaited<ReturnType<typeof open>>;
  const send = (owner: Owner, where: Where, id: string, words: string) =>
    owner.socket.send({ ...task(where, owner.socket.epoch, id, words), source: from[where] });
  const lastEvent = (where: Where) => ledger.replay(where, 0).events.at(-1)!.sequence;
  return {
    ...work,
    work,
    open,
    send,
    /** Sends the owner's words, lets the model do this and waits for the end of the work. */
    async ask(owner: Owner, where: Where, id: string, words: string, steps: Step[] = []) {
      work.follow(steps);
      send(owner, where, id, words);
      await until(() => ["completed", "failed", "cancelled"].includes(work.state(id) ?? ""));
      return work.requests.at(-1)!.text;
    },
    async gone(owner: Owner, where: Where) {
      owner.socket.close();
      await until(() => !work.runtime.appConnected(where));
    },
    /** The app says that all of its own part was in front of the owner. */
    sees: (owner: Owner, where: Where) =>
      owner.socket.send({
        ...command(where, owner.socket.epoch, crypto.randomUUID()),
        source: from[where],
        type: "ClientAck",
        payload: { throughSequence: lastEvent(where), seen: true },
      }),
    /** The same for what it shows of another device. */
    seesOf: (owner: Owner, other: Where) =>
      owner.socket.send({
        type: "conversation.seen",
        sessionId: other,
        throughSequence: lastEvent(other),
      }),
    alerts: () =>
      ledger.phoneErrands
        .listInboxItems({ kind: "job_result" })
        .map(({ title, summary, state, job }) => [title, summary, state, job?.status]),
    /** Jobs whose outcome nobody may have seen yet. */
    followed: () =>
      ledger.database.query<{ n: number }, []>("SELECT count(*) AS n FROM job_alerts").get()!.n,
  };
}

describe("a job typed on the Mac", () => {
  test("goes on without the app, and its result alerts once", async () => {
    const all = await conversation();
    const mac = await all.open("mac");
    const finish = all.keepBusy();
    all.send(mac, "mac", "plan", "Plan the week");
    await until(() => all.state("plan") === "active");
    await all.gone(mac, "mac");
    finish();
    await until(() => all.state("plan") === "completed" && all.followed() === 0);
    expect(all.alerts()).toEqual([["Plan the week", "Done", "unread", "finished"]]);
  });

  test("alerts nobody if it was in front of them there", async () => {
    const all = await conversation();
    const mac = await all.open("mac");
    await all.ask(mac, "mac", "plan", "Plan the week");
    expect(all.followed()).toBe(1);
    all.sees(mac, "mac");
    await until(() => all.followed() === 0);
    expect(all.alerts()).toEqual([]);
  });

  test("alerts nobody if the phone showed it, also with the Mac app closed", async () => {
    const all = await conversation();
    const [mac, pocket] = [await all.open("mac"), await all.open("pocket")];
    const finish = all.keepBusy();
    all.send(mac, "mac", "plan", "Plan the week");
    await until(() => all.state("plan") === "active");
    await all.gone(mac, "mac");
    finish();
    await until(() => all.state("plan") === "completed");
    all.seesOf(pocket, "mac");
    await until(() => all.followed() === 0);
    expect(pocket.socket.errors).toEqual([]);
    expect(all.alerts()).toEqual([]);
  });

  test("alerts if the open app never showed it, and the phone that reads it settles that", async () => {
    const all = await conversation(60);
    const [mac, pocket] = [await all.open("mac"), await all.open("pocket")];
    await all.ask(mac, "mac", "plan", "Plan the week");
    await until(() => all.followed() === 0);
    expect(all.alerts()).toEqual([["Plan the week", "Done", "unread", "finished"]]);
    all.seesOf(pocket, "mac");
    await until(() => all.alerts()[0]?.[2] === "read");
  });

  test("says that it failed", async () => {
    const all = await conversation(60);
    const mac = await all.open("mac");
    await all.ask(mac, "mac", "plan", "Plan the week", ["fails", "fails"]);
    await until(() => all.followed() === 0);
    expect(all.alerts()).toMatchObject([["Plan the week", expect.any(String), "unread", "failed"]]);
  });

  test("still alerts once after a restart, and jobs from before the update never do", async () => {
    const all = await conversation(60);
    const mac = await all.open("mac");
    await all.ask(mac, "mac", "old", "Water the plants");
    await all.ask(mac, "mac", "plan", "Plan the week");
    await all.gone(mac, "mac");
    await all.work.restart(() => {
      all.ledger.phoneErrands
        .listInboxItems({ kind: "job_result" })
        .forEach(({ itemId }) => all.ledger.phoneErrands.removeInboxItem(itemId));
      // The old version followed no job from here.
      all.ledger.database.run("DELETE FROM job_alerts");
      all.ledger.database.run(
        "INSERT INTO job_alerts (task_id, session_id, created_at) VALUES ('task-plan', 'mac', ?)",
        [new Date().toISOString()],
      );
    });
    await until(() => all.followed() === 0);
    expect(all.alerts()).toEqual([["Plan the week", "Done", "unread", "finished"]]);
  });
});
