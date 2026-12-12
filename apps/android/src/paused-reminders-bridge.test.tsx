import type { PausedReminder } from "@overseer/protocol";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentType } from "react";
import { resumeThroughBridge, type NativeResume } from "./reminder-resume.ts";

type Resumer = {
  resume(reminder: PausedReminder): Promise<void>;
  beginRead(): number;
  isCurrentRead(token: number): boolean;
};

// The shared panel the Android app mounts, driven through the Android bridge callback. It is
// loaded by URL because the Android project only reaches packages/ui through its public entry.
const { PausedReminders, ReminderResumer } = (await import(
  new URL("../../../packages/ui/src/paused-reminders.tsx", import.meta.url).href
)) as {
  PausedReminders: ComponentType<{ reminders: PausedReminder[]; resumer: Resumer; now: number }>;
  ReminderResumer: new (
    actions: {
      resume(id: string, revision: number): ReturnType<typeof resumeThroughBridge>;
      refresh(): void;
    },
    now: () => number,
  ) => Resumer;
};

const NOW = Date.parse("2026-12-12T08:00:00.000Z");
const call: PausedReminder = {
  id: "00000000-0000-4000-8000-000000000003",
  title: "Synthetic call",
  kind: "once",
  dueAt: "2026-12-12T18:00:00.000Z",
  timezone: "America/New_York",
  createdAt: "2026-12-01T10:30:00.000Z",
  pausedAt: "2026-12-10T09:15:00.000Z",
  revision: 4,
};

function android(outcome: { code?: string }, connected = true) {
  const sent: unknown[] = [];
  let refreshes = 0;
  const native: NativeResume = async (options) => {
    sent.push(options);
    if (outcome.code) throw Object.assign(new Error("Request failed"), { code: outcome.code });
    return {};
  };
  const resumer = new ReminderResumer(
    {
      resume: (id, revision) => resumeThroughBridge(native, connected, id, revision),
      refresh: () => void refreshes++,
    },
    () => NOW,
  );
  const shown = () =>
    renderToStaticMarkup(<PausedReminders reminders={[call]} resumer={resumer} now={NOW} />);
  return { resumer, sent, refreshes: () => refreshes, shown };
}

test("a confirmed resume sends the shown ID and revision once and re-reads", async () => {
  const phone = android({});
  await phone.resumer.resume(call);
  expect(phone.sent).toEqual([{ reminderId: call.id, revision: 4 }]);
  expect(phone.refreshes()).toBe(1);
  expect(phone.shown()).toContain("“Synthetic call” resumed.");
});

test("a stale revision is refused with the changed notice and nothing is resent", async () => {
  const phone = android({ code: "HTTP_409" });
  await phone.resumer.resume(call);
  expect(phone.sent).toHaveLength(1);
  expect(phone.shown()).toContain("changed since it was shown");
});

test("a lost response is reported as unconfirmed and never retried", async () => {
  const phone = android({ code: "TRANSPORT_ERROR" });
  await phone.resumer.resume(call);
  expect(phone.sent).toHaveLength(1);
  expect(phone.refreshes()).toBe(1);
  expect(phone.shown()).toContain("Couldn&#x27;t confirm whether “Synthetic call” resumed");
});

test("a one-off that expired in flight gets the expired notice", async () => {
  const phone = android({ code: "REMINDER_EXPIRED" });
  await phone.resumer.resume(call);
  expect(phone.shown()).toContain("its time has passed");
});

test("a deleted reminder and a disconnected phone are explained", async () => {
  const gone = android({ code: "HTTP_404" });
  await gone.resumer.resume(call);
  expect(gone.shown()).toContain("no longer exists");

  const offline = android({}, false);
  await offline.resumer.resume(call);
  expect(offline.sent).toEqual([]);
  expect(offline.shown()).toContain("wasn&#x27;t resumed");
});

test("a list read that began before the resume settled is discarded", async () => {
  const phone = android({ code: "TRANSPORT_ERROR" });
  const read = phone.resumer.beginRead();
  await phone.resumer.resume(call);
  expect(phone.resumer.isCurrentRead(read)).toBe(false);
  expect(phone.resumer.isCurrentRead(phone.resumer.beginRead())).toBe(true);
});
