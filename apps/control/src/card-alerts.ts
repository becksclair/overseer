import {
  type ActionApproval,
  alertedCard,
  areNamed,
  cardItemKey,
  type ConversationAttention,
  type ConversationCard,
  ownCardTitle,
  type PhoneInboxItem,
  type VoiceLocale,
} from "@overseer/protocol";
import { cardLanguage } from "./card-language.ts";
import { HOW_TO_ANSWER, messageWaits, reminderWaits, YOUR_REQUEST } from "./card-reasons.ts";
import { saveJobItem, shownRequest, taskOfItem } from "./job-items.ts";
import type { Ledger } from "./ledger.ts";
import { isFreeOfSecrets } from "./main-conversation.ts";
import { recipients as addressees, shownLine } from "./plugin-approvals.ts";
import { codingResultSources } from "./worker-jobs.ts";

/** How long the apps get to report that the owner has the card in front of them. */
const SEEN_WAIT_MS = 3_000;
/** How long the first device that alerts them has it alone. */
const FIRST_WAIT_MS = 20_000;
/** After a restart the devices first get to say whether the owner is at them. */
const START_WAIT_MS = 10_000;
/** A device that the owner touched this lately is the one they are at. */
const IN_USE_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** How often the inbox entries of cards that stay open are looked after. Each lasts for days. */
const RENEW_MS = 60 * 60_000;
/** An app that asks for its alerts does so every few seconds while it runs. */
const RUNS_MS = 15_000;

/** An enrolled device by its ID, or one installation of the desktop app. */
type Recipient = string;
const DESKTOP = "desktop:";
export const isDesktop = (recipient: Recipient) => recipient.startsWith(DESKTOP);

type Alert = {
  /** The inbox item that it is about. */
  dedupeKey: string;
  sessionId: string;
  /** None for the result of a job. */
  card?: ConversationCard;
  /** The devices that show it as a notification now. */
  on: Set<Recipient>;
  /** Those that ever did. None of them does so twice. */
  told: Set<Recipient>;
  /** No device could, so the first that asks for its alerts gets it. */
  isForAnyone: boolean;
  /** She can ask it on a call that is up. */
  isOnCall?: boolean;
  /** Its entry in the inbox was kept for longer than others. */
  isKept?: boolean;
  /** Brings it to the next device. Several can wait for the same one, so it is never cleared. */
  timer?: ReturnType<typeof setTimeout>;
};

const newAlert = (about: Pick<Alert, "dedupeKey" | "sessionId" | "card">): Alert => ({
  ...about,
  on: new Set(),
  told: new Set(),
  isForAnyone: false,
});

/** How an app that asks for its alerts describes itself. */
export type AlertRequest = {
  /** Whether it shows the cards of every part of the conversation. */
  showsCards: boolean;
  /** How long the computer has had no input. */
  idleMs?: number | undefined;
  /** Its screen is locked, however short that is. */
  isLocked?: boolean;
};

export type CardAlertTiming = {
  seenWaitMs?: number;
  firstWaitMs?: number;
  startDelayMs?: number;
};

/**
 * Alerts the owner to a card that waits, or to the result of a job, on the one device they are at.
 * If nobody shows that it was seen there, or they are at none, the phones they carry get it, once.
 * All of it is taken down with the answer, or once the result was read. A tap decides nothing.
 */
export class CardAlerts {
  /** By the ID of the card, or by the inbox key of a result. */
  readonly #alerts = new Map<string, Alert>();
  /** When each device was last used, also by a call on it. */
  readonly #used = new Map<Recipient, number>();
  /** When each app last asked for its alerts, and whether it shows every card. */
  readonly #asked = new Map<Recipient, { at: number; showsCards: boolean }>();
  /** What each connection shows to an owner who is there. */
  readonly #shown = new Map<object, readonly string[]>();
  /** The last event of each session that an app reported as read. */
  readonly #read = new Map<string, number>();
  #renewal?: ReturnType<typeof setInterval>;
  #closed = false;

  constructor(
    private readonly options: {
      ledger: Ledger;
      read: (sessionId: string) => readonly ConversationCard[];
      /** Whether devices that do not hold its leg may show it. */
      isShared: (card: ConversationCard) => boolean;
      /** Whether an older app, which does not say what cards it shows, is connected to a session. */
      isOnOlderApp: (sessionId: string) => boolean;
      /** The phones they carry that can be woken. */
      phones: () => readonly string[];
      /** Those that also get the results of jobs. */
      resultPhones: () => readonly string[];
      /** The parts of the conversation with a call that is up, starting or reconnecting. */
      callsUp: () => readonly string[];
      /** Whether a call that is up in another session can ask it. `changed` tells of its end. */
      isAskedElsewhere: (card: ConversationCard) => boolean;
      /** Who gets an alert has changed. */
      onChange: () => void;
      /** The devices that have reported that they showed the notification of this item. */
      shownBy: (item: PhoneInboxItem) => readonly Recipient[];
      onError?: ((error: unknown) => void) | undefined;
    } & CardAlertTiming,
  ) {}

  /**
   * What an earlier run of the daemon alerted to may be over. A result goes on from the devices that
   * have shown it. One that none has shown takes its way again, because it may have reached nobody.
   */
  start(): void {
    const results: Alert[] = [];
    for (const item of this.#items()) {
      const { state, sessionId, dedupeKey } = item;
      if (state !== "unread" || !sessionId) continue;
      const cardId = alertedCard(item);
      if (cardId === undefined) {
        const alert = newAlert({ dedupeKey, sessionId });
        this.#alerts.set(dedupeKey, alert);
        results.push(alert);
        continue;
      }
      this.changed(sessionId);
      if (!this.#alerts.has(cardId)) this.#settle(item, "acted");
    }
    this.#arm(this.#goOn(results), this.options.startDelayMs ?? START_WAIT_MS, (unshown) =>
      // A device may have reported only now what it showed before.
      this.#next(this.#goOn(unshown)),
    );
    // A question that no device has reported may not have reached the phones.
    this.options.onChange();
  }

  /** The cards that wait in a session, or a call there, may have changed. */
  changed(sessionId: string): void {
    if (this.#closed) return;
    try {
      const open = new Map(this.options.read(sessionId).map((card) => [card.cardId, card]));
      for (const [cardId, alert] of this.#alerts)
        if (alert.card?.sessionId === sessionId && !open.has(cardId)) {
          this.#alerts.delete(cardId);
          this.#takeDown(alert, "acted");
        }
      for (const [cardId, card] of open) {
        const alert = this.#alerts.get(cardId) ?? this.#follow(card);
        alert.card = card;
        if (alert.on.size && this.#isOnOlderApp(card)) this.#takeDown(alert, "read");
        if (!alert.told.size || alert.isOnCall) this.#arm([alert]);
        const until = staysUntil(card);
        if (until) this.#keep(alert, until);
      }
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /**
   * A card that stays open keeps its entry, also once that was read. The date is far off from the
   * start, as a phone forgets an entry at the date that it was first given.
   */
  #keep(alert: Alert, until: number) {
    this.#renewal ??= setInterval(() => {
      const kept = [...this.#alerts.values()].filter(({ isKept }) => isKept);
      for (const at of new Set(kept.map(({ sessionId }) => sessionId))) this.changed(at);
    }, RENEW_MS);
    this.#renewal.unref?.();
    alert.isKept = true;
    const item = this.#item(alert);
    if (item && Date.parse(item.expiresAt) < until)
      this.options.ledger.phoneErrands.keepInboxItem(item.itemId, until);
  }

  /**
   * The result of a job was saved just now, and no phone has been woken for it yet. The apps
   * already had their time to report it as seen, so the first device gets it at once.
   */
  result(sessionId: string, dedupeKey: string): void {
    try {
      this.#forgetRead();
      const alert = newAlert({ dedupeKey, sessionId });
      this.#alerts.set(dedupeKey, alert);
      this.#next([alert]);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /**
   * The phones that can be woken may have changed. One that can be now gets what is still open and
   * no phone that may get it was told of. A device that has some time alone with an alert keeps it.
   */
  phonesChanged(): void {
    try {
      const phones = this.options.phones();
      if (!phones.length) return;
      this.#forgetRead();
      this.#next(
        [...this.#alerts.values()].filter((alert) => {
          if (alert.timer) return false;
          const may = phones.filter((phone) => this.#mayAlert(phone, alert));
          return may.length > 0 && !may.some((phone) => alert.told.has(phone));
        }),
      );
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /** What the owner has in front of them on a device now. */
  attention(
    connection: object,
    deviceId: string | undefined,
    { here, cards }: Pick<ConversationAttention, "here" | "cards">,
  ): void {
    for (const recipient of this.#recipients(deviceId))
      if (here) this.#used.set(recipient, Date.now());
    const before = this.#shown.get(connection) ?? [];
    this.#shown.set(connection, here ? cards : []);
    for (const cardId of here ? cards : []) {
      const alert = this.#alerts.get(cardId);
      if (alert) this.#takeDown(alert, "read");
    }
    this.#left(before);
  }

  /** A connection closed. */
  gone(connection: object): void {
    const before = this.#shown.get(connection) ?? [];
    this.#shown.delete(connection);
    this.#left(before);
  }

  /** The owner had a session open in front of them, up to this event. */
  seen(sessionId: string, throughSequence: number): void {
    this.#read.set(sessionId, Math.max(this.#read.get(sessionId) ?? 0, throughSequence));
    this.changed(sessionId);
  }

  /** This device is not enrolled any more. */
  revoked(deviceId: string): void {
    this.#used.delete(deviceId);
    this.#asked.delete(deviceId);
    for (const alert of this.#alerts.values()) {
      if (!alert.on.delete(deviceId)) continue;
      delete alert.timer;
      this.#arm([alert]);
    }
  }

  /** A device asks for its alerts. */
  asked(recipient: Recipient, { showsCards, idleMs, isLocked }: AlertRequest): void {
    const now = Date.now();
    this.#asked.set(recipient, { at: now, showsCards });
    if (isLocked) this.#used.delete(recipient);
    else if (idleMs !== undefined)
      this.#used.set(recipient, Math.max(this.#used.get(recipient) ?? 0, now - idleMs));
    const isInUse = this.#inUse().includes(recipient);
    let items: readonly PhoneInboxItem[] | undefined;
    /** A phone that is off, or an iPad that sleeps, shows nothing of what it was given. */
    const isUnshown = ({ dedupeKey }: Alert) => {
      const item = (items ??= this.#items()).find((found) => found.dedupeKey === dedupeKey);
      return item?.state === "unread" && !this.options.shownBy(item).length;
    };
    let isNew = false;
    for (const alert of this.#alerts.values()) {
      const { on, told, timer } = alert;
      if (told.has(recipient) || !this.#mayAlert(recipient, alert)) continue;
      // Every device had its time, and the only apps that show it do not run any more.
      const isLeft = on.size > 0 && !timer && (!this.#isUp(alert) || (isInUse && isUnshown(alert)));
      if (!alert.isForAnyone && !isLeft) continue;
      this.#add(alert, [recipient]);
      isNew = true;
    }
    if (isNew) this.options.onChange();
  }

  /** Apply the same rule to the inbox copy as to the conversation, including after a Reset. */
  mayShow(item: PhoneInboxItem, deviceId?: string): boolean {
    return (
      item.kind !== "job_result" ||
      !item.sessionId ||
      this.#mayShowResult(item.sessionId, item.dedupeKey, deviceId)
    );
  }

  #mayShowResult(sessionId: string, key: string, deviceId?: string): boolean {
    const { ledger } = this.options;
    if (ledger.sessionDeviceId(sessionId) === (deviceId ?? null)) return true;
    const { database } = ledger;
    const isCard = alertedCard({ kind: "job_result", dedupeKey: key }) !== undefined;
    const taskId = isCard ? null : (taskOfItem(key) ?? null);
    // Reset lifts withholding for new work. A result can reach the inbox after Reset
    // even though the request and its words belong to the earlier conversation.
    const limited = database
      .query(`
        SELECT 1 FROM conversation_legs leg JOIN phone_inbox_items i USING (session_id)
        WHERE leg.session_id = ?1 AND i.dedupe_key = ?2
          AND (leg.withheld OR i.created_at <= leg.cleared_at OR (
            ?3 IS NOT NULL AND leg.cleared_at <> '' AND EXISTS (
              SELECT 1 FROM task_dispatches task
              WHERE task.session_id = ?1 AND task.task_id = ?3 AND task.created_at <= leg.cleared_at
            )
          ))
      `)
      .get(sessionId, key, taskId);
    if (!limited) return true;
    // Nothing says what a card draws on, so it stays with the devices that have its conversation.
    if (isCard) return false;
    if (key.startsWith("post:"))
      return isFreeOfSecrets(database, sessionId, { eventId: key.slice("post:".length) });
    if (key.startsWith("visit:")) return isFreeOfSecrets(database, sessionId, { eventId: key });
    if (key.startsWith("coding:")) {
      const sources = codingResultSources(database, sessionId, key);
      return !!sources && areNamed(sources);
    }
    if (taskId === null) return true;
    // A worker's words need their own label. The request alone says nothing about them.
    return (
      isFreeOfSecrets(database, sessionId, { eventId: taskId }) &&
      (!key.includes(":workers") || isFreeOfSecrets(database, sessionId, { eventId: key }))
    );
  }

  /** Whether an inbox item alerts this device. Only cards and results go to one after the other. */
  isFor(item: PhoneInboxItem, recipient: Recipient): boolean {
    if (item.kind !== "job_result") return true;
    const alert = this.#alerts.get(alertedCard(item) ?? item.dedupeKey);
    return !!alert?.on.has(recipient) && this.#mayAlert(recipient, alert);
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#renewal);
    for (const { timer } of this.#alerts.values()) clearTimeout(timer);
  }

  /** Results that were read, removed or have expired alert nobody any more. */
  #forgetRead() {
    const unread = new Set(
      this.#items().flatMap((item) => (item.state === "unread" ? item.dedupeKey : [])),
    );
    for (const [key, alert] of this.#alerts)
      if (!alert.card && !unread.has(key)) this.#alerts.delete(key);
  }

  /**
   * Goes on with results from before a restart. One that a phone has shown is done. One that only
   * other devices have shown waits for a phone. Returns those that none has shown.
   */
  #goOn(results: readonly Alert[]): Alert[] {
    const phones = this.options.resultPhones();
    const items = new Map(this.#items().map((item) => [item.dedupeKey, item]));
    const unshown: Alert[] = [];
    const elsewhere: Alert[] = [];
    for (const alert of results) {
      const item = items.get(alert.dedupeKey);
      const shown = item ? this.options.shownBy(item) : [];
      if (!shown.length) unshown.push(alert);
      else if (shown.some((recipient) => phones.includes(recipient)))
        this.#alerts.delete(alert.dedupeKey);
      else {
        for (const recipient of shown) {
          alert.told.add(recipient);
          alert.on.add(recipient);
        }
        elsewhere.push(alert);
      }
    }
    this.#arm(elsewhere, this.options.firstWaitMs ?? FIRST_WAIT_MS, (due) => {
      // They wait for a phone, and not for one more device after the one that has shown them.
      if (this.options.resultPhones().length) this.#next(due);
    });
    return unshown;
  }

  #follow(card: ConversationCard): Alert {
    const alert = newAlert({ dedupeKey: cardItemKey(card), sessionId: card.sessionId, card });
    this.#alerts.set(card.cardId, alert);
    const item = this.#item(alert);
    if (item?.state === "unread") {
      // A question outlives the daemon. The devices that showed it do so on, without a second alert.
      const phones = this.options.phones();
      const shown = this.options.shownBy(item);
      // All phones are alerted together, also those that were off and could not report it.
      const isOnPhones = !shown.length || shown.some((recipient) => phones.includes(recipient));
      for (const recipient of isOnPhones ? [...shown, ...phones] : shown) {
        alert.told.add(recipient);
        alert.on.add(recipient);
      }
      if (!isOnPhones) this.#arm([alert], this.options.firstWaitMs ?? FIRST_WAIT_MS);
    }
    return alert;
  }

  /** The owner went away from these, and may not have answered them. */
  #left(cardIds: readonly string[]) {
    for (const cardId of cardIds) {
      const alert = this.#alerts.get(cardId);
      if (alert) this.#arm([alert]);
    }
  }

  /** Alerts the next device after a moment, unless the owner has the card in front of them then. */
  #arm(
    alerts: readonly Alert[],
    ms = this.options.seenWaitMs ?? SEEN_WAIT_MS,
    then = (due: readonly Alert[]) => this.#next(due),
  ) {
    const waiting = alerts.filter((alert) => !alert.timer);
    if (!waiting.length || this.#closed) return;
    const timer = setTimeout(() => {
      const due = waiting.filter((alert) => alert.timer === timer && this.#isFollowed(alert));
      for (const alert of due) delete alert.timer;
      try {
        then(due);
      } catch (error) {
        this.options.onError?.(error);
      }
    }, ms);
    for (const alert of waiting) alert.timer = timer;
  }

  #isFollowed = (alert: Alert) =>
    !this.#closed && this.#alerts.get(alert.card?.cardId ?? alert.dedupeKey) === alert;

  /** Alerts the next device to each of these. A phone is woken once for all of them. */
  #next(alerts: readonly Alert[]) {
    const addressed = alerts.filter((alert) => this.#address(alert));
    if (!addressed.length) return;
    this.options.onChange();
    this.#arm(
      addressed.filter(({ isForAnyone }) => !isForAnyone),
      this.options.firstWaitMs ?? FIRST_WAIT_MS,
    );
  }

  /** Names the next devices. Returns whether there are any. */
  #address(alert: Alert): boolean {
    const { card, told } = alert;
    if (!this.#isFollowed(alert) || (card && this.#isInFront(card))) return false;
    // She can still ask it on the call. Its end brings this back here.
    const { callsUp, isAskedElsewhere } = this.options;
    alert.isOnCall =
      !!card &&
      isAskedInWords(card) &&
      (callsUp().includes(card.sessionId) || isAskedElsewhere(card));
    if (alert.isOnCall) return false;

    const untold = this.#targets(alert)
      .map((recipients) => recipients.filter((recipient) => !told.has(recipient)))
      .find((recipients) => recipients.length);
    if (untold) this.#add(alert, untold);
    else if (!this.#isUp(alert) && !alert.isForAnyone) {
      alert.isForAnyone = true;
      if (card) this.#saveCard(card);
    } else return false;
    return true;
  }

  /** Whether a device may still show it. A phone does without its app, if it got the push. */
  #isUp = ({ on }: Alert) =>
    [...on].some((recipient) => !isDesktop(recipient) || this.#runs(recipient));

  /** Where to alert them, one after the other. */
  #targets(alert: Alert): Recipient[][] {
    const { ledger, isShared } = this.options;
    const { card, sessionId } = alert;
    const may = (recipients: readonly Recipient[]) =>
      recipients.filter((recipient) => this.#mayAlert(recipient, alert));
    const holder = may(this.#recipients(ledger.sessionDeviceId(sessionId) ?? undefined));
    const phones = may(this.options.phones());
    // Only the device that asked can answer it. The phones say so.
    if (card && !isShared(card)) return [holder, phones];
    const inUse = may(this.#inUse()).slice(0, 1);
    return [inUse.length || phones.length ? inUse : holder, phones];
  }

  /** The devices that the owner is at, the last used one first. A call counts as use. */
  #inUse(): Recipient[] {
    const now = Date.now();
    const { ledger, callsUp } = this.options;
    const used = new Map(
      [...this.#used].filter(
        ([recipient, at]) =>
          now - at < IN_USE_MS && (!isDesktop(recipient) || this.#runs(recipient)),
      ),
    );
    for (const sessionId of callsUp())
      for (const recipient of this.#recipients(ledger.sessionDeviceId(sessionId) ?? undefined))
        used.set(recipient, now);
    return [...used].toSorted(([, a], [, b]) => b - a).map(([recipient]) => recipient);
  }

  /** The device itself, or the desktop app that asked for its alerts last if it still runs. */
  #recipients(deviceId: string | undefined): Recipient[] {
    if (deviceId !== undefined) return [deviceId];
    return [...this.#asked]
      .filter(([recipient]) => isDesktop(recipient) && this.#runs(recipient))
      .toSorted(([, a], [, b]) => b.at - a.at)
      .map(([recipient]) => recipient)
      .slice(0, 1);
  }

  #runs = (recipient: Recipient) =>
    Date.now() - (this.#asked.get(recipient)?.at ?? -Infinity) < RUNS_MS;

  #mayAlert(recipient: Recipient, { card, sessionId, dedupeKey }: Alert): boolean {
    // A device that no push can wake has to ask for the result.
    if (!card) {
      if (!this.#mayShowResult(sessionId, dedupeKey, isDesktop(recipient) ? undefined : recipient))
        return false;
      return this.options.phones().includes(recipient)
        ? this.options.resultPhones().includes(recipient)
        : this.#asked.has(recipient);
    }
    // A tap has to lead to the card, so an older app gets only those of its own leg.
    const holder = this.options.ledger.sessionDeviceId(card.sessionId);
    if (isDesktop(recipient) ? holder === null : holder === recipient) return true;
    // A phone is woken before it can say what it shows. It then gets nothing if it is older.
    return (
      (this.options.isShared(card) || this.options.phones().includes(recipient)) &&
      this.#asked.get(recipient)?.showsCards !== false
    );
  }

  #isInFront(card: ConversationCard): boolean {
    return (
      this.#isOnOlderApp(card) ||
      [...this.#shown.values()].some((cards) => cards.includes(card.cardId))
    );
  }

  /** Such an app reports only what it shows of the chat, which has the questions in it. */
  #isOnOlderApp(card: ConversationCard): boolean {
    const { ledger, isOnOlderApp } = this.options;
    const { sessionId, taskId } = card;
    if (!isOnOlderApp(sessionId)) return false;
    if (!isAskedInWords(card)) return true;
    const asked = ledger.projectedTaskRequest(sessionId, taskId)?.event.sequence ?? Infinity;
    return asked <= (this.#read.get(sessionId) ?? 0);
  }

  /** The devices are named first, because saving a card already wakes the phone. */
  #add(alert: Alert, recipients: readonly Recipient[]) {
    alert.isForAnyone = false;
    for (const recipient of recipients) {
      alert.on.add(recipient);
      alert.told.add(recipient);
    }
    if (alert.card) this.#saveCard(alert.card);
  }

  #saveCard(card: ConversationCard) {
    const { ledger, isShared } = this.options;
    const { sessionId, taskId } = card;
    const task =
      ledger.delegationForTask(sessionId, taskId) ?? ledger.taskOutcome(sessionId, taskId);
    const dispatch = task && ledger.taskDispatchForCommand(task.commandId);
    const isWhole = isShared(card);
    const language = cardLanguage(ledger, sessionId);
    const request = dispatch && shownRequest(dispatch, language);
    saveJobItem(ledger, {
      sessionId,
      dedupeKey: cardItemKey(card),
      title: (isWhole && request) || YOUR_REQUEST[language],
      status: "needs_decision",
      // The inbox is the same on every device.
      text: [
        isWhole && asks(card, language),
        !(isWhole && isAskedInWords(card)) && HOW_TO_ANSWER[language],
      ]
        .filter(Boolean)
        .join("\n\n"),
      expiresAt: staysUntil(card),
    });
  }

  #takeDown(alert: Alert, state: "read" | "acted") {
    if (!alert.told.size && !alert.isForAnyone && !alert.isKept) return;
    alert.on.clear();
    alert.isForAnyone = false;
    const item = this.#item(alert);
    if (item) this.#settle(item, state);
  }

  #settle(item: PhoneInboxItem, state: "read" | "acted") {
    if (item.state === "unread" || (item.state === "read" && state === "acted"))
      this.options.ledger.phoneErrands.markInboxItemReviewed(item.itemId, state);
  }

  #item({ dedupeKey }: Alert) {
    return this.#items().find((item) => item.dedupeKey === dedupeKey);
  }

  #items() {
    return this.options.ledger.phoneErrands.listInboxItems({ kind: "job_result", limit: 200 });
  }
}

/** The date of a card without an end of its own. It lies days ahead and moves on with each day. */
const staysUntil = ({ kind, card }: ConversationCard): number | undefined =>
  kind === "action" && card.state === "pending" && card.expiresAt > Date.now() + 3 * DAY_MS
    ? card.expiresAt
    : undefined;

/** The operator asks these in words, so she can also ask them on a call. */
const isAskedInWords = ({ kind }: ConversationCard) => kind === "question" || kind === "approval";

/** The heading that the app gives the card. The reason alone does not say it in the inbox. */
function whatWaits(card: ActionApproval, language: VoiceLocale): string | undefined {
  if (card.tool === "remove_watch_rule") return;
  const { message } = card.args;
  return message
    ? messageWaits(shownLine(addressees(message) ?? "", ""))[language]
    : ownCardTitle(card.args, language);
}

function asks(waiting: ConversationCard, language: VoiceLocale): string {
  switch (waiting.kind) {
    case "action":
      return waiting.card.state === "pending"
        ? [whatWaits(waiting.card, language), waiting.card.reason].filter(Boolean).join(" ")
        : "";
    case "draft":
      return waiting.card.state === "pending"
        ? messageWaits(waiting.card.recipient.name)[language]
        : "";
    case "reminder.create":
      return waiting.card.state === "pending" ? reminderWaits(waiting.card.title)[language] : "";
    case "approval":
      return waiting.card.prompt;
    case "question":
      return waiting.card.questions
        .map(({ question, options }) =>
          [question, ...options.map(({ label }) => `• ${label}`)].join("\n"),
        )
        .join("\n\n");
  }
}
