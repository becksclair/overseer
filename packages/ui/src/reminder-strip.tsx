import { Bell, Check, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button";
import { ReminderFeed, reminderDueLabel, type ReminderTransport } from "./reminder-feed";

/** How often a visible client reconciles with acknowledgements made on another client. */
export const REMINDER_POLL_MS = 5_000;

function ReminderStrip({ feed }: { feed: ReminderFeed }) {
  const [state, setState] = useState(feed.state);
  useEffect(() => feed.subscribe(setState), [feed]);
  if (state.items.length === 0) return null;
  return (
    <section className="reminder-strip" aria-label="Reminders">
      {state.items.map((item) => {
        const busy = state.acknowledging.has(item.id);
        const error = state.error?.itemId === item.id ? state.error.message : undefined;
        return (
          <article
            className="reminder-row"
            data-overdue={item.overdue}
            data-reminder-item={item.id}
            key={item.id}
            tabIndex={-1}
          >
            <Bell className="reminder-row__icon" aria-hidden="true" />
            <div className="reminder-row__copy">
              <strong>{item.title}</strong>
              <time dateTime={item.dueAt}>{reminderDueLabel(item)}</time>
              {error ? <span role="alert">{error}</span> : null}
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              aria-label={`Mark ${item.title} done`}
              onClick={() => void feed.acknowledge(item.id)}
            >
              {busy ? <LoaderCircle aria-hidden="true" /> : <Check aria-hidden="true" />}
              Done
            </Button>
          </article>
        );
      })}
    </section>
  );
}

/**
 * Show fired reminders in `host` and clear them on acknowledgement. The strip refreshes on mount,
 * every {@link REMINDER_POLL_MS} while the page is visible, and whenever the app calls `refresh`
 * (for example after reconnecting to the daemon).
 */
export function mountReminderStrip(host: HTMLElement, transport: ReminderTransport) {
  const feed = new ReminderFeed(transport);
  createRoot(host).render(<ReminderStrip feed={feed} />);
  const refresh = () => {
    if (document.visibilityState === "visible") void feed.refresh();
  };
  window.setInterval(refresh, REMINDER_POLL_MS);
  document.addEventListener("visibilitychange", refresh);
  void feed.refresh();
  return {
    refresh: () => void feed.refresh(),
    /** Brings a due reminder into view, if it is not done yet. */
    show(itemId: string) {
      void feed.refresh().then(() =>
        requestAnimationFrame(() => {
          for (const row of host.querySelectorAll<HTMLElement>("[data-reminder-item]"))
            if (row.dataset.reminderItem === itemId) row.focus();
        }),
      );
    },
  };
}
