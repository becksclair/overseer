import type { ReminderMoveCard as Proposal, VoiceLocale } from "@overseer/protocol";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { OwnCards, StillUp } from "./own-cards";
import { Button } from "./button";
import { cardTexts, dateInZone, slotInZone } from "./card-texts.ts";

type PendingMove = Extract<Proposal, { state: "pending" }>;
type Decision = "approve" | "deny";

/**
 * Both slots in the reminder's zone. Two different instants always read differently: if the
 * localized form would show them alike, both are shown as exact ISO instants instead.
 */
export function movedSlots(
  move: Pick<PendingMove, "fromDueAt" | "toDueAt" | "timezone">,
  language?: VoiceLocale,
) {
  const from = slotInZone(move.fromDueAt, move.timezone, language);
  const to = slotInZone(move.toDueAt, move.timezone, language);
  return from === to ? { from: move.fromDueAt, to: move.toDueAt } : { from, to };
}

export function ReminderMoveCard({
  move,
  respond,
  language,
}: {
  move: Proposal;
  respond: (move: PendingMove, decision: Decision) => Promise<void>;
  /** Of the persona that asks. */
  language?: VoiceLocale | undefined;
}) {
  const texts = cardTexts(language);
  const { title, from, to, firesOnce, outcomes } = texts.moveReminder;
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const expiresAt = move.state === "pending" ? move.expiresAt : undefined;

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  async function decide(decision: Decision) {
    if (move.state !== "pending" || submitting.current || Date.now() >= move.expiresAt) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await respond(move, decision);
      // The daemon's next projection supplies the durable outcome.
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : texts.unconfirmed);
      submitting.current = false;
      setBusy(false);
    }
  }

  if (move.state === "resolved")
    return (
      <section className="action-approval-card" aria-label={title} aria-live="polite">
        <h2>{title}</h2>
        <p role="status">{outcomes[move.outcome]}</p>
      </section>
    );

  const slots = movedSlots(move, language);
  return (
    <section className="action-approval-card" aria-label={title} aria-live="polite">
      <h2>{title}</h2>
      <dl>
        <dt>{texts.reminder.name}</dt>
        <dd className="action-approval-card__verbatim">{move.title}</dd>
        <dt>{from}</dt>
        <dd>
          {slots.from} ({move.timezone})
        </dd>
        <dt>{to}</dt>
        <dd>
          {slots.to} ({move.timezone})
        </dd>
        <dt>{texts.reminder.created}</dt>
        <dd>
          {move.sameTitleCount > 0
            ? slotInZone(move.createdAt, move.timezone, language)
            : dateInZone(move.createdAt, move.timezone, language)}
        </dd>
        {move.sameTitleCount > 0 && (
          <>
            {/* Namesakes can share a time and creation date; the ID always differs. */}
            <dt>ID</dt>
            <dd>
              <code>{move.reminderId}</code>
            </dd>
          </>
        )}
      </dl>
      {move.sameTitleCount > 0 && <p>{texts.reminder.sameTitle(move.sameTitleCount)}</p>}
      <p>{firesOnce}</p>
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
            {texts.buttons.deny}
          </Button>
          <Button type="button" disabled={busy} onClick={() => void decide("approve")}>
            {texts.buttons.approve}
          </Button>
        </div>
      )}
    </section>
  );
}

export function mountReminderMoveCard(
  host: HTMLElement,
  ownCards: OwnCards,
  respond: (move: PendingMove, decision: Decision, stillUp: StillUp) => Promise<void>,
) {
  const root = createRoot(host);
  const place = ownCards.place(() => show(null));
  let move: Proposal | null = null;
  function show(next: Proposal | null) {
    move = next;
    const { opening, stillUp } = place.show(next?.approvalId, next?.state === "pending");
    host.hidden = next === null;
    root.render(
      next ? (
        <ReminderMoveCard
          key={`${next.approvalId} ${opening}`}
          move={next}
          respond={(asked, decision) => respond(asked, decision, stillUp)}
          language={ownCards.language()}
        />
      ) : null,
    );
  }
  return {
    show,
    clearPending(taskId: string | undefined) {
      if (move?.state === "pending" && (!taskId || move.taskId === taskId)) show(null);
    },
  };
}
