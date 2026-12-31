import { cardTexts } from "./card-texts.ts";
import { Bell, Check, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button";
import { ReminderFeed, reminderDueLabel, type ReminderTransport } from "./reminder-feed";

/** How often a visible client reconciles with acknowledgements made on another client. */
export const REMINDER_POLL_MS = 5_000;

function ReminderStrip({ feed, onRendered }: { feed: ReminderFeed; onRendered: () => void }) {
  const [state, setState] = useState(feed.state);
  useEffect(() => feed.subscribe(setState), [feed]);
  useEffect(onRendered);
  if (state.items.length === 0) return null;
  const copy = cardTexts(feed.language).reminders;
  return (
    <section className="reminder-strip" aria-label={copy.title}>
      {state.items.map((item) => {
        const busy = state.acknowledging.has(item.id);
        const error = state.error?.itemId === item.id ? state.error.message : undefined;
        return (
          <article
            className="reminder-row"
            data-overdue={item.overdue}
            data-reminder-item={item.id}
            data-reminder={`${item.reminderId}@${item.dueAt}`}
            key={item.id}
            tabIndex={-1}
          >
            <Bell className="reminder-row__icon" aria-hidden="true" />
            <div className="reminder-row__copy">
              <strong>{item.title}</strong>
              <time dateTime={item.dueAt}>{reminderDueLabel(item, feed.language)}</time>
              {error ? <span role="alert">{error}</span> : null}
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              aria-label={copy.mark(item.title)}
              onClick={() => void feed.acknowledge(item.id)}
            >
              {busy ? <LoaderCircle aria-hidden="true" /> : <Check aria-hidden="true" />}
              {copy.done}
            </Button>
          </article>
        );
      })}
    </section>
  );
}

/**
 * Show fired reminders in `host` and clear them on acknowledgement. The strip refreshes on mount,
 * on change (or every {@link REMINDER_POLL_MS} without a watch), and when the app calls `refresh`
 * (for example after reconnecting to the daemon).
 */
export function mountReminderStrip(host: HTMLElement, transport: ReminderTransport) {
  const feed = new ReminderFeed(transport);
  let wanted: string | undefined;
  /** An app that a notification just started may draw the row only later. */
  const focusWanted = () => {
    if (wanted === undefined) return;
    for (const row of host.querySelectorAll<HTMLElement>("[data-reminder-item]"))
      if (row.dataset.reminderItem === wanted || row.dataset.reminder === wanted) {
        wanted = undefined;
        row.focus();
        return;
      }
  };
  createRoot(host).render(<ReminderStrip feed={feed} onRendered={focusWanted} />);
  const watch = feed.reconcile(() => document.visibilityState === "visible", REMINDER_POLL_MS);
  document.addEventListener("visibilitychange", watch.refresh);
  void feed.refresh();
  return {
    watch: watch.watch,
    changed: watch.changed,
    refresh: () => void feed.refresh(),
    /**
     * Brings a due reminder into view, if it is not done yet. A notification that was scheduled
     * before the reminder came due names it as `reminderId@dueAt`.
     */
    show(id: string) {
      void feed.refresh().then(() =>
        requestAnimationFrame(() => {
          wanted = id;
          focusWanted();
        }),
      );
    },
  };
}
