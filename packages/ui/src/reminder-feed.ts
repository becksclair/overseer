import { cardTexts } from "./card-texts.ts";
import type { VoiceLocale } from "@overseer/protocol";
import { reminderListResponseSchema, type ReminderItem } from "@overseer/protocol";

export type ReminderTransport = {
  language?: () => VoiceLocale | undefined;
  /** Resolves with the body of `GET /v1/reminders`. */
  load(watch?: string): Promise<unknown>;
  /** Resolves once the daemon has cleared the item for every client, including an unknown ID. */
  acknowledge(itemId: string): Promise<void>;
};

export type ReminderFeedState = {
  items: readonly ReminderItem[];
  acknowledging: ReadonlySet<string>;
  error?: { itemId: string; message: string };
};

/**
 * Fired reminders shared with the daemon's other clients.
 *
 * At most one list request is in flight and at most one more waits behind it, so polls cannot
 * pile up behind a slow daemon, yet every refresh (for example after reconnecting) is answered by
 * a read that started after it was requested. A list request that was in flight while an
 * acknowledgement completed is discarded, so a slow read cannot bring back an item this client
 * has just cleared.
 */
export class ReminderFeed {
  #state: ReminderFeedState = { items: [], acknowledging: new Set() };
  readonly #listeners = new Set<(state: ReminderFeedState) => void>();
  readonly #transport: ReminderTransport;
  #loading?: Promise<void>;
  #queued?: Promise<void>;
  #acknowledgements = 0;
  #watch?: string;
  #poll?: (needed: boolean) => void;

  constructor(transport: ReminderTransport) {
    this.#transport = transport;
  }

  /** A watched read must be confirmed by this connection before polling can stop. */
  reconcile(visible: () => boolean, intervalMs: number) {
    let timer: ReturnType<typeof setInterval> | undefined;
    const refresh = () => {
      if (visible()) void this.refresh();
    };
    this.#poll = (needed) => {
      if (needed) timer ??= setInterval(refresh, intervalMs);
      else {
        clearInterval(timer);
        timer = undefined;
      }
    };
    this.#poll(true);
    return {
      refresh,
      watch: (id?: string) => {
        if (id === this.#watch) return;
        this.#watch = id;
        this.#poll?.(true);
        if (id) refresh();
      },
      changed: (id: string) => {
        // A foreground app can still have a covered page. Native defers background
        // hints on the socket until the next foreground read.
        if (id && id === this.#watch) void this.refresh();
      },
    };
  }

  get language() {
    return this.#transport.language?.();
  }
  get state(): ReminderFeedState {
    return this.#state;
  }

  subscribe(listener: (state: ReminderFeedState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Reconcile with the daemon. Failures keep the last known items; the next refresh retries. */
  refresh(): Promise<void> {
    if (this.#loading)
      return (this.#queued ??= this.#loading.then(() => {
        this.#queued = undefined;
        return this.refresh();
      }));
    this.#loading = this.#load().finally(() => (this.#loading = undefined));
    return this.#loading;
  }

  async #load() {
    const acknowledgements = this.#acknowledgements;
    let items: ReminderItem[];
    const watch = this.#watch;
    try {
      const body = await this.#transport.load(watch);
      items = reminderListResponseSchema.parse(body).items;
      if (watch && watch === this.#watch)
        this.#poll?.((body as { watch?: unknown }).watch !== watch);
    } catch {
      if (watch && watch === this.#watch) this.#poll?.(true);
      return;
    }
    if (acknowledgements !== this.#acknowledgements) return;
    const ids = new Set(items.map(({ id }) => id));
    this.#set({
      ...this.#state,
      items,
      error: this.#state.error && ids.has(this.#state.error.itemId) ? this.#state.error : undefined,
    });
  }

  async acknowledge(itemId: string): Promise<void> {
    if (this.#state.acknowledging.has(itemId)) return;
    this.#set({
      ...this.#state,
      acknowledging: new Set([...this.#state.acknowledging, itemId]),
      error: undefined,
    });
    try {
      await this.#transport.acknowledge(itemId);
      this.#acknowledgements++;
      this.#set({
        ...this.#state,
        items: this.#state.items.filter(({ id }) => id !== itemId),
        acknowledging: without(this.#state.acknowledging, itemId),
      });
    } catch (error) {
      this.#set({
        ...this.#state,
        acknowledging: without(this.#state.acknowledging, itemId),
        error: {
          itemId,
          message:
            error instanceof Error ? error.message : cardTexts(this.language).reminders.clearFailed,
        },
      });
      return;
    }
    await this.refresh();
  }

  #set(state: ReminderFeedState) {
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }
}

function without(ids: ReadonlySet<string>, id: string) {
  const next = new Set(ids);
  next.delete(id);
  return next;
}

/** The original due time, in the zone the reminder was created for. */
export function reminderDueLabel(
  item: Pick<ReminderItem, "dueAt" | "timezone" | "overdue">,
  language?: VoiceLocale,
) {
  const copy = cardTexts(language).reminders;
  const locale = language === "en" ? undefined : language;
  const options: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };
  let due: string;
  try {
    due = new Intl.DateTimeFormat(locale, { ...options, timeZone: item.timezone }).format(
      new Date(item.dueAt),
    );
  } catch {
    due = new Intl.DateTimeFormat(locale, options).format(new Date(item.dueAt));
  }
  return `${item.overdue ? copy.overdue : copy.due} ${due}`;
}
