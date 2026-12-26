import type { ReminderCreateCard as Proposal } from "@overseer/protocol";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { type StillUp, createAnsweredCard } from "./answered-card";
import { Button } from "./button";
import { slotInZone } from "./reminder-pause-card";

type PendingCreate = Extract<Proposal, { state: "pending" }>;
type Decision = "approve" | "deny";

const outcomeText: Record<Extract<Proposal, { state: "resolved" }>["outcome"], string> = {
  created: "Reminder created.",
  elapsed: "That time passed before you answered, so no reminder was created.",
  denied: "No reminder created.",
  failed: "The reminder could not be created.",
  indeterminate: "Outcome unknown. Check your reminders before asking again.",
};

export function ReminderCreateCard({
  create,
  respond,
  decided,
}: {
  create: Proposal;
  respond: (create: PendingCreate, decision: Decision) => Promise<void>;
  /** What was decided elsewhere. It takes the place of the buttons. */
  decided?: string;
}) {
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const expiresAt = create.state === "pending" ? create.expiresAt : undefined;

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  async function decide(decision: Decision) {
    if (create.state !== "pending" || submitting.current || Date.now() >= create.expiresAt) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await respond(create, decision);
      // The daemon's next projection supplies the durable outcome.
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The decision could not be confirmed.");
      submitting.current = false;
      setBusy(false);
    }
  }

  if (create.state === "resolved")
    return (
      <section className="action-approval-card" aria-label="Create reminder" aria-live="polite">
        <h2>Create reminder</h2>
        <p role="status">{outcomeText[create.outcome]}</p>
      </section>
    );

  return (
    <section className="action-approval-card" aria-label="Create reminder" aria-live="polite">
      <h2>Create reminder</h2>
      <dl>
        <dt>Reminder</dt>
        <dd className="action-approval-card__verbatim">{create.title}</dd>
        <dt>When</dt>
        <dd>
          {slotInZone(create.dueAt, create.timezone)} ({create.timezone})
        </dd>
      </dl>
      <p>It fires once. A reminder that has fired can't be taken back.</p>
      {error && !decided && <p role="alert">{error}</p>}
      {decided || expired ? (
        <p role="status">{decided ?? "Approval expired."}</p>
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

export function mountReminderCreateCard(
  host: HTMLElement,
  respond: (create: PendingCreate, decision: Decision, stillUp: StillUp) => Promise<void>,
) {
  const root = createRoot(host);
  const answered = createAnsweredCard();
  let create: Proposal | null = null;
  function show(next: Proposal | null) {
    create = next;
    const { opening, stillUp } = answered.show(
      next?.state === "pending" ? next.approvalId : undefined,
    );
    host.hidden = next === null;
    root.render(
      next ? (
        <ReminderCreateCard
          key={`${next.approvalId} ${opening}`}
          create={next}
          respond={(asked, decision) => respond(asked, decision, stillUp)}
        />
      ) : null,
    );
  }
  return {
    show,
    clearPending(taskId: string | undefined) {
      if (create?.state === "pending" && (!taskId || create.taskId === taskId)) show(null);
    },
  };
}
