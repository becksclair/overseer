import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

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

export type Alert = { key: string; title: string; body: string };
type Pending = {
  current: string[];
  items: { itemId: string; errandId?: string; job?: string }[];
  pendingDecisions: { cardId: string; revision: number }[];
  reminders: { id: string; title: string }[];
};

const POLL_MS = 5_000;
const REFUSED_RETRY_MS = 5 * 60_000;
/** The daemon takes this many receipts in one request. */
const MAX_RECEIPTS = 250;

const generic = (key: string, body: string) => ({ key, title: "Overseer", body });

/** The wording of the phone's notifications. Only the body of a reminder is private. */
function alerts({ items, pendingDecisions, reminders }: Pending): Alert[] {
  return [
    ...reminders.map(({ id, title }) => ({
      key: `reminder:${id}`,
      title: "Reminder",
      body: title,
    })),
    ...pendingDecisions.map(({ cardId, revision }) =>
      generic(`card:${cardId}:${revision}`, "A phone errand needs your decision."),
    ),
    ...items.map(({ itemId, errandId, job }) =>
      generic(`item:${itemId}`, resultBody(errandId, job)),
    ),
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
  presence(): ComputerPresence;
  notifications: AlertNotifications;
  saved: ReturnType<typeof savedAlerts>;
  open(target: AlertTarget): void;
}): () => void {
  const { notifications } = options;
  const query = `?desktop=${encodeURIComponent(options.installationId)}`;
  /** Posted by this run or an earlier one. Electron drops the click of one that is not kept. */
  const posted = new Map<string, AlertNotification>();
  const shown = new Set<string>();
  /** Shown, and neither opened, dismissed nor handled. */
  const waiting = new Map<string, Alert>();
  /** Waited when the app last quit. */
  let interrupted: Alert[] = [];
  const refused = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function follow(notification: AlertNotification) {
    posted.set(notification.id, notification);
    notification.on("close", () => settle(notification.id));
    notification.on("click", () => {
      settle(notification.id);
      const target = alertTarget(notification.id);
      if (target) options.open(target);
    });
  }

  function settle(key: string) {
    if (!stopped && waiting.delete(key)) options.saved.save([...waiting.values()]);
  }

  function post(alert: Alert, silent = false) {
    const { key, title, body } = alert;
    const notification = notifications.create({ id: key, title, body, silent });
    follow(notification);
    notification.on("show", () => {
      shown.add(key);
      waiting.set(key, alert);
      options.saved.save([...waiting.values()]);
      void acknowledge([key]);
    });
    notification.on("failed", () => {
      posted.delete(key);
      refused.set(key, Date.now());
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
    const { idleSeconds, isLocked, uptimeSeconds } = options.presence();
    const state = isLocked
      ? "&cards=1&locked=1"
      : // The screen may have been locked between older input and the start of the app.
        `&cards=1${idleSeconds < uptimeSeconds ? `&idle=${idleSeconds}` : ""}`;
    const result = (await options.request(`/v1/alerts${query}${state}`)) as ControlResult;
    if (stopped || !result.available) return;
    const pending = result.body as Pending;
    const current = new Set(pending.current);
    for (const [key, notification] of posted) {
      if (current.has(key)) continue;
      notifications.remove(notification);
      posted.delete(key);
      shown.delete(key);
      settle(key);
    }
    for (const key of refused.keys()) if (!current.has(key)) refused.delete(key);

    // The owner may not have seen these before the app quit. They already sounded.
    for (const alert of interrupted.splice(0))
      if (current.has(alert.key) && !posted.has(alert.key)) post(alert, true);

    const unshown = alerts(pending);
    const unreported = unshown.filter(({ key }) => shown.has(key)).map(({ key }) => key);
    if (unreported.length) await acknowledge(unreported);
    for (const alert of unshown) {
      if (stopped) return;
      const retryAt = (refused.get(alert.key) ?? -Infinity) + REFUSED_RETRY_MS;
      if (!posted.has(alert.key) && Date.now() >= retryAt) post(alert);
    }
  }

  async function run() {
    interrupted = await options.saved.load();
    for (const notification of await notifications.history().catch(() => [])) {
      if (!alertTarget(notification.id)) continue;
      follow(notification);
      shown.add(notification.id);
      const alert = interrupted.find(({ key }) => key === notification.id);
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
