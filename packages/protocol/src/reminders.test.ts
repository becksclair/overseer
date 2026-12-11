import { expect, test } from "bun:test";
import { reminderAckPath, reminderListResponseSchema } from "./index.ts";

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

test("acknowledges an item by its lowercase ID only", () => {
  expect(reminderAckPath(item.id.toUpperCase())).toBe(`/v1/reminder-items/${item.id}/ack`);
  expect(() => reminderAckPath("../v1/reminders")).toThrow();
});
