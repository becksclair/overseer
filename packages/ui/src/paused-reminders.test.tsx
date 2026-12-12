import type { PausedReminder } from "@overseer/protocol";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PausedReminders,
  ReminderResumer,
  type PausedRemindersActions,
  type ResumeResult,
} from "./paused-reminders.tsx";

const NOW = Date.parse("2026-12-12T08:00:00.000Z");
const base = {
  timezone: "Europe/Madrid",
  createdAt: "2026-12-01T10:30:00.000Z",
  pausedAt: "2026-12-10T09:15:00.000Z",
  revision: 4,
  runCount: 2,
};
const daily: PausedReminder = {
  ...base,
  id: "00000000-0000-4000-8000-000000000001",
  title: "Synthetic stretch break",
  kind: "recurring",
  cron: "0 9 * * *",
  missedRunPolicy: "coalesce",
};
const twin: PausedReminder = {
  ...daily,
  id: "00000000-0000-4000-8000-000000000002",
  createdAt: "2026-12-01T14:30:00.000Z",
};
const soon: PausedReminder = {
  ...base,
  id: "00000000-0000-4000-8000-000000000003",
  title: "Synthetic call",
  kind: "once",
  dueAt: "2026-12-12T18:00:00.000Z",
};
const past: PausedReminder = {
  ...soon,
  id: "00000000-0000-4000-8000-000000000004",
  dueAt: "2026-12-11T18:00:00.000Z",
};

function harness(results: ResumeResult[], now = NOW) {
  const calls: Array<[string, number]> = [];
  let refreshes = 0;
  const pending: Array<() => void> = [];
  const actions: PausedRemindersActions = {
    resume: (id, revision) => {
      calls.push([id, revision]);
      const result = results.shift()!;
      return new Promise((resolve) => pending.push(() => resolve(result)));
    },
    refresh: () => void refreshes++,
  };
  return {
    resumer: new ReminderResumer(actions, () => now),
    calls,
    refreshes: () => refreshes,
    settle: () => pending.shift()!(),
  };
}

const render = (reminders: PausedReminder[], resumer = harness([]).resumer) =>
  renderToStaticMarkup(<PausedReminders reminders={reminders} resumer={resumer} now={NOW} />);

test("renders nothing when no reminder is paused", () => {
  expect(render([])).toBe("");
});

test("lists every paused reminder with its schedule, zone and a resume control", () => {
  const many = Array.from({ length: 7 }, (_, index) => ({
    ...daily,
    id: `00000000-0000-4000-8000-00000000010${index}`,
    title: `Synthetic reminder ${index}`,
  }));
  const html = render([...many, soon]);
  expect(html).toContain("Paused reminders (8)");
  expect(html.match(/data-paused-reminder=/g)).toHaveLength(8);
  expect(html).toContain("Repeats <code>0 9 * * *</code> (Europe/Madrid)");
  expect(html).toMatch(/Due Dec 12, 2026[^<]*7:00\s?PM GMT\+1 \(Europe\/Madrid\)/);
  expect(html.match(/aria-label="Resume /g)).toHaveLength(8);
  // Titles that don't repeat stay uncluttered: no ID is shown.
  for (const { id } of [...many, soon]) expect(html).not.toContain(`<code>${id}</code>`);
});

test("namesakes show their creation instant and ID", () => {
  const html = render([daily, twin]);
  expect(html).toContain(`<code>${daily.id}</code>`);
  expect(html).toContain(`<code>${twin.id}</code>`);
  expect(html).toContain("11:30");
  expect(html).toContain("3:30");
});

test("a one-off whose time passed, or a row without a revision, offers no resume", () => {
  const html = render([past]);
  expect(html).toContain("Its time has passed. Create a new reminder instead.");
  expect(html).not.toContain('aria-label="Resume');
  const { revision: _revision, ...unversioned } = daily;
  expect(render([unversioned as PausedReminder])).not.toContain('aria-label="Resume');
});

test("resume sends the shown revision once, ignores a second click in flight, then refreshes", async () => {
  const h = harness([{ ok: true }, { ok: true }]);
  const first = h.resumer.resume(daily);
  expect(h.resumer.state.busy).toBe(daily.id);
  await h.resumer.resume(twin);
  await h.resumer.resume(daily);
  expect(h.calls).toEqual([[daily.id, 4]]);
  expect(h.refreshes()).toBe(0);
  h.settle();
  await first;
  expect(h.resumer.state.busy).toBeUndefined();
  expect(h.resumer.state.notice).toEqual({
    tone: "status",
    text: "“Synthetic stretch break” resumed.",
  });
  expect(h.refreshes()).toBe(1);
});

test("a failed or unconfirmed resume is explained above the list, even once its row is gone", async () => {
  const cases: Array<[ResumeResult, string]> = [
    [
      { ok: false, status: 409, message: "Reminder is at revision 5" },
      "changed since it was shown",
    ],
    [{ ok: false, status: 404, message: "No scheduled reminder" }, "no longer exists"],
    [{ ok: false, status: 410, message: "Gone" }, "no longer exists"],
    [
      { ok: false, status: 400, message: "dueAt has passed; create a new reminder instead" },
      "Create a new reminder instead",
    ],
    [{ ok: false, message: "control request failed" }, "confirm whether"],
  ];
  for (const [result, text] of cases) {
    const h = harness([result]);
    const pending = h.resumer.resume(daily);
    h.settle();
    await pending;
    expect(h.calls).toEqual([[daily.id, 4]]);
    expect(h.refreshes()).toBe(1);
    expect(h.resumer.state).toEqual({
      notice: { tone: "alert", text: expect.stringContaining(text) },
    });
    // The refresh removed the row; the explanation stays.
    const html = render([], h.resumer);
    expect(html).toContain('role="alert"');
    expect(html).toContain(text);
    h.resumer.dismiss();
    expect(render([], h.resumer)).toBe("");
  }
});

test("an unconfirmed result doesn't claim the list shows the outcome", async () => {
  const resumer = new ReminderResumer({
    resume: async () => {
      throw new Error("offline");
    },
    refresh: () => {},
  });
  await resumer.resume(daily);
  expect(resumer.state.notice?.text).toBe(
    "Couldn't confirm whether “Synthetic stretch break” resumed. Check the list before trying again.",
  );
});

test("a one-off that reached its time while shown is refused without sending", async () => {
  const h = harness([{ ok: true }], Date.parse(soon.dueAt));
  await h.resumer.resume(soon);
  expect(h.calls).toEqual([]);
  expect(h.resumer.state.notice?.text).toContain("its time has passed");
});

test("a list read that began before a resume settled is discarded", async () => {
  const h = harness([{ ok: true }]);
  const beforeResume = h.resumer.beginRead();
  const pending = h.resumer.resume(daily);
  const duringResume = h.resumer.beginRead();
  h.settle();
  await pending;
  expect(h.resumer.isCurrentRead(beforeResume)).toBe(false);
  expect(h.resumer.isCurrentRead(duringResume)).toBe(false);
  expect(h.resumer.isCurrentRead(h.resumer.beginRead())).toBe(true);
});
