import { expect, test } from "bun:test";
import { reminderAckPath, reminderListResponseSchema, reminderResumeRequest } from "./index.ts";

const item = {
  id: "0b6c3c56-2f7f-4d3c-9d0f-1f1c2a3b4c5d",
  reminderId: "7e1f0c2a-1b2c-4d3e-8f90-a1b2c3d4e5f6",
  title: "Stretch",
  dueAt: "2026-12-11T07:00:00.000Z",
  timezone: "America/Los_Angeles",
  firedAt: "2026-12-11T07:05:00.000Z",
  overdue: true,
};

test("parses the daemon's reminder list with the original due time", () => {
  expect(reminderListResponseSchema.parse({ reminders: [], items: [item] }).items).toEqual([item]);
  expect(() =>
    reminderListResponseSchema.parse({ reminders: [], items: [{ ...item, dueAt: "later" }] }),
  ).toThrow();
});

const oneShot = {
  id: "1d2c3b4a-5e6f-4a1b-8c2d-3e4f5a6b7c8d",
  title: "Call the vet",
  dueAt: "2026-12-12T09:00:00.000Z",
  timezone: "Europe/Oslo",
  createdAt: "2026-12-11T07:00:00.000Z",
};

test("an older daemon's one-shot reminders and items still parse, as one-shots", () => {
  expect<unknown>(
    reminderListResponseSchema.parse({ reminders: [oneShot], items: [item] }),
  ).toEqual({
    reminders: [{ ...oneShot, kind: "once" }],
    pausedReminders: [],
    items: [item],
  });
});

test("keeps recurring definitions, run state and missed-slot counts", () => {
  const recurring = {
    ...oneShot,
    kind: "recurring",
    revision: 3,
    runCount: 12,
    lastFiredAt: "2026-12-11T08:00:00.000Z",
    cron: "0 9 * * 1-5",
    missedRunPolicy: "run_once",
  };
  const once = { ...oneShot, kind: "once", revision: 1, runCount: 0 };
  const coalesced = { ...item, missedSlots: 1000, missedSlotsLowerBound: true, manual: true };
  expect<unknown>(
    reminderListResponseSchema.parse({
      reminders: [recurring, once],
      items: [coalesced, { ...item, missedSlots: 0 }],
    }),
  ).toEqual({
    reminders: [recurring, once],
    pausedReminders: [],
    items: [coalesced, { ...item, missedSlots: 0 }],
  });
  // A reminder this client cannot read (malformed, or a kind or policy from a newer daemon) is
  // left out, and the items alongside it still parse.
  for (const unreadable of [
    { ...recurring, cron: undefined },
    { ...recurring, missedRunPolicy: "sometimes" },
    { ...recurring, kind: "weekly" },
    { ...once, runCount: -1 },
    null,
  ])
    expect<unknown>(
      reminderListResponseSchema.parse({ reminders: [unreadable, once], items: [item] }),
    ).toEqual({ reminders: [once], pausedReminders: [], items: [item] });
  expect(() =>
    reminderListResponseSchema.parse({ reminders: [], items: [{ ...item, missedSlots: 1.5 }] }),
  ).toThrow();
});

test("keeps paused reminders apart, with a due time only on one-shots", () => {
  const pausedAt = "2026-12-11T08:00:00.000Z";
  const pausedOnce = { ...oneShot, kind: "once", revision: 2, runCount: 0, pausedAt };
  const pausedDaily = {
    ...oneShot,
    dueAt: undefined,
    kind: "recurring",
    revision: 2,
    runCount: 4,
    cron: "0 9 * * *",
    missedRunPolicy: "coalesce",
    pausedAt,
  };
  delete pausedDaily.dueAt;
  expect<unknown>(
    reminderListResponseSchema.parse({
      reminders: [],
      pausedReminders: [pausedOnce, pausedDaily, { ...pausedOnce, dueAt: undefined }],
      items: [item],
    }),
  ).toEqual({ reminders: [], pausedReminders: [pausedOnce, pausedDaily], items: [item] });
});

test("acknowledges an item by its lowercase ID only", () => {
  expect(reminderAckPath(item.id.toUpperCase())).toBe(`/v1/reminder-items/${item.id}/ack`);
  expect(() => reminderAckPath("../v1/reminders")).toThrow();
});

test("resumes exactly the shown reminder at its shown revision", () => {
  const id = "6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5";
  expect(reminderResumeRequest(id.toUpperCase(), 3)).toEqual({
    path: `/v1/reminders/${id}`,
    body: { revision: 3, enabled: true },
  });
  expect(() => reminderResumeRequest("../v1/reminders", 3)).toThrow();
  for (const revision of [0, -1, 1.5, Number.NaN])
    expect(() => reminderResumeRequest(id, revision)).toThrow();
});
