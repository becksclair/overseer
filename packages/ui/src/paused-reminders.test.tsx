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

function harness(results: ResumeResult[]) {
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
    resumer: new ReminderResumer(actions),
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
  // Titles that don't repeat stay uncluttered.
  expect(html).not.toContain(daily.id);
});

test("namesakes show their creation instant and ID", () => {
  const html = render([daily, twin]);
  expect(html).toContain(`<code>${daily.id}</code>`);
  expect(html).toContain(`<code>${twin.id}</code>`);
  expect(html).toContain("11:30");
  expect(html).toContain("3:30");
});

test("a one-off whose time passed offers no resume and says to create a new one", () => {
  const html = render([past]);
  expect(html).toContain("Its time has passed. Create a new reminder instead.");
  expect(html).not.toContain('aria-label="Resume');
});

test("resume sends the shown revision once, ignores a second click in flight, then refreshes", async () => {
  const h = harness([{ ok: true }, { ok: true }]);
  const first = h.resumer.resume(daily.id, 4);
  expect(h.resumer.state.busy).toBe(daily.id);
  await h.resumer.resume(twin.id, 4);
  await h.resumer.resume(daily.id, 4);
  expect(h.calls).toEqual([[daily.id, 4]]);
  expect(h.refreshes()).toBe(0);
  h.settle();
  await first;
  expect(h.resumer.state).toEqual({ messages: new Map() });
  expect(h.refreshes()).toBe(1);
});

test("a stale, missing, expired or unconfirmed resume is explained, never resent, and refreshed", async () => {
  const cases: Array<[ResumeResult, string]> = [
    [
      { ok: false, status: 409, message: "Reminder is at revision 5" },
      "changed since it was shown",
    ],
    [{ ok: false, status: 404, message: "No scheduled reminder" }, "no longer exists"],
    [
      { ok: false, status: 400, message: "dueAt has passed; create a new reminder instead" },
      "Create a new reminder instead",
    ],
    [{ ok: false, message: "control request failed" }, "Couldn't confirm the resume"],
  ];
  for (const [result, text] of cases) {
    const h = harness([result]);
    const pending = h.resumer.resume(daily.id, 4);
    h.settle();
    await pending;
    expect(h.calls).toEqual([[daily.id, 4]]);
    expect(h.refreshes()).toBe(1);
    expect(h.resumer.state.busy).toBeUndefined();
    expect(h.resumer.state.messages.get(daily.id)).toContain(text);
    expect(render([daily], h.resumer)).toContain('role="alert"');
  }
});

test("a thrown transport error counts as unconfirmed", async () => {
  const resumer = new ReminderResumer({
    resume: async () => {
      throw new Error("offline");
    },
    refresh: () => {},
  });
  await resumer.resume(daily.id, 4);
  expect(resumer.state.messages.get(daily.id)).toContain("Couldn't confirm");
});
