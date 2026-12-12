import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { movedSlots, ReminderMoveCard } from "./reminder-move-card.tsx";

const pending = {
  state: "pending" as const,
  approvalId: "daemon:reminder-move:synthetic",
  taskId: "task-1",
  reminderId: "00000000-0000-4000-8000-000000000001",
  title: "Synthetic  dentist call",
  timezone: "America/New_York",
  fromDueAt: "2030-01-03T14:30:00.000Z",
  toDueAt: "2030-01-03T16:00:00.000Z",
  createdAt: "2030-01-01T12:00:00.000Z",
  sameTitleCount: 0,
  expiresAt: Date.now() + 60_000,
};
const render = (overrides: Partial<typeof pending> = {}) =>
  renderToStaticMarkup(
    <ReminderMoveCard move={{ ...pending, ...overrides }} respond={async () => {}} />,
  );
const slots = (fromDueAt: string, toDueAt: string, timezone = "America/New_York") =>
  movedSlots({ fromDueAt, toDueAt, timezone });

test("a pending move shows the exact title, both times in the reminder's zone, and Allow once or Deny", () => {
  const html = render();
  expect(html).toContain('<dd class="action-approval-card__verbatim">Synthetic  dentist call</dd>');
  // 14:30Z and 16:00Z are 09:30 and 11:00 in New York in January.
  expect(html).toMatch(/<dt>From<\/dt><dd>[^<]*9:30[^<]*GMT-5[^<]*\(America\/New_York\)/);
  expect(html).toMatch(/<dt>To<\/dt><dd>[^<]*11:00[^<]*GMT-5[^<]*\(America\/New_York\)/);
  expect(html).toContain("It fires once, at the new time");
  expect(html).toContain(">Allow once</button>");
  expect(html).toContain(">Deny</button>");
  expect(html).not.toContain("<dt>ID</dt>");
});

test("distinct instants always read differently, across the fall-back hour and within a minute", () => {
  // Both are 01:30 in New York on the night clocks go back.
  const fallBack = slots("2030-11-03T05:30:00.000Z", "2030-11-03T06:30:00.000Z");
  expect(fallBack.from).toContain("GMT-4");
  expect(fallBack.to).toContain("GMT-5");
  for (const [from, to] of [
    ["2030-11-03T05:30:00.000Z", "2030-11-03T06:30:00.000Z"],
    ["2030-01-03T14:30:00.000Z", "2030-01-03T14:30:05.000Z"],
    ["2030-01-03T14:30:05.000Z", "2030-01-03T14:30:05.250Z"],
    ["2030-01-03T14:30:00.000Z", "2030-01-03T14:30:00.001Z"],
  ] as const) {
    const shown = slots(from, to);
    expect([from, to, shown.from === shown.to]).toEqual([from, to, false]);
  }
  expect(slots("2030-01-03T14:30:05.250Z", "2030-01-03T16:00:00.000Z").from).toContain(
    "9:30:05.250",
  );
});

test("namesakes show the reminder's ID and exact creation time", () => {
  const html = render({ sameTitleCount: 1 });
  expect(html).toContain("<dt>ID</dt><dd><code>00000000-0000-4000-8000-000000000001</code>");
  expect(html).toContain("1 other reminder has this title.");
});

test("a resolved move shows only its outcome", () => {
  for (const [outcome, text] of [
    ["moved", "Reminder moved."],
    ["stale", "changed or came due"],
    ["indeterminate", "Outcome unknown"],
  ] as const) {
    const html = renderToStaticMarkup(
      <ReminderMoveCard
        move={{ state: "resolved", approvalId: pending.approvalId, outcome }}
        respond={async () => {}}
      />,
    );
    expect(html).toContain(text);
    expect(html).not.toContain("Allow once");
  }
});
