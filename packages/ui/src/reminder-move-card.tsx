import type { ReminderMoveCard as Proposal } from "@overseer/protocol";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { type StillUp, createAnsweredCard } from "./answered-card";
import { Button } from "./button";
import { dateInZone, slotInZone } from "./reminder-pause-card";

type PendingMove = Extract<Proposal, { state: "pending" }>;
type Decision = "approve" | "deny";

const outcomeText: Record<Extract<Proposal, { state: "resolved" }>["outcome"], string> = {
  moved: "Reminder moved.",
  elapsed: "The new time passed before you answered, so the reminder was not moved.",
  stale: "The reminder changed or came due before you answered, so it was not moved.",
  absent: "That reminder no longer exists.",
  denied: "Reminder not moved.",
  failed: "The reminder could not be moved.",
  indeterminate: "Outcome unknown. Check the reminder before trying again.",
};

/**
 * Both slots in the reminder's zone. Two different instants always read differently: if the
 * localized form would show them alike, both are shown as exact ISO instants instead.
 */
export function movedSlots(move: Pick<PendingMove, "fromDueAt" | "toDueAt" | "timezone">) {
  const from = slotInZone(move.fromDueAt, move.timezone);
  const to = slotInZone(move.toDueAt, move.timezone);
  return from === to ? { from: move.fromDueAt, to: move.toDueAt } : { from, to };
}

export function ReminderMoveCard({
  move,
  respond,
}: {
  move: Proposal;
  respond: (move: PendingMove, decision: Decision) => Promise<void>;
}) {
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
      setError(failure instanceof Error ? failure.message : "The decision could not be confirmed.");
      submitting.current = false;
      setBusy(false);
    }
  }

  if (move.state === "resolved")
    return (
      <section className="action-approval-card" aria-label="Move reminder" aria-live="polite">
        <h2>Move reminder</h2>
        <p role="status">{outcomeText[move.outcome]}</p>
      </section>
    );

  const slots = movedSlots(move);
  return (
    <section className="action-approval-card" aria-label="Move reminder" aria-live="polite">
      <h2>Move reminder</h2>
      <dl>
        <dt>Reminder</dt>
        <dd className="action-approval-card__verbatim">{move.title}</dd>
        <dt>From</dt>
        <dd>
          {slots.from} ({move.timezone})
        </dd>
        <dt>To</dt>
        <dd>
          {slots.to} ({move.timezone})
        </dd>
        <dt>Created</dt>
        <dd>
          {move.sameTitleCount > 0
            ? slotInZone(move.createdAt, move.timezone)
            : dateInZone(move.createdAt, move.timezone)}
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
      {move.sameTitleCount > 0 && (
        <p>
          {move.sameTitleCount === 1
            ? "1 other reminder has this title."
            : `${move.sameTitleCount} other reminders have this title.`}
        </p>
      )}
      <p>It fires once, at the new time, instead of the old one.</p>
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
            Deny
          </Button>
          <Button type="button" disabled={busy} onClick={() => void decide("approve")}>
            Allow once
          </Button>
        </div>
      )}
    </section>
  );
}

export function mountReminderMoveCard(
  host: HTMLElement,
  respond: (move: PendingMove, decision: Decision, stillUp: StillUp) => Promise<void>,
) {
  const root = createRoot(host);
  const answered = createAnsweredCard();
  let move: Proposal | null = null;
  function show(next: Proposal | null) {
    move = next;
    const { opening, stillUp } = answered.show(
      next?.state === "pending" ? next.approvalId : undefined,
    );
    host.hidden = next === null;
    root.render(
      next ? (
        <ReminderMoveCard
          key={`${next.approvalId} ${opening}`}
          move={next}
          respond={(asked, decision) => respond(asked, decision, stillUp)}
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
