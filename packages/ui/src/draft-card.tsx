import { draftMessageSchema, type DraftCard as DraftCardState } from "@overseer/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button";

type PendingDraft = Extract<DraftCardState, { state: "pending" }>;
export type DraftEditInput = { subject?: string; body: string };
export interface DraftCardActions {
  respond(draft: PendingDraft, action: "send" | "cancel"): Promise<void>;
  edit(draft: PendingDraft, change: DraftEditInput): Promise<void>;
}

const editFields = draftMessageSchema.pick({ subject: true, body: true });

export function parseDraftEdit(subject: string, body: string) {
  return editFields.safeParse(subject === "" ? { body } : { subject, body });
}

const outcomeText: Record<Extract<DraftCardState, { state: "resolved" }>["outcome"], string> = {
  sent: "Message sent.",
  cancelled: "Message cancelled. Nothing was sent.",
  failed: "The message was not sent.",
  indeterminate: "Send outcome unknown. Check the conversation before sending again.",
};

export function DraftCard({
  draft,
  actions,
}: {
  draft: DraftCardState;
  actions: DraftCardActions;
}) {
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const pending = draft.state === "pending" ? draft : undefined;
  const [subject, setSubject] = useState(pending?.subject ?? "");
  const [body, setBody] = useState(pending?.body ?? "");
  const submitting = useRef(false);
  const fieldId = useId();
  const expiresAt = pending?.expiresAt;

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  async function run(action: (draft: PendingDraft) => Promise<void>) {
    if (!pending || submitting.current || Date.now() >= pending.expiresAt) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await action(pending);
      // The daemon's next card supplies the new revision or the durable outcome.
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The draft could not be updated.");
      submitting.current = false;
      setBusy(false);
    }
  }

  if (!pending)
    return (
      <section className="action-approval-card draft-card" aria-label="Message draft">
        <h2>Message draft</h2>
        <p role="status">{draft.state === "resolved" && outcomeText[draft.outcome]}</p>
      </section>
    );
  const unchanged = subject === (pending.subject ?? "") && body === pending.body;
  return (
    <section className="action-approval-card draft-card" aria-label="Review message">
      <h2>Review message</h2>
      <dl>
        <dt>To</dt>
        <dd className="action-approval-card__verbatim" dir="auto">
          {pending.recipient.name}
        </dd>
        <dt>Address</dt>
        <dd className="action-approval-card__verbatim" dir="auto">
          <code>{pending.recipient.address}</code>
        </dd>
        <dt>Channel</dt>
        <dd className="action-approval-card__verbatim" dir="auto">
          {pending.channel}
        </dd>
        {pending.subject && !editing && (
          <>
            <dt>Subject</dt>
            <dd className="action-approval-card__verbatim" dir="auto">
              {pending.subject}
            </dd>
          </>
        )}
      </dl>
      {editing ? (
        <form
          className="draft-card__edit"
          onSubmit={(event) => {
            event.preventDefault();
            const change = parseDraftEdit(subject, body);
            if (!change.success) {
              const issue = change.error.issues[0]!;
              setError(`${issue.path[0] === "subject" ? "Subject" : "Message"}: ${issue.message}`);
              return;
            }
            void run((current) => actions.edit(current, change.data));
          }}
        >
          <label htmlFor={`${fieldId}-subject`}>Subject</label>
          {/* A text input would silently strip pasted line breaks before validation. */}
          <textarea
            id={`${fieldId}-subject`}
            dir="auto"
            value={subject}
            rows={1}
            onChange={(event) => setSubject(event.target.value)}
          />
          <label htmlFor={`${fieldId}-body`}>Message</label>
          <textarea
            id={`${fieldId}-body`}
            dir="auto"
            value={body}
            rows={6}
            required
            onChange={(event) => setBody(event.target.value)}
          />
          {error && <p role="alert">{error}</p>}
          <div className="action-approval-card__actions">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setSubject(pending.subject ?? "");
                setBody(pending.body);
                setError("");
                setEditing(false);
              }}
            >
              Discard edits
            </Button>
            <Button type="submit" disabled={busy || expired || unchanged || !body.trim()}>
              Save edits
            </Button>
          </div>
        </form>
      ) : (
        <>
          <p className="draft-card__body" dir="auto">
            {pending.body}
          </p>
          {error && <p role="alert">{error}</p>}
          {busy ? (
            // A Send pressed before expiry may still be delivering; only the daemon knows.
            <p role="status">Waiting for the outcome…</p>
          ) : expired ? (
            <p role="status">Draft expired. Nothing was sent.</p>
          ) : (
            <div className="action-approval-card__actions">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void run((current) => actions.respond(current, "cancel"))}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setEditing(true)}
              >
                Edit
              </Button>
              <Button
                type="button"
                disabled={busy}
                onClick={() => void run((current) => actions.respond(current, "send"))}
              >
                Send
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function mountDraftCard(host: HTMLElement, actions: DraftCardActions) {
  const root = createRoot(host);
  let draft: DraftCardState | null = null;
  function show(next: DraftCardState | null) {
    draft = next;
    host.hidden = next === null;
    root.render(
      next ? (
        <DraftCard key={`${next.draftId}:${next.revision}`} draft={next} actions={actions} />
      ) : null,
    );
  }
  return {
    show,
    clearPending(taskId: string | undefined) {
      if (draft?.state === "pending" && (!taskId || draft.taskId === taskId)) show(null);
    },
  };
}
