import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ObjectiveCreate, ObjectiveUpdate, VoiceLocale } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { z } from "zod";
import { chooseObjectiveTools, type ObjectiveToolEffect } from "./objective-authority.ts";
import {
  everythingBehind,
  MAX_TURNS_NAMED,
  PART_NOT_SHOWN,
  seenByOthers,
  type ObjectiveAuthor,
} from "./objective-changes.ts";
import { ThreadObjectives } from "./objective-access.ts";
import { ObjectiveMessages } from "./objective-messages.ts";
import { ObjectiveStore } from "./objective-store.ts";
import {
  ObjectiveWakes,
  type ObjectiveRunner,
  type ObjectiveRunResult,
  type PreparedObjectiveRun,
} from "./objective-wakes.ts";
import { Ledger } from "./ledger.ts";
import {
  append,
  beginDeletion,
  exchange,
  excludeTask,
  startSession,
} from "./main-conversation-fixture.ts";
import { ReminderClock } from "./reminders.ts";
import { OBJECTIVE_EXECUTOR } from "./routine-runs.ts";
import { currentOwner, type RoutineOwner } from "./routine-transcripts.ts";
import { createControlService } from "./service.ts";
import { recordSources } from "./source-labels.ts";

const MINUTE = 60_000;
const START = Date.parse("2026-03-02T09:00:00.000Z");
const iso = (minutes: number) => new Date(START + minutes * MINUTE).toISOString();
const owner: ObjectiveAuthor = { by: "user" };
const kate: ObjectiveAuthor = { by: "kate", sources: [] };
const saw = (text: string): ObjectiveRunResult => ({
  outcome: "completed",
  saw: text,
  sources: [],
});
const failed = (reason: string): ObjectiveRunResult => ({ outcome: "failed", reason, sources: [] });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** A run that the test ends, as a model would. */
type Run = PreparedObjectiveRun & {
  finish: (result: ObjectiveRunResult) => Promise<void>;
  fail: (error: Error) => Promise<void>;
};

/** Everything set off so far has run to its end. Nothing here waits for a timer. */
const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
};

/** Of the owner, or of each conversation. */
type Language = VoiceLocale | ((sessionId?: string) => VoiceLocale);

/** The daemon with a clock that the test moves, and a runner that the test plays. */
function world(
  options: Partial<
    Pick<ObjectiveRunner, "offers" | "deliver" | "postsInChat" | "passReply" | "explainStop">
  > & { language?: Language } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "overseer-objective-wakes-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const time = { now: START };
  const runs: Run[] = [];
  const errors: unknown[] = [];
  const runner: ObjectiveRunner = {
    offers: options.offers ?? (() => []),
    deliver: options.deliver,
    postsInChat: options.postsInChat,
    passReply: options.passReply,
    explainStop: options.explainStop,
    run(prepared) {
      const { promise, resolve, reject } = Promise.withResolvers<ObjectiveRunResult>();
      runs.push({
        ...prepared,
        finish: (result) => (resolve(result), settle()),
        fail: (error) => (reject(error), settle()),
      });
      return promise;
    },
  };

  const now = () => time.now;
  const onError = (error: unknown) => void errors.push(error);

  function boot(self: RoutineOwner) {
    const ledger = new Ledger(join(directory, "ledger.sqlite"));
    const store = new ObjectiveStore(ledger.database, { now: () => new Date(time.now) });
    const wakes = new ObjectiveWakes(ledger.database, store, runner, {
      owner: self,
      ownerLanguage: (sessionId) =>
        (typeof options.language === "function" ? options.language(sessionId) : options.language) ??
        "en",
      ownerTimeZone: () => "UTC",
      onArmed: () => clock.changed(),
      now,
      onError,
    });
    const routines = ledger.reminders.routineRunner(
      { [OBJECTIVE_EXECUTOR]: wakes.executor },
      {
        now,
        owner: self,
        onReconcile: () => wakes.catchUp(),
        onSettled: () => clock.changed(),
        onError,
      },
    );
    const clock = new ReminderClock(ledger.reminders, {
      now,
      onSettled: () => routines.drain(),
      onError,
    });
    routines.recover();
    wakes.start();
    clock.start();
    return { ledger, store, wakes, routines, clock };
  }
  /** Processes that are gone. No process has these IDs. */
  let lives = 0;
  const gone = (): RoutineOwner => ({
    ...currentOwner(),
    pid: 2 ** 30 + ++lives,
    started: "1",
  });

  let daemon = boot(gone());
  startSession(daemon.ledger, "today");
  cleanups.push(() => halt());
  function halt() {
    daemon.clock.stop();
    daemon.wakes.stop();
    const stopped = daemon.routines.stop();
    daemon.ledger.close();
    return stopped;
  }

  /** Something the owner said to Kate in the session. */
  const asked = (text: string) => ({
    ...kate,
    turn: { sessionId: "today", id: exchange(daemon.ledger, "today", text, "I will.") },
  });

  return {
    runs,
    errors,
    time,
    get ledger() {
      return daemon.ledger;
    },
    get store() {
      return daemon.store;
    },
    asked,
    async create(input: Partial<ObjectiveCreate>): Promise<string> {
      const result = daemon.store.create(
        {
          title: "Watch the shoe page",
          goal: "The shoes are on sale to everyone",
          next: { kind: "wake" },
          seenOpen: daemon.store.list({ isOpen: true }).map(({ id }) => id),
          ...input,
        },
        asked("Watch the shoe page for me"),
      );
      if (!result.ok) throw new Error(JSON.stringify(result));
      await settle();
      return result.objective.id;
    },
    read: (id: string) => daemon.store.read(id)!,
    async update(id: string, changes: Omit<ObjectiveUpdate, "expectedRevision">, by = owner) {
      const { revision: expectedRevision } = daemon.store.read(id)!;
      const result = daemon.store.update(id, { expectedRevision, ...changes }, by);
      await settle();
      return result;
    },
    /** From now on every write to this table fails, until the returned function is called. */
    refuseWrites(table: "routines" | "objectives" | "objective_bookings") {
      daemon.ledger.database.run(`
        CREATE TRIGGER refuse BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, 'Disk full'); END
      `);
      return () => daemon.ledger.database.run("DROP TRIGGER refuse");
    },
    /** Asks again what became of the runs that are open, as the daemon does every minute. */
    async reconcile() {
      await daemon.routines.reconcile();
      await settle();
    },
    /** Moves the clock to so many minutes after the start. */
    async at(minutes: number) {
      time.now = START + minutes * MINUTE;
      daemon.clock.changed();
      await settle();
    },
    /** Stops the daemon properly, and starts it again at a later time. */
    async restart(minutes: number) {
      await halt();
      time.now = START + minutes * MINUTE;
      daemon = boot(gone());
      await settle();
    },
    /** The daemon goes away in the middle of whatever it was doing. */
    async crash(minutes: number, self = gone()) {
      daemon.clock.stop();
      daemon.ledger.close();
      time.now = START + minutes * MINUTE;
      daemon = boot(self);
      await settle();
    },
  };
}

const fact = (text: string) => ({ evidence: [{ text, sources: [{ kind: "mail" as const }] }] });
const hourly = { every: { minutes: 60 }, next: { kind: "wake" as const } };

describe("one run for each cause", () => {
  test("a wake starts one run at its time, with everything it needs", async () => {
    const { create, at, runs, read } = world();
    const id = await create({
      next: { kind: "wake", at: iso(30) },
      limits: [{ op: "add", id: "size", text: "Size 39 only" }],
    });
    await at(29);
    expect(runs).toHaveLength(0);
    await at(30);
    await at(31);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      dueAt: iso(30),
      objective: { id, limits: [{ text: "Size 39 only" }] },
      origin: { text: "Watch the shoe page for me" },
    });

    await runs[0]!.finish(saw("Members only"));
    expect(read(id).lastCheck).toMatchObject({
      runId: runs[0]!.runId,
      outcome: "completed",
      text: "Members only",
      at: iso(31),
    });
    await at(500);
    expect(runs).toHaveLength(1);
  });

  test("a restart does not repeat a run that was finished", async () => {
    const { create, runs, restart, crash } = world();
    await create({ every: { minutes: 60 } });
    await runs[0]!.finish(saw("Nothing yet"));
    await restart(10);
    await crash(20);
    expect(runs).toHaveLength(1);
  });

  test("a cause that arrives during a run waits for its end", async () => {
    const { create, runs, update, at, ledger } = world();
    const id = await create({});
    await at(1);
    await update(id, { title: "Watch the red shoes", next: { kind: "wake" } });
    await at(5);
    expect(runs).toHaveLength(1);
    // Otherwise the clock would try again and again until then.
    expect(ledger.reminders.nextDueAt()).toBeUndefined();

    await runs[0]!.finish(saw("Nothing yet"));
    expect(runs).toHaveLength(2);
    expect(runs[1]!.objective.title).toBe("Watch the red shoes");
    await runs[1]!.finish(saw("Nothing yet"));
    await at(60);
    expect(runs).toHaveLength(2);
  });

  test("a new end date during a run does not ask for another one", async () => {
    const { create, runs, update, at } = world();
    const id = await create({});
    await update(id, { until: iso(600) });
    await at(5);
    await runs[0]!.finish(saw("Nothing yet"));
    await at(10);
    expect(runs).toHaveLength(1);
  });

  test("several objectives do not wait for each other", async () => {
    const { create, runs } = world();
    await create({});
    await create({ title: "Follow the parcel" });
    expect(runs.map(({ objective }) => objective.title)).toEqual([
      "Watch the shoe page",
      "Follow the parcel",
    ]);
  });

  test("a wake that the owner moves right after it was claimed does not run", async () => {
    const { create, runs, store, time, ledger } = world();
    const id = await create({ next: { kind: "wake", at: iso(30) } });
    time.now = START + 30 * MINUTE;
    ledger.reminders.fireDue(time.now, START);
    const next = { kind: "wake" as const, at: iso(90) };
    store.update(id, { expectedRevision: 1, next }, owner);
    await settle();
    expect(runs).toHaveLength(0);
    expect(store.read(id)!.nextWakeAt).toBe(iso(90));
  });

  test.each([
    ["again now", undefined],
    ["the time it runs for", iso(30)],
    ["another time", iso(25)],
  ])("a run that chooses %s wakes again, also if the clock was set back", async (_, chosen) => {
    const { create, runs, read, at } = world();
    const id = await create({ next: { kind: "wake", at: iso(30) } });
    await at(30);
    await at(20);
    const next = { kind: "wake" as const, at: chosen };
    const result = runs[0]!.update({ expectedRevision: 1, next }, { sources: [] });
    expect(result).toMatchObject({ ok: true });
    await runs[0]!.finish(saw("Nothing yet"));
    expect(read(id)).toMatchObject({ state: "active", lastCheck: { outcome: "completed" } });
    await at(31);
    expect(runs).toHaveLength(2);
    await runs[1]!.finish(saw("Nothing yet"));
    await at(60);
    expect(runs).toHaveLength(2);
  });

  test("the last look stays the last one if the clock was set back during it", async () => {
    const { create, runs, read, at } = world();
    const id = await create({ until: iso(30), next: { kind: "wake", at: iso(30) } });
    await at(30);
    await at(20);
    await runs[0]!.finish(saw("Members only"));
    expect(read(id)).toMatchObject({ state: "waiting", waitingFor: { kind: "owner" } });
    await at(60);
    expect(runs).toHaveLength(1);
  });

  test("a wake that comes from another objective counts, also at a time that was used", async () => {
    const { create, runs, read, at, store } = world();
    const next = { kind: "wake" as const, at: iso(30) };
    const into = await create({ next });
    const from = await create({ next });
    await at(30);
    const run = (id: string) => runs.find(({ objective }) => objective.id === id)!;
    await run(into).finish(saw("Nothing yet"));
    const both = {
      from: { id: from, expectedRevision: read(from).revision },
      into: { id: into, expectedRevision: read(into).revision },
    };
    expect(store.merge(both, kate)).toMatchObject({ ok: true });
    await settle();
    await at(31);
    expect(runs).toHaveLength(3);
    expect(read(into)).toMatchObject({ lastCheck: { outcome: "completed" } });
  });

  test("a wake is written together with its objective, or neither is", async () => {
    const { create, runs, read, at, update, refuseWrites } = world();
    const id = await create({ next: { kind: "wake", at: iso(30) } });
    const writeAgain = refuseWrites("routines");
    const next = { kind: "wake" as const, at: iso(10) };
    await expect(update(id, { next })).rejects.toThrow("Disk full");
    expect(read(id)).toMatchObject({ revision: 1, nextWakeAt: iso(30) });
    writeAgain();
    await update(id, { next });
    await at(10);
    expect(runs).toHaveLength(1);
  });

  test("a wake whose run never took place is recorded and made up for", async () => {
    const { create, runs, restart, read, time, ledger } = world();
    const id = await create({ next: { kind: "wake", at: iso(30) } });
    // As another version of the daemon does, which has no executor for it.
    time.now = START + 30 * MINUTE;
    ledger.reminders.fireDue(time.now, START);
    ledger.reminders.routineRunner({}, { now: () => time.now }).drain();
    expect(runs).toHaveLength(0);
    await restart(40);
    expect(runs).toHaveLength(1);
    expect(read(id)).toMatchObject({ failedChecks: 1, lastCheck: { outcome: "failed" } });
  });
});

describe("the owner's interval", () => {
  test("holds however long a look takes, and Kate cannot change it", async () => {
    const { create, at, runs, read, update } = world();
    const id = await create(hourly);
    await at(10);
    await runs[0]!.finish(saw("Nothing yet"));
    expect(read(id).nextWakeAt).toBe(iso(60));
    await at(60);
    await runs[1]!.finish(saw("Nothing yet"));
    expect(read(id).nextWakeAt).toBe(iso(120));

    for (const changes of [
      { every: { minutes: 600 } },
      { every: null },
      { next: { kind: "wake" as const, at: iso(600) } },
      { next: { kind: "waiting" as const, for: "event" as const, text: "A sale", at: iso(600) } },
    ])
      expect(await update(id, changes, kate)).toMatchObject({ ok: false, reason: "needs_owner" });
    // She can ask something meanwhile, such as whether the goal should change.
    const next = { kind: "waiting" as const, for: "owner" as const, text: "Any colour?" };
    expect(await update(id, { next }, kate)).toMatchObject({ ok: true });
    expect(read(id)).toMatchObject({ waitingFor: { text: "Any colour?" }, nextWakeAt: iso(120) });

    await update(id, { every: { minutes: 30 } });
    expect(read(id)).toMatchObject({ nextWakeAt: iso(90), every: { minutes: 30 } });
  });

  test("can follow the calendar, also across a change of the clocks", async () => {
    const { create, at, runs, read } = world();
    const every = { cron: "0 8 * * *", timezone: "Europe/Berlin" };
    const id = await create({ every });
    await runs[0]!.finish(saw("Milk is on the list"));
    expect(read(id).nextWakeAt).toBe("2026-03-03T07:00:00.000Z");
    const days = 27 * 24 * 60;
    await at(days);
    await runs[1]!.finish(saw("Milk is on the list"));
    expect(read(id).nextWakeAt).toBe("2026-03-30T06:00:00.000Z");
  });

  test("one that never comes is refused", async () => {
    const { store, asked } = world();
    const input = { title: "Never", goal: "Never", next: { kind: "wake" as const }, seenOpen: [] };
    for (const every of [
      { cron: "0 0 31 2 *", timezone: "UTC" },
      { cron: "0 0 1 1 *", timezone: "Nowhere" },
    ])
      expect(store.create({ ...input, every }, asked("Watch it"))).toMatchObject({
        ok: false,
        reason: "invalid",
      });
  });

  test("after downtime there is one look, and then the interval again", async () => {
    const { create, runs, restart, read } = world();
    const id = await create(hourly);
    await runs[0]!.finish(saw("Nothing yet"));
    await restart(5 * 60 + 20);
    expect(runs).toHaveLength(2);
    await runs[1]!.finish(saw("Nothing yet"));
    expect(runs).toHaveLength(2);
    expect(read(id).nextWakeAt).toBe(iso(6 * 60));
  });

  test("looks that came due during a long one are made up for by one", async () => {
    const { create, at, runs, read } = world();
    const id = await create(hourly);
    await at(200);
    expect(runs).toHaveLength(1);
    await runs[0]!.finish(saw("Nothing yet"));
    expect(runs).toHaveLength(2);
    await runs[1]!.finish(saw("Nothing yet"));
    expect(runs).toHaveLength(2);
    expect(read(id).nextWakeAt).toBe(iso(240));
  });

  test("a time that was used does not come again when the clock is set back", async () => {
    const { create, at, runs, read } = world();
    const id = await create({ ...hourly, next: { kind: "wake", at: iso(60) } });
    await at(60);
    await at(50);
    const next = { kind: "waiting" as const, for: "owner" as const, text: "Any colour?" };
    runs[0]!.update({ expectedRevision: 1, next }, { sources: [] });
    expect(read(id).nextWakeAt).toBe(iso(120));
    await runs[0]!.finish(saw("Nothing yet"));
    await at(119);
    expect(runs).toHaveLength(1);
    await at(120);
    expect(runs).toHaveLength(2);
  });

  test("two objectives with their own intervals are not merged", async () => {
    const { create, store } = world();
    const into = await create({ every: { minutes: 60 }, next: { kind: "wake", at: iso(10) } });
    const from = await create({ every: { minutes: 90 }, next: { kind: "wake", at: iso(10) } });
    const merge = () =>
      store.merge(
        {
          from: { id: from, expectedRevision: store.read(from)!.revision },
          into: { id: into, expectedRevision: store.read(into)!.revision },
        },
        kate,
      );
    expect(merge()).toMatchObject({ ok: false, reason: "invalid" });
    store.update(into, { expectedRevision: 1, every: null }, owner);
    expect(merge()).toMatchObject({ ok: true, objective: { every: { minutes: 90 } } });
  });
});

describe("a look that fails", () => {
  test("is recorded as failed with its reason, and keeps the interval", async () => {
    const { create, at, runs, read } = world();
    const id = await create(hourly);
    await runs[0]!.finish(saw("Nothing yet"));
    await at(60);
    await runs[1]!.finish(failed("The page did not load"));
    expect(read(id)).toMatchObject({
      state: "active",
      failedChecks: 1,
      nextWakeAt: iso(120),
      lastCheck: { outcome: "failed", text: "The page did not load" },
    });
    await at(120);
    expect(runs[2]!.objective.failedChecks).toBe(1);
    await runs[2]!.finish(failed("The page blocked her"));
    expect(read(id).failedChecks).toBe(2);
    await at(180);
    await runs[3]!.finish(saw("Nothing yet"));
    expect(read(id).failedChecks).toBeUndefined();
  });

  test("shows in what other sessions read of it, until one works", async () => {
    const { create, at, runs, ledger } = world();
    const id = await create(hourly);
    const summary = () => ledger.contextPointers.getByRef(id, "objective", id)!.summary;
    await runs[0]!.finish(saw("Nothing yet"));
    for (const time of [60, 120, 180]) {
      await at(time);
      await runs.at(-1)!.finish(failed("The page did not load"));
    }
    expect(summary()).toStartWith(
      `The last check, ${iso(180)}, failed, 3 times in a row: The page did not load`,
    );
    await at(240);
    await runs.at(-1)!.finish(saw("Nothing yet"));
    expect(summary()).not.toContain("failed");
  });

  test("is tried again after a growing pause when there is no interval", async () => {
    const { create, at, runs, read } = world();
    const id = await create({});
    const pauses: number[] = [];
    let minutes = 0;
    for (let index = 0; index < 9; index++) {
      await runs[index]!.finish(failed("The page did not load"));
      const next = (Date.parse(read(id).nextWakeAt!) - START) / MINUTE;
      pauses.push(next - minutes);
      await at((minutes = next));
    }
    expect(pauses).toEqual([15, 30, 60, 120, 240, 480, 960, 1440, 1440]);
  });

  test("a repeated failure to build the tools alerts once without exposing the error", async () => {
    const alerts: (string | undefined)[] = [];
    const { create, at, read, runs, errors } = world({
      offers: () => {
        throw new Error("Private connector details");
      },
      deliver:
        ({ failureSummary }) =>
        () =>
          alerts.push(failureSummary),
    });
    const id = await create(hourly);
    expect(read(id).failedChecks).toBe(1);
    expect(alerts).toEqual([]);
    await at(60);
    // With no reliable observation the runtime supplies its standard outage and retry notice.
    expect(alerts).toEqual([undefined]);
    await at(120);
    expect(read(id)).toMatchObject({
      failedChecks: 3,
      failureReported: true,
      nextWakeAt: iso(180),
    });
    expect(alerts).toHaveLength(1);
    expect(runs).toHaveLength(0);
    expect(errors).toHaveLength(3);
  });

  test("an error of the runner is one, and its words stay out of the objective", async () => {
    const { create, runs, read, errors, ledger } = world();
    const id = await create({});
    await runs[0]!.fail(new Error("Private words of a chat"));
    expect(read(id).lastCheck).toMatchObject({ outcome: "failed", text: "The check broke off" });
    expect(errors.map(String)).toEqual(["Error: Private words of a chat"]);
    const [execution] = ledger.reminders.routineRunner({}).executions();
    expect(execution).toMatchObject({ state: "failed", title: "Objective" });
    expect(JSON.stringify(execution)).not.toContain("Private");
  });
});

describe("a result that cannot be written", () => {
  test("is kept and written later, and the look is not repeated", async () => {
    const { create, runs, read, reconcile, refuseWrites, errors, at } = world();
    const id = await create(hourly);
    const writeAgain = refuseWrites("objectives");
    await runs[0]!.finish(saw("Members only"));
    await reconcile();
    expect(errors).not.toHaveLength(0);
    expect(read(id).lastCheck).toBeUndefined();

    writeAgain();
    await reconcile();
    expect(read(id)).toMatchObject({
      lastCheck: { outcome: "completed", text: "Members only" },
      nextWakeAt: iso(60),
    });
    expect(read(id).failedChecks).toBeUndefined();
    expect(runs).toHaveLength(1);
    await at(60);
    expect(runs).toHaveLength(2);
  });

  test("has the time of the look, not that of the late save", async () => {
    const { create, runs, read, reconcile, refuseWrites, at } = world();
    const id = await create(hourly);
    await at(5);
    const writeAgain = refuseWrites("objectives");
    await runs[0]!.finish(saw("Members only"));
    await at(20);
    writeAgain();
    await reconcile();
    expect(read(id)).toMatchObject({ lastCheck: { at: iso(5) }, updatedAt: iso(20) });
  });

  test("is written while the daemon stops", async () => {
    const { create, runs, read, refuseWrites, restart } = world();
    const id = await create(hourly);
    const writeAgain = refuseWrites("objectives");
    await runs[0]!.finish(saw("Members only"));
    writeAgain();
    await restart(5);
    expect(read(id).lastCheck).toMatchObject({ outcome: "completed", text: "Members only" });
    expect(runs).toHaveLength(1);
  });

  test("is not said to be a stop of the daemon after a crash", async () => {
    const { create, runs, read, refuseWrites, crash } = world();
    const id = await create(hourly);
    const writeAgain = refuseWrites("objectives");
    await runs[0]!.finish(saw("Members only"));
    writeAgain();
    await crash(5);
    expect(read(id).lastCheck).toMatchObject({
      by: "overseer",
      outcome: "failed",
      text: "It was cut off before its result was saved",
    });
  });

  test("does not lose the wake when the look was cut off as well", async () => {
    const { create, runs, read, asked, ledger, reconcile, refuseWrites, update, at } = world();
    const id = await create({ next: { kind: "wake", at: iso(10) } });
    const later = asked("The page needs a login");
    const evidence = [{ text: "It needs a login", sources: [] }];
    await update(id, { evidence, next: { kind: "wake" } }, later);
    excludeTask(ledger, "today", later.turn.id);
    const writeAgain = refuseWrites("objectives");
    await settle();
    expect(runs[0]!.signal.aborted).toBe(true);
    await runs[0]!.finish(saw("Still needs a login"));
    writeAgain();
    await reconcile();
    expect(read(id).lastCheck).toMatchObject({ outcome: "failed" });
    await at(1);
    expect(runs).toHaveLength(2);
  });
});

/** The first look finds something that is kept out, beside something that is not. */
async function privateLook() {
  const daemon = world();
  const id = await daemon.create({
    ...hourly,
    ...fact("The shop opens at ten"),
    steps: [{ op: "add", id: "look", text: "Look at the page" }],
  });
  const drawnOn = { sources: "kept-out" as const };
  const written = daemon.runs[0]!.update(
    {
      expectedRevision: 1,
      evidence: [{ id: "code-QZ4711", text: "The code is QZ4711", sources: [] }],
      steps: [{ op: "update", id: "look", notes: "Used QZ4711", evidence: ["code-QZ4711"] }],
      latest: { text: "QZ4711 opens it", evidence: ["code-QZ4711"] },
    },
    drawnOn,
  );
  if (!written.ok) throw new Error(written.reason);
  await daemon.runs[0]!.finish({ ...saw("QZ4711 worked"), ...drawnOn });
  await daemon.at(60);
  return { ...daemon, id, run: daemon.runs[1]!, hidden: written.objective.evidence[1]!.id };
}

describe("a check that is kept out of memory", () => {
  test("hides only what rests on it, and a later one does not carry it on", async () => {
    const { id, run, read, hidden, ledger, at, runs } = await privateLook();
    expect(JSON.stringify(run.objective)).not.toContain("QZ4711");
    expect(run.objective).toMatchObject({
      title: "Watch the shoe page",
      evidence: [{ text: "The shop opens at ten" }, { id: hidden, text: PART_NOT_SHOWN }],
      steps: [{ text: "Look at the page", notes: { text: PART_NOT_SHOWN } }],
      latest: { text: PART_NOT_SHOWN },
      lastCheck: { outcome: "completed", text: PART_NOT_SHOWN },
    });

    const steps = [{ op: "update" as const, id: "look", notes: "Nothing on the page yet" }];
    const { revision: expectedRevision } = run.objective;
    run.update(
      { expectedRevision, steps, latest: { text: "Still members only" } },
      { sources: [] },
    );
    await run.finish(saw("Members only"));
    const mail = [{ kind: "mail" }];
    expect(read(id)).toMatchObject({
      evidence: [{ sources: mail }, { text: "The code is QZ4711", sources: "kept-out" }],
      steps: [{ evidence: [hidden], notes: { text: "Nothing on the page yet", sources: mail } }],
      latest: { text: "Still members only", sources: mail },
      lastCheck: { text: "Members only", sources: mail },
    });
    const pointer = ledger.contextPointers.getByRef(id, "objective", id)!;
    expect(pointer).toMatchObject({ summary: "Still members only", sources: mail });

    // Whatever it says of its sources, a text that cites the hidden part is kept out.
    await at(120);
    const latest = { text: "It opens", evidence: [hidden] };
    const { revision } = runs[2]!.objective;
    runs[2]!.update({ expectedRevision: revision, latest }, { sources: [] });
    expect(read(id).latest).toMatchObject({ text: "It opens", sources: "kept-out" });
  });

  test("can be opened by a run of the same objective, which is kept out from then on", async () => {
    const { id, run, read, create, runs } = await privateLook();
    expect(JSON.stringify(run.openKeptOut())).toContain("The code is QZ4711");
    await run.finish(saw("Tried it again"));
    expect(read(id).lastCheck).toMatchObject({ text: "Tried it again", sources: "kept-out" });

    await create({ title: "Follow the parcel" });
    expect(JSON.stringify(runs.at(-1)!.read(id))).not.toContain("QZ4711");
  });

  test("a run has the goal and limits of its own objective, and what it writes rests on them", async () => {
    const { store, asked, runs, read, create } = world();
    const created = store.create(
      {
        title: "Open QZ4711",
        goal: "QZ4711 is open",
        limits: [{ op: "add", id: "QZ4711", text: "Only QZ4711" }],
        next: { kind: "wake" },
        seenOpen: [],
      },
      { ...asked("Keep trying this"), sources: "kept-out" },
    );
    if (!created.ok) throw new Error(created.reason);
    expect(JSON.stringify(created)).not.toContain("QZ4711");
    const { id } = created.objective;
    await settle();
    expect(runs[0]!.objective).toMatchObject({
      goal: "QZ4711 is open",
      limits: [{ text: "Only QZ4711" }],
    });
    await runs[0]!.finish(saw("Closed"));
    expect(read(id).lastCheck).toMatchObject({ sources: "kept-out" });

    await create({ title: "Follow the parcel" });
    expect(JSON.stringify(runs.at(-1)!.read(id))).not.toContain("QZ4711");
  });
});

test("a check every hour does not add to what stands behind each text", async () => {
  const { create, runs, read, at, asked, ledger } = world();
  const id = await create(hourly);
  const said = Array.from({ length: MAX_TURNS_NAMED + 20 }, (_, n) => asked(`Message ${n}`).turn);
  const behind: number[] = [];
  for (const [n, turn] of said.entries()) {
    const run = runs.at(-1)!;
    // The host names the check itself, too.
    const own = { sessionId: id, id: run.runId };
    const drawnOn = { sources: [], read: n < 3 ? [own] : [own, turn] };
    const { revision: expectedRevision } = read(id);
    run.update({ expectedRevision, latest: { text: `Look ${n}` } }, drawnOn);
    await run.finish({ ...saw(`Look ${n}`), ...drawnOn });
    behind.push(read(id).latest!.from.length);
    await at((n + 1) * 60);
  }
  expect(behind.slice(0, 5)).toEqual([1, 1, 1, 2, 3]);
  expect(Math.max(...behind)).toBe(MAX_TURNS_NAMED);
  excludeTask(ledger, "today", said[5]!.id);
  expect(read(id)).toMatchObject({ latest: { text: "" }, lastCheck: { text: "" } });
});

test("a wake that could not be written at the start is written once that works", async () => {
  const { create, runs, restart, refuseWrites, reconcile, time, ledger, read } = world();
  const id = await create({ next: { kind: "wake", at: iso(30) } });
  // As another version of the daemon does, which has no executor for it.
  time.now = START + 30 * MINUTE;
  ledger.reminders.fireDue(time.now, START);
  ledger.reminders.routineRunner({}, { now: () => time.now }).drain();
  const writeAgain = refuseWrites("objectives");
  await restart(40);
  await reconcile();
  expect(runs).toHaveLength(0);
  writeAgain();
  await reconcile();
  expect(read(id)).toMatchObject({ failedChecks: 1, lastCheck: { outcome: "failed" } });
  expect(runs).toHaveLength(1);
  await runs[0]!.finish(saw("Nothing yet"));
  await reconcile();
  expect(runs).toHaveLength(1);
});

test("an objective without a wake from before gets it once that can be written", async () => {
  const { create, runs, restart, refuseWrites, reconcile, ledger, time, errors } = world();
  await create({ next: { kind: "wake", at: iso(30) } });
  // It was made while nothing ran objectives.
  ledger.database.run("UPDATE routines SET next_due_at = NULL");
  const writeAgain = refuseWrites("routines");
  await restart(10);
  writeAgain();
  // The clock looks at once, although nothing else tells it to.
  time.now = START + 30 * MINUTE;
  await reconcile();
  expect(runs).toHaveLength(1);

  // After that nothing is written while nothing happens.
  refuseWrites("routines");
  errors.length = 0;
  await reconcile();
  expect(errors).toEqual([]);
});

test("the daemon starts although a wake cannot be written", async () => {
  const { create, runs, restart, refuseWrites, errors, at } = world();
  await create({ next: { kind: "wake", at: iso(30) } });
  await create({ title: "Follow the parcel", next: { kind: "wake", at: iso(30) } });
  const writeAgain = refuseWrites("routines");
  await restart(10);
  expect(errors.map(String)).toHaveLength(2);
  writeAgain();
  // The wakes were there from before.
  await at(30);
  expect(runs).toHaveLength(2);
});

/** One objective learned something, and there is a run of another one. */
async function twoObjectives() {
  const daemon = world();
  const { create, asked, update, runs } = daemon;
  const other = await create({ next: { kind: "wake", at: iso(900) } });
  const later = asked("The page needs a login");
  await update(other, fact("It needs a login"), later);
  const id = await create({ ...hourly, title: "Follow the parcel" });
  const readOther = () =>
    expect(runs[0]!.read(other)).toMatchObject({ evidence: [{ text: "It needs a login" }] });
  const forget = async () => {
    excludeTask(daemon.ledger, "today", later.turn.id);
    await settle();
  };
  return { ...daemon, other, id, run: runs[0]!, turn: later.turn, readOther, forget };
}

describe("an interruption", () => {
  test.each(["restart", "crash"] as const)(
    "a %s during a look records it as failed and continues from the last recorded step",
    async (kind) => {
      const daemon = world();
      const { create, runs, read } = daemon;
      const id = await create({ steps: [{ op: "add", id: "look", text: "Look at the page" }] });
      const steps = [{ op: "update" as const, id: "look", status: "done" as const }];
      const change = runs[0]!.update({ expectedRevision: 1, steps }, { sources: [] });
      expect(change.ok).toBe(true);

      await daemon[kind](5);
      expect(read(id)).toMatchObject({ failedChecks: 1, lastCheck: { outcome: "failed" } });
      expect(runs).toHaveLength(2);
      expect(runs[1]!.objective.steps).toMatchObject([{ id: "look", status: "done" }]);

      // What the first one says now comes too late.
      if (kind === "restart") {
        expect(runs[0]!.signal.aborted).toBe(true);
        await runs[0]!.finish(saw("Too late"));
      }
      expect(read(id).lastCheck!.text).not.toBe("Too late");

      // If that breaks it off again, it is not tried at once forever. A proper stop records it
      // while it stops, and after a crash the next start does.
      await daemon[kind](6);
      expect(runs).toHaveLength(2);
      const recordedAt = kind === "restart" ? 5 : 6;
      expect(read(id)).toMatchObject({ failedChecks: 2, nextWakeAt: iso(recordedAt + 30) });
    },
  );

  test("a run of a daemon that may still be alive is left alone", async () => {
    const daemon = world();
    const id = await daemon.create({});
    const alive = currentOwner();
    daemon.ledger.database
      .query("UPDATE routine_executions SET owner = ?")
      .run(JSON.stringify(alive));
    await daemon.crash(5);
    await daemon.at(90);
    expect(daemon.runs).toHaveLength(1);
    expect(daemon.read(id).lastCheck).toBeUndefined();
  });

  test("the owner can pause or end it during a look, which is no failure", async () => {
    for (const stop of ["pause", "end"] as const) {
      const { create, runs, store, read, at } = world();
      const id = await create(hourly);
      const result = { text: "Not needed" };
      if (stop === "pause") store.pause(id, { expectedRevision: 1 }, owner);
      else store.end(id, { expectedRevision: 1, state: "stopped", result }, owner);
      await settle();
      expect(runs[0]!.signal.aborted).toBe(true);
      expect(() => runs[0]!.update({ expectedRevision: 2 }, { sources: [] })).toThrow();
      await runs[0]!.fail(new Error("Aborted"));
      expect(read(id).failedChecks).toBeUndefined();
      await at(600);
      expect(runs).toHaveLength(1);
    }
  });

  const DISCARDED = "The objective ended before this check did, so the check was discarded";
  test("a result that comes after the owner stopped it is not written into it", async () => {
    const { create, runs, store, read } = world();
    const id = await create(hourly);
    const result = { text: "Not needed" };
    store.end(id, { expectedRevision: 1, state: "stopped", result }, owner);
    await settle();
    await runs[0]!.finish(saw("Members only"));
    expect(read(id)).toMatchObject({
      state: "stopped",
      result,
      lastCheck: { by: "overseer", outcome: "completed", text: DISCARDED },
    });
    expect(JSON.stringify(read(id))).not.toContain("Members only");
  });

  test("a result that could not be saved is not written after the owner stopped it", async () => {
    const { create, runs, store, read, refuseWrites, reconcile } = world();
    const id = await create(hourly);
    const writeAgain = refuseWrites("objectives");
    await runs[0]!.finish(failed("The page did not load"));
    writeAgain();
    const result = { text: "Not needed" };
    store.end(id, { expectedRevision: 1, state: "stopped", result }, owner);
    await reconcile();
    expect(read(id)).toMatchObject({ state: "stopped", lastCheck: { text: DISCARDED } });
  });

  test.each(["restart", "crash"] as const)(
    "a run that ended the objective did not fail because of a %s before it was over",
    async (kind) => {
      const daemon = world();
      const { create, runs, read, at, ledger } = daemon;
      const id = await create(hourly);
      await runs[0]!.finish(saw("Members only"));
      const { lastCheck } = read(id);
      await at(60);
      const result = { text: "On sale to everyone" };
      const { revision: expectedRevision } = read(id);
      runs[1]!.end({ expectedRevision, state: "done", result }, { sources: [] });
      expect(ledger.objectives.read(id)).toMatchObject({ state: "done" });
      await daemon[kind](65);
      expect(read(id)).toMatchObject({ state: "done", result, lastCheck });
      expect(read(id).failedChecks).toBeUndefined();
      // The run itself did not come to its end.
      const executions = daemon.ledger.reminders.routineRunner({}).executions();
      expect(executions.map(({ state }) => state)).toEqual(["completed", "failed"]);
    },
  );

  test("a run that ends the objective can still say so", async () => {
    const { create, runs, read, at } = world();
    const id = await create(hourly);
    const result = { text: "On sale to everyone" };
    runs[0]!.end({ expectedRevision: 1, state: "done", result }, { sources: [] });
    await settle();
    expect(runs[0]!.signal.aborted).toBe(false);
    await runs[0]!.finish(saw("On sale to everyone"));
    expect(read(id)).toMatchObject({
      state: "done",
      lastCheck: { outcome: "completed", text: "On sale to everyone" },
    });
    await at(600);
    expect(runs).toHaveLength(1);
  });

  test("it starts again without what was removed meanwhile", async () => {
    const { create, runs, ledger, asked, update, read, at } = world();
    const id = await create({ next: { kind: "wake", at: iso(10) } });
    const later = asked("The page needs a login");
    const evidence = [{ id: "login", text: "It needs a login", sources: [] }];
    await update(id, { evidence, next: { kind: "wake" } }, later);
    expect(runs[0]!.objective.evidence).toHaveLength(1);

    excludeTask(ledger, "today", later.turn.id);
    await settle();
    expect(runs[0]!.signal.aborted).toBe(true);
    await runs[0]!.finish(saw("Still needs a login"));
    const [execution] = ledger.reminders.routineRunner({}).executions();
    expect(execution).toMatchObject({ runId: runs[0]!.runId, state: "failed" });
    await at(1);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.objective.evidence).toEqual([]);
    expect(JSON.stringify(read(id))).not.toContain("login");
  });

  test.each([
    ["goes on after it showed its owner a file", [], false],
    ["is cut off after it showed its owner a camera", "kept-out", true],
  ] as const)("a run %s", async (_, sources, isCutOff) => {
    const { create, runs, ledger, read } = world();
    const id = await create({ next: { kind: "wake" } });
    const [run] = runs;
    recordSources(ledger.database, id, run!.runId, sources);
    append(ledger, id, {
      type: "TaskDisplay",
      payload: { text: "", assets: [] },
      taskId: run!.runId,
      ingestionPolicy: "exclude",
    });
    await settle();
    expect(run!.signal.aborted).toBe(isCutOff);
    await run!.finish(saw("The page is still empty"));
    expect(read(id).lastCheck).toMatchObject({ outcome: isCutOff ? "failed" : "completed" });
  });

  test.each<[string, (run: Run) => unknown]>([
    ["reads", (run) => run.read()],
    ["gets with a refusal", (run) => run.update({ expectedRevision: 1 }, { sources: [] })],
  ])("what a run starts with or %s stands behind all that it writes", async (_, look) => {
    const { create, runs, ledger, asked, update, read, at } = world();
    const id = await create({ steps: [{ op: "add", id: "look", text: "Look at the page" }] });
    const drawnOn = { sources: [] };
    // One fact was there at the start, and the run sees the other one later.
    const [first, second] = [asked("The page needs a login"), asked("The login is by post")];
    await runs[0]!.finish(saw("Nothing yet"));
    await update(id, { ...fact("It needs a login"), next: { kind: "wake" } }, first);
    await at(1);
    const run = runs[1]!;
    const steps = [{ op: "update" as const, id: "look", notes: "Needs a login" }];
    const latest = { text: "It needs a login" };
    const { revision: expectedRevision } = read(id);
    const written = run.update({ expectedRevision, steps, latest }, drawnOn);
    if (!written.ok) throw new Error(written.reason);
    expect(written.objective.latest).toMatchObject({
      from: expect.arrayContaining([first.turn]),
      sources: [{ kind: "mail" }],
    });
    expect(written.objective.latest!.from).not.toContainEqual(second.turn);
    await update(id, fact("The login comes by post"), second);
    look(run);
    await run.finish(saw("The login comes by post"));
    expect(read(id).lastCheck!.from).toContainEqual(second.turn);
    excludeTask(ledger, "today", second.turn.id);
    expect(read(id)).toMatchObject({
      latest: { text: "It needs a login" },
      lastCheck: { text: "", isRemoved: true },
    });
    excludeTask(ledger, "today", first.turn.id);
    expect(JSON.stringify(read(id))).not.toContain("login");
  });

  test("what a run read in another objective stands behind what it writes", async () => {
    const { other, id, run, turn, read, readOther, forget } = await twoObjectives();
    readOther();
    const latest = { text: "It needs a login" };
    const written = run.update({ expectedRevision: 1, latest }, { sources: [] });
    if (!written.ok) throw new Error(written.reason);
    expect(written.objective.latest).toMatchObject({
      from: expect.arrayContaining([everythingBehind(other)]),
      sources: [{ kind: "mail" }],
    });
    expect(written.objective.latest!.from).not.toContainEqual(turn);
    await forget();
    expect(JSON.stringify(read(id))).not.toContain("login");
  });

  test("a run that read what is forgotten in another objective starts again", async () => {
    const { id, run, read, readOther, forget, at, runs } = await twoObjectives();
    readOther();
    await at(1);
    await forget();
    expect(run.signal.aborted).toBe(true);
    await run.finish(saw("It needs a login"));
    expect(JSON.stringify(read(id))).not.toContain("login");
    await at(2);
    expect(runs).toHaveLength(2);
  });

  test("an unsaved result does not bring back what was forgotten in another objective", async () => {
    // Read as a whole, or in one of its checks that no turn stands for.
    for (const isWhole of [true, false]) {
      const daemon = await twoObjectives();
      const { other, id, run, read, readOther, forget, reconcile, refuseWrites } = daemon;
      if (isWhole) readOther();
      const from = isWhole ? [] : [{ sessionId: other, id: "check-1" }];
      const writeAgain = refuseWrites("objectives");
      await run.finish({ ...saw("It needs a login"), read: from });
      writeAgain();
      await forget();
      await reconcile();
      expect(read(id).lastCheck).toMatchObject({
        outcome: "completed",
        text: "",
        isRemoved: true,
      });
      expect(JSON.stringify(read(id))).not.toContain("login");
    }
  });

  test("an unsaved result stays when something is removed that its run never saw", async () => {
    const { create, runs, ledger, asked, update, read, refuseWrites, reconcile } = world();
    const id = await create({ ...hourly, ...fact("The page was empty at nine") });
    // It worked something out in its own leg, which the run reads.
    const own = { ...kate, turn: { sessionId: id, id: "check-1" } };
    await update(id, fact("The shop opens at ten"), own);
    runs[0]!.read();
    const later = asked("The page needs a login");
    await update(id, fact("It needs a login"), later);
    const writeAgain = refuseWrites("objectives");
    await runs[0]!.finish(saw("The page is still empty"));
    writeAgain();

    excludeTask(ledger, "today", later.turn.id);
    await settle();
    await reconcile();
    expect(read(id)).toMatchObject({
      evidence: [{ text: "The page was empty at nine" }, { text: "The shop opens at ten" }],
      lastCheck: { outcome: "completed", text: "The page is still empty" },
    });
  });

  test("a run reads nothing of an unconfirmed plan of another objective", async () => {
    const { create, runs, ledger, store, read } = world();
    const other = await create({ next: { kind: "wake", at: iso(900) } });
    await create({ title: "Follow the parcel" });
    excludeTask(ledger, "today", read(other).origin!.id);
    expect(store.read(other)).toMatchObject({ title: "Watch the shoe page" });
    expect(runs[0]!.read(other)).toMatchObject({ title: "Objective", isUnconfirmed: true });
  });

  test("a deleted one leaves no run and no wake behind", async () => {
    const { create, runs, ledger, at } = world();
    await create(hourly);
    const complete = beginDeletion(ledger, "today");
    await settle();
    expect(runs[0]!.signal.aborted).toBe(true);
    await at(60);
    expect(runs).toHaveLength(1);
    complete();
    await runs[0]!.finish(saw("Nothing yet"));
    for (const table of ["routines", "routine_runs", "routine_executions", "objectives"])
      expect(ledger.database.query(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  });
});

describe("how it goes on", () => {
  test("a run says so, or it waits for the owner", async () => {
    const { create, runs, read, at } = world();
    const id = await create({});
    const next = {
      kind: "waiting" as const,
      for: "person" as const,
      text: "The shop",
      at: iso(60),
    };
    runs[0]!.update({ expectedRevision: 1, next }, { sources: [] });
    await runs[0]!.finish(saw("Asked the shop"));
    expect(read(id)).toMatchObject({ state: "waiting", nextWakeAt: iso(60) });

    await at(60);
    await runs[1]!.finish(saw("No answer yet"));
    expect(read(id)).toMatchObject({ state: "waiting", waitingFor: { text: "The shop" } });
    expect(read(id).nextWakeAt).toBeUndefined();

    const other = await create({ title: "Follow the parcel" });
    await runs[2]!.finish(saw("Nothing"));
    expect(read(other)).toMatchObject({
      state: "waiting",
      waitingFor: { kind: "owner", text: "The last check ended without saying what happens next" },
    });
  });

  test("the look on its date is the last one, and a failed one does not count", async () => {
    const waiting = { kind: "waiting" as const, for: "event" as const, text: "The sale starts" };
    for (const how of [{ next: waiting }, { ...hourly, next: { kind: "wake", at: iso(270) } }]) {
      const { create, runs, at, read } = world();
      const id = await create({ until: iso(300), ...how } as Partial<ObjectiveCreate>);
      if ("every" in how) {
        await at(270);
        await runs.shift()!.finish(saw("Nothing yet"));
      }
      await at(299);
      expect(runs).toHaveLength(0);
      await at(300);
      expect(runs).toHaveLength(1);
      await runs[0]!.finish(failed("The page did not load"));
      expect(read(id).nextWakeAt).toBe(iso("every" in how ? 330 : 315));

      await at(330);
      await runs[1]!.finish(saw("Members only"));
      expect(read(id)).toMatchObject({
        state: "waiting",
        waitingFor: {
          kind: "owner",
          text: "Its date has passed, and the last check did not end it",
        },
      });
      await at(5000);
      expect(runs).toHaveLength(2);
    }
  });

  const question = { kind: "waiting" as const, for: "owner" as const, text: "Which size?" };
  const shop = { kind: "waiting" as const, for: "person" as const, text: "The shop answers" };
  const over = "Its date has passed, and the last check did not end it";
  test.each<[string, Partial<ObjectiveCreate>, ObjectiveUpdate["next"], string]>([
    ["asks something, with an interval", hourly, question, question.text],
    ["asks something", {}, question, question.text],
    ["chooses a later time", {}, { kind: "wake", at: iso(500) }, over],
    ["waits for someone, with an interval", hourly, shop, over],
    ["waits for someone", {}, shop, over],
    ["waits for someone until a later time", {}, { ...shop, at: iso(500) }, over],
  ])("the look on its date is the last one, also if it %s", async (_, how, next, text) => {
    const { create, runs, at, read } = world();
    const wake = { kind: "wake" as const, at: iso(300) };
    const id = await create({ ...how, until: iso(300), next: wake });
    await at(300);
    const { revision: expectedRevision } = read(id);
    expect(runs[0]!.update({ expectedRevision, next }, { sources: [] })).toMatchObject({
      ok: true,
    });
    await runs[0]!.finish(saw("Members only"));
    expect(read(id)).toMatchObject({
      state: "waiting",
      waitingFor: { kind: "owner", text },
      lastCheck: { text: "Members only" },
    });
    expect(read(id).nextWakeAt).toBeUndefined();
    await at(5000);
    expect(runs).toHaveLength(1);
  });

  test("the look on its date is the last one, also if what it waits for is kept out", async () => {
    const { create, runs, at, read } = world();
    const id = await create({ until: iso(300), next: { kind: "wake", at: iso(300) } });
    await at(300);
    const drawnOn = { sources: "kept-out" as const };
    const next = { ...shop, at: iso(500) };
    runs[0]!.update({ expectedRevision: 1, next }, drawnOn);
    await runs[0]!.finish({ ...saw("Members only"), ...drawnOn });
    expect(read(id)).toMatchObject({ waitingFor: { kind: "owner", text: over } });
    expect(read(id).nextWakeAt).toBeUndefined();
  });

  test("what the owner decides during the last look stands", async () => {
    const { create, runs, at, read, update } = world();
    const id = await create({ until: iso(300), next: { kind: "wake", at: iso(300) } });
    await at(300);
    await update(id, { next: { kind: "wake", at: iso(500) } });
    await runs[0]!.finish(saw("Members only"));
    expect(read(id)).toMatchObject({ state: "active", nextWakeAt: iso(500) });
    await at(500);
    expect(runs).toHaveLength(2);
    await runs[1]!.finish(saw("Members only"));
    expect(read(id)).toMatchObject({ waitingFor: { text: over } });
  });

  test.each([undefined, iso(500)])(
    "what the owner waits for stands, also if the run chose the same time (%s)",
    async (time) => {
      const { create, runs, at, read, update } = world();
      const id = await create({ until: iso(300), next: { kind: "wake", at: iso(300) } });
      await at(300);
      const { revision: expectedRevision } = read(id);
      runs[0]!.update({ expectedRevision, next: { ...shop, at: time } }, { sources: [] });
      await update(id, { next: { ...shop, text: "Anna answers", at: time } });
      await runs[0]!.finish(saw("Asked the shop"));
      expect(read(id)).toMatchObject({ waitingFor: { kind: "person", text: "Anna answers" } });
      expect(read(id).nextWakeAt).toBe(time);
    },
  );

  test("one that is paused during its last look still says what it waited for", async () => {
    const { create, runs, at, read, store } = world();
    const id = await create({ until: iso(300), next: { kind: "wake", at: iso(300) } });
    await at(300);
    runs[0]!.update({ expectedRevision: 1, next: shop }, { sources: [] });
    store.pause(id, { expectedRevision: 2 }, owner);
    await settle();
    await runs[0]!.finish(saw("Asked the shop"));
    expect(read(id)).toMatchObject({ isPaused: true, waitingFor: { text: shop.text } });
  });

  test("a paused question goes on at the time that the owner chose", async () => {
    const { create, store, update, read } = world();
    const id = await create({ ...hourly, next: question });
    store.pause(id, { expectedRevision: 1 }, owner);
    await update(id, { next: { kind: "wake", at: iso(30) } });
    expect(read(id)).toMatchObject({ waitingFor: { text: "Which size?" }, nextWakeAt: iso(30) });
  });

  test("a paused one gets its interval back when the owner lets it go on", async () => {
    const { create, runs, store, update, at, read } = world();
    const id = await create({ ...hourly, next: { kind: "wake", at: iso(60) } });
    store.pause(id, { expectedRevision: 1 }, owner);
    await at(200);
    expect(runs).toHaveLength(0);
    await update(id, { next: { kind: "wake" } });
    await runs[0]!.finish(saw("Nothing yet"));
    expect(read(id).nextWakeAt).toBe(iso(240));
  });

  test("a paused question keeps its interval, and is still asked", async () => {
    const { create, store, update, read } = world();
    const next = { kind: "waiting" as const, for: "owner" as const, text: "Which size?" };
    const id = await create({ every: { minutes: 60 }, next });
    store.pause(id, { expectedRevision: 1 }, owner);
    await update(id, { next: { kind: "wake" } });
    expect(read(id)).toMatchObject({ waitingFor: { text: "Which size?" }, nextWakeAt: iso(60) });
  });

  test("a run cannot lift a limit, and nothing it read before may go in after that was removed", async () => {
    const { create, runs, asked, ledger, read } = world();
    const id = await create({ limits: [{ op: "add", id: "price", text: "Under €50" }] });
    const limits = [{ op: "remove" as const, id: "price" }];
    expect(runs[0]!.update({ expectedRevision: 1, limits }, { sources: [] })).toMatchObject({
      reason: "needs_owner",
    });
    const { turn } = asked("My size is 39");
    excludeTask(ledger, "today", turn.id);
    const evidence = [{ text: "Size 39", sources: [] }];
    const drawnOn = { sources: [], read: [turn] };
    expect(runs[0]!.update({ expectedRevision: 1, evidence }, drawnOn)).toMatchObject({
      reason: "source_unavailable",
    });
    await runs[0]!.finish({ ...saw("They come in size 39"), ...drawnOn });
    expect(read(id).lastCheck).toMatchObject({ outcome: "completed", text: "", isRemoved: true });
  });
});

/** The tools of a host, and which of them it was asked for. */
function binding(names: string[]) {
  const calls: string[] = [];
  return {
    calls,
    binding: {
      tools: names.map((name) => ({ name, description: name, inputSchema: z.object({}) })),
      invoke: async (name: string) => {
        calls.push(name);
        return { kind: "ok" };
      },
    },
  };
}

test.each(["that started it", "in its own leg"])(
  "a Cancel of the request %s ends the request, not the objective",
  async (which) => {
    const { create, runs, ledger, read, at } = world();
    const id = await create({ ...hourly, ...fact("The page was empty at nine") });
    const { origin } = read(id);
    const request =
      which === "that started it"
        ? origin!
        : { sessionId: id, id: exchange(ledger, id, "Fix the page", "I will.") };
    const commit = (type: "TaskSteer" | "TaskCancel", payload: object) =>
      ledger.commitCommand({
        protocolVersion: 1,
        sessionId: request.sessionId,
        provider: "openai",
        connectionEpoch: ledger.database
          .query<{ epoch: number }, [string]>(
            "SELECT connection_epoch AS epoch FROM sessions WHERE session_id = ?",
          )
          .get(request.sessionId)!.epoch,
        eventId: `event-${type}`,
        commandId: type,
        taskId: request.id,
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: iso(0),
        type,
        payload,
      });
    commit("TaskSteer", { instruction: "Fix the page" });
    ledger.claimTaskDispatch("TaskSteer");
    ledger.transitionTaskDispatch("TaskSteer", "dispatching", "active");
    // Its coding instruction was saved, and still waits to be sent.
    ledger.database.run(
      `INSERT INTO coding_worker_jobs (job_id, session_id, thread_generation, namespace, project_id,
         instance_id, model, thread_id, state, send_id, send_text, created_at, send_task)
       VALUES ('job', ?, 1, 'test', 'shop', 'here', 'model', 'thread', 'open', 'send', 'Fix it', 1,
         'TaskSteer')`,
      [request.sessionId],
    );
    const before = read(id);

    commit("TaskCancel", {});
    await settle();
    expect(
      ledger.database.query("SELECT send_text AS waiting FROM coding_worker_jobs").get(),
    ).toEqual({ waiting: null });
    expect(read(id)).toEqual(before);
    expect(runs[0]!.signal.aborted).toBe(false);

    await runs[0]!.finish(saw("The page is still empty"));
    await at(60);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.objective).toMatchObject({
      state: "active",
      origin,
      evidence: [{ text: "The page was empty at nine" }],
      lastCheck: { outcome: "completed", text: "The page is still empty" },
    });
    expect(runs[1]!.origin).toMatchObject({ text: "Watch the shoe page for me" });
  },
);

describe("what a run may do", () => {
  const effects: Record<string, ObjectiveToolEffect> = {
    read_page: "read",
    message_owner: "write-to-owner",
    send_mail: "other",
  };
  test("it reads and writes to the owner, and has no other tool, known or not", async () => {
    const { binding: tools, calls } = binding([...Object.keys(effects), "buy_shoes"]);
    const offers = () => [{ binding: tools, effectOf: (name: string) => effects[name] }];
    const { create, runs } = world({ offers });
    await create({});
    const { tools: chosen, finish } = runs[0]!;
    expect(chosen.tools.map(({ name }) => name)).toEqual(["read_page", "message_owner"]);
    for (const name of ["read_page", "message_owner", "send_mail", "buy_shoes"])
      expect(await chosen.invoke(name, {}, { toolCallId: name })).toMatchObject({
        kind: ["read_page", "message_owner"].includes(name) ? "ok" : "denied",
      });
    expect(calls).toEqual(["read_page", "message_owner"]);

    await finish(saw("Nothing yet"));
    expect(chosen.invoke("message_owner", {}, { toolCallId: "late" })).rejects.toThrow();
    expect(calls).toHaveLength(2);
  });

  test("a tool cannot take the name of another", () => {
    const offer = { binding: binding(["read_page"]).binding, effectOf: () => "read" as const };
    expect(() => chooseObjectiveTools([offer, offer])).toThrow("read_page");
  });
});

test("objectives do not appear among the routines that a session can list", async () => {
  const { create, ledger } = world();
  await create({ next: { kind: "wake", at: iso(30) } });
  expect(ledger.reminders.foregroundRoutines()).toEqual({ entries: [], hasMore: false });
  expect(ledger.reminders.scheduled()).toEqual([]);
});

test("the service wakes objectives only when it has a runner", async () => {
  for (const hasRunner of [true, false]) {
    const ledger = new Ledger(":memory:");
    startSession(ledger, "today");
    const looks: Array<(result: ObjectiveRunResult) => void> = [];
    const objectiveRunner: ObjectiveRunner = {
      offers: () => [],
      run: () => new Promise((resolve) => looks.push(resolve)),
    };
    const service = createControlService({ ledger, ...(hasRunner && { objectiveRunner }) });
    cleanups.push(async () => {
      await service.close();
      ledger.close();
    });
    const turn = { sessionId: "today", id: exchange(ledger, "today", "Look now", "I will.") };
    const next = { kind: "wake" as const };
    const created = ledger.objectives.create(
      { title: "Look", goal: "Looked", next, seenOpen: [] },
      { ...kate, turn },
    );
    if (!created.ok) throw new Error(created.reason);

    const armed = () => ledger.database.query("SELECT count(*) AS n FROM routines").get();
    if (!hasRunner) {
      await settle();
      expect(looks).toHaveLength(0);
      expect(armed()).toEqual({ n: 0 });
      continue;
    }
    await until(() => looks.length === 1, "the first look");
    expect(armed()).toEqual({ n: 1 });
    // One that is asked for meanwhile follows as soon as the first is over.
    ledger.objectives.update(created.objective.id, { expectedRevision: 1, next }, owner);
    await settle();
    looks[0]!(saw("Nothing yet"));
    await until(() => looks.length === 2, "the second look");
    looks[1]!(saw("Nothing yet"));
    await until(() => ledger.objectives.read(created.objective.id)!.lastCheck, "its record");
  }
});

test.each(["pause", "end", "timeout", "restart"])(
  "a submitted order is checked and reported after %s",
  async (stop) => {
    const messages: string[] = [];
    const w = world({
      offers: (goal) => [
        {
          binding: {
            tools: [{ name: "contact", description: "Send", inputSchema: z.object({}) }],
            invoke: async () => ({}),
          },
          grant: { id: goal.id, allows: () => true },
          effectOf: () => "grant",
        },
      ],
      deliver:
        ({ message }) =>
        () => {
          if (message) messages.push(message);
        },
    });
    const id = await w.create({ next: { kind: "wake", at: iso(1) } });
    const grant = w.store.allowPurchase(
      id,
      {
        expectedRevision: w.read(id).revision,
        terms: {
          what: "Tickets",
          quantity: 2,
          currency: "EUR",
          sellers: ["Stage"],
          maxTotal: 90,
          expires: iso(120),
        },
      },
      w.asked("Buy both for up to 90 all in."),
    );
    if (!grant.ok) throw new Error(grant.reason);
    await w.at(1);
    const run = w.runs[0]!;
    const paid = w.store.purchases.claim(
      run.objective,
      {
        shop: "Stage",
        items: [{ name: "Tickets", quantity: 2 }],
        total: 88,
        currency: "EUR",
      },
      run.signal,
    );
    if (paid.kind !== "claimed") throw new Error(paid.reason);
    const expectedRevision = w.read(id).revision;
    if (stop === "pause") expect(w.store.pause(id, { expectedRevision }, owner).ok).toBe(true);
    if (stop === "end")
      expect(
        w.store.end(id, { expectedRevision, state: "stopped", result: { text: "Enough" } }, owner)
          .ok,
      ).toBe(true);
    if (stop === "restart") await w.restart(2);
    else await run.finish(failed("Cut off"));
    expect(w.errors).toEqual([]);
    expect(messages).toEqual([expect.stringContaining("bank prompt")]);
    await w.at(stop === "restart" ? 2.01 : 1.01);
    const follow = w.runs[1]!;
    expect(follow).toBeDefined();
    if (stop === "pause" || stop === "end") {
      expect(follow.orderOnly).toBe(true);
      expect(run.tools.tools.map((t) => t.name)).toContain("contact");
      expect(follow.tools.tools.map((t) => t.name)).not.toContain("contact");
      w.store.recordReceipt(id, { receiptId: "bank", text: "Still checking", observed: true });
      await settle();
      expect(follow.signal.aborted).toBe(false);
      expect(follow.newFacts!(follow.objective.revision)?.evidence.at(-1)?.text).toBe(
        "Still checking",
      );
      expect(w.store.nextReceipt(id)).toBeNull();
    }
    expect(w.store.purchases.permission(follow.objective)).toBeUndefined();
    await follow.finish(saw("No receipt yet"));
    expect(messages).toHaveLength(1);
    await w.at(stop === "restart" ? 2.3 : 1.3);
    expect(w.runs).toHaveLength(3);
    expect(w.store.purchases.settle(id, paid.attempt, "bought")).toBe(true);
    if (stop === "restart") await w.restart(2.5);
    else await w.runs[2]!.finish(saw("Paid"));
    expect(w.errors).toEqual([]);
    expect(messages).toEqual([expect.any(String), expect.stringContaining("Purchase confirmed")]);
    await w.restart(3);
    expect(messages).toHaveLength(2);
    if (stop === "pause" || stop === "end") expect(w.runs).toHaveLength(3);
  },
);

async function waitingAtBank(repeating = false) {
  const messages: string[] = [];
  const w = world({
    postsInChat: () => true,
    deliver:
      ({ message }) =>
      () => {
        if (message) messages.push(message);
      },
  });
  const id = await w.create({
    title: "Hidden event",
    next: { kind: "wake", at: iso(1) },
    ...(repeating && { every: { minutes: 10 } }),
  });
  // The earlier reply was made in this fixture, with no external sources.
  recordSources(w.ledger.database, "today", w.read(id).origin!.id, []);
  startSession(w.ledger, "other");
  const turn = {
    sessionId: "other",
    id: exchange(w.ledger, "other", "Buy a pair for 90.", "Will do."),
  };
  const permission = w.store.allowPurchase(
    id,
    {
      expectedRevision: w.read(id).revision,
      terms: {
        what: "Tickets",
        quantity: 2,
        currency: "EUR",
        sellers: ["Stage"],
        maxTotal: 90,
        expires: iso(3000),
      },
    },
    { ...kate, turn },
  );
  if (!permission.ok) throw new Error(permission.reason);
  await w.at(1);
  const run = w.runs[0]!;
  const payment = w.store.purchases.claim(
    run.objective,
    {
      shop: "Stage",
      items: [{ name: "Tickets", quantity: 2 }],
      total: 88,
      currency: "EUR",
    },
    run.signal,
  );
  if (payment.kind !== "claimed") throw new Error(payment.reason);
  const ask = () =>
    run.finish({
      ...saw("Bank confirmation"),
      decision: {
        revision: w.read(id).revision,
        progress: { next: { kind: "waiting", for: "owner", text: "Confirm in the bank app." } },
        message: "Confirm in the bank app.",
        paymentQuestion: true,
      },
    });
  return { w, id, messages, run, payment, ask };
}

function inChat(w: ReturnType<typeof world>) {
  const thread = new ThreadObjectives(
    { database: w.ledger.database, objectives: w.store, contextPointers: w.ledger.contextPointers },
    { sessionId: "today", lane: "work" },
  );
  thread.list({ isOpen: true });
  return thread;
}

test.each([true, false])(
  "losing a line of context preserves Ana’s wait and hides outgoing words (labelled %s)",
  async (labelled) => {
    const w = world();
    const other = w.asked("How windy is it at the coast?");
    const id = await w.create({ next: { kind: "wake", at: iso(1) } });
    const approval = w.asked("Message Ana for dinner.");
    if (labelled) {
      recordSources(w.ledger.database, "today", other.turn.id, [{ kind: "mail" }]);
      recordSources(w.ledger.database, "today", w.read(id).origin!.id, []);
    }
    const granted = inChat(w).change("allowGrant", { turn: approval.turn, sources: [] }, id, {
      expectedRevision: w.read(id).revision,
      grant: {
        what: "Dinner",
        actions: ["message"],
        contacts: [{ name: "Ana", destination: { kind: "whatsapp", chatId: "ana" } }],
      },
    });
    expect(granted.ok).toBe(true);
    expect(w.read(id).limits[0]?.from).toContainEqual(everythingBehind(id));
    await w.at(1);
    const run = w.runs[0]!;
    if (labelled) {
      expect(run.agreementSources).toContainEqual({ kind: "mail" });
      expect(run.agreementDialogue).toContainEqual(
        expect.objectContaining({ role: "assistant", sources: ["mail"] }),
      );
    }
    w.ledger.database
      .query(
        "INSERT INTO objective_messages VALUES ('a1','p1','r1',?,1,'ana','Ana','Windy on the coast. Thursday?',NULL,NULL,'sent')",
      )
      .run(id);
    await run.finish({
      ...saw("Asked Ana"),
      decision: {
        revision: w.read(id).revision,
        progress: {
          evidence: [{ id: "sent", text: "Invitation about wind", sources: [] }],
          steps: [
            { op: "add", text: "Asked Ana about Thursday", status: "done", evidence: ["sent"] },
          ],
          latest: { text: "Message sent", evidence: ["sent"] },
          next: { kind: "waiting", for: "person", text: "Ana to confirm", at: iso(30) },
        },
      },
    });
    expect(w.errors).toEqual([]);
    const own = seenByOthers(w.read(id), { withPlan: true });
    expect(own.steps[0]?.text).toBe("Asked Ana about Thursday");
    expect(own.evidence[0]?.text).toBe("Invitation about wind");
    if (!labelled) expect(seenByOthers(w.read(id)).steps[0]?.text).toBe(PART_NOT_SHOWN);
    excludeTask(w.ledger, "today", other.turn.id);
    expect(w.read(id)).toMatchObject({
      state: "waiting",
      nextWakeAt: iso(30),
      waitingFor: { kind: "person", text: PART_NOT_SHOWN },
      steps: [{ text: PART_NOT_SHOWN, status: "done" }],
      evidence: [],
    });
    expect(w.store.grants.current(id)).toBeDefined();
    expect(w.ledger.database.query("SELECT body,state FROM objective_messages").get()).toEqual({
      body: "",
      state: "sent",
    });
    await w.restart(30);
    expect(w.runs).toHaveLength(2);
    expect(JSON.stringify(w.runs[1]?.agreementDialogue)).not.toContain("windy");
    await w.runs[1]!.finish(saw("Awaiting a reply"));
    excludeTask(w.ledger, "today", approval.turn.id);
    expect(w.read(id).isUnconfirmed).toBe(true);
    expect(w.store.grants.current(id)).toBeUndefined();
  },
);

test("forgetting context interrupts its reader even before the first run saves anything", async () => {
  const w = world();
  const earlier = w.asked("Wind on the coast?");
  const id = await w.create({ next: { kind: "wake", at: iso(1) }, every: { minutes: 10 } });
  const turn = w.asked("Yes, message Ana.").turn;
  expect(
    inChat(w).change("allowGrant", { turn, sources: [] }, id, {
      expectedRevision: w.read(id).revision,
      grant: {
        what: "Dinner",
        actions: ["message"],
        contacts: [{ name: "Ana", destination: { kind: "whatsapp", chatId: "ana" } }],
      },
    }).ok,
  ).toBe(true);
  await w.at(1);
  const run = w.runs[0]!;
  excludeTask(w.ledger, "today", earlier.turn.id);
  await settle();
  expect(run.signal.aborted).toBe(true);
  await run.finish(saw("Wind on the coast"));
  expect(JSON.stringify(w.read(id))).not.toContain("Wind on the coast");
  expect(w.store.grants.current(id)).toBeDefined();
});

test("forgetting context after buying hides the step, preserves the agreement and cannot pay twice", async () => {
  const w = world();
  const unrelated = w.asked("How windy is it at the coast?");
  const id = await w.create({ next: { kind: "wake", at: iso(1) }, every: { minutes: 10 } });
  const earlier = exchange(w.ledger, "today", "Wait for a discount.", "Public or members only?");
  recordSources(w.ledger.database, "today", earlier, []);
  const agreed = w.asked("Public, please. Buy a pair for up to 90.");
  expect(
    inChat(w).change("allowPurchase", { turn: agreed.turn, sources: [] }, id, {
      expectedRevision: w.read(id).revision,
      terms: {
        what: "Shoes",
        quantity: 1,
        maxTotal: 90,
        currency: "EUR",
        sellers: ["Vale"],
        expires: iso(60),
        condition: "Public, please.",
      },
    }).ok,
  ).toBe(true);
  w.asked("Anything interesting in the news?");
  await w.at(1);
  const run = w.runs[0]!;
  expect(run.agreementDialogue?.slice(-3)).toMatchObject([
    { role: "user", text: "Wait for a discount." },
    { role: "assistant", text: "Public or members only?" },
    { role: "user", text: "Public, please. Buy a pair for up to 90." },
  ]);
  expect(JSON.stringify(run.agreementDialogue)).toContain("windy");
  expect(JSON.stringify(run.agreementDialogue)).not.toContain("news");
  const order = {
    shop: "Vale",
    items: [{ name: "Shoes", quantity: 1 }],
    total: 82,
    currency: "EUR",
  };
  const paid = w.store.purchases.claim(run.objective, order, run.signal);
  if (paid.kind !== "claimed") throw new Error(paid.reason);
  expect(w.store.purchases.settle(id, paid.attempt, "bought")).toBe(true);
  await run.finish({
    ...saw("Ordered"),
    decision: {
      revision: w.read(id).revision,
      progress: { steps: [{ op: "add", text: "Check shipping to the coast", status: "done" }] },
    },
  });
  expect(w.read(id).steps[0]?.text).toContain("coast");
  excludeTask(w.ledger, "today", unrelated.turn.id);
  expect(w.read(id).steps[0]).toMatchObject({
    text: PART_NOT_SHOWN,
    status: "done",
    isRemoved: true,
  });
  expect(w.read(id).isUnconfirmed).toBeFalsy();
  expect(w.read(id).limits[0]?.purchase?.condition).toBe("Public, please.");
  await w.restart(11);
  const again = w.runs[1]!;
  expect(JSON.stringify(again.agreementDialogue)).not.toContain("windy");
  expect(w.store.purchases.claim(again.objective, order, again.signal).kind).toBe("denied");
  expect(w.store.purchases.orders(id)).toHaveLength(1);
  await again.finish(saw("Paid already"));
});

test("deleting the original session still alerts the owner without repeating the erased title", async () => {
  const { w, id, run, messages } = await waitingAtBank();
  beginDeletion(w.ledger, "other", "today")();
  await settle();
  expect(w.read(id).isUnconfirmed).toBe(true);
  await run.finish(failed("Cut off"));
  expect(w.errors).toEqual([]);
  expect(messages).toEqual([expect.stringContaining("EUR 88")]);
  expect(messages[0]).not.toContain("Hidden event");
  expect(messages[0]).toContain("Checks have stopped");
  expect(messages[0]).toContain("chat or on a call");
  await w.restart(2);
  expect(messages).toHaveLength(1);
});

test.each([true, false])(
  "a confirmed decline resumes a still-authorized purchase, chosen next time %s",
  async (chosen) => {
    const { w, id, payment, ask, messages } = await waitingAtBank();
    await ask();
    await w.at(1.1);
    const check = w.runs[1]!;
    expect(check.orderOnly).toBe(true);
    expect(w.store.purchases.settle(id, payment.attempt, "failed")).toBe(true);
    await check.finish({
      ...saw("Declined"),
      decision: {
        revision: w.read(id).revision,
        ...(chosen && { progress: { next: { kind: "wake", at: iso(5) } } }),
      },
    });
    expect(w.errors).toEqual([]);
    expect(messages).toEqual(["Confirm in the bank app.", expect.stringContaining("No order")]);
    if (chosen) expect(w.read(id).nextWakeAt).toBe(iso(5));
    await w.at(5);
    expect(w.runs[2]?.orderOnly).toBeUndefined();
    expect(w.store.purchases.permission(w.runs[2]!.objective)).toBeDefined();
  },
);

test("Kate chooses when to check again. Unchanged uncertainty backs off and prompts only once", async () => {
  const { w, id, ask, messages } = await waitingAtBank();
  await ask();
  await w.at(1.1);
  const check = w.runs[1]!;
  await check.finish({
    ...saw("Try in an hour"),
    decision: {
      revision: w.read(id).revision,
      progress: { next: { kind: "wake", at: iso(61) } },
    },
  });
  await w.at(60);
  expect(w.runs).toHaveLength(2);
  for (const time of [61, 121, 241, 481]) {
    await w.at(time);
    const latest = w.runs.at(-1)!;
    expect(latest.dueAt).toBe(iso(time));
    await latest.finish(saw("No news"));
  }
  expect(w.runs).toHaveLength(6);
  expect(messages).toEqual(["Confirm in the bank app."]);
  expect(w.errors).toEqual([]);
});

const purchaseQuestion = (text: string) => ({
  kind: "waiting" as const,
  for: "owner" as const,
  text,
});

test.each(["bought", "not bought", "declined"] as const)(
  "a lost response, repeated checks, a login, an owner reply and a payment %s",
  async (outcome) => {
    const { w, id, run, payment, messages } = await waitingAtBank();
    const read = () => w.read(id);
    const reply = async (words: string, spoken = false) => {
      let author: ObjectiveAuthor;
      if (spoken) {
        const eventId = "voice:call-1:item-1";
        append(w.ledger, "today", {
          type: "UserTurnFinal",
          eventId,
          payload: { turnId: "answer", text: words },
        } as Parameters<typeof append>[2]);
        author = { ...kate, turn: { sessionId: "today", id: eventId } };
      } else author = w.asked(words);
      const result = await w.update(id, { next: { kind: "wake" } }, author);
      expect(result.ok).toBe(true);
      expect(read().waitingFor).toBeUndefined();
      await w.at((w.time.now - START) / MINUTE + 0.01);
      return w.runs.at(-1)!;
    };
    const write = async (
      check: Run,
      message: string,
      next?: ReturnType<typeof purchaseQuestion> | { kind: "wake"; at: string },
    ) => {
      const proposal = {
        ...saw(message),
        decision: {
          revision: read().revision,
          message,
          progress: { next },
          ...(!next && { end: { state: "done" as const, result: { text: message } } }),
        },
      };
      expect(check.postPurchase!(proposal)).toBeUndefined();
      expect(messages.at(-1)).toBe(message);
      const count = messages.length;
      await check.finish(proposal);
      expect(messages).toHaveLength(count);
    };
    await run.finish(failed("Lost response after payment"));
    expect(messages).toEqual([expect.stringContaining("bank prompt")]);
    await w.at(1.1);
    expect(w.runs[1]?.orderOnly).toBe(true);
    await w.runs[1]!.finish(saw("Still unclear"));
    expect(messages).toHaveLength(1);
    await w.at(1.5);
    const loggedOut = w.runs[2]!;
    expect(loggedOut.orderOnly).toBe(true);
    const login = "Please sign in again so I can check the order.";
    await write(loggedOut, login, purchaseQuestion(login));
    expect(messages).toEqual([expect.any(String), login]);
    expect(read().waitingFor).toMatchObject({
      kind: "owner",
      text: login,
      eventId: expect.any(String),
    });
    expect(w.store.purchases.permission(read())).toBeUndefined();
    const resumed = await reply("Signed in. Check it now.");
    expect(resumed.runId).not.toBe(loggedOut.runId);
    expect(w.store.purchases.permission(read())).toBeUndefined();
    if (outcome === "declined") {
      const bank = "Can you check your bank app?";
      await write(resumed, bank, purchaseQuestion(bank));
      expect(messages).toEqual([expect.any(String), login, bank]);
      await w.at(2);
      const check = w.runs.at(-1)!;
      expect(check.orderOnly).toBe(true);
      expect(w.store.purchases.settle(id, payment.attempt, "failed")).toBe(true);
      const choice = "The bank declined it. Try the other card or leave it?";
      await write(check, choice, purchaseQuestion(choice));
      expect(messages).toEqual([expect.any(String), login, bank, choice]);
      expect(read().waitingFor).toMatchObject({
        kind: "owner",
        text: choice,
        eventId: expect.any(String),
      });
      expect(read().nextWakeAt).toBeUndefined();
      await w.at(60);
      expect(w.runs.at(-1)?.runId).toBe(check.runId);
      const back = await reply("Try the other card.", true);
      expect(back.runId).not.toBe(check.runId);
      expect(w.store.purchases.permission(back.objective)).toBeDefined();
    } else if (outcome === "bought") {
      expect(w.store.purchases.settle(id, payment.attempt, "bought")).toBe(true);
      await write(resumed, "Order confirmed.");
      expect(messages).toEqual([expect.any(String), login, "Order confirmed."]);
      expect(read().state).toBe("done");
      expect(w.store.purchases.permission(read())).toBeUndefined();
      await w.at(60);
      expect(w.runs.at(-1)?.runId).toBe(resumed.runId);
    } else {
      expect(w.store.purchases.settle(id, payment.attempt, "failed")).toBe(true);
      await write(resumed, "No order or charge. I'll try at ten.", { kind: "wake", at: iso(60) });
      expect(messages).toEqual([expect.any(String), login, "No order or charge. I'll try at ten."]);
      expect(read().nextWakeAt).toBe(iso(60));
      await w.at(60);
      expect(w.runs.at(-1)?.runId).not.toBe(resumed.runId);
      expect(w.store.purchases.permission(read())).toBeDefined();
    }
    expect(w.errors).toEqual([]);
  },
);

test("a paused order can still ask for a login after the automatic notice", async () => {
  const { w, id, run, messages } = await waitingAtBank();
  expect(w.store.pause(id, { expectedRevision: w.read(id).revision }, owner).ok).toBe(true);
  await run.finish(failed("Lost response"));
  const login = "Please sign in again to check the order.";
  await w.at(1.1);
  const check = w.runs[1]!;
  const result = {
    ...saw("Logged out"),
    decision: { revision: w.read(id).revision, message: login },
  };
  expect(check.postPurchase!(result)).toBeUndefined();
  await check.finish(result);
  expect(messages).toEqual([expect.stringContaining("bank prompt"), login]);
  expect(w.read(id).isPaused).toBe(true);
  expect(w.errors).toEqual([]);
});

test("removing the origin after a pending notice corrects it once when checks stop", async () => {
  const { w, id, run, messages } = await waitingAtBank();
  await run.finish(failed("Lost response"));
  expect(messages).toEqual([expect.stringContaining("verification is still in progress")]);
  beginDeletion(w.ledger, "other", "today")();
  await settle();
  expect(w.read(id).isUnconfirmed).toBe(true);
  expect(messages).toEqual([expect.any(String), expect.stringContaining("Checks have stopped")]);
  await w.restart(2);
  expect(messages).toHaveLength(2);
});

for (const repeating of [false, true]) {
  const cadence = repeating ? "every ten minutes" : "once";
  test.each([5, 16])(
    `a decline keeps the promised look at minute %i when checking ${cadence}`,
    async (minute) => {
      const { w, id, payment, ask, messages } = await waitingAtBank(repeating);
      await ask();
      await w.at(1.1);
      const check = w.runs[1]!;
      expect(check.orderOnly).toBe(true);
      expect(w.store.purchases.settle(id, payment.attempt, "failed")).toBe(true);
      const message = "Declined. I'll look again unless you say no.";
      const proposal = {
        ...saw("Declined"),
        decision: {
          revision: w.read(id).revision,
          message,
          progress: { next: { ...purchaseQuestion(message), at: iso(minute) } },
        },
      };
      expect(check.postPurchase!(proposal)).toBeUndefined();
      await check.finish(proposal);
      expect(messages).toEqual(["Confirm in the bank app.", message]);
      expect(w.read(id)).toMatchObject({
        waitingFor: { text: message, eventId: expect.any(String) },
        nextWakeAt: iso(repeating ? Math.min(minute, 11) : minute),
      });
      if (repeating && minute > 11) {
        await w.at(11);
        expect(w.runs[2]?.dueAt).toBe(iso(11));
        await w.runs[2]!.finish(saw("Still waiting"));
      }
      await w.at(minute);
      const look = w.runs.at(-1)!;
      expect(look.dueAt).toBe(iso(minute));
      expect(look.orderOnly).toBeUndefined();
      await look.finish(saw("No change"));
      if (repeating) expect(w.read(id).nextWakeAt).toBe(iso(minute < 11 ? 11 : 21));
      expect(w.errors).toEqual([]);
    },
  );

  test.each(["continue", "done", "cut off"] as const)(
    `a receipt answers the bank question when checking ${cadence}, %s`,
    async (outcome) => {
      const { w, id, payment, ask, messages } = await waitingAtBank(repeating);
      await ask();
      expect(w.read(id).waitingFor?.paymentAttempt).toBe(payment.attempt);
      await w.at(1.1);
      const check = w.runs[1]!;
      expect(check.orderOnly).toBe(true);
      expect(w.store.purchases.settle(id, payment.attempt, "bought")).toBe(true);
      const message = "Order confirmed.";
      const receipt = { id: "receipt", text: "Order 123", sources: [] };
      const done = outcome === "done";
      const proposal = {
        ...saw(message),
        decision: {
          revision: w.read(id).revision,
          message,
          ...(done && {
            progress: { evidence: [receipt] },
            end: { state: "done" as const, result: { text: message, evidence: [receipt.id] } },
          }),
        },
      };
      if (outcome === "cut off") await check.finish(failed("Lost connection"));
      else {
        expect(check.postPurchase!(proposal)).toBeUndefined();
        await check.finish(proposal);
      }
      expect(w.read(id).waitingFor).toBeUndefined();
      expect(w.read(id).state).toBe(done ? "done" : "active");
      if (done) {
        expect(w.read(id).result?.evidence).toEqual([receipt.id]);
        expect(w.read(id).evidence[0]?.text).toBe(receipt.text);
      } else if (repeating) expect(w.read(id).nextWakeAt).toBe(iso(11));
      expect(w.store.purchases.permission(w.read(id))).toBeUndefined();
      expect(messages).toEqual([
        "Confirm in the bank app.",
        outcome === "cut off" ? expect.stringContaining("Purchase confirmed") : message,
      ]);
      expect(w.errors).toEqual([]);
    },
  );
}

test("the receipt leaves a question about parking for the owner", async () => {
  const { w, id, payment, run, messages } = await waitingAtBank();
  const question = "Shall I also reserve parking?";
  await run.finish({
    ...saw("Awaiting a receipt"),
    decision: {
      revision: w.read(id).revision,
      message: question,
      progress: { next: purchaseQuestion(question) },
    },
  });
  await w.at(1.1);
  const check = w.runs[1]!;
  expect(w.store.purchases.settle(id, payment.attempt, "bought")).toBe(true);
  await check.finish({
    ...saw("Confirmed"),
    decision: { revision: w.read(id).revision, message: "Receipt arrived." },
  });
  expect(w.read(id).waitingFor?.text).toBe(question);
  expect(messages).toEqual([question, "Receipt arrived."]);
  expect(w.errors).toEqual([]);
});

test.each([true, false])(
  "a refused edit cannot undo a saved receipt, operator still present %s",
  async (present) => {
    const { w, id, payment, ask, messages } = await waitingAtBank(true);
    await ask();
    await w.at(1.1);
    const check = w.runs[1]!;
    expect(w.store.purchases.settle(id, payment.attempt, "bought")).toBe(true);
    const restore = w.refuseWrites("objectives");
    const proposal = {
      ...saw("Receipt"),
      decision: { revision: w.read(id).revision, message: "Bought." },
    };
    if (present) expect(check.postPurchase!(proposal)).toBeUndefined();
    await check.finish(present ? proposal : failed("Cut off"));
    restore();
    expect(w.errors.map(String).join(" ")).toContain("Disk full");
    expect(w.read(id).waitingFor?.paymentAttempt).toBe(payment.attempt);
    if (present) await w.reconcile();
    else await w.restart(2);
    expect(w.read(id).waitingFor).toBeUndefined();
    expect(w.read(id).nextWakeAt).toBe(iso(11));
    expect(messages).toEqual([
      "Confirm in the bank app.",
      present ? "Bought." : expect.stringContaining("Purchase confirmed"),
    ]);
  },
);

test("an ordinary interval look can also settle a bank question", async () => {
  const { w, id, payment, ask, messages } = await waitingAtBank(true);
  await ask();
  await w.at(1.1);
  await w.runs[1]!.finish({
    ...saw("Still pending"),
    decision: { revision: w.read(id).revision, progress: { next: { kind: "wake", at: iso(12) } } },
  });
  await w.at(11);
  const check = w.runs[2]!;
  expect(check.orderOnly).toBeUndefined();
  expect(w.store.purchases.settle(id, payment.attempt, "bought")).toBe(true);
  const proposal = {
    ...saw("Receipt"),
    decision: { revision: w.read(id).revision, message: "Bought." },
  };
  expect(check.postPurchase!(proposal)).toBeUndefined();
  await check.finish(proposal);
  expect(messages).toEqual(["Confirm in the bank app.", "Bought."]);
  expect(w.read(id).waitingFor).toBeUndefined();
  expect(w.read(id).nextWakeAt).toBe(iso(21));
  expect(w.errors).toEqual([]);
});

test("a receipt during a pause retires only the payment question, even after app resume", async () => {
  const { w, id, payment, ask, messages } = await waitingAtBank();
  await ask();
  expect(w.store.pause(id, { expectedRevision: w.read(id).revision }, owner).ok).toBe(true);
  await w.at(1.1);
  const check = w.runs[1]!;
  expect(w.store.purchases.settle(id, payment.attempt, "bought")).toBe(true);
  await check.finish(saw("Paid."));
  expect(w.read(id).isPaused).toBe(true);
  expect(w.read(id).waitingFor?.paymentAttempt).toBeUndefined();
  expect(w.read(id).nextWakeAt).toBeUndefined();
  expect((await w.update(id, { next: { kind: "wake" } }, owner)).ok).toBe(true);
  expect(w.read(id).waitingFor).toBeUndefined();
  expect(w.store.purchases.permission(w.read(id))).toBeUndefined();
  expect(messages).toHaveLength(2);
  expect(w.errors).toEqual([]);
});

test("a declined payment during a pause leaves the question for the owner on resume", async () => {
  const { w, id, payment, ask } = await waitingAtBank();
  await ask();
  const question = w.read(id).waitingFor!;
  expect(w.store.pause(id, { expectedRevision: w.read(id).revision }, owner).ok).toBe(true);
  await w.at(1.1);
  expect(w.store.purchases.settle(id, payment.attempt, "failed")).toBe(true);
  await w.runs[1]!.finish(saw("Declined."));
  expect(w.read(id)).toMatchObject({
    isPaused: true,
    waitingFor: { text: question.text, eventId: question.eventId },
  });
  expect((await w.update(id, { next: { kind: "wake" } }, owner)).ok).toBe(true);
  await w.restart(2);
  expect(w.read(id)).toMatchObject({
    state: "waiting",
    waitingFor: { text: question.text, eventId: question.eventId },
  });
  expect(w.store.purchases.permission(w.read(id))).toBeUndefined();
  expect(w.errors).toEqual([]);
});

test("a promised look after a decline survives an earlier interval with no new question", async () => {
  const { w, id, payment, ask, messages } = await waitingAtBank(true);
  await ask();
  await w.at(1.1);
  const check = w.runs[1]!;
  expect(w.store.purchases.settle(id, payment.attempt, "failed")).toBe(true);
  const message = "Declined. I'll check again at the time we agreed.";
  const proposal = {
    ...saw("Declined"),
    decision: {
      revision: w.read(id).revision,
      message,
      progress: { next: { kind: "wake" as const, at: iso(16) } },
    },
  };
  expect(check.postPurchase!(proposal)).toBeUndefined();
  await check.finish(proposal);
  expect(messages).toEqual(["Confirm in the bank app.", message]);
  expect(w.read(id).waitingFor).toBeUndefined();
  for (const minute of [11, 16, 21]) {
    expect(w.read(id).nextWakeAt).toBe(iso(minute));
    await w.at(minute);
    const look = w.runs.at(-1)!;
    expect(look.dueAt).toBe(iso(minute));
    await look.finish(saw("Nothing new"));
  }
  expect(w.errors).toEqual([]);
});

describe("receipts from an errand", () => {
  const waiting = {
    kind: "waiting" as const,
    for: "person" as const,
    text: "Waiting for the restaurant",
  };
  test("two receipts, in order, even after a restart, one check per delivery", async () => {
    const w = world();
    const id = await w.create({ next: waiting });
    const first = { receiptId: "phone-one", text: "The bistro is full." };
    expect(w.store.recordReceipt(id, first)).toBe(true);
    expect(w.store.recordReceipt(id, first)).toBe(false);
    expect(
      w.store.recordReceipt(id, { receiptId: "phone-two", text: "A table just opened." }),
    ).toBe(true);
    await w.restart(2);
    expect(w.runs).toHaveLength(1);
    expect(w.runs[0]?.receipt?.evidenceId).toBe(w.read(id).evidence[0]?.id);
    const finish = (run: Run) =>
      run.finish({
        ...saw("Heard"),
        decision: { revision: run.objective.revision, progress: { next: waiting } },
      });
    await finish(w.runs[0]!);
    await w.at(3);
    expect(w.runs).toHaveLength(2);
    expect(w.runs[1]?.receipt?.evidenceId).toBe(w.read(id).evidence[1]?.id);
    await finish(w.runs[1]!);
    await w.restart(4);
    expect(w.store.recordReceipt(id, first)).toBe(false);
    expect(w.runs).toHaveLength(2);
    expect(w.errors).toEqual([]);
  });

  test.each(["before", "during"])(
    "a reply from %s the final check never also reaches the ordinary inbox",
    async (when) => {
      const passed: string[] = [];
      const delivered: string[] = [];
      const w = world({
        passReply: (_, receipt) => void passed.push(receipt.receiptId),
        deliver:
          ({ message }) =>
          () => {
            if (message) delivered.push(message);
          },
      });
      const id = await w.create(when === "before" ? { next: waiting } : {});
      w.store.recordReceipt(id, {
        receiptId: "table",
        text: "Table confirmed",
        reply: { chatId: "lime", messageId: "yes" },
      });
      if (when === "before") await w.restart(2);
      const run = w.runs[0]!;
      const first = when === "before" ? run.objective : run.newFacts!(run.objective.revision)!;
      expect(first.evidence.at(-1)?.text).toBe("Table confirmed");
      w.store.recordReceipt(id, {
        receiptId: "ana",
        text: "Friday is perfect.",
        reply: { chatId: "ana", messageId: "yes" },
      });
      const goal = run.newFacts!(first.revision)!;
      expect(goal.evidence.at(-1)?.text).toBe("Friday is perfect.");
      await run.finish({
        ...saw("Booked"),
        decision: {
          revision: goal.revision,
          end: { state: "done", result: { text: "Booked" } },
          message: "Booked",
        },
      });
      await w.restart(3);
      expect(delivered).toEqual(["Booked"]);
      expect(passed).toEqual([]);
      expect(w.store.nextReceipt(id)).toBeNull();
    },
  );

  test("ending while passing unrelated replies sends each one back to the inbox once", async () => {
    const passed: string[] = [];
    const w = world({ passReply: (_, receipt) => void passed.push(receipt.receiptId) });
    const id = await w.create({ next: waiting });
    for (const receiptId of ["coffee", "coat"])
      w.store.recordReceipt(id, {
        receiptId,
        text: receiptId,
        reply: { chatId: "ana", messageId: receiptId },
      });
    await w.restart(2);
    const run = w.runs[0]!;
    await run.finish({
      ...saw("Done"),
      decision: {
        revision: run.objective.revision,
        passReply: true,
        end: { state: "done", result: { text: "Finished" } },
      },
    });
    expect(passed).toEqual(["coffee", "coat"]);
    await w.restart(3);
    expect(w.store.nextReceipt(id)).toBeNull();
    expect(passed).toEqual(["coffee", "coat"]);
  });

  test("an unrelated reply returns to ordinary handling exactly once across restart", async () => {
    const passed: string[] = [];
    const w = world({ passReply: (_, receipt) => void passed.push(receipt.receiptId) });
    const id = await w.create({ next: waiting });
    const reply = {
      receiptId: "coffee",
      text: "Coffee tomorrow?",
      reply: { chatId: "ana", messageId: "two" },
    };
    w.store.recordReceipt(id, reply);
    await w.restart(2);
    const run = w.runs[0]!;
    expect(run.receipt?.chatId).toBe("ana");
    await run.finish({
      ...saw("Another topic"),
      decision: { revision: run.objective.revision, passReply: true, progress: { next: waiting } },
    });
    await w.restart(3);
    expect(w.store.recordReceipt(id, reply)).toBe(false);
    expect(passed).toEqual(["coffee"]);
    expect(w.runs).toHaveLength(1);
    expect(w.errors).toEqual([]);
  });

  test("a late booking reaches the owner once without restarting a paused goal", async () => {
    const messages: string[] = [];
    const w = world({
      deliver:
        ({ message }) =>
        () =>
          void messages.push(message!),
    });
    const id = await w.create({ next: waiting });
    w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
    const receipt = {
      receiptId: "late",
      text: "Lime House confirmed your table for two at 20:00.",
    };
    w.store.recordReceipt(id, receipt);
    await settle();
    await w.restart(1);
    expect(w.read(id).evidence.at(-1)?.text).toBe(receipt.text);
    expect(messages).toEqual([receipt.text]);
    expect(w.runs).toHaveLength(0);
    expect(w.errors).toEqual([]);
  });
});

test("the running goal sees fresh facts and its own receipts without losing the owner's instruction", async () => {
  const w = world();
  const id = await w.create({});
  const run = w.runs[0]!;
  const { revision } = run.objective;
  w.store.recordReceipt(id, { receiptId: "observed", text: "A table is free.", observed: true });
  expect(w.store.nextReceipt(id)).toBeNull();
  const checked = run.newFacts!(revision)!;
  expect(checked.evidence.at(-1)?.text).toBe("A table is free.");
  expect(w.store.ownerRevision(id)).toBe(revision);
  expect(run.newFacts!(checked.revision)).toBeUndefined();
  await run.finish({
    ...saw("Heard"),
    decision: {
      revision: checked.revision,
      progress: { next: { kind: "waiting", for: "person", text: "Waiting for Ana" } },
    },
  });
  await w.restart(2);
  expect(w.runs).toHaveLength(1);
  expect(w.store.ownerRevision(id)).toBe(revision);
  await w.update(id, { latest: { text: "Friday only" } }, w.asked("Friday only, please."));
  expect(w.store.ownerRevision(id)).toBe(w.read(id).revision);
  expect(w.errors).toEqual([]);
});

test("the first reply arrives during a check and still has its own wake after restart", async () => {
  const w = world();
  const id = await w.create({});
  const run = w.runs[0]!;
  w.store.recordReceipt(id, { receiptId: "ana", text: "Friday instead!" });
  const current = run.newFacts!(run.objective.revision)!;
  expect(current.evidence.at(-1)?.text).toBe("Friday instead!");
  await run.finish({
    ...saw("Asked Ana"),
    decision: {
      revision: current.revision,
      progress: { next: { kind: "waiting", for: "person", text: "Waiting for Ana" } },
    },
  });
  await w.restart(2);
  expect(w.runs[1]?.receipt?.receiptId).toBe("ana");
  await w.runs[1]!.finish(saw("Heard"));
  await w.restart(3);
  expect(w.store.nextReceipt(id)).toBeNull();
  expect(w.runs).toHaveLength(2);
  expect(w.errors).toEqual([]);
});

test("a reply goes back to ordinary handling if its goal loses the owner's words", async () => {
  const passed: string[] = [];
  const w = world({
    deliver: () => () => {
      throw new Error("No goal report");
    },
    passReply: (_, receipt) => void passed.push(receipt.receiptId),
  });
  const id = await w.create({ next: { kind: "waiting", for: "person", text: "Waiting for Ana" } });
  w.store.recordReceipt(id, {
    receiptId: "coffee",
    text: "Coffee?",
    reply: { chatId: "ana", messageId: "coffee" },
  });
  const origin = w.read(id).origin!;
  excludeTask(w.ledger, origin.sessionId, origin.id);
  await settle();
  await w.restart(2);
  expect(w.read(id).isUnconfirmed).toBe(true);
  expect(passed).toEqual(["coffee"]);
  expect(w.errors).toEqual([]);
});

test("a stop report interrupted by restart reaches the owner exactly once", async () => {
  const messages: string[] = [];
  const started = Promise.withResolvers<void>();
  let first = true;
  const w = world({
    deliver:
      ({ message }) =>
      () =>
        void messages.push(message!),
    explainStop: async (_goal, _origin, _receipt, _language, signal) => {
      if (!first) return "Your message went out.";
      first = false;
      started.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return "Interrupted";
    },
  });
  const id = await w.create({ next: { kind: "waiting", for: "person", text: "Ana" } });
  w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
  w.store.recordReceipt(id, { receiptId: "sent", text: "Sent", explain: true });
  await started.promise;
  await w.restart(1);
  await w.restart(2);
  expect(messages).toEqual(["Your message went out."]);
  expect(w.errors).toEqual([]);
});

test("a grant ending without a reply wakes the goal to report", async () => {
  const messages: string[] = [];
  const w = world({
    deliver:
      ({ message }) =>
      () =>
        void messages.push(message!),
  });
  const id = await w.create({ next: { kind: "waiting", for: "person", text: "Ana" } });
  const result = w.store.allowGrant(
    id,
    {
      expectedRevision: w.read(id).revision,
      grant: {
        what: "Write to Ana",
        contacts: [{ name: "Ana", destination: { kind: "whatsapp", chatId: "ana" } }],
        actions: ["message"],
        expires: iso(5),
      },
    },
    w.asked("Write to Ana. Stop in five minutes."),
  );
  expect(result.ok).toBe(true);
  expect(w.read(id).nextWakeAt).toBe(iso(5));
  await w.restart(4);
  expect(w.runs).toHaveLength(0);
  await w.at(5);
  expect(w.store.grants.current(id)).toBeUndefined();
  expect(w.runs).toHaveLength(1);
  await w.runs[0]!.finish({
    ...saw("No answer"),
    decision: {
      revision: w.read(id).revision,
      message: "No reply from Ana.",
      progress: { next: { kind: "waiting", for: "owner", text: "No reply from Ana." } },
    },
  });
  await w.restart(6);
  expect(messages).toEqual(["No reply from Ana."]);
  expect(w.runs).toHaveLength(1);
});

async function submittedTable(
  paid = false,
  explainStop?: ObjectiveRunner["explainStop"],
  language?: Language,
) {
  const messages: string[] = [];
  const w = world({
    explainStop,
    language,
    deliver: ({ message, eventId }) => {
      append(w.ledger, "notices", {
        type: "AssistantTurnFinal",
        eventId,
        payload: { turnId: eventId, text: message! },
      });
      return () => void messages.push(message!);
    },
  });
  startSession(w.ledger, "notices");
  const id = await w.create({
    title: "Dinner",
    goal: "Two seats",
    next: { kind: "wake", at: iso(1) },
  });
  const offer = "Table for two at Plum on Friday at 19:00";
  const grant = w.store.allowGrant(
    id,
    {
      expectedRevision: w.read(id).revision,
      purchase: paid
        ? {
            what: "Table deposit",
            quantity: 1,
            maxTotal: 20,
            currency: "EUR",
            sellers: ["Plum"],
            expires: iso(120),
          }
        : undefined,
      grant: { what: offer, actions: ["book"], contacts: [{ role: "a nearby restaurant" }] },
    },
    w.asked(offer),
  );
  if (!grant.ok) throw Error(grant.reason);
  await w.at(1);
  const run = w.runs[0]!;
  const attempt = "plum";
  expect(
    w.store.bookings.claim(
      run.objective,
      {
        attempt,
        order: paid
          ? {
              shop: "Plum",
              items: [{ name: "Table deposit", quantity: 1 }],
              total: 20,
              currency: "EUR",
            }
          : undefined,
        offer,
        booking: true,
        contact: 0,
        destination: { kind: "site", origin: "https://plum.example" },
      },
      run.signal,
    ),
  ).toMatchObject({ kind: "claimed" });
  await w.store.bookings.submitPage(attempt, async () => ({}));
  return { w, id, run, messages, attempt, offer };
}

describe.each([
  {
    language: "en",
    open: "Tickets (2 items, EUR 88 total) may have gone through. Check for a bank prompt now. Order verification is still in progress.",
    bought: "Purchase confirmed: Tickets (2 items, EUR 88 total).",
    failed: "No order or charge was made for Tickets (2 items, EUR 88 total).",
    deleted:
      "The EUR 88 payment at Mon, 2 Mar 2026, 09:01 (UTC) may have gone through. Checks have stopped",
    booking: "A booking was agreed. Check the confirmation before making other plans.",
    prompt: "Check for a bank prompt now. I haven't verified the EUR 20 payment or guarantee yet.",
    paid: "Your booking and the EUR 20 payment are confirmed.",
    page: "The booking on https://plum.example may have gone through. Table for two at Plum on Friday at 19:00 Check the existing page or a confirmation before trying again.",
    unverified: "The EUR 20 payment is confirmed. The reservation is still unverified.",
    booked: "booked: Plum has LIME.",
    cancelled: "cancelled: Plum has LIME.",
    sent: "I stopped. This message to Ana had already gone out: “Thursday?” That alone confirms no booking. I won’t send anything else for this goal.",
    checking:
      "I stopped while sending this to Ana: “Thursday?” I couldn’t verify whether it went out. I won’t send it again.",
    undelivered: "WhatsApp could not deliver the message to Ana.",
    requested:
      "I stopped. My reservation request to Ana went out. I haven't verified the outcome. Check their reply before making other plans.",
    perhapsRequested:
      "I stopped. My reservation request to Ana may have gone out. Check the conversation before trying again.",
    late: "A reservation request previously thought absent reached Ana. Check this request and any replacement with the venue.",
    notWithdrawn:
      "The withdrawal did not reach Ana. Check the original reservation request and any replacement with the venue.",
    unpaid:
      "No EUR 20 charge was made. The reservation was confirmed, but it may depend on the deposit.",
  },
  {
    language: "es-ES",
    open: "Puede que saliera adelante: Tickets (cantidad: 2, total: EUR 88). Mira ahora si tu banco te pide confirmación. Sigo comprobando el pedido.",
    bought: "Compra confirmada: Tickets (cantidad: 2, total: EUR 88).",
    failed: "No se hizo ningún pedido ni cargo: Tickets (cantidad: 2, total: EUR 88).",
    deleted:
      "Puede que saliera adelante: pago de EUR 88 del lunes, 2 de marzo de 2026, 9:01 (UTC). He dejado de comprobarlo",
    booking: "Se acordó una reserva. Mira la confirmación antes de hacer otros planes.",
    prompt:
      "Mira ahora si tu banco te pide confirmación. Aún no he podido comprobar el pago o la garantía de EUR 20.",
    paid: "Tu reserva y el pago de EUR 20 están confirmados.",
    page: "Puede que la reserva en https://plum.example saliera adelante. Table for two at Plum on Friday at 19:00 Mira la página abierta o busca una confirmación antes de volver a intentarlo.",
    unverified: "El pago de EUR 20 está confirmado. La reserva sigue sin comprobar.",
    booked: "Reserva confirmada: Plum has LIME.",
    cancelled: "Reserva cancelada: Plum has LIME.",
    sent: "Lo he parado. Este mensaje a Ana ya había salido: «Thursday?». Eso por sí solo no confirma ninguna reserva. No enviaré nada más para este objetivo.",
    checking:
      "Lo he parado mientras enviaba este mensaje a Ana: «Thursday?». No he podido comprobar si salió. No lo volveré a enviar.",
    undelivered: "WhatsApp no pudo entregar el mensaje a Ana.",
    requested:
      "Lo he parado. La petición de reserva a Ana ya salió. No he podido comprobar en qué quedó. Mira su respuesta antes de hacer otros planes.",
    perhapsRequested:
      "Lo he parado. Puede que la petición de reserva a Ana se haya enviado. Mira la conversación antes de volver a intentarlo.",
    late: "Una petición de reserva que parecía no haber salido llegó a Ana. Comprueba con el local esa petición y cualquier otra que la sustituyera.",
    notWithdrawn:
      "El mensaje para retirar la petición no llegó a Ana. Comprueba con el local la petición original y cualquier otra que la sustituyera.",
    unpaid:
      "No se hizo ningún cargo de EUR 20. La reserva se confirmó, pero puede que dependa de la señal.",
  },
] as const)("an owner who reads $language", ({ language, ...told }) => {
  test.each(["bought", "failed", "deleted"] as const)(
    "is told in it what came of an order (%s)",
    async (outcome) => {
      const messages: string[] = [];
      const w = world({
        language,
        deliver:
          ({ message }) =>
          () =>
            void messages.push(message!),
      });
      const id = await w.create({ title: "Tickets", next: { kind: "wake", at: iso(1) } });
      const terms = {
        what: "Tickets",
        quantity: 2,
        currency: "EUR",
        sellers: ["Stage"],
        maxTotal: 90,
        expires: iso(120),
      };
      const asked = w.asked("Buy both for up to 90 all in.");
      const { revision } = w.read(id);
      const grant = w.store.allowPurchase(id, { expectedRevision: revision, terms }, asked);
      if (!grant.ok) throw new Error(grant.reason);
      await w.at(1);
      const run = w.runs[0]!;
      const items = [{ name: "Tickets", quantity: 2 }];
      const order = { shop: "Stage", items, total: 88, currency: "EUR" };
      const paid = w.store.purchases.claim(run.objective, order, run.signal);
      if (paid.kind !== "claimed") throw new Error(paid.reason);
      if (outcome === "deleted") {
        startSession(w.ledger, "other");
        beginDeletion(w.ledger, "other", "today")();
        await settle();
        await run.finish(failed("Stopped"));
        expect(messages).toEqual([expect.stringContaining(told.deleted)]);
        expect(messages[0]).not.toContain("Tickets");
        return;
      }
      await run.finish(failed("Cut off"));
      expect(messages).toEqual([told.open]);
      expect(w.store.purchases.settle(id, paid.attempt, outcome)).toBe(true);
      await w.restart(2);
      expect(messages).toEqual([told.open, told[outcome]]);
      expect(w.errors).toEqual([]);
    },
  );

  test.each(["bought", "failed"] as const)(
    "is told in it what came of a deposit, whatever the writer was given (%s)",
    async (outcome) => {
      const explained: string[] = [];
      const writer = async (_goal: unknown, _origin: unknown, receipt: string) => {
        explained.push(receipt);
        return undefined;
      };
      const { w, id, run, messages, attempt } = await submittedTable(true, writer, language);
      const table = w.store.bookings.get(attempt)!;
      w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
      await settle();
      await run.finish(failed("Stopped"));
      expect(messages[0]).toBe(told.prompt);
      expect(w.store.bookings.settle(table, "booked", "Plum confirmed Friday for two.")).toBe(true);
      expect(w.store.purchases.settle(id, table.payment!, outcome)).toBe(true);
      await w.restart(2);
      expect(messages.at(-1)).toContain(outcome === "bought" ? told.paid : told.unpaid);
      // A model writes from the receipt, which stays as it was.
      expect(explained.join("\n")).not.toContain("banco");
      expect(explained.join("\n")).toContain("EUR 20");
      expect(w.errors).toEqual([]);
    },
  );

  test.each([false, true])(
    "is told in it that a page may have made a booking (with a deposit: %p)",
    async (isPaid) => {
      const { w, id, run, messages, attempt } = await submittedTable(isPaid, undefined, language);
      if (isPaid) {
        const { payment } = w.store.bookings.get(attempt)!;
        expect(w.store.purchases.settle(id, payment!, "bought")).toBe(true);
      }
      w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
      await settle();
      await run.finish(failed("Stopped"));
      await w.restart(2);
      expect(messages).toEqual([isPaid ? `${told.page}\n${told.unverified}` : told.page]);
      // Models go on reading it as it was.
      expect(w.read(id).evidence.at(-1)?.text).toStartWith("The booking on https://plum.example");
      expect(w.errors).toEqual([]);
    },
  );

  test.each(["booked", "cancelled"] as const)(
    "is told in it what the venue said of a reservation (%s)",
    async (state) => {
      const { w, id, run, messages, attempt } = await submittedTable(false, undefined, language);
      const { bookings } = w.store;
      const settleAs = (as: typeof state) =>
        expect(bookings.settle(bookings.get(attempt)!, as, "Plum has LIME.")).toBe(true);
      settleAs("booked");
      if (state === "cancelled") settleAs("cancelled");
      w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
      await settle();
      await run.finish(failed("Stopped"));
      await w.restart(2);
      expect(messages).toEqual([told[state]]);
    },
  );

  test.each([
    "sent",
    "checking",
    "undelivered",
    "requested",
    "perhapsRequested",
    "late",
    "notWithdrawn",
  ] as const)("is told in it what became of a message of a stopped goal (%s)", async (outcome) => {
    const messages: string[] = [];
    const w = world({
      language,
      deliver:
        ({ message }) =>
        () =>
          void messages.push(message!),
    });
    const id = await w.create({ next: { kind: "waiting", for: "person", text: "Ana" } });
    const { database } = w.ledger;
    const message = (attempt: string, state: string) =>
      database
        .query(
          "INSERT INTO objective_messages VALUES (?1,'draft-'||?1,'request-'||?1,?2,1,'ana','Ana','Thursday?',NULL,NULL,?3)",
        )
        .run(attempt, id, state);
    const request = (attempt: string, state: string) =>
      database
        .query(
          'INSERT INTO objective_bookings(attempt,objective,grant_id,contact,destination,booking,state) VALUES (?,?,\'g\',0,\'{"kind":"whatsapp","chatId":"ana"}\',1,?)',
        )
        .run(attempt, id, state);
    const accepted = {
      id: "m1",
      chat_id: "ana",
      from_me: true,
      origin: "connector",
      text: "Thursday?",
      send_outcome: "accepted",
      time: iso(0),
      kind: "text",
    };
    const chat = { id: "ana", kind: "direct", name: "Ana" };
    const sent = new ObjectiveMessages(
      w.ledger,
      async () => ({
        chats: [chat],
        messages: outcome === "sent" || outcome === "late" ? [accepted] : [],
      }),
      async () => {
        throw new Error("Nothing is sent here");
      },
      () => true,
    );
    if (outcome === "requested" || outcome === "perhapsRequested") {
      message("one", outcome === "requested" ? "sent" : "checking");
      request("one", "checking");
    } else if (outcome === "notWithdrawn") {
      message("one", "sent");
      request("one", "absent");
      message("two", "sent");
      database.query("INSERT INTO objective_booking_withdrawals VALUES ('two','one')").run();
    } else {
      message("one", outcome === "undelivered" ? "sent" : "checking");
      if (outcome === "late") request("one", "absent");
    }
    w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
    if (outcome === "undelivered") expect(sent.failed("draft-one")).toBe(true);
    else if (outcome === "notWithdrawn") expect(sent.failed("draft-two")).toBe(true);
    else if (outcome !== "requested" && outcome !== "perhapsRequested")
      await sent.recoverStopped(new AbortController().signal);
    await settle();
    expect(messages).toContain(told[outcome]);
    if (language === "es-ES") expect(messages.join("\n")).not.toMatch(/\b(?:message|stopped)\b/iu);
    expect(w.errors).toEqual([]);
  });

  test("is told in it of a booking after the conversation was deleted", async () => {
    const explained: string[] = [];
    const writer: ObjectiveRunner["explainStop"] = async (_goal, _origin, receipt, reads) => {
      explained.push(`${reads}: ${receipt}`);
      return undefined;
    };
    const { w, run, messages, attempt } = await submittedTable(false, writer, language);
    startSession(w.ledger, "other");
    beginDeletion(w.ledger, "other", "today")();
    await settle();
    await run.finish(failed("Stopped"));
    const { bookings } = w.store;
    expect(bookings.settle(bookings.get(attempt)!, "booked", "Plum confirmed it.")).toBe(true);
    await w.restart(2);
    expect(messages.at(-1)).toBe(told.booking);
    expect(explained.at(-1)).toBe(
      `${language}: A booking was agreed. Check the confirmation before making other plans.`,
    );
    expect(w.errors).toEqual([]);
  });
});

test("a notice is in the language of the conversation that it goes to", async () => {
  const { w, id, run, messages } = await submittedTable(true, undefined, (sessionId) =>
    sessionId === "today" ? "es-ES" : "en",
  );
  w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
  await settle();
  await run.finish(failed("Stopped"));
  expect(messages.at(-1)).toContain("Sigo comprobando el pago.");
  // Without its own conversation the notice goes to another one, which is in English here.
  startSession(w.ledger, "other");
  beginDeletion(w.ledger, "other", "today")();
  await settle();
  expect(messages.at(-1)).toContain("Checks have stopped because the original conversation");
  expect(w.errors).toEqual([]);
});

test.each(["pause", "end", "delete"] as const)(
  "stopping after the click reaches the owner once before a restart (%s)",
  async (mode) => {
    const { w, id, run, messages, offer } = await submittedTable();
    const expectedRevision = w.read(id).revision;
    if (mode === "pause") w.store.pause(id, { expectedRevision }, owner);
    else if (mode === "end")
      w.store.end(id, { expectedRevision, state: "stopped", result: { text: "Stop now" } }, owner);
    else {
      startSession(w.ledger, "other");
      beginDeletion(w.ledger, "other", "today")();
    }
    await settle();
    expect(run.signal.aborted).toBe(true);
    await run.finish(failed("Stopped"));
    expect(messages).toEqual([expect.stringContaining("may have gone through")]);
    if (mode === "delete") {
      expect(messages[0]).not.toContain("Plum");
      expect(messages[0]).not.toContain("plum.example");
      expect(w.store.bookings.history(id)).toMatchObject([{ offer: null }]);
    } else expect(messages[0]).toContain(offer);
    await w.restart(2);
    w.store.bookings.recoverPages();
    await w.at(3 * 24 * 60);
    expect(messages).toHaveLength(1);
    expect(w.runs).toHaveLength(1);
    expect(w.errors).toEqual([]);
  },
);

test("the run cannot close a goal while the reservation is unresolved", async () => {
  const { w, id, run } = await submittedTable();
  expect(
    run.refusal(
      { revision: w.read(id).revision, end: { state: "done", result: { text: "Reserved" } } },
      { sources: [] },
    ),
  ).toContain("reservation is unresolved");
  expect(w.read(id).state).toBe("active");
});

test.each([true, false])(
  "one report after a confirmed table, lost click response %s",
  async (lost) => {
    const { w, id, run, messages, attempt } = await submittedTable();
    const { bookings } = w.store;
    if (lost) bookings.interrupted(attempt);
    bookings.settle(bookings.get(attempt)!, "booked", "Reference PLUM");
    const message = "You have a table for two at Plum on Friday.";
    expect(
      run.refusal(
        {
          revision: w.read(id).revision,
          message,
          end: { state: "done", result: { text: "Booked" } },
        },
        { sources: [] },
      ),
    ).toContain("reportedBookings");
    await run.finish({
      ...saw("Booked"),
      decision: {
        revision: w.read(id).revision,
        message,
        reportedBookings: [{ attempt, state: "booked" }],
        end: { state: "done", result: { text: "Booked" } },
      },
    });
    expect(w.read(id).state).toBe("done");
    expect(w.store.nextReceipt(id)).toBeNull();
    await w.restart(2);
    expect(messages).toEqual([message]);
    expect(w.errors).toEqual([]);
  },
);

test("a receipt arriving during the run wakes it even if it just chose to wait", async () => {
  const { w, id, run, attempt } = await submittedTable();
  w.store.bookings.interrupted(attempt);
  await run.finish({
    ...saw("No answer"),
    decision: {
      revision: w.read(id).revision,
      progress: { next: { kind: "waiting", for: "person", text: "Waiting on Plum" } },
    },
  });
  await w.restart(2);
  expect(w.runs.at(-1)?.receipt?.evidenceId).toBe(w.read(id).evidence[0]?.id);
  expect(w.runs.length).toBeGreaterThan(1);
  expect(w.errors).toEqual([]);
});

test.each(["booked", "cancelled"] as const)(
  "a stop before the report preserves a %s reservation through restart",
  async (state) => {
    const { w, id, run, messages, attempt } = await submittedTable();
    const { bookings } = w.store;
    bookings.settle(bookings.get(attempt)!, "booked", "Friday at Plum.");
    if (state === "cancelled")
      bookings.settle(bookings.get(attempt)!, "cancelled", "Plum confirmed cancellation.");
    w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
    await settle();
    await run.finish(failed("Stopped"));
    await w.restart(2);
    await w.at(3 * 24 * 60);
    expect(messages).toEqual([expect.stringContaining(state + ":")]);
    expect(w.errors).toEqual([]);
  },
);

test.each(["quiet", "other news", "reported"])(
  "a lost response remains news after %s only if the owner wasn't told",
  async (mode) => {
    const { w, id, run, messages, attempt } = await submittedTable();
    const { bookings } = w.store;
    bookings.interrupted(attempt);
    const receipt = w.store.nextReceipt(id)!;
    w.store.received(id, receipt.evidenceId);
    const message =
      mode === "quiet"
        ? undefined
        : mode === "other news"
          ? "Ana replied."
          : "The table may already be booked.";
    await run.finish({
      ...saw("No answer"),
      decision: {
        revision: w.read(id).revision,
        message,
        reportedBookings: mode === "reported" ? [{ attempt, state: "checking" }] : undefined,
        progress: { next: { kind: "waiting", for: "person", text: "Waiting on Plum" } },
      },
    });
    expect(w.store.nextReceipt(id)).toBeNull();
    w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
    await settle();
    await w.restart(2);
    w.store.bookings.recoverPages();
    await w.at(3 * 24 * 60);
    expect(messages).toEqual([
      ...(message ? [message] : []),
      ...(mode === "reported" ? [] : [expect.stringContaining("may have gone through")]),
    ]);
    expect(w.errors).toEqual([]);
  },
);

test("the booking reported in a failed check isn't announced again after a stop", async () => {
  const { w, id, run, messages, attempt } = await submittedTable();
  const message = "I couldn't verify Friday's table. It may have gone through.";
  await run.finish({
    ...failed("No reply"),
    decision: {
      revision: w.read(id).revision,
      message,
      reportedBookings: [{ attempt, state: "checking" }],
    },
  });
  expect(messages).toEqual([message]);
  expect(w.store.bookings.get(attempt)?.reported).toBe("checking");
  w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
  await settle();
  await w.restart(2);
  expect(messages).toEqual([message]);
  expect(w.errors).toEqual([]);
});

test("a paid table reported by the site survives stop and restart in a single notice", async () => {
  const { w, id, run, messages, attempt } = await submittedTable(true);
  const { bookings } = w.store;
  const result = await bookings.offer(run.objective).binding.invoke(
    "booking_outcome",
    {
      attempt,
      outcome: "booked",
      payment: "bought",
      verifiedBy: "mail",
      evidence: "Plum confirmed Friday and the deposit.",
    },
    { toolCallId: "result" },
  );
  expect(result).toMatchObject({ recorded: "booked" });
  w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
  await settle();
  await run.finish(failed("Stopped"));
  await w.restart(2);
  expect(messages).toEqual([expect.stringContaining("booking and the EUR 20 payment")]);
  expect(w.store.bookings.get(attempt)?.reported).toBe("booked");
  expect(w.store.purchases.updates(id)).toHaveLength(0);
  expect(w.errors).toEqual([]);
});

test("a reported reservation never gains a new interruption or deletion receipt", async () => {
  const { w, id, attempt } = await submittedTable();
  const { bookings } = w.store;
  bookings.reported(id, [{ attempt, state: "checking" }]);
  bookings.interrupted(attempt);
  expect(bookings.get(attempt)?.notice).toBeNull();
  expect(bookings.deletedReceipt(id)).toBeUndefined();
  expect(w.store.nextReceipt(id)).toBeNull();
});

test("an interrupted site after deletion records only a generic warning", async () => {
  const { w, id, attempt, run, messages } = await submittedTable();
  startSession(w.ledger, "other");
  beginDeletion(w.ledger, "other", "today")();
  await settle();
  w.store.bookings.interrupted(attempt);
  await run.finish(failed("Stopped"));
  expect(w.store.bookings.get(attempt)).toMatchObject({ notice: null, offer: null });
  expect(messages).toEqual([expect.stringContaining("before the conversation was deleted")]);
  expect(
    w
      .read(id)
      .evidence.map((f) => f.text)
      .join(" "),
  ).not.toContain("plum.example");
});

test("reminding after deletion never reactivates a notice containing site details", async () => {
  const { w, id, attempt } = await submittedTable();
  const { bookings } = w.store;
  bookings.interrupted(attempt);
  const receipt = w.store.nextReceipt(id)!;
  w.store.received(id, receipt.evidenceId);
  bookings.remind(id, true);
  expect(w.store.nextReceipt(id)).toBeNull();
  bookings.remind(id, false);
  expect(w.store.nextReceipt(id)?.evidenceId).toBe(receipt.evidenceId);
});

test("reporting the interrupted checkout in this check keeps the next planned date", async () => {
  const { w, id, run, messages, attempt } = await submittedTable();
  w.store.bookings.interrupted(attempt);
  const message = "The table might already be booked. I’ll check the confirmation.";
  await run.finish({
    ...saw("Lost the reply"),
    decision: {
      revision: w.read(id).revision,
      message,
      reportedBookings: [{ attempt, state: "checking" }],
      progress: { next: { kind: "wake", at: iso(60) } },
    },
  });
  await w.restart(2);
  expect(messages).toEqual([message]);
  expect(w.runs).toHaveLength(1);
  expect(w.read(id).nextWakeAt).toBe(iso(60));
  expect(w.store.nextReceipt(id)).toBeNull();
  expect(w.errors).toEqual([]);
});

test("an interrupted deposit and table get one stop notice without a writing model", async () => {
  const { w, id, run, messages, offer } = await submittedTable(true);
  w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
  await settle();
  await run.finish(failed("Stopped"));
  await w.restart(2);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("EUR 20");
  expect(messages[0]).toContain(offer);
  expect(w.store.purchases.updates(id)).toEqual([]);
  expect(w.store.purchases.pending(id)).toHaveLength(1);
  expect(w.errors).toEqual([]);
});

async function reportedTableWithPendingDeposit() {
  const table = await submittedTable(true);
  const { w, id, run, attempt } = table;
  const { bookings } = w.store;
  bookings.interrupted(attempt);
  const message = "The table and deposit are unverified. Please check the bank prompt.";
  await run.finish({
    ...saw("Checking"),
    decision: {
      revision: w.read(id).revision,
      message,
      reportedBookings: [{ attempt, state: "checking" }],
      paymentQuestion: true,
      progress: { next: purchaseQuestion(message) },
    },
  });
  const payment = bookings.get(attempt)!.payment!;
  expect(bookings.get(attempt)?.reported).toBe("checking");
  expect(table.messages).toEqual([message]);
  return { ...table, payment, message };
}

test.each(["bought", "failed"] as const)(
  "a later deposit result (%s) leaves the reported table unverified even after a stop",
  async (state) => {
    const { w, id, payment, message, messages } = await reportedTableWithPendingDeposit();
    w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
    await w.at(1.01);
    const follow = w.runs[1]!;
    expect(follow.orderOnly).toBe(true);
    expect(w.store.purchases.settle(id, payment, state)).toBe(true);
    await follow.finish(failed("Cut off after checking payment"));
    await w.restart(2);
    expect(messages).toEqual([message, expect.stringContaining("reservation is still unverified")]);
    expect(messages[1]).toContain(
      state === "bought" ? "EUR 20 payment is confirmed" : "No EUR 20 charge",
    );
    expect(w.store.purchases.updates(id)).toEqual([]);
    expect(w.errors).toEqual([]);
  },
);

test("a payment-only check can report the table and deposit together and finish the goal", async () => {
  const { w, id, payment, message, messages, attempt } = await reportedTableWithPendingDeposit();
  await w.at(1.01);
  const follow = w.runs[1]!;
  expect(follow.orderOnly).toBe(true);
  const { bookings, purchases } = w.store;
  bookings.settle(bookings.get(attempt)!, "booked", "Reference PLUM");
  expect(purchases.settle(id, payment, "bought")).toBe(true);
  const confirmation = "Plum confirmed the table for two and the €20 deposit.";
  const result = {
    ...saw("Confirmed"),
    decision: {
      revision: w.read(id).revision,
      message: confirmation,
      reportedBookings: [{ attempt, state: "booked" as const }],
      end: { state: "done" as const, result: { text: confirmation } },
    },
  };
  expect(follow.postPurchase!(result)).toBeUndefined();
  await follow.finish(result);
  expect(w.errors).toEqual([]);
  expect(w.read(id).state).toBe("done");
  expect(bookings.get(attempt)?.reported).toBe("booked");
  expect(w.store.nextReceipt(id)).toBeNull();
  await w.restart(2);
  expect(messages).toEqual([message, confirmation]);
});

test.each(["active", "stopped", "reported"])(
  "a failed deposit does not undo a confirmed table (%s)",
  async (phase) => {
    const { w, id, run, messages, attempt } = await submittedTable(true);
    const { bookings, purchases } = w.store;
    const table = bookings.get(attempt)!;
    expect(bookings.settle(table, "booked", "Plum confirmed Friday for two.")).toBe(true);
    if (phase === "reported") bookings.reported(id, [{ attempt, state: "booked" }]);
    expect(purchases.settle(id, table.payment!, "failed")).toBe(true);
    if (phase === "stopped") {
      w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
      await settle();
    }
    await run.finish(failed("Cut off after checking the bank"));
    if (phase !== "reported") expect(w.store.nextReceipt(id)).toBeNull();
    await w.restart(2);
    expect(messages).toEqual([expect.stringContaining("No EUR 20 charge was made")]);
    expect(messages[0]).toContain("reservation was confirmed");
    expect(messages[0]).not.toContain("No order");
    expect(w.store.bookings.get(attempt)).toMatchObject({ state: "booked", reported: "booked" });
    expect(w.store.purchases.updates(id)).toEqual([]);
    expect(w.errors).toEqual([]);
  },
);

test.each(["cancelled", "absent"] as const)(
  "a paid table that is %s reports only the payment as confirmed",
  async (state) => {
    const { w, id, run, messages, attempt } = await submittedTable(true);
    const { bookings, purchases } = w.store;
    const table = bookings.get(attempt)!;
    if (state === "cancelled")
      expect(bookings.settle(table, "booked", "Table confirmed.")).toBe(true);
    expect(purchases.settle(id, table.payment!, "bought")).toBe(true);
    expect(bookings.settle(bookings.get(attempt)!, state, "The venue has no table for us.")).toBe(
      true,
    );
    await run.finish(failed("Lost the answer"));
    expect(messages).toEqual(["The EUR 20 payment is confirmed."]);
    expect(bookings.get(attempt)?.state).toBe(state);
    expect(purchases.updates(id)).toEqual([]);
  },
);

test("a stop waits for a single notice about the booked table and failed deposit", async () => {
  const ready = Promise.withResolvers<string>();
  const reports: string[] = [];
  const { w, id, run, messages, attempt } = await submittedTable(
    true,
    async (_goal, _origin, text) => {
      reports.push(text);
      return ready.promise;
    },
  );
  const { bookings, purchases } = w.store;
  const table = bookings.get(attempt)!;
  bookings.settle(table, "booked", "Table confirmed at Plum.");
  purchases.settle(id, table.payment!, "failed");
  w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
  await run.finish(failed("Paused"));
  expect(reports).toEqual([expect.stringContaining("Table confirmed at Plum.")]);
  expect(reports[0]).toContain("No EUR 20 charge");
  expect(messages).toEqual([]);
  expect(purchases.updates(id)).toHaveLength(1);
  const message = "Plum confirmed the table, but the deposit failed.";
  ready.resolve(message);
  await settle();
  await w.restart(2);
  expect(messages).toEqual([message]);
  expect(w.store.purchases.updates(id)).toEqual([]);
  expect(w.errors).toEqual([]);
});

test("forgetting the dialogue clears the page offer without freeing the submitted attempt", async () => {
  const { w, id, attempt, offer } = await submittedTable();
  const turn = exchange(w.ledger, "today", offer, "I'll check.");
  w.store.readDialogue(id, [{ sessionId: "today", id: turn }]);
  expect(w.store.bookings.get(attempt)?.offer).toBe(offer);
  excludeTask(w.ledger, "today", turn);
  expect(w.read(id).isUnconfirmed).toBeFalsy();
  expect(w.store.bookings.history(id)).toMatchObject([{ attempt, offer: null, state: "checking" }]);
});

test("the stop fallback keeps both the confirmed page booking and the open deposit", async () => {
  const { w, id, run, messages, attempt } = await submittedTable(true, async () => {
    throw new Error("No explanation available");
  });
  const { bookings } = w.store;
  expect(bookings.settle(bookings.get(attempt)!, "booked", "Table confirmed at Plum.")).toBe(true);
  w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
  await run.finish(failed("Paused"));
  await w.restart(2);
  expect(messages).toEqual([
    expect.stringContaining("Check for a bank prompt now"),
    expect.stringContaining("reservation was confirmed"),
  ]);
  expect(messages[1]).toContain("EUR 20 payment or guarantee may have gone through");
  expect(messages[1]).not.toContain("Check for a bank prompt");
  expect(w.store.purchases.pending(id)).toHaveLength(1);
  expect(w.store.nextReceipt(id)).toBeNull();
  expect(w.errors).toEqual([]);
});

test("reconciliation retries a failed stop post and preserves both the table and the deposit", async () => {
  const ready = Promise.withResolvers<string>();
  const { w, id, run, messages, attempt } = await submittedTable(true, async () => ready.promise);
  const { bookings, purchases } = w.store;
  const table = bookings.get(attempt)!;
  bookings.settle(table, "booked", "Table confirmed at Plum.");
  purchases.settle(id, table.payment!, "failed");
  w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
  await run.finish(failed("Paused"));
  const restore = w.refuseWrites("objective_bookings");
  ready.resolve("Plum confirmed the table, but the deposit failed.");
  await settle();
  expect(w.errors.map(String).join(" ")).toContain("Disk full");
  expect(messages).toEqual([]);
  expect(purchases.updates(id)).toHaveLength(1);
  restore();
  await w.reconcile();
  await w.reconcile();
  expect(messages).toEqual(["Plum confirmed the table, but the deposit failed."]);
  expect(purchases.updates(id)).toEqual([]);
  expect(w.store.nextReceipt(id)).toBeNull();
});

test.each(["waiting", "restarted", "settled"])(
  "the bank prompt precedes a slow stop report and never repeats (%s)",
  async (phase) => {
    const ready = Promise.withResolvers<string>();
    const reports: string[] = [];
    const { w, id, run, messages, attempt } = await submittedTable(
      true,
      async (_goal, _origin, text) => {
        reports.push(text);
        return ready.promise;
      },
    );
    const { bookings } = w.store;
    const table = bookings.get(attempt)!;
    bookings.settle(table, "booked", "Table confirmed at Plum.");
    w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
    await run.finish(failed("Paused"));
    expect(messages).toEqual([expect.stringContaining("Check for a bank prompt now")]);
    expect(messages[0]).toContain("EUR 20");
    expect(reports[0]).toContain("Table confirmed at Plum.");
    expect(reports[0]).not.toContain("Check for a bank prompt");
    if (phase === "restarted") await w.restart(2);
    if (phase === "settled") w.store.purchases.settle(id, table.payment!, "failed");
    await w.reconcile();
    expect(messages).toHaveLength(1);
    ready.resolve("The table is booked at Plum.");
    await settle();
    if (phase === "settled") expect(reports.at(-1)).toContain("No EUR 20 charge");
    expect(messages).toEqual([
      expect.stringContaining("bank prompt"),
      "The table is booked at Plum.",
    ]);
    expect(w.store.nextReceipt(id)).toBeNull();
    expect(w.errors).toEqual([]);
  },
);

test.each(["forget", "delete"])(
  "a bank alert and the end of payment checks both reach the ledger after %s",
  async (mode) => {
    const { w, id, run, messages, attempt } = await submittedTable(true, async () => undefined);
    const origin = w.read(id).origin!;
    const { bookings } = w.store;
    bookings.settle(bookings.get(attempt)!, "booked", "The table is booked.");
    w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
    await run.finish(failed("Stopped"));
    expect(messages[0]).toContain("Check for a bank prompt now");
    if (mode === "forget") excludeTask(w.ledger, origin.sessionId, origin.id);
    else beginDeletion(w.ledger, "notices", "today")();
    await settle();
    expect(w.read(id).isUnconfirmed).toBe(true);
    expect(w.errors).toEqual([]);
    expect(messages.at(-1)).toContain("Checks have stopped");
    await w.reconcile();
    await w.restart(2);
    expect(messages.filter((m) => m.includes("Checks have stopped"))).toHaveLength(1);
    expect(messages.filter((m) => m.includes("bank prompt"))).toHaveLength(1);
    expect(w.errors).toEqual([]);
  },
);

test("an interrupted checkout keeps the payment status when the stop writer fails", async () => {
  const { w, id, run, messages, offer } = await submittedTable(true, async () => {
    throw new Error("Writer offline");
  });
  w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
  await run.finish(failed("Paused"));
  expect(messages).toEqual([
    expect.stringContaining("bank prompt"),
    expect.stringContaining(offer),
  ]);
  expect(messages[1]).toContain("EUR 20 payment or guarantee may have gone through");
  expect(messages[1]).not.toContain("bank prompt");
  expect(w.errors).toEqual([]);
});

test("the order report waits for the unresolved table while the writer explains the charge", async () => {
  const ready = Promise.withResolvers<string>();
  const { w, id, run, messages, attempt } = await submittedTable(true, async () => ready.promise);
  const { bookings, purchases } = w.store;
  const payment = bookings.get(attempt)!.payment!;
  bookings.interrupted(attempt);
  purchases.settle(id, payment, "bought");
  w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
  await run.finish(failed("Paused"));
  await w.restart(2);
  expect(messages).toEqual([]);
  expect(w.store.purchases.updates(id)).toHaveLength(1);
  const message = "The deposit went through, but the table is still unverified.";
  ready.resolve(message);
  await settle();
  expect(messages).toEqual([message]);
  expect(w.store.purchases.updates(id)).toEqual([]);
  expect(w.errors).toEqual([]);
});

test("a second stop after removing and resuming a request reports the table before the bank settles", async () => {
  const { w, id, run, messages, attempt } = await submittedTable(true, async () => undefined);
  const origin = w.read(id).origin!;
  const pause = () => w.store.pause(id, { expectedRevision: w.read(id).revision }, owner);
  expect(pause().ok).toBe(true);
  await run.finish(failed("Stopped"));
  expect(messages[0]).toContain("bank prompt");

  excludeTask(w.ledger, origin.sessionId, origin.id);
  await settle();
  expect(messages.at(-1)).toContain("Checks have stopped");

  const resume = w.asked("Keep checking the deposit and table.");
  expect((await w.update(id, { next: { kind: "wake", at: iso(30) } }, resume)).ok).toBe(true);
  const { bookings } = w.store;
  expect(bookings.settle(bookings.get(attempt)!, "booked", "Table confirmed.")).toBe(true);
  expect(pause().ok).toBe(true);
  await settle();
  expect(w.errors).toEqual([]);
  expect(messages.at(-1)).toContain("reservation was confirmed");
  expect(w.store.purchases.pending(id)).toHaveLength(1);

  excludeTask(w.ledger, resume.turn.sessionId, resume.turn.id);
  await settle();
  expect(messages.at(-1)).toContain("Checks have stopped");

  await w.reconcile();
  await w.restart(2);
  expect(messages.filter((text) => text.includes("Checks have stopped"))).toHaveLength(2);
  expect(messages.filter((text) => text.includes("bank prompt"))).toHaveLength(2);
  expect(messages.filter((text) => text.includes("reservation was confirmed"))).toHaveLength(1);
  expect(w.errors).toEqual([]);
});

test("a saved warning still reaches the owner without the forgotten offer", async () => {
  const { w, id, attempt, offer, messages } = await submittedTable();
  const turn = exchange(w.ledger, "today", offer, "I'll check.");
  w.store.readDialogue(id, [{ sessionId: "today", id: turn }]);

  await w.restart(2);
  w.store.bookings.recoverPages();
  const evidenceId = w.store.nextReceipt(id)!.evidenceId;
  const warning = () => w.read(id).evidence.find((item) => item.id === evidenceId)!.text;
  expect(warning()).toContain(offer);

  excludeTask(w.ledger, "today", turn);
  expect(warning()).not.toContain(offer);

  expect(w.store.pause(id, { expectedRevision: w.read(id).revision }, owner).ok).toBe(true);
  await settle();
  await w.restart(3);
  expect(messages).toEqual([expect.stringContaining("may have gone through")]);
  expect(messages[0]).not.toContain(offer);
  expect(w.store.bookings.get(attempt)).toMatchObject({ state: "checking", offer: null });
  expect(w.errors).toEqual([]);
});
