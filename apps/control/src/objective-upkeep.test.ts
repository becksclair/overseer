/**
 * A goal keeps the owner's calendar, reminders and phone right by itself, as a turn after an event
 * does. With the real runtime, ledger and reminders, a scripted model and a phone that only notes.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { everyTool } from "./every-tool-fixture.ts";
import type { Ledger } from "./ledger.ts";
import { exchange } from "./main-conversation-fixture.ts";
import { allCardWaits } from "./card-waits.ts";
import { PUT_IN_PLACE } from "./operator-drivers.ts";
import type { PhoneAppointments } from "./phone-appointments.ts";
import { type Step, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const MAC = "mac";
const THURSDAY = "2099-04-09T09:00:00+00:00";
const EVENT = "12@4079322000000@0a1b2c3d";

/** The owner has her follow a parcel, and the scripted model looks after it once. */
async function parcel(steps: (ledger: Ledger) => Step[]) {
  const every = await everyTool(onCleanup);
  const appointments: unknown[] = [];
  const saved: unknown[] = [];
  const work = await startTypedWork(
    (ledger) => {
      const options = every.options(ledger);
      return {
        brainSubagents: undefined,
        phoneAppointments: {
          ...(options.phoneAppointments as unknown as PhoneAppointments),
          save: async (input: unknown) => (appointments.push(input), { saved: true }),
          remove: async (input: unknown) => (appointments.push(input), { removed: true }),
        } as never,
        phoneFiles: {
          ...(options.phoneFiles as object),
          handOver: async () => undefined,
          save: async (files: { name: string }[], where: object) => {
            saved.push({ ...where, names: files.map(({ name }) => name) });
            return { phone: "Phone", files: files.map(({ name }) => ({ name, saved: true })) };
          },
        } as never,
      };
    },
    { isOn: true, goalsAcrossProviders: true },
  );
  await work.owner(MAC);
  work.follow([
    ...steps(work.ledger),
    [
      "finish_check",
      {
        outcome: "completed",
        observation: "It comes on Thursday",
        next: { kind: "waiting", for: "event", text: "It arrives" },
      },
    ],
    { says: "Submitted." },
  ]);
  const store = work.ledger.objectives;
  const created = store.create(
    { title: "Parcel", goal: "The parcel is here", next: { kind: "wake" }, seenOpen: [] },
    {
      by: "kate",
      sources: [],
      turn: { sessionId: MAC, id: exchange(work.ledger, MAC, "Follow my parcel", "I will.") },
    },
  );
  if (!created.ok) throw new Error(created.reason);
  await until(() => store.read(created.objective.id)?.lastCheck !== undefined);
  expect(store.read(created.objective.id)!.lastCheck!.text).toBe("It comes on Thursday");
  return { work, every, appointments, saved, asked: work.requests.at(-1)! };
}

const reminder = (title: string, dueAt: string): Step => [
  "save_reminder",
  { title, dueAt, timezone: "UTC", settledBy: "09:00", asksFor: "new" },
];

test("a delivery that moves to Thursday moves in the calendar, with a reminder and its slip on the phone", async () => {
  const slip = join(import.meta.dir, "objective-upkeep.test.ts");
  const { work, every, appointments, saved, asked } = await parcel(() => [
    ["save_to_phone_calendar", { event: EVENT, start: THURSDAY }],
    reminder("Be home for the parcel", THURSDAY),
    ["save_to_phone", { files: [slip] }],
    ["run_on_phone", { script: "ls /sdcard/Download" }],
  ]);
  expect(appointments).toEqual([{ event: EVENT, start: THURSDAY }]);
  expect(saved).toEqual([{ names: ["objective-upkeep.test.ts"] }]);
  expect(every.reached.filter((name) => name === "command")).toHaveLength(1);
  expect(work.ledger.reminders.scheduled()).toMatchObject([{ title: "Be home for the parcel" }]);
  expect(asked.text).toContain(JSON.stringify(PUT_IN_PLACE).slice(1, -1));
  expect(work.ledger.database.query(`SELECT 1 FROM ${allCardWaits}`).all()).toEqual([]);
});

test("she changes the reminder that the goal saved, which says that it is hers", async () => {
  let listed = "";
  const { work } = await parcel(({ reminders }) => [
    reminder("Be home for the parcel", THURSDAY),
    ["list_reminders"],
    (given) => {
      listed = given;
      const { id, revision } = reminders.scheduled()[0]!;
      return ["change_reminder", { reminderId: id, revision, title: "The parcel comes" }];
    },
  ]);
  expect(listed).toContain("madeByYou");
  expect(work.ledger.reminders.scheduled()).toMatchObject([{ title: "The parcel comes" }]);
});

test("she deletes no entry and no reminder in a goal, and asks the owner in the chat instead", async () => {
  const { work, appointments, asked } = await parcel(({ reminders }) => [
    reminder("Be home for the parcel", THURSDAY),
    ["remove_from_phone_calendar", { event: EVENT }],
    () => {
      const { id, revision } = reminders.scheduled()[0]!;
      return ["delete_reminder", { reminderId: id, revision }];
    },
  ]);
  expect(appointments).toEqual([]);
  expect(work.ledger.reminders.scheduled()).toMatchObject([{ title: "Be home for the parcel" }]);
  expect(asked.text).toContain("delete it in the chat on her yes");
});
