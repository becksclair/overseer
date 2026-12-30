import type { ReminderCreateCard as Proposal, VoiceLocale } from "@overseer/protocol";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { OwnCards, StillUp } from "./own-cards";
import { Button } from "./button";
import { cardTexts, slotInZone } from "./card-texts.ts";

type PendingCreate = Extract<Proposal, { state: "pending" }>;
type Decision = "approve" | "deny";

export function ReminderCreateCard({
  create,
  respond,
  decided,
  language,
}: {
  create: Proposal;
  respond: (create: PendingCreate, decision: Decision) => Promise<void>;
  /** What was decided elsewhere. It takes the place of the buttons. */
  decided?: string;
  /** Of the persona that asks. */
  language?: VoiceLocale | undefined;
}) {
  const texts = cardTexts(language);
  const { title, when, firesOnce, outcomes } = texts.createReminder;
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
      setError(failure instanceof Error ? failure.message : texts.unconfirmed);
      submitting.current = false;
      setBusy(false);
    }
  }

  if (create.state === "resolved")
    return (
      <section className="action-approval-card" aria-label={title} aria-live="polite">
        <h2>{title}</h2>
        <p role="status">{outcomes[create.outcome]}</p>
      </section>
    );

  return (
    <section className="action-approval-card" aria-label={title} aria-live="polite">
      <h2>{title}</h2>
      <dl>
        <dt>{texts.reminder.name}</dt>
        <dd className="action-approval-card__verbatim">{create.title}</dd>
        <dt>{when}</dt>
        <dd>
          {slotInZone(create.dueAt, create.timezone, language)} ({create.timezone})
        </dd>
      </dl>
      <p>{firesOnce}</p>
      {error && !decided && <p role="alert">{error}</p>}
      {decided || expired ? (
        <p role="status">{decided ?? texts.expired}</p>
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

export function mountReminderCreateCard(
  host: HTMLElement,
  ownCards: OwnCards,
  respond: (create: PendingCreate, decision: Decision, stillUp: StillUp) => Promise<void>,
) {
  const root = createRoot(host);
  const place = ownCards.place(() => show(null));
  let create: Proposal | null = null;
  function show(next: Proposal | null) {
    create = next;
    const { opening, stillUp } = place.show(next?.approvalId, next?.state === "pending");
    host.hidden = next === null;
    root.render(
      next ? (
        <ReminderCreateCard
          key={`${next.approvalId} ${opening}`}
          create={next}
          respond={(asked, decision) => respond(asked, decision, stillUp)}
          language={ownCards.language()}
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
