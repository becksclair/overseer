import {
  reminderListResponseSchema,
  type VoiceLocale,
  type PausedReminder,
} from "@overseer/protocol";
import { LoaderCircle, Play, X } from "lucide-react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button";
import { cardTexts, slotInZone } from "./card-texts.ts";

/** What the daemon said about one resume; `status` is absent when the outcome is unknown. */
export type ResumeResult = { ok: true } | { ok: false; status?: number; message: string };

export type PausedRemindersActions = {
  language?: () => VoiceLocale | undefined;
  /** Sends the shown revision once; never retried. */
  resume(reminderId: string, revision: number): Promise<ResumeResult>;
  /** Re-reads the reminder list, so the panel shows what actually happened. */
  refresh(): void;
};

/** The latest resume's outcome. It outlives its row, which a refresh may remove. */
export type ResumeNotice = { tone: "status" | "alert"; text: string };
export type ResumeState = { busy?: string; notice?: ResumeNotice };

/** A one-off whose time has passed can't be resumed: the daemon refuses it. */
const expired = (reminder: PausedReminder, now: number) =>
  reminder.kind === "once" && Date.parse(reminder.dueAt) <= now;

function outcome(title: string, result: ResumeResult, language?: VoiceLocale): ResumeNotice {
  const copy = cardTexts(language).reminders;
  if (result.ok) return { tone: "status", text: copy.ok(title) };
  if (result.status === undefined)
    return {
      tone: "alert",
      text: copy.unknown(title),
    };
  if (result.status === 409) return { tone: "alert", text: copy.changed(title) };
  if (result.status === 404 || result.status === 410)
    return { tone: "alert", text: copy.gone(title) };
  if (result.message.includes("dueAt has passed"))
    return { tone: "alert", text: copy.expired(title) };
  return { tone: "alert", text: `${copy.failed(title)} ${result.message}` };
}

/**
 * Resumes one paused reminder at a time. A second request while one is in flight is ignored, a
 * failure is explained rather than retried, and every sent request re-reads the list. A list read
 * that began before the latest resume settled may predate it, so it is discarded.
 */
export class ReminderResumer {
  #state: ResumeState = {};
  #settled = 0;
  readonly #listeners = new Set<(state: ResumeState) => void>();
  readonly #actions: PausedRemindersActions;
  readonly #now: () => number;

  constructor(actions: PausedRemindersActions, now: () => number = Date.now) {
    this.#actions = actions;
    this.#now = now;
  }

  get state(): ResumeState {
    return this.#state;
  }

  subscribe(listener: (state: ResumeState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Call before reading the list; pass the token to {@link isCurrentRead} with its result. */
  beginRead(): number {
    return this.#settled;
  }

  isCurrentRead(token: number): boolean {
    return token === this.#settled;
  }

  dismiss(): void {
    if (this.#state.notice) this.#set({ busy: this.#state.busy });
  }

  async resume(reminder: PausedReminder): Promise<void> {
    if (this.#state.busy !== undefined || reminder.revision === undefined) return;
    if (expired(reminder, this.#now())) {
      this.#set({
        notice: {
          tone: "alert",
          text: cardTexts(this.#actions.language?.()).reminders.expired(reminder.title),
        },
      });
      return;
    }
    this.#set({ busy: reminder.id });
    let result: ResumeResult;
    try {
      result = await this.#actions.resume(reminder.id, reminder.revision);
    } catch (error) {
      result = { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    this.#settled++;
    this.#set({ notice: outcome(reminder.title, result, this.#actions.language?.()) });
    this.#actions.refresh();
  }

  #set(state: ResumeState) {
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }
}

export function PausedReminders({
  language,
  reminders,
  resumer,
  now,
}: {
  language?: VoiceLocale | undefined;
  reminders: readonly PausedReminder[];
  resumer: ReminderResumer;
  /** Fixed for tests; otherwise the current time, re-read when a one-off's time arrives. */
  now?: number;
}) {
  const copy = cardTexts(language).reminders;
  const [{ busy, notice }, setState] = useState(resumer.state);
  const [, setTick] = useState(0);
  useEffect(() => resumer.subscribe(setState), [resumer]);
  const at = now ?? Date.now();
  // Re-render when the next one-off's time arrives, so its Resume control goes away on time.
  const nextDeadline = Math.min(
    ...reminders.flatMap((reminder) =>
      reminder.kind === "once" && Date.parse(reminder.dueAt) > at
        ? [Date.parse(reminder.dueAt)]
        : [],
    ),
  );
  useEffect(() => {
    if (now !== undefined || !Number.isFinite(nextDeadline)) return;
    const timer = setTimeout(() => setTick((tick) => tick + 1), nextDeadline - Date.now() + 50);
    return () => clearTimeout(timer);
  }, [nextDeadline, now]);
  if (reminders.length === 0 && !notice) return null;
  const titles = new Map<string, number>();
  for (const { title } of reminders) titles.set(title, (titles.get(title) ?? 0) + 1);

  return (
    <section className="paused-reminders" aria-label={copy.heading}>
      {notice && (
        <p className="paused-reminders__notice" role={notice.tone}>
          <span>{notice.text}</span>
          <Button
            variant="ghost"
            size="icon"
            aria-label={copy.dismiss}
            onClick={() => resumer.dismiss()}
          >
            <X aria-hidden="true" />
          </Button>
        </p>
      )}
      {reminders.length > 0 && (
        <details>
          <summary>
            {copy.heading} ({reminders.length})
          </summary>
          <ul>
            {reminders.map((reminder) => {
              const namesake = (titles.get(reminder.title) ?? 0) > 1;
              const gone = expired(reminder, at);
              return (
                <li
                  className="paused-reminder"
                  data-paused-reminder={reminder.id}
                  key={reminder.id}
                >
                  <div className="paused-reminder__copy">
                    <strong>{reminder.title}</strong>
                    <span>
                      {reminder.kind === "recurring" ? (
                        <>
                          {copy.repeat} <code>{reminder.cron}</code> ({reminder.timezone})
                        </>
                      ) : (
                        <>
                          {copy.due} {slotInZone(reminder.dueAt, reminder.timezone, language)} (
                          {reminder.timezone})
                        </>
                      )}
                    </span>
                    <span>
                      {copy.paused} {slotInZone(reminder.pausedAt, reminder.timezone, language)}
                    </span>
                    {namesake && (
                      <span>
                        {copy.created} {slotInZone(reminder.createdAt, reminder.timezone, language)}{" "}
                        · <code>{reminder.id}</code>
                      </span>
                    )}
                    {gone && <span>{copy.past}</span>}
                  </div>
                  {!gone && reminder.revision !== undefined && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy !== undefined}
                      aria-label={`${copy.resume} ${reminder.title}`}
                      onClick={() => void resumer.resume(reminder)}
                    >
                      {busy === reminder.id ? (
                        <LoaderCircle aria-hidden="true" />
                      ) : (
                        <Play aria-hidden="true" />
                      )}
                      {copy.resume}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </section>
  );
}

/**
 * Lists every paused reminder in `host` with a Resume control. The app feeds it each body it
 * already reads from `GET /v1/reminders`, taking a {@link ReminderResumer.beginRead} token before
 * the read, so it adds no polling of its own and a read that predates a resume is ignored.
 */
export function mountPausedReminders(host: HTMLElement, actions: PausedRemindersActions) {
  const root = createRoot(host);
  const resumer = new ReminderResumer(actions);
  let reminders: readonly PausedReminder[] = [];
  const render = () => {
    host.hidden = reminders.length === 0 && !resumer.state.notice;
    root.render(
      <PausedReminders language={actions.language?.()} reminders={reminders} resumer={resumer} />,
    );
  };
  resumer.subscribe(render);
  return {
    beginRead: () => resumer.beginRead(),
    update(body: unknown, read: number) {
      if (!resumer.isCurrentRead(read)) return;
      const parsed = reminderListResponseSchema.safeParse(body);
      if (!parsed.success) return;
      reminders = parsed.data.pausedReminders;
      render();
    },
  };
}
