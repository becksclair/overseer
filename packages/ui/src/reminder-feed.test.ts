import { describe, expect, test } from "bun:test";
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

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
    const pending = deferred<unknown>();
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
    const offline = deferred<unknown>();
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
    const stale = deferred<unknown>();
    const fresh = deferred<unknown>();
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
  expect(reminderDueLabel(first)).toBe(`Overdue · due ${due}`);
  expect(reminderDueLabel({ ...first, overdue: false })).toBe(`Due ${due}`);
});
