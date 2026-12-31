import { describe, expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { ReminderFeed, reminderDueLabel } from "./reminder-feed.ts";

const item = (id: string, dueAt = "2026-12-11T15:00:00.000Z") => ({
  id,
  reminderId: "7e1f0c2a-1b2c-4d3e-8f90-a1b2c3d4e5f6",
  title: `Reminder ${id.slice(0, 4)}`,
  dueAt,
  timezone: "America/Los_Angeles",
  firedAt: "2026-12-11T15:05:00.000Z",
  overdue: true,
});
const first = item("0b6c3c56-2f7f-4d3c-9d0f-1f1c2a3b4c5d", "2026-12-11T16:00:00.000Z");
const second = item("1b6c3c56-2f7f-4d3c-9d0f-1f1c2a3b4c5d");

describe("ReminderFeed", () => {
  test("shows the daemon's items in its order and drops ones cleared elsewhere", async () => {
    let items = [second, first];
    const feed = new ReminderFeed({
      load: async () => ({ reminders: [], items }),
      acknowledge: async () => {},
    });
    await feed.refresh();
    expect(feed.state.items.map(({ id }) => id)).toEqual([second.id, first.id]);
    items = [first];
    await feed.refresh();
    expect(feed.state.items).toEqual([first]);
  });

  test("keeps the last items when the daemon is unreachable", async () => {
    let online = true;
    const feed = new ReminderFeed({
      load: async () => {
        if (!online) throw new Error("offline");
        return { reminders: [], items: [first] };
      },
      acknowledge: async () => {},
    });
    await feed.refresh();
    online = false;
    await feed.refresh();
    expect(feed.state.items).toEqual([first]);
  });

  test("polls never stack: refreshes during a request share one follow-up read", async () => {
    const pending = Promise.withResolvers<unknown>();
    let loads = 0;
    const feed = new ReminderFeed({
      load: () => {
        loads++;
        return loads === 1 ? pending.promise : Promise.resolve({ reminders: [], items: [first] });
      },
      acknowledge: async () => {},
    });
    const polls = [feed.refresh(), feed.refresh(), feed.refresh()];
    expect(loads).toBe(1);
    pending.resolve({ reminders: [], items: [] });
    await Promise.all(polls);
    expect(loads).toBe(2);
    expect(feed.state.items).toEqual([first]);
  });

  test("a refresh after reconnecting is not answered by a read that failed before it", async () => {
    const offline = Promise.withResolvers<unknown>();
    const reads: Promise<unknown>[] = [
      Promise.resolve({ reminders: [], items: [first] }),
      offline.promise,
      Promise.resolve({ reminders: [], items: [] }),
    ];
    const feed = new ReminderFeed({ load: () => reads.shift()!, acknowledge: async () => {} });
    await feed.refresh();
    const poll = feed.refresh();
    const reconnected = feed.refresh();
    offline.resolve(Promise.reject(new Error("offline")));
    await Promise.all([poll, reconnected]);
    expect(feed.state.items).toEqual([]);
  });

  test("a read in flight during an acknowledgement cannot bring the item back", async () => {
    const stale = Promise.withResolvers<unknown>();
    const fresh = Promise.withResolvers<unknown>();
    const reads: Promise<unknown>[] = [
      Promise.resolve({ reminders: [], items: [first] }),
      stale.promise,
      fresh.promise,
    ];
    const acknowledged: string[] = [];
    const feed = new ReminderFeed({
      load: () => reads.shift()!,
      acknowledge: async (id) => void acknowledged.push(id),
    });
    await feed.refresh();
    expect(feed.state.items).toEqual([first]);

    const slowRead = feed.refresh();
    const acknowledging = feed.acknowledge(first.id);
    await Promise.resolve();
    await Promise.resolve();
    expect(feed.state.items).toEqual([]);
    // The read that started before the acknowledgement completes afterwards.
    stale.resolve({ reminders: [], items: [first] });
    await slowRead;
    expect(feed.state.items).toEqual([]);
    fresh.resolve({ reminders: [], items: [] });
    await acknowledging;
    expect(acknowledged).toEqual([first.id]);
    expect(feed.state.items).toEqual([]);
    expect(reads).toHaveLength(0);
  });

  test("a failed acknowledgement keeps the item and reports why", async () => {
    const feed = new ReminderFeed({
      load: async () => ({ reminders: [], items: [first] }),
      acknowledge: async () => {
        throw new Error("Daemon unavailable");
      },
    });
    await feed.refresh();
    await feed.acknowledge(first.id);
    expect(feed.state.items).toEqual([first]);
    expect(feed.state.error).toEqual({ itemId: first.id, message: "Daemon unavailable" });
    expect(feed.state.acknowledging.size).toBe(0);
  });
});

test("labels the original due time in the reminder's zone", () => {
  const due = new Intl.DateTimeFormat([], {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "America/Los_Angeles",
  }).format(new Date(first.dueAt));
  expect(due).toContain("8:00");
  for (const language of ["es-ES", "it-IT"] as const) {
    const local = reminderDueLabel(first, language);
    expect(local).toContain("8:00");
    expect(local).toContain("dic");
    expect(local).not.toContain("Overdue");
  }
  expect(reminderDueLabel(first)).toBe(`Overdue · due ${due}`);
  expect(reminderDueLabel({ ...first, overdue: false })).toBe(`Due ${due}`);
});

test("the strip stops polling only after a confirmed watch and recovers after a failed read", async () => {
  using clock = stoppedClock();
  let visible = true;
  let loads = 0;
  let online = true;
  let supportsWatch = true;
  const feed = new ReminderFeed({
    load: async (watch) => {
      loads++;
      if (!online) throw new Error("offline");
      return { reminders: [], items: [], ...(supportsWatch && { watch }) };
    },
    acknowledge: async () => {},
  });
  const control = feed.reconcile(() => visible, 5000);
  await clock.pass(60_000);
  expect(loads).toBe(12);
  control.watch("first");
  await clock.pass(60_000);
  expect(loads).toBe(13);
  visible = false;
  await clock.pass(60_000);
  expect(loads).toBe(13);
  // A foreground app with a covered page still settles its one hint.
  control.changed("first");
  await clock.pass(60_000);
  expect(loads).toBe(14);
  visible = true;
  control.refresh();
  await clock.pass(1);
  expect(loads).toBe(15);

  online = false;
  control.changed("first");
  await clock.pass(1);
  online = true;
  await clock.pass(60_000);
  expect(loads).toBe(17);
  control.watch(undefined);
  control.changed("first");
  await clock.pass(5000);
  expect(loads).toBe(18);
  supportsWatch = false;
  control.watch("reconnected");
  await clock.pass(5000);
  expect(loads).toBe(20);
  supportsWatch = true;
  control.changed("reconnected");
  await clock.pass(60_000);
  expect(loads).toBe(21);
});

test("a stale reply cannot stop recovery on a replacement connection", async () => {
  using clock = stoppedClock();
  const slow = Promise.withResolvers<unknown>();
  const calls: (string | undefined)[] = [];
  const feed = new ReminderFeed({
    load: async (watch) => {
      calls.push(watch);
      if (watch === "a") return slow.promise;
      if (calls.length === 2) throw new Error("service restarting");
      return { watch, reminders: [], items: [second] };
    },
    acknowledge: async () => {},
  });
  const control = feed.reconcile(() => true, 5000);
  control.watch("a");
  control.watch("b");
  slow.resolve({ watch: "a", reminders: [], items: [first] });
  await clock.pass(5001);
  expect(calls).toEqual(["a", "b", "b"]);
  expect(feed.state.items).toEqual([second]);
  await clock.pass(60_000);
  expect(calls).toHaveLength(3);
});
