import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  alertInstallationId,
  alertTarget,
  savedAlerts,
  startDesktopAlerts,
  type Alert,
  type AlertNotification,
  type AlertTarget,
} from "./desktop-alerts.ts";

const empty = { current: [], items: [], pendingDecisions: [], reminders: [] };
const vet = { id: "vet", title: "Call the vet" };

class FakeNotification implements AlertNotification {
  readonly listeners = new Map<string, () => void>();
  constructor(
    readonly id: string,
    readonly title = "",
    readonly body = "",
    readonly allowed = () => true,
    readonly silent = false,
  ) {}
  on(event: string, listener: () => void) {
    this.listeners.set(event, listener);
  }
  show() {
    this.listeners.get(this.allowed() ? "show" : "failed")?.();
  }
  close() {}
}

/** A daemon that lists an entry until this app reports it, as the real one does. */
function setup(history: string[] = [], saved: Alert[] = []) {
  const state = {
    allowed: true,
    receiptsArrive: true,
    presence: { idleSeconds: 4, isLocked: false, uptimeSeconds: 600 },
    reminders: [vet],
    current: ["reminder:vet"],
    extra: {} as object,
    saved: undefined as Alert[] | undefined,
  };
  const reported = new Set<string>();
  const created: FakeNotification[] = [];
  const removed: string[] = [];
  const opened: AlertTarget[] = [];
  const requests: string[] = [];
  const earlier = history.map((key) => new FakeNotification(key));
  const start = () =>
    startDesktopAlerts({
      saved: { load: async () => saved, save: (alerts) => void (state.saved = alerts) },
      installationId: "mac",
      presence: async () => state.presence,
      request: async (path, init) => {
        requests.push(path);
        if (init) {
          if (!state.receiptsArrive) return { available: false, reason: "offline" };
          for (const key of JSON.parse(init.body).keys) reported.add(key);
          return { available: true, body: undefined };
        }
        const reminders = state.reminders.filter(({ id }) => !reported.has(`reminder:${id}`));
        return {
          available: true,
          body: { ...empty, current: state.current, reminders, ...state.extra },
        };
      },
      notifications: {
        create({ id, title, body, silent }) {
          const notification = new FakeNotification(id, title, body, () => state.allowed, silent);
          created.push(notification);
          return notification;
        },
        history: async () => earlier,
        remove: ({ id }) => void removed.push(id),
      },
      open: (target) => void opened.push(target),
    });
  stops.push(start());
  return { state, reported, created, removed, opened, requests, earlier };
}

const stops: (() => void)[] = [];
beforeEach(() => void jest.useFakeTimers());
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  jest.useRealTimers();
});

const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};
async function pass(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 5_000) {
    jest.advanceTimersByTime(5_000);
    await settle();
  }
}

const results = (...jobs: [string, string][]) => ({
  items: jobs.map(([itemId, job]) => ({ itemId, job })),
});

/** The daemon lists these jobs until the app has reported them. */
async function ended(jobs: [string, string][], saved: Alert[] = []) {
  const all = setup([], saved);
  const { state, reported } = all;
  state.reminders = [];
  state.current = jobs.map(([id]) => `item:${id}`);
  Object.defineProperty(state, "extra", {
    get: () =>
      results(
        ...jobs.filter(
          ([id]) => !reported.has(`item:${id}`) && state.current.includes(`item:${id}`),
        ),
      ),
  });
  await settle();
  return all;
}

const byMarta = (text: string) => ({ title: "Marta", text });

describe("desktop alerts", () => {
  test("shows an entry once, reports it, and takes it down once it is handled elsewhere", async () => {
    const { state, reported, created, removed, opened, requests } = setup();
    await settle();
    expect(created).toMatchObject([
      { id: "reminder:vet", title: "Reminder", body: "Call the vet" },
    ]);
    expect([...reported]).toEqual(["reminder:vet"]);
    expect(requests[0]).toBe("/v1/alerts?desktop=mac&cards=1&idle=4");
    created[0]!.listeners.get("click")!();
    expect(opened).toEqual([{ reminderId: "vet" }]);

    await pass(30_000);
    expect(created).toHaveLength(1);
    expect(removed).toEqual([]);
    state.current = [];
    await pass(5_000);
    expect(removed).toEqual(["reminder:vet"]);
    await pass(5_000);
    expect(removed).toHaveLength(1);
  });

  test("says when nobody can be at the computer, or when it cannot know", async () => {
    const { state, requests } = setup();
    state.reminders = [];
    for (const [presence, query] of [
      [{ idleSeconds: 2, isLocked: true, uptimeSeconds: 600 }, "&cards=1&locked=1"],
      // Locked just before the app started, which it is not told.
      [{ idleSeconds: 30, isLocked: false, uptimeSeconds: 8 }, "&cards=1"],
      [{ idleSeconds: 2, isLocked: false, uptimeSeconds: 13 }, "&cards=1&idle=2"],
    ] as const) {
      state.presence = presence;
      await pass(5_000);
      expect(requests.at(-1)).toBe(`/v1/alerts?desktop=mac${query}`);
    }
  });

  describe("several jobs that ended while nobody was there", () => {
    test("alert once, and the click opens one that is still unread", async () => {
      const { state, created, reported, removed, opened } = await ended([
        ["plan", "finished"],
        ["ferry", "failed"],
        ["menu", "finished"],
      ]);
      expect(created).toMatchObject([{ title: "3 jobs you handed over have ended." }]);
      expect([...reported]).toEqual(["item:plan", "item:ferry", "item:menu"]);
      state.current = ["item:ferry", "item:menu"];
      await pass(10_000);
      expect([created.length, removed]).toEqual([1, []]);
      created[0]!.listeners.get("click")!();
      expect(opened).toEqual([{ itemId: "ferry" }]);
      state.current = [];
      await pass(5_000);
      expect(removed).toHaveLength(1);
    });

    test("have a decision beside them, which alerts by itself", async () => {
      const { created } = await ended([
        ["plan", "finished"],
        ["tickets", "needs_decision"],
        ["menu", "finished"],
      ]);
      expect(created.map(({ title, body }) => [title, body]).toSorted()).toEqual([
        [
          "2 jobs you handed over are finished.",
          "A job you handed over is finished.\nA job you handed over is finished.",
        ],
        ["Overseer", "A job you handed over needs your decision."],
      ]);
    });

    test("wait in one alert again after the app was closed, without a sound", async () => {
      const first = await ended([
        ["plan", "finished"],
        ["menu", "finished"],
      ]);
      const { created } = await ended([["menu", "finished"]], first.state.saved);
      expect(created).toMatchObject([
        { title: "2 jobs you handed over are finished.", silent: true },
      ]);
    });

    test("are tried again together if the system refused the alert", async () => {
      const all = setup();
      all.state.reminders = [];
      all.state.allowed = false;
      all.state.current = ["item:plan", "item:menu"];
      all.state.extra = results(["plan", "finished"], ["menu", "finished"]);
      await settle();
      await pass(60_000);
      expect(all.created).toHaveLength(1);
      all.state.allowed = true;
      await pass(5 * 60_000);
      expect(all.created).toHaveLength(2);
      expect([...all.reported]).toEqual(["item:plan", "item:menu"]);
    });
  });

  test("a receipt that was lost is sent again without another alert", async () => {
    const { state, reported, created } = setup();
    state.receiptsArrive = false;
    await settle();
    await pass(10_000);
    expect(created).toHaveLength(1);
    expect(reported.size).toBe(0);
    state.receiptsArrive = true;
    await pass(5_000);
    expect(created).toHaveLength(1);
    expect(reported.size).toBe(1);
  });

  test("does not report what macOS refused to show, and shows it once that is allowed", async () => {
    const { state, reported, created } = setup();
    state.allowed = false;
    await settle();
    await pass(60_000);
    expect(created).toHaveLength(1);
    expect(reported.size).toBe(0);
    state.allowed = true;
    await pass(5 * 60_000);
    expect(created).toHaveLength(2);
    expect(reported.size).toBe(1);
  });

  test("takes over what an earlier run left in Notification Center", async () => {
    const { reported, created, removed, opened, earlier } = setup([
      "reminder:vet",
      "item:answered",
      "from-something-else",
    ]);
    await settle();
    expect(created).toEqual([]);
    expect([...reported]).toEqual(["reminder:vet"]);
    expect(removed).toEqual(["item:answered"]);
    earlier[0]!.listeners.get("click")!();
    expect(opened).toEqual([{ reminderId: "vet" }]);
  });

  test("puts back what still waited when the app quit, once and without sound", async () => {
    const alert = { key: "reminder:vet", title: "Reminder", body: "Call the vet" };
    const first = setup();
    await settle();
    expect(first.state.saved).toEqual([alert]);

    const done = { ...alert, key: "reminder:done" };
    const { reported, created, state } = setup([], [alert, done]);
    reported.add("reminder:vet");
    await settle();
    expect(created).toMatchObject([{ id: "reminder:vet", body: "Call the vet", silent: true }]);
    await pass(10_000);
    expect(created).toHaveLength(1);
    expect(state.saved).toEqual([alert]);
    // The owner dismissed it, so it does not come back.
    created[0]!.listeners.get("close")!();
    expect(state.saved).toEqual([]);
  });

  test("shows who wrote and what, and the beginning of each of several results", async () => {
    const { state, created } = setup();
    state.reminders = [];
    state.extra = {
      current: ["x"],
      items: [
        { itemId: "a", errandId: "e", alert: byMarta("Óptica Sur\nLas gafas están listas.") },
        { itemId: "b", job: "finished", alert: byMarta("Ya hay limones.\n• 2 kg") },
        { itemId: "c", job: "finished", alert: byMarta("El plan está hecho.") },
      ],
      pendingDecisions: [{ cardId: "1", revision: 3, alert: byMarta("¿A las nueve?") }],
    };
    await settle();
    expect(created.map(({ title, body }) => [title, body])).toEqual([
      ["Marta", "¿A las nueve?"],
      ["Marta", "Óptica Sur\nLas gafas están listas."],
      ["2 jobs you handed over are finished.", "Ya hay limones.\nEl plan está hecho."],
    ]);
  });

  test("has a sentence of its own for a daemon that sends no text", async () => {
    const { state, created } = setup();
    state.reminders = [];
    state.extra = {
      current: ["x"],
      items: [
        { itemId: "a", errandId: "e" },
        { itemId: "b", job: "finished" },
        { itemId: "d", job: "needs_decision" },
        // Neither an errand nor a job, such as a device that needs the owner.
        { itemId: "e" },
      ],
      pendingDecisions: [{ cardId: "card:1", revision: 3 }],
    };
    await settle();
    expect(created.map(({ id, title, body }) => [id, title, body])).toEqual([
      ["card:card:1:3", "Overseer", "A phone errand needs your decision."],
      ["item:a", "Overseer", "A phone errand has a result for you."],
      ["item:b", "Overseer", "A job you handed over is finished."],
      ["item:d", "Overseer", "A job you handed over needs your decision."],
      ["item:e", "Overseer", "Open Overseer to review this update."],
    ]);
    state.extra = { current: ["x"], items: [{ itemId: "c", job: "failed" }] };
    await pass(5_000);
    expect(created.at(-1)).toMatchObject({
      id: "item:c",
      body: "A job you handed over could not be finished.",
    });
    expect(alertTarget("card:card:1:3")).toEqual({ cardId: "card:1" });
    expect(alertTarget("item:a")).toEqual({ itemId: "a" });
  });
});

test("reads back the alerts it saved last", async () => {
  jest.useRealTimers();
  const directory = await mkdtemp(join(tmpdir(), "overseer-alerts-"));
  try {
    const file = join(directory, "waiting.json");
    const alert = { key: "reminder:vet", title: "Reminder", body: "Call the vet" };
    const saved = savedAlerts(file);
    expect(await saved.load()).toEqual([]);
    saved.save([]);
    saved.save([alert]);
    while (!(await saved.load()).length) await Bun.sleep(5);
    expect(await savedAlerts(file).load()).toEqual([alert]);
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("keeps the installation ID", async () => {
  jest.useRealTimers();
  const directory = await mkdtemp(join(tmpdir(), "overseer-alerts-"));
  try {
    const file = join(directory, "id");
    const id = await alertInstallationId(file);
    expect(await alertInstallationId(file)).toBe(id);
    expect(await readFile(file, "utf8")).toBe(id);
  } finally {
    await rm(directory, { recursive: true });
  }
});
