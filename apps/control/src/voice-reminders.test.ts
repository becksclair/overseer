import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolService } from "./control-service-fixture.ts";
import { Ledger } from "./ledger.ts";
import { ReminderClock } from "./reminders.ts";
import { saveReminder, saveReminderTool } from "./voice-reminders.ts";

const cleanups: Array<() => unknown> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

/** 17:20 in Madrid. */
const NOW = Date.parse("2030-01-03T16:20:00.000Z");
const vet = {
  title: "Call the vet",
  dueAt: "2030-01-03T18:00:00+01:00",
  timezone: "Europe/Madrid",
  settledBy: "at six this evening" as string | null,
  asksFor: "new",
};

function open(path = ":memory:") {
  const time = { now: NOW };
  const ledger = new Ledger(path);
  cleanups.push(() => ledger.close());
  const clock = new ReminderClock(ledger.reminders, { now: () => time.now });
  cleanups.push(() => clock.stop());
  const save = (args: unknown, requestId = "voice:1") => saveReminder(clock, args, requestId);
  return { ledger, clock, time, save };
}

test("says what it saved in the owner's own time", () => {
  const { clock, save } = open();
  expect(save(vet)).toEqual({
    saved: true,
    title: "Call the vet",
    due: "Thursday, 3 January 2030 at 18:00",
    minutesFromNow: 40,
    zone: "Europe/Madrid",
  });
  expect(clock.list().reminders).toMatchObject([
    { title: "Call the vet", kind: "once", dueAt: "2030-01-03T17:00:00.000Z" },
  ]);
});

test("a bare hour is enough when only one of the two is still ahead", () => {
  const { save } = open();
  expect(save({ ...vet, settledBy: null })).toMatchObject({ saved: true });
});

test.each([
  ["midday", "2026-12-28T11:49:00+01:00", "2026-12-28T18:00:00+01:00"],
  ["just before seven", "2026-12-28T18:50:00+01:00", "2026-12-28T19:00:00+01:00"],
  ["just after midnight", "2026-12-28T00:05:00+01:00", "2026-12-28T12:00:00+01:00"],
  ["a skipped morning hour", "2026-03-29T01:45:00+01:00", "2026-03-29T14:30:00+02:00"],
  ["both morning readings past", "2026-10-25T02:45:00+01:00", "2026-10-25T14:30:00+01:00"],
])("a single remaining time at %s", (_, now, dueAt) => {
  const { time, save, clock } = open();
  time.now = Date.parse(now);
  expect(save({ ...vet, settledBy: null, dueAt })).toMatchObject({ saved: true });
  expect(clock.list().reminders).toMatchObject([{ dueAt: new Date(dueAt).toISOString() }]);
});

test.each([
  ["2026-12-28T05:30:00+01:00", "2026-12-28T18:00:00+01:00", "06:00 or"],
  ["2026-12-28T23:55:00+01:00", "2026-12-28T12:00:00+01:00", "already passed"],
  ["2026-10-25T02:45:00+02:00", "2026-10-25T14:30:00+01:00", "02:30 or"],
  ["2026-10-25T01:45:00+02:00", "2026-10-25T14:30:00+01:00", "02:30:00+01:00"],
  ["2026-03-29T00:15:00+01:00", "2026-03-29T12:30:00+02:00", "00:30 or"],
])("does not guess or roll forward at %s", (now, dueAt, reason) => {
  const { time, save, clock } = open();
  time.now = Date.parse(now);
  expect(save({ ...vet, settledBy: null, dueAt })).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining(reason),
  });
  expect(clock.list().reminders).toEqual([]);
});

test("the sole remaining reading can go straight back into the tool", () => {
  const { save } = open();
  const request = { ...vet, settledBy: null };
  const result = save({ ...request, dueAt: "2030-01-03T06:00:00+01:00" });
  if (!("reason" in result)) throw new Error("Expected the remaining time");
  const dueAt = result.reason.split("Only ")[1]!.split(" ")[0]!;
  expect(dueAt).toBe(vet.dueAt);
  expect(save({ ...request, dueAt })).toMatchObject({ saved: true });
});

test("each choice on a day with a repeated hour can be saved as printed", () => {
  const { save, time } = open();
  time.now = Date.parse("2026-10-25T01:45:00+02:00");
  const result = save({ ...vet, dueAt: "2026-10-25T14:30:00+01:00", settledBy: null });
  if (!("reason" in result)) throw new Error("Expected the possible times");
  const choices = result.reason.split("could mean ")[1]!.split(". Ask")[0]!.split(" or ");
  expect(choices).toEqual([
    "2026-10-25T02:30:00+02:00",
    "2026-10-25T02:30:00+01:00",
    "2026-10-25T14:30:00+01:00",
  ]);
  for (const dueAt of choices)
    expect(save({ ...vet, title: dueAt, dueAt, settledBy: dueAt }, dueAt)).toMatchObject({
      saved: true,
    });
});

test("one with the title of another is saved only if both should ring", () => {
  const { clock, save } = open();
  save(vet);
  const [first] = clock.list().reminders;
  const later = { ...vet, title: "call the vet", dueAt: "2030-01-03T19:00:00+01:00" };

  expect(save(later, "second")).toEqual({
    kind: "denied",
    reason:
      "Nothing was saved. They have one with this title for Thursday, 3 January 2030 at 18:00: " +
      `reminderId ${first!.id}, revision 1. If they mean that one, use change_reminder. If both ` +
      "should ring, save it as 'another'.",
  });
  expect(save({ ...later, asksFor: "another" }, "third")).toMatchObject({ saved: true });
  expect(clock.list().reminders).toHaveLength(2);
});

test("one with the title of a paused one at another time is not saved beside it", () => {
  const { clock, save } = open();
  save(vet);
  const [first] = clock.list().reminders;
  clock.update(first!.id, { revision: first!.revision, enabled: false });

  expect(save({ ...vet, dueAt: "2030-01-03T19:00:00+01:00" }, "second")).toMatchObject({
    kind: "denied",
    reason: expect.stringContaining(
      `at 18:00, paused: reminderId ${first!.id}, revision ${first!.revision + 1}.`,
    ),
  });
  expect(clock.list().reminders).toBeEmpty();
});

test("a retry of the same request saves one reminder", () => {
  const { clock, save } = open();
  expect(save(vet)).toMatchObject({ saved: true });
  expect(save(vet)).toMatchObject({ saved: true });
  expect(save(vet, "voice:2")).toMatchObject({ saved: true });
  expect(clock.list().reminders).toHaveLength(1);
  // Another time, or another thing at the same time, is another reminder.
  expect(
    save({ ...vet, title: "Call the plumber", dueAt: "2030-01-03T19:00:00+01:00" }, "voice:3"),
  ).toMatchObject({
    saved: true,
  });
  expect(save({ ...vet, title: "Feed the cat" }, "voice:4")).toMatchObject({ saved: true });
  expect(clock.list().reminders).toHaveLength(3);
});

test("one more with the same title and time is not said to be saved", () => {
  const { clock, save } = open();
  save(vet);
  const another = { ...vet, asksFor: "another" };
  expect(save(another, "voice:2")).toEqual({
    kind: "denied",
    reason:
      'Nothing more was saved. They already have "Call the vet" for Thursday, 3 January 2030 at ' +
      "18:00, and two with the same title and time are kept as one. A second one needs another " +
      "title or another time.",
  });
  expect(clock.list().reminders).toHaveLength(1);

  // What the refusal names does make a second one, and a retry of that is no further one.
  const minuteLater = { ...another, dueAt: "2030-01-03T18:01:00+01:00" };
  expect(save(minuteLater, "voice:3")).toMatchObject({ saved: true });
  expect(save(minuteLater, "voice:3")).toMatchObject({ saved: true });
  expect(clock.list().reminders).toHaveLength(2);
});

test("a paused twin does not count as saved", () => {
  const { clock, save } = open();
  save(vet);
  const [paused] = clock.list().reminders;
  clock.update(paused!.id, { revision: paused!.revision, enabled: false });
  expect(clock.list().reminders).toEqual([]);
  expect(save(vet, "voice:2")).toMatchObject({ saved: true });
  expect(clock.list().reminders).toMatchObject([{ title: "Call the vet" }]);
});

test.each([
  ["a time that has passed", { dueAt: "2030-01-03T17:00:00+01:00" }, "It is now"],
  ["this very moment", { dueAt: "2030-01-03T17:20:00+01:00" }, "already passed"],
  // Summer time starts on 31 March 2030, when 02:30 does not exist.
  ["the offset of the other season", { dueAt: "2030-07-01T18:00:00+01:00" }, "T19:00:00"],
  ["an hour the clocks skip", { dueAt: "2030-03-31T02:30:00+01:00" }, "T03:30:00"],
  ["UTC written for a local time", { dueAt: "2030-01-03T18:00:00Z" }, "T19:00:00"],
  ["no offset", { dueAt: "2030-01-03T18:00:00" }, "Nothing was saved"],
  ["a zone that is only an offset", { timezone: "+01:00" }, "named IANA time zone"],
  ["a repeat", { cron: "0 18 * * *" }, "cron"],
  ["no title", { title: " " }, "Nothing was saved"],
  [
    "a bare hour that comes round twice today",
    { dueAt: "2030-01-04T08:00:00+01:00", settledBy: null },
    "Friday, 4 January 2030 at 08:00 or Friday, 4 January 2030 at 20:00",
  ],
  [
    "the later half of the day picked for a bare hour",
    { dueAt: "2030-01-04T20:00:00+01:00", settledBy: null },
    "at 08:00 or",
  ],
  ["a bare hour that has passed", { dueAt: "2030-01-03T05:00:00+01:00", settledBy: null }, "It is"],
  ["one they speak of as theirs", { asksFor: "existing" }, "use change_reminder"],
  ["no word on whether it is a new one", { asksFor: undefined }, "asksFor"],
  ["no word on what settles the time", { settledBy: undefined }, "settledBy"],
])("saves nothing for %s and says why", (_name, change, reason) => {
  const { clock, save } = open();
  const result = save({ ...vet, ...change });
  expect(result).toMatchObject({ kind: "denied" });
  expect("reason" in result && result.reason).toStartWith("Nothing was saved.");
  expect("reason" in result && result.reason).toContain(reason);
  expect(clock.list().reminders).toEqual([]);
});

test("either side of a repeated hour is a real time", () => {
  const { clock, save } = open();
  for (const [index, offset] of ["+02:00", "+01:00"].entries())
    expect(
      save(
        { ...vet, title: `Reset clock ${index}`, dueAt: `2030-10-27T02:30:00${offset}` },
        `voice:${index}`,
      ),
    ).toMatchObject({ saved: true });
  expect(
    clock
      .list()
      .reminders.map(({ dueAt }) => dueAt)
      .toSorted(),
  ).toEqual(["2030-10-27T00:30:00.000Z", "2030-10-27T01:30:00.000Z"]);
});

test("comes due once at the saved instant, after a restart and in another time zone", () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-voice-reminder-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ledger.sqlite");
  const first = open(path);
  expect(first.save(vet)).toMatchObject({ saved: true });
  first.clock.stop();
  first.ledger.close();

  const zone = process.env.TZ;
  process.env.TZ = "America/New_York";
  cleanups.push(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const { clock, time, ledger } = open(path);
  time.now = Date.parse("2030-01-03T16:59:59.999Z");
  clock.start();
  expect(clock.list().items).toEqual([]);
  time.now = Date.parse("2030-01-03T17:00:00.000Z");
  clock.changed();
  clock.changed();
  expect(clock.list().items).toMatchObject([
    { title: "Call the vet", dueAt: "2030-01-03T17:00:00.000Z", timezone: "Europe/Madrid" },
  ]);
  expect(ledger.reminders.scheduled()).toEqual([]);
});

test.each(["desktop", "android"] as const)(
  "the owner's own request on %s, typed or on their call, is saved without a card",
  async (owner) => {
    const phoneCalls = new Set<string>();
    await using fixture = toolService(
      { isPhoneCallSession: (sessionId) => phoneCalls.has(sessionId) },
      "Remind me tomorrow to call the vet",
    );
    const { ledger, service } = fixture;
    const client = await fixture.connect("owner", owner, { reminderCreateCards: 1 });
    const bind = (trigger: "user" | "read-only", voice: boolean, outside = false) =>
      service.bindOperatorTools(
        fixture.scope("owner"),
        trigger,
        Promise.resolve(true),
        () => true,
        undefined,
        undefined,
        false,
        voice,
        outside ? { trustTier: "external_phone", authState: "external_public" } : undefined,
      )!;
    const dueAt = `${new Date(Date.now() + 86_400_000).toISOString().slice(0, 19)}Z`;
    const args = {
      title: "Call the vet",
      dueAt,
      timezone: "UTC",
      settledBy: "tomorrow at this time",
      asksFor: "new",
    };
    const tryIt = async (tools: ReturnType<typeof bind>, toolCallId = "save") => ({
      offered: tools.tools.some(({ name }) => name === saveReminderTool.name),
      result: await tools.invoke(saveReminderTool.name, args, { toolCallId }),
    });

    const refused = [bind("read-only", false), bind("read-only", true, true)];
    phoneCalls.add("owner");
    refused.push(bind("read-only", true));
    phoneCalls.clear();
    for (const tools of refused)
      expect(await tryIt(tools)).toMatchObject({ offered: false, result: { kind: "denied" } });
    expect(ledger.reminders.scheduled()).toEqual([]);
    // A wake has nothing about reminders. On a call with somebody else she can look at them alone.
    const [wake, ...calls] = refused.map(({ tools }) =>
      tools.map(({ name }) => name).filter((name) => name.includes("reminder")),
    );
    expect(wake).toEqual([]);
    expect(calls).toEqual([["list_reminders"], ["list_reminders"]]);

    for (const [trigger, voice] of [
      ["user", false],
      ["read-only", true],
    ] as const) {
      expect(await tryIt(bind(trigger, voice), trigger)).toMatchObject({
        offered: true,
        result: { saved: true, title: "Call the vet" },
      });
      const [saved] = ledger.reminders.scheduled();
      expect(saved).toMatchObject({ title: "Call the vet" });
      ledger.reminders.cancel(saved!.id, Date.now());
    }
    expect(client.messages.filter(({ type }) => type.startsWith("reminder."))).toEqual([]);
  },
);
