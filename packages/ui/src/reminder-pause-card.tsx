import type { ReminderPause, VoiceLocale } from "@overseer/protocol";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { OwnCards, StillUp } from "./own-cards";
import { Button } from "./button";
import { cardTexts, dateInZone, slotInZone } from "./card-texts.ts";

type PendingPause = Extract<ReminderPause, { state: "pending" }>;
type Decision = "approve" | "deny";

export function ReminderPauseCard({
  pause,
  respond,
  language,
}: {
  pause: ReminderPause;
  respond: (pause: PendingPause, decision: Decision) => Promise<void>;
  /** Of the persona that asks. */
  language?: VoiceLocale | undefined;
}) {
  const texts = cardTexts(language);
  const { title, next, repeats, kinds, buttons, outcomes } = texts.pauseReminder;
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
      setError(failure instanceof Error ? failure.message : texts.unconfirmed);
      submitting.current = false;
      setBusy(false);
    }
  }

  if (pause.state === "resolved")
    return (
      <section className="action-approval-card" aria-label={title} aria-live="polite">
        <h2>{title}</h2>
        <p role="status">{outcomes[pause.outcome]}</p>
      </section>
    );

  return (
    <section className="action-approval-card" aria-label={title} aria-live="polite">
      <h2>{title}</h2>
      <dl>
        <dt>{texts.reminder.name}</dt>
        <dd>{pause.title}</dd>
        <dt>{next}</dt>
        <dd>
          {slotInZone(pause.nextDueAt, pause.timezone, language)} ({pause.timezone})
        </dd>
        {pause.cron && (
          <>
            <dt>{repeats}</dt>
            <dd>
              <code>{pause.cron}</code> ({pause.timezone})
            </dd>
          </>
        )}
        <dt>{texts.reminder.created}</dt>
        <dd>
          {pause.sameTitleCount > 0
            ? slotInZone(pause.createdAt, pause.timezone, language)
            : dateInZone(pause.createdAt, pause.timezone, language)}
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
      {pause.sameTitleCount > 0 && <p>{texts.reminder.sameTitle(pause.sameTitleCount)}</p>}
      <p>{kinds[pause.kind]}</p>
      {error && <p role="alert">{error}</p>}
      {expired ? (
        <p role="status">{texts.expired}</p>
      ) : (
        <div className="action-approval-card__actions">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void decide("deny")}
          >
            {buttons.deny}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => void decide("approve")}
          >
            {buttons.approve}
          </Button>
        </div>
      )}
    </section>
  );
}

export function mountReminderPauseCard(
  host: HTMLElement,
  ownCards: OwnCards,
  respond: (pause: PendingPause, decision: Decision, stillUp: StillUp) => Promise<void>,
) {
  const root = createRoot(host);
  const place = ownCards.place(() => show(null));
  let pause: ReminderPause | null = null;
  function show(next: ReminderPause | null) {
    pause = next;
    const { opening, stillUp } = place.show(next?.approvalId, next?.state === "pending");
    host.hidden = next === null;
    root.render(
      next ? (
        <ReminderPauseCard
          key={`${next.approvalId} ${opening}`}
          pause={next}
          respond={(asked, decision) => respond(asked, decision, stillUp)}
          language={ownCards.language()}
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
