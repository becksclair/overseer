import { reminderListResponseSchema, type PausedReminder } from "@overseer/protocol";
import { LoaderCircle, Play } from "lucide-react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button";
import { slotInZone } from "./reminder-pause-card";

/** What the daemon said about one resume; `status` is absent when the outcome is unknown. */
export type ResumeResult = { ok: true } | { ok: false; status?: number; message: string };

export type PausedRemindersActions = {
  /** Sends the shown revision once; never retried. */
  resume(reminderId: string, revision: number): Promise<ResumeResult>;
  /** Re-reads the reminder list, so the panel shows what actually happened. */
  refresh(): void;
};

function failureText(result: Extract<ResumeResult, { ok: false }>) {
  if (result.status === undefined)
    return "Couldn't confirm the resume. The list shows whether it took effect.";
  if (result.status === 409) return "This reminder changed since it was shown. Check it again.";
  if (result.status === 404 || result.status === 410) return "This reminder no longer exists.";
  if (result.message.includes("dueAt has passed"))
    return "Its time has passed. Create a new reminder instead.";
  return result.message;
}

export type ResumeState = { busy?: string; messages: ReadonlyMap<string, string> };

/**
 * Resumes one paused reminder at a time. A second request while one is in flight is ignored, a
 * failure is explained rather than retried, and every outcome re-reads the list.
 */
export class ReminderResumer {
  #state: ResumeState = { messages: new Map() };
  readonly #listeners = new Set<(state: ResumeState) => void>();
  readonly #actions: PausedRemindersActions;

  constructor(actions: PausedRemindersActions) {
    this.#actions = actions;
  }

  get state(): ResumeState {
    return this.#state;
  }

  subscribe(listener: (state: ResumeState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async resume(reminderId: string, revision: number): Promise<void> {
    if (this.#state.busy !== undefined) return;
    const messages = new Map(this.#state.messages);
    messages.delete(reminderId);
    this.#set({ busy: reminderId, messages });
    let result: ResumeResult;
    try {
      result = await this.#actions.resume(reminderId, revision);
    } catch (error) {
      result = { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    const next = new Map(this.#state.messages);
    if (!result.ok) next.set(reminderId, failureText(result));
    this.#set({ messages: next });
    this.#actions.refresh();
  }

  #set(state: ResumeState) {
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }
}

/** A one-off whose time has passed can't be resumed: the daemon refuses it. */
const expired = (reminder: PausedReminder, now: number) =>
  reminder.kind === "once" && Date.parse(reminder.dueAt) <= now;

export function PausedReminders({
  reminders,
  resumer,
  now = Date.now(),
}: {
  reminders: readonly PausedReminder[];
  resumer: ReminderResumer;
  now?: number;
}) {
  const [{ busy, messages }, setState] = useState(resumer.state);
  useEffect(() => resumer.subscribe(setState), [resumer]);
  if (reminders.length === 0) return null;
  const titles = new Map<string, number>();
  for (const { title } of reminders) titles.set(title, (titles.get(title) ?? 0) + 1);

  return (
    <details className="paused-reminders">
      <summary>Paused reminders ({reminders.length})</summary>
      <ul>
        {reminders.map((reminder) => {
          const namesake = (titles.get(reminder.title) ?? 0) > 1;
          const gone = expired(reminder, now);
          const message = messages.get(reminder.id);
          return (
            <li className="paused-reminder" data-paused-reminder={reminder.id} key={reminder.id}>
              <div className="paused-reminder__copy">
                <strong>{reminder.title}</strong>
                <span>
                  {reminder.kind === "recurring" ? (
                    <>
                      Repeats <code>{reminder.cron}</code> ({reminder.timezone})
                    </>
                  ) : (
                    <>
                      Due {slotInZone(reminder.dueAt, reminder.timezone)} ({reminder.timezone})
                    </>
                  )}
                </span>
                <span>Paused {slotInZone(reminder.pausedAt, reminder.timezone)}</span>
                {namesake && (
                  <span>
                    Created {slotInZone(reminder.createdAt, reminder.timezone)} ·{" "}
                    <code>{reminder.id}</code>
                  </span>
                )}
                {gone && (
                  <span role="status">Its time has passed. Create a new reminder instead.</span>
                )}
                {message && <span role="alert">{message}</span>}
              </div>
              {!gone && reminder.revision !== undefined && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy !== undefined}
                  aria-label={`Resume ${reminder.title}`}
                  onClick={() => void resumer.resume(reminder.id, reminder.revision!)}
                >
                  {busy === reminder.id ? (
                    <LoaderCircle aria-hidden="true" />
                  ) : (
                    <Play aria-hidden="true" />
                  )}
                  Resume
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/**
 * Lists every paused reminder in `host` with a Resume control. The app feeds it each body it
 * already reads from `GET /v1/reminders`, so it adds no polling of its own.
 */
export function mountPausedReminders(host: HTMLElement, actions: PausedRemindersActions) {
  const root = createRoot(host);
  const resumer = new ReminderResumer(actions);
  return {
    update(body: unknown) {
      const parsed = reminderListResponseSchema.safeParse(body);
      if (!parsed.success) return;
      const reminders = parsed.data.pausedReminders;
      host.hidden = reminders.length === 0;
      root.render(<PausedReminders reminders={reminders} resumer={resumer} />);
    },
  };
}
