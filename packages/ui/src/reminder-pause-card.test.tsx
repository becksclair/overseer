import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReminderPauseCard } from "./reminder-pause-card.tsx";

const pending = {
  state: "pending" as const,
  approvalId: "daemon:reminder:synthetic",
  taskId: "task-1",
  reminderId: "00000000-0000-4000-8000-000000000001",
  title: "Synthetic stretch break",
  kind: "recurring" as const,
  timezone: "Europe/Madrid",
  cron: "0 9 * * *",
  nextDueAt: "2026-12-11T08:00:00.000Z",
  createdAt: "2026-12-01T10:30:00.000Z",
  sameTitleCount: 2,
  expiresAt: Date.now() + 60_000,
};

test("a pending pause shows the exact slot and schedule in the reminder's zone", () => {
  const html = renderToStaticMarkup(<ReminderPauseCard pause={pending} respond={async () => {}} />);
  expect(html).toContain("Synthetic stretch break");
  // 08:00Z is 09:00 in Madrid in December.
  expect(html).toMatch(/9:00[^<]*\(Europe\/Madrid\)/);
  expect(html).toContain("<code>0 9 * * *</code> (Europe/Madrid)");
  expect(html).toContain("2 other reminders have this title.");
  expect(html).toContain(">Pause</button>");
  expect(html).toContain(">Keep</button>");
});

test("a resolved pause shows only its outcome", () => {
  const html = renderToStaticMarkup(
    <ReminderPauseCard
      pause={{ state: "resolved", approvalId: pending.approvalId, outcome: "stale" }}
      respond={async () => {}}
    />,
  );
  expect(html).toContain("changed or came due");
  expect(html).not.toContain("<button");
});

const render = (nextDueAt: string) =>
  renderToStaticMarkup(
    <ReminderPauseCard pause={{ ...pending, nextDueAt }} respond={async () => {}} />,
  );

test("the slot keeps its UTC offset across a clock change and any seconds it was set to", () => {
  // Both are 02:30 in Madrid on the night clocks go back.
  const summer = render("2026-10-25T00:30:00.000Z");
  const winter = render("2026-10-25T01:30:00.000Z");
  expect(summer).toContain("GMT+2");
  expect(winter).toContain("GMT+1");
  expect(render("2026-12-11T08:00:05.250Z")).toContain("9:00:05.250");
});

test("namesakes with the same schedule are told apart by creation instant and ID", () => {
  const card = (reminderId: string, createdAt: string) =>
    renderToStaticMarkup(
      <ReminderPauseCard pause={{ ...pending, reminderId, createdAt }} respond={async () => {}} />,
    );
  const first = card("00000000-0000-4000-8000-000000000001", "2026-12-01T10:30:00.000Z");
  const second = card("00000000-0000-4000-8000-000000000002", "2026-12-01T14:30:00.000Z");
  const twin = card("00000000-0000-4000-8000-000000000003", "2026-12-01T10:30:00.000Z");
  expect(first).not.toBe(second);
  expect(first).toContain("11:30");
  expect(second).toContain("3:30");
  expect(first).not.toBe(twin);
  expect(twin).toContain("<code>00000000-0000-4000-8000-000000000003</code>");
  // A reminder with no namesake keeps the quiet date-only line and no ID.
  const alone = renderToStaticMarkup(
    <ReminderPauseCard pause={{ ...pending, sameTitleCount: 0 }} respond={async () => {}} />,
  );
  expect(alone).not.toContain(pending.reminderId);
  expect(alone).toContain("Dec 1, 2026</dd>");
});

test("a one-off pause warns that it can't be resumed after its time", () => {
  const html = renderToStaticMarkup(
    <ReminderPauseCard
      pause={{ ...pending, kind: "once", cron: undefined, sameTitleCount: 0 }}
      respond={async () => {}}
    />,
  );
  expect(html).toContain("until its time passes; after that, create a new one.");
});
