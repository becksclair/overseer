import type { ReminderPause } from "@overseer/protocol";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { type StillUp, createAnsweredCard } from "./answered-card";
import { Button } from "./button";

type PendingPause = Extract<ReminderPause, { state: "pending" }>;
type Decision = "approve" | "deny";

const outcomeText: Record<Extract<ReminderPause, { state: "resolved" }>["outcome"], string> = {
  paused: "Reminder paused.",
  stale: "The reminder changed or came due, so it was not paused.",
  absent: "The reminder no longer exists.",
  denied: "Reminder kept.",
  failed: "The reminder could not be paused.",
  indeterminate: "Pause outcome unknown. Check the reminder before trying again.",
};

/**
 * Shows the exact slot in the reminder's own zone, with its UTC offset (so the two 02:30s of a
 * clock change differ) and any seconds a one-off reminder was set to.
 */
export function slotInZone(instant: string, timeZone: string) {
  const date = new Date(instant);
  const withinMinute = date.getUTCSeconds() * 1000 + date.getUTCMilliseconds();
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...(withinMinute ? { second: "2-digit" } : {}),
      ...(withinMinute % 1000 ? { fractionalSecondDigits: 3 } : {}),
      timeZone,
      timeZoneName: "shortOffset",
    }).format(date);
  } catch {
    return instant;
  }
}

export function dateInZone(instant: string, timeZone: string) {
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone }).format(
      new Date(instant),
    );
  } catch {
    return instant;
  }
}

export function ReminderPauseCard({
  pause,
  respond,
}: {
  pause: ReminderPause;
  respond: (pause: PendingPause, decision: Decision) => Promise<void>;
}) {
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const expiresAt = pause.state === "pending" ? pause.expiresAt : undefined;

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  async function decide(decision: Decision) {
    if (pause.state !== "pending" || submitting.current || Date.now() >= pause.expiresAt) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await respond(pause, decision);
      // The daemon's next projection supplies the durable outcome.
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The decision could not be confirmed.");
      submitting.current = false;
      setBusy(false);
    }
  }

  if (pause.state === "resolved")
    return (
      <section className="action-approval-card" aria-label="Pause reminder" aria-live="polite">
        <h2>Pause reminder</h2>
        <p role="status">{outcomeText[pause.outcome]}</p>
      </section>
    );

  return (
    <section className="action-approval-card" aria-label="Pause reminder" aria-live="polite">
      <h2>Pause reminder</h2>
      <dl>
        <dt>Reminder</dt>
        <dd>{pause.title}</dd>
        <dt>Next</dt>
        <dd>
          {slotInZone(pause.nextDueAt, pause.timezone)} ({pause.timezone})
        </dd>
        {pause.cron && (
          <>
            <dt>Repeats</dt>
            <dd>
              <code>{pause.cron}</code> ({pause.timezone})
            </dd>
          </>
        )}
        <dt>Created</dt>
        <dd>
          {pause.sameTitleCount > 0
            ? slotInZone(pause.createdAt, pause.timezone)
            : dateInZone(pause.createdAt, pause.timezone)}
        </dd>
        {pause.sameTitleCount > 0 && (
          <>
            {/* Namesakes can share a schedule and creation time; the ID always differs. */}
            <dt>ID</dt>
            <dd>
              <code>{pause.reminderId}</code>
            </dd>
          </>
        )}
      </dl>
      {pause.sameTitleCount > 0 && (
        <p>
          {pause.sameTitleCount === 1
            ? "1 other reminder has this title."
            : `${pause.sameTitleCount} other reminders have this title.`}
        </p>
      )}
      <p>
        {pause.kind === "recurring"
          ? "Pausing stops every future occurrence until you resume it under Paused reminders."
          : "Pausing stops this reminder from firing. You can resume it under Paused reminders until its time passes; after that, create a new one."}
      </p>
      {error && <p role="alert">{error}</p>}
      {expired ? (
        <p role="status">Approval expired.</p>
      ) : (
        <div className="action-approval-card__actions">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void decide("deny")}
          >
            Keep
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => void decide("approve")}
          >
            Pause
          </Button>
        </div>
      )}
    </section>
  );
}

export function mountReminderPauseCard(
  host: HTMLElement,
  respond: (pause: PendingPause, decision: Decision, stillUp: StillUp) => Promise<void>,
) {
  const root = createRoot(host);
  const answered = createAnsweredCard();
  let pause: ReminderPause | null = null;
  function show(next: ReminderPause | null) {
    pause = next;
    const { opening, stillUp } = answered.show(
      next?.state === "pending" ? next.approvalId : undefined,
    );
    host.hidden = next === null;
    root.render(
      next ? (
        <ReminderPauseCard
          key={`${next.approvalId} ${opening}`}
          pause={next}
          respond={(asked, decision) => respond(asked, decision, stillUp)}
        />
      ) : null,
    );
  }
  return {
    show,
    clearPending(taskId: string | undefined) {
      if (pause?.state === "pending" && (!taskId || pause.taskId === taskId)) show(null);
    },
  };
}
