import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { InboxAlert } from "@overseer/protocol";

/** What a notification leads to in the desktop window. */
export type AlertTarget = { reminderId: string } | { itemId: string } | { cardId: string };

type ControlResult = { available: true; body: unknown } | { available: false; reason: string };

/** The part of an Electron notification that alerts use. */
export interface AlertNotification {
  readonly id: string;
  on(event: "show" | "click" | "close" | "failed", listener: () => void): unknown;
  show(): void;
  close(): void;
}

export interface AlertNotifications {
  create(options: { id: string; title: string; body: string; silent: boolean }): AlertNotification;
  /** What an earlier run of the app left in Notification Center, which is only so after a crash. */
  history(): Promise<AlertNotification[]>;
  /** Takes down one that this run or an earlier one posted. */
  remove(notification: AlertNotification): void;
}

export type Alert = {
  key: string;
  title: string;
  body: string;
  /** How the job ended that it is about. */
  ended?: "finished" | "failed";
  /** The other entries that it stands for. */
  covers?: string[];
};
const keysOf = ({ key, covers = [] }: Alert) => [key, ...covers];
type Pending = {
  current: string[];
  items: {
    itemId: string;
    errandId?: string;
    job?: string;
    alert?: InboxAlert;
  }[];
  pendingDecisions: { cardId: string; revision: number; alert?: InboxAlert }[];
  reminders: { id: string; title: string }[];
};

const POLL_MS = 5_000;
const REFUSED_RETRY_MS = 5 * 60_000;
/** The daemon takes this many receipts in one request. */
const MAX_RECEIPTS = 250;

/** Who wrote and what, as the daemon worded it, or a sentence of ours if it is too old to. */
const written = (key: string, alert: InboxAlert | undefined, sentence: string) => ({
  key,
  title: alert?.title ?? "Overseer",
  body: alert?.text ?? sentence,
});

function alerts({ items, pendingDecisions, reminders }: Pending): Alert[] {
  return [
    ...reminders.map(({ id, title }) => ({
      key: `reminder:${id}`,
      title: "Reminder",
      body: title,
    })),
    ...pendingDecisions.map(({ cardId, revision, alert }) =>
      written(`card:${cardId}:${revision}`, alert, "A phone errand needs your decision."),
    ),
    ...items.map(({ itemId, errandId, job, alert }) => ({
      ...written(`item:${itemId}`, alert, resultBody(errandId, job)),
      ...((job === "finished" || job === "failed") && { ended: job }),
    })),
  ];
}

function resultBody(errandId: string | undefined, job: string | undefined) {
  if (!job)
    return errandId
      ? "A phone errand has a result for you."
      : "Open Overseer to review this update.";
  if (job === "finished") return "A job you handed over is finished.";
  if (job === "failed") return "A job you handed over could not be finished.";
  return "A job you handed over needs your decision.";
}

/** Several jobs that ended while nobody was at the computer alert once, and not all at the same time. */
function joinResults(due: Alert[]): Alert[] {
  const ended = due.filter((alert) => alert.ended);
  const [first, ...others] = ended;
  if (!first || !others.length) return due;
  const became = ended.every((alert) => alert.ended === "finished") ? "are finished" : "have ended";
  return [
    ...due.filter((alert) => !ended.includes(alert)),
    {
      key: first.key,
      title: `${ended.length} jobs you handed over ${became}.`,
      // The beginning of each.
      body: ended.map(({ body }) => body.split("\n")[0]).join("\n"),
      covers: others.map(({ key }) => key),
    },
  ];
}

export function alertTarget(key: string): AlertTarget | undefined {
  const separator = key.indexOf(":");
  const id = key.slice(separator + 1);
  switch (key.slice(0, separator)) {
    case "reminder":
      return { reminderId: id };
    case "item":
      return { itemId: id };
    case "card":
      return { cardId: id.slice(0, id.lastIndexOf(":")) };
    default:
      return undefined;
  }
}

/** Names this installation to the daemon, which keeps a receipt for each device. */
export async function alertInstallationId(file: string): Promise<string> {
  const saved = await readFile(file, "utf8").catch(() => "");
  if (/^[0-9a-f-]{36}$/.test(saved)) return saved;
  const id = randomUUID();
  await writeFile(file, id, { mode: 0o600 });
  return id;
}

/** The alerts that wait in Notification Center. macOS removes them when the app quits. */
export function savedAlerts(file: string) {
  let writing = Promise.resolve();
  return {
    async load(): Promise<Alert[]> {
      try {
        return JSON.parse(await readFile(file, "utf8")) as Alert[];
      } catch {
        return [];
      }
    },
    save(waiting: Alert[]) {
      writing = writing
        .then(() => writeFile(file, JSON.stringify(waiting), { mode: 0o600 }))
        .catch(() => {});
    },
  };
}

export type ComputerPresence = {
  /** For how long it had no input, in any app. */
  idleSeconds: number;
  isLocked: boolean;
  /**
   * How long this app has run. It learns of a lock only while it runs, so it does not know of one
   * from before that.
   */
  uptimeSeconds: number;
};

/**
 * Shows due reminders, results and decisions as notifications of the desktop app, whether or not
 * its window is open, and takes them down once they are handled on any device.
 * The daemon lists an entry until this app reports that the system showed it.
 */
export function startDesktopAlerts(options: {
  installationId: string;
  request(
    path: string,
    init?: { method: string; headers: Record<string, string>; body: string },
  ): Promise<unknown>;
  /** Whether somebody is at the computer, so that a card alerts the owner where they are. */
  presence(): Promise<ComputerPresence>;
  notifications: AlertNotifications;
  saved: ReturnType<typeof savedAlerts>;
  open(target: AlertTarget): void;
}): () => void {
  const { notifications } = options;
  const query = `?desktop=${encodeURIComponent(options.installationId)}`;
  /** Posted by this run or an earlier one. Electron drops the click of one that is not kept. */
  const posted = new Map<string, { notification: AlertNotification; keys: string[] }>();
  /** What the daemon listed last. */
  let current: ReadonlySet<string> = new Set();
  const shown = new Set<string>();
  /** Shown, and neither opened, dismissed nor handled. */
  const waiting = new Map<string, Alert>();
  /** Waited when the app last quit. */
  let interrupted: Alert[] = [];
  const refused = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function follow(notification: AlertNotification, keys: string[]) {
    posted.set(notification.id, { notification, keys });
    notification.on("close", () => settle(notification.id));
    notification.on("click", () => {
      settle(notification.id);
      const target = alertTarget(keys.find((key) => current.has(key)) ?? notification.id);
      if (target) options.open(target);
    });
  }

  function settle(key: string) {
    if (!stopped && waiting.delete(key)) options.saved.save([...waiting.values()]);
  }

  function post(alert: Alert, silent = false) {
    const { key, title, body } = alert;
    const keys = keysOf(alert);
    const notification = notifications.create({ id: key, title, body, silent });
    follow(notification, keys);
    notification.on("show", () => {
      for (const one of keys) shown.add(one);
      waiting.set(key, alert);
      options.saved.save([...waiting.values()]);
      void acknowledge(keys);
    });
    notification.on("failed", () => {
      posted.delete(key);
      for (const one of keys) refused.set(one, Date.now());
    });
    notification.show();
  }

  async function acknowledge(keys: string[]) {
    // One that does not arrive is sent again, because the daemon still lists the entry.
    await options.request(`/v1/alerts/ack${query}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: keys.slice(0, MAX_RECEIPTS) }),
    });
  }

  async function check() {
    // It shows the cards of every device.
    const { idleSeconds, isLocked, uptimeSeconds } = await options.presence();
    const state = isLocked
      ? "&cards=1&locked=1"
      : // The screen may have been locked between older input and the start of the app.
        `&cards=1${idleSeconds < uptimeSeconds ? `&idle=${idleSeconds}` : ""}`;
    const result = (await options.request(`/v1/alerts${query}${state}`)) as ControlResult;
    if (stopped || !result.available) return;
    const pending = result.body as Pending;
    current = new Set(pending.current);
    const isCurrent = (key: string) => current.has(key);
    for (const [id, { notification, keys }] of posted) {
      if (keys.some(isCurrent)) continue;
      notifications.remove(notification);
      posted.delete(id);
      for (const key of keys) shown.delete(key);
      settle(id);
    }
    for (const key of refused.keys()) if (!current.has(key)) refused.delete(key);

    // The owner may not have seen these before the app quit. They already sounded.
    for (const alert of interrupted.splice(0))
      if (keysOf(alert).some(isCurrent) && !posted.has(alert.key)) post(alert, true);

    const unshown = alerts(pending);
    const unreported = unshown.filter(({ key }) => shown.has(key)).map(({ key }) => key);
    if (unreported.length) await acknowledge(unreported);
    if (stopped) return;
    const known = new Set([...posted.values()].flatMap(({ keys }) => keys));
    const isDue = ({ key }: Alert) =>
      !known.has(key) && Date.now() >= (refused.get(key) ?? -Infinity) + REFUSED_RETRY_MS;
    for (const alert of joinResults(unshown.filter(isDue))) post(alert);
  }

  async function run() {
    interrupted = await options.saved.load();
    for (const notification of await notifications.history().catch(() => [])) {
      if (!alertTarget(notification.id)) continue;
      const alert = interrupted.find(({ key }) => key === notification.id);
      const keys = alert ? keysOf(alert) : [notification.id];
      follow(notification, keys);
      for (const key of keys) shown.add(key);
      if (alert) waiting.set(alert.key, alert);
    }
    await poll();
  }
  async function poll() {
    await check().catch(() => {});
    if (!stopped) timer = setTimeout(() => void poll(), POLL_MS);
  }
  void run();

  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
