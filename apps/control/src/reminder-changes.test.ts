import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { toolService } from "./control-service-fixture.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { Ledger } from "./ledger.ts";
import { changeReminder, reminderChangeTools } from "./reminder-changes.ts";
import { ReminderClock } from "./reminders.ts";

const cleanups: Array<() => unknown> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

/** 17:20 in Madrid. */
const NOW = Date.parse("2030-01-03T16:20:00.000Z");
const timezone = "Europe/Madrid";
const six = "2030-01-03T18:00:00+01:00";
const seven = "2030-01-03T19:00:00+01:00";
const at = (hour: number, day = "Thursday, 3") => `${day} January 2030 at ${hour}:00`;

function open(path = ":memory:") {
  const time = { now: NOW };
  const ledger = new Ledger(path);
  const clock = new ReminderClock(ledger.reminders, { now: () => time.now });
  const close = () => {
    clock.stop();
    ledger.close();
  };
  cleanups.push(close);
  clock.start();
  return {
    ledger,
    clock,
    time,
    close,
    vet: () => clock.create({ title: "Call the vet", dueAt: six, timezone }).reminder,
    bins: () => clock.create({ title: "Bins", cron: "0 20 * * *", timezone }).reminder,
    change: (args: object) => changeReminder(clock, "change_reminder", args),
    remove: (args: object) => changeReminder(clock, "delete_reminder", args),
    told: () => clock.list().items.map(({ title }) => title),
  };
}
type World = ReturnType<typeof open>;

/** What a change names: the reminder, as list_reminders showed it. */
const read = ({ id, revision }: { id: string; revision: number }) => ({ reminderId: id, revision });

test("moves, rewords, pauses, resumes and deletes a one-off, and says what it was and is", () => {
  const { clock, vet, change, remove } = open();
  const reminder = vet();
  const start = { due: at(18), zone: timezone, paused: false, revision: 1 };

  const moved = { ...start, due: at(19), revision: 2 };
  expect(change({ ...read(reminder), dueAt: seven })).toEqual({
    changed: true,
    was: start,
    now: moved,
  });
  expect(change({ reminderId: reminder.id, revision: 2, title: "Ring the vet" })).toMatchObject({
    now: { due: at(19), revision: 3 },
  });
  expect(change({ reminderId: reminder.id, revision: 3, paused: true })).toMatchObject({
    now: { paused: true },
  });
  // Moving a paused one does not wake it.
  expect(change({ reminderId: reminder.id, revision: 4, dueAt: six })).toMatchObject({
    now: { due: at(18), paused: true },
  });
  expect(clock.list().reminders).toEqual([]);
  expect(change({ reminderId: reminder.id, revision: 5, paused: false })).toMatchObject({
    now: { due: at(18), paused: false },
  });
  expect(clock.list().reminders).toMatchObject([
    { id: reminder.id, title: "Ring the vet", dueAt: "2030-01-03T17:00:00.000Z" },
  ]);
  expect(remove({ reminderId: reminder.id, revision: 6 })).toEqual({
    deleted: true,
    was: { ...start, revision: 6 },
  });
  expect(clock.list()).toMatchObject({ reminders: [], pausedReminders: [] });
});

test("a moved reminder comes due at its new time only", () => {
  const { clock, time, vet, change, told } = open();
  expect(change({ ...read(vet()), dueAt: seven })).toMatchObject({ changed: true });
  time.now = Date.parse(six);
  clock.changed();
  expect(told()).toEqual([]);
  time.now = Date.parse(seven);
  clock.changed();
  clock.changed();
  expect(told()).toEqual(["Call the vet"]);
});

test("a repeating reminder follows the same rule", () => {
  const { clock, bins, change, remove } = open();
  const reminder = bins();
  expect(change({ ...read(reminder), cron: "0 21 * * *" })).toMatchObject({
    was: { cron: "0 20 * * *", due: at(20) },
    now: { cron: "0 21 * * *", due: at(21), revision: 2 },
  });
  expect(change({ reminderId: reminder.id, revision: 2, paused: true })).toMatchObject({
    now: { paused: true },
  });
  expect(remove({ reminderId: reminder.id, revision: 3 })).toMatchObject({ deleted: true });
  expect(clock.list()).toMatchObject({ reminders: [], pausedReminders: [] });
});

test("the same request a second time changes nothing, also after a restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-reminder-change-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "ledger.sqlite");
  const first = open(path);
  const reminder = first.vet();
  const move = { ...read(reminder), dueAt: seven };
  expect(first.change(move)).toMatchObject({ changed: true });
  // The owner then sets it back by hand.
  const eight = Date.parse("2030-01-03T20:00:00+01:00");
  first.clock.update(reminder.id, { revision: 2, dueAt: eight });
  first.close();
  cleanups.splice(cleanups.indexOf(first.close), 1);

  const again = open(path);
  for (const repeated of [() => again.change(move), () => again.remove(read(reminder))])
    expect(repeated()).toMatchObject({
      kind: "denied",
      // It says what holds now, so that she can tell what is true.
      reason: expect.stringMatching(/^Nothing was changed\..*at 20:00.*"revision":3/u),
    });
  expect(again.clock.list().reminders).toMatchObject([{ dueAt: "2030-01-03T19:00:00.000Z" }]);

  const remove = { reminderId: reminder.id, revision: 3 };
  expect(again.remove(remove)).toMatchObject({ deleted: true });
  expect(again.remove(remove)).toMatchObject({ reason: expect.stringContaining("was deleted") });
});

test.each<[string, (world: World, reminder: { reminderId: string; revision: number }) => object]>([
  ["a move", ({ change }, reminder) => change({ ...reminder, dueAt: seven })],
  ["a pause", ({ change }, reminder) => change({ ...reminder, paused: true })],
  ["a deletion", ({ remove }, reminder) => remove(reminder)],
])("%s as it comes due either happens or the owner is told, not both", (_name, act) => {
  for (const [late, happens] of [
    [-1, true],
    [0, undefined],
    [1, undefined],
  ] as const) {
    const world = open();
    const reminder = read(world.vet());
    // The clock's own timer has not run yet.
    world.time.now = Date.parse(six) + late;
    const changed = !("kind" in act(world, reminder));
    world.clock.changed();
    expect(world.told()).toEqual(changed ? [] : ["Call the vet"]);
    if (happens) expect(changed).toBe(true);
  }
});

test.each<[string, "vet" | "bins", object, string]>([
  ["a time that has passed", "vet", { dueAt: "2030-01-03T17:00:00+01:00" }, "It is now Thursday"],
  ["the offset of another season", "vet", { dueAt: "2030-07-01T18:00:00+01:00" }, "T19:00:00"],
  ["a schedule for a one-off", "vet", { cron: "0 9 * * *" }, "only to recurring"],
  ["a single time for a repeating one", "bins", { dueAt: seven }, "only to one-off"],
  ["a schedule that makes no sense", "bins", { cron: "every day" }, "five fields"],
  ["no change at all", "vet", {}, "Say what changes"],
  ["an empty title", "vet", { title: " " }, "title"],
])("changes nothing for %s and says why", (_name, kind, patch, reason) => {
  const world = open();
  const reminder = world[kind]();
  const before = world.clock.list();
  const result = world.change({ ...read(reminder), ...patch });
  expect(result).toMatchObject({ kind: "denied", reason: expect.stringContaining(reason) });
  expect("reason" in result && result.reason).toStartWith("Nothing was changed.");
  expect(world.clock.list()).toEqual(before);
});

test("a routine that runs something is out of reach, and so is a reminder that is not there", () => {
  const { ledger, change, remove } = open();
  const id = ledger.reminders.createRoutine(
    { title: "Nightly", cron: "0 9 * * *", timezone, action: { executor: "fixture" } },
    NOW,
  );
  const row = () => ledger.database.query("SELECT * FROM routines").all();
  const before = row();
  for (const reminderId of [id, crypto.randomUUID()])
    for (const result of [
      change({ reminderId, revision: 1, paused: true }),
      remove({ reminderId, revision: 1 }),
    ])
      expect(result).toMatchObject({ reason: expect.stringContaining("not there any more") });
  expect(row()).toEqual(before);
});

test("all she can change is on the list she reads, with what a change needs", () => {
  const { ledger, clock, bins } = open();
  const repeating = bins();
  for (let index = 0; index < 20; index++)
    clock.create({ title: `Fixture ${index}`, dueAt: six, timezone });
  const { reminders } = ledger.reminders.foregroundList();
  expect(reminders).toMatchObject({ hasMore: false });
  expect(reminders.entries).toHaveLength(21);
  expect(reminders.entries.find(({ id }) => id === repeating.id)).toMatchObject({
    revision: 1,
    cron: "0 20 * * *",
  });
  // As the owner says it: read as UTC, a move to "quarter to seven" lands hours off.
  expect(reminders.entries.find(({ title }) => title === "Fixture 0")!.dueAt).toBe(six);
});

test("the list tells her which reminders she saved and which the owner made", () => {
  const { ledger, clock, vet, change } = open();
  vet();
  const hers = { title: "Leave for the museum", timezone, runAt: Date.parse(seven) };
  clock.saveOnce({ ...hers, requestId: "request:command:call" });
  const listed = (wanted: string) =>
    ledger.reminders.foregroundList().reminders.entries.find(({ title }) => title === wanted)!;
  expect(listed("Call the vet")).not.toHaveProperty("madeByYou");
  expect(listed(hers.title)).toMatchObject({ madeByYou: true });
  // It stays hers once it was moved.
  change({ ...read(listed(hers.title)), dueAt: "2030-01-03T20:00:00+01:00" });
  expect(listed(hers.title)).toMatchObject({ revision: 2, madeByYou: true });
});

const names = reminderChangeTools.map(({ name }) => name);

test.each(["desktop", "android"] as const)(
  "on %s the owner's own words change a reminder, typed or on their call, and nobody else's do",
  async (owner) => {
    const phoneCalls = new Set<string>();
    await using fixture = toolService(
      { isPhoneCallSession: (sessionId) => phoneCalls.has(sessionId) },
      "Move the vet to seven",
    );
    const { ledger, service } = fixture;
    await fixture.connect("owner", owner);
    const bind = (
      trigger: "user" | "read-only",
      { voice = false, outside = false, replay = false } = {},
    ) =>
      service.bindOperatorTools(
        fixture.scope("owner"),
        trigger,
        Promise.resolve(true),
        () => true,
        undefined,
        undefined,
        replay,
        voice,
        outside ? { trustTier: "external_phone", authState: "external_public" } : undefined,
      )!;
    const dueAt = "2099-01-03T18:00:00+01:00";
    const { reminder } = ledger.reminders.create({ title: "Vet", dueAt, timezone }, Date.now());
    const revision = () => ledger.reminders.scheduled()[0]!.revision;
    const pause = { reminderId: reminder.id, paused: true };

    const persona = (id: string) =>
      ledger.database.run("UPDATE session_persona_snapshots SET persona_id = ?", [id]);
    const refused = {
      // Wakes, routines, objectives and a request with a file attached all bind like this.
      "a read-only trigger": bind("read-only"),
      "an outside caller": bind("read-only", { voice: true, outside: true }),
      "a replay": bind("user", { replay: true }),
    } as Record<string, ReturnType<typeof bind>>;
    phoneCalls.add("owner");
    refused["the phone line"] = bind("read-only", { voice: true });
    phoneCalls.clear();
    persona("kate-public");
    refused["a call with a public persona"] = bind("read-only", { voice: true });
    refused["a chat with a public persona"] = bind("user");
    persona("sky");

    for (const [who, tools] of Object.entries(refused)) {
      const offered = new Set(tools.tools.map(({ name }) => name));
      expect({ who, offered: names.filter((name) => offered.has(name)) }).toEqual({
        who,
        offered: [],
      });
      for (const name of names)
        expect(
          await tools.invoke(name, { ...pause, revision: 1 }, { toolCallId: "change" }),
        ).toMatchObject({ kind: "denied" });
    }
    expect(revision()).toBe(1);

    for (const tools of [bind("user"), bind("read-only", { voice: true })]) {
      expect(tools.tools.map(({ name }) => name)).toEqual(
        expect.arrayContaining(["list_reminders", ...names]),
      );
      expect(
        await tools.invoke(
          "change_reminder",
          { reminderId: reminder.id, revision: revision(), title: `Vet ${revision()}` },
          { toolCallId: "change" },
        ),
      ).toMatchObject({ changed: true });
    }
    expect(ledger.reminders.scheduled()).toMatchObject([{ title: "Vet 2", revision: 3 }]);
  },
);

test("a request that was never admitted, has ended or gave way to another changes nothing", async () => {
  let newer: DaemonToolScope | undefined;
  await using fixture = toolService(
    { activeToolDispatches: () => [newer ?? fixture.scope("owner")] },
    "Delete the vet",
  );
  await fixture.connect("owner", "desktop");
  const { reminder } = fixture.ledger.reminders.create(
    { title: "Vet", dueAt: "2099-01-03T18:00:00Z" },
    Date.now(),
  );
  const remove = (tools: OperatorToolBinding) =>
    tools.invoke("delete_reminder", read(reminder), { toolCallId: "late" });

  const refused = fixture.offered("owner", "user", { accepted: Promise.resolve(false) });
  expect(await remove(refused)).toMatchObject({ kind: "denied" });

  let running = true;
  const ended = fixture.offered("owner", "user", { isCurrent: () => running });
  running = false;
  expect(await remove(ended)).toMatchObject({ kind: "denied" });

  const earlier = fixture.offered("owner");
  newer = { ...fixture.scope("owner"), dispatchId: "newer" };
  expect(await remove(earlier)).toMatchObject({ kind: "denied" });
  expect(fixture.ledger.reminders.scheduled()).toHaveLength(1);

  newer = undefined;
  expect(await remove(earlier)).toMatchObject({ deleted: true });
});
