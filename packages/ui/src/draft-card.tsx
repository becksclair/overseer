import {
  draftMessageSchema,
  type DraftCard as DraftCardState,
  type VoiceLocale,
} from "@overseer/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { OwnCards, StillUp } from "./own-cards";
import { Button } from "./button";
import { cardTexts } from "./card-texts.ts";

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

type Attempt = { of: string; opening?: number; error?: string };
type Edit = { of: string } & Record<"subject" | "body", string>;

export function DraftCard({
  draft,
  actions,
  decided,
  opening,
  onEdit,
  language,
}: {
  draft: DraftCardState;
  actions: DraftCardActions;
  /** What was decided elsewhere. It takes the place of the buttons. */
  decided?: string;
  /** Changes when it is open again. Who shows it tells what became of an answer from before. */
  opening?: number;
  /** Whether the owner has typed something that is not in the draft. */
  onEdit?: (draftId: string, isUnsaved: boolean) => void;
  /** Of the persona that asks. */
  language?: VoiceLocale | undefined;
}) {
  const labels = cardTexts(language);
  const texts = labels.draft;
  const [expiredAt, setExpiredAt] = useState<number>();
  /** Of the revision and the opening that it names, so that another one starts afresh. */
  const [lastAttempt, setAttempt] = useState<Attempt>();
  const [edit, setEdit] = useState<Edit>();
  const submitting = useRef<Attempt>(undefined);
  const fieldId = useId();

  // A closed draft can come without its text.
  const last = useRef<PendingDraft>(undefined);
  if (draft.state === "pending") last.current = draft;
  const pending = draft.state === "pending" && !decided ? draft : undefined;
  const shown = last.current;
  const outcome =
    decided ?? (draft.state === "resolved" ? texts.outcomes[draft.outcome] : undefined);
  const expiresAt = pending?.expiresAt;
  const expired = expiresAt !== undefined && expiredAt === expiresAt;

  const revision = shown?.revisionHash;
  const isOfNow = (attempt?: Attempt) =>
    attempt?.of === revision && attempt?.opening === opening ? attempt : undefined;
  const attempt = isOfNow(lastAttempt);
  const error = attempt?.error;
  const busy = attempt !== undefined && error === undefined;
  const isUnsaved =
    edit !== undefined && (edit.subject !== (shown?.subject ?? "") || edit.body !== shown?.body);
  // Another revision with the same text is the one that this edit made.
  const editing = edit !== undefined && (isUnsaved || edit.of === revision);

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => setExpiredAt(expiresAt), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);
  useEffect(() => onEdit?.(draft.draftId, isUnsaved), [onEdit, draft.draftId, isUnsaved]);
  // It is saved, so a later change by another device leaves nothing behind.
  const isSaved = edit !== undefined && !editing;
  useEffect(() => {
    if (isSaved) setEdit(undefined);
  }, [isSaved]);

  async function run(action: (draft: PendingDraft) => Promise<void>) {
    if (!pending || Date.now() >= pending.expiresAt) return;
    if (isOfNow(submitting.current)) return;
    const sent: Attempt = { of: pending.revisionHash, opening };
    submitting.current = sent;
    setAttempt(sent);
    try {
      await action(pending);
      // The daemon's next card supplies the new revision or the durable outcome.
    } catch (failure) {
      if (submitting.current === sent) submitting.current = undefined;
      const problem = failure instanceof Error ? failure.message : texts.notUpdated;
      // Another one can be under way by now.
      setAttempt((current) => (current === sent ? { ...sent, error: problem } : current));
    }
  }
  function save(change: Edit) {
    const parsed = parseDraftEdit(change.subject, change.body);
    if (parsed.success) return void run((current) => actions.edit(current, parsed.data));
    const issue = parsed.error.issues[0]!;
    setAttempt({
      of: pending!.revisionHash,
      opening,
      error: texts.invalid[issue.path[0] === "subject" ? "subject" : "body"](issue.message),
    });
  }

  if (!shown || (!pending && !decided && !isUnsaved))
    return (
      <section className="action-approval-card draft-card" aria-label={texts.title}>
        <h2>{texts.title}</h2>
        <p role="status">{outcome}</p>
      </section>
    );
  return (
    <section className="action-approval-card draft-card" aria-label={texts.review}>
      <h2>{pending ? texts.review : texts.title}</h2>
      <dl>
        <dt>{labels.to}</dt>
        <dd className="action-approval-card__verbatim" dir="auto">
          {shown.recipient.name}
        </dd>
        <dt>{texts.address}</dt>
        <dd className="action-approval-card__verbatim" dir="auto">
          <code>{shown.recipient.address}</code>
        </dd>
        <dt>{texts.channel}</dt>
        <dd className="action-approval-card__verbatim" dir="auto">
          {shown.channel}
        </dd>
        {shown.subject && !(pending && editing) && (
          <>
            <dt>{labels.subject}</dt>
            <dd className="action-approval-card__verbatim" dir="auto">
              {shown.subject}
            </dd>
          </>
        )}
      </dl>
      {!pending ? (
        <>
          <p className="draft-card__body" dir="auto">
            {shown.body}
          </p>
          <p role="status">{outcome}</p>
          {isUnsaved && (
            <div className="draft-card__edit">
              <label htmlFor={`${fieldId}-kept`}>{texts.unsaved}</label>
              <textarea
                id={`${fieldId}-kept`}
                dir="auto"
                readOnly
                rows={6}
                value={[edit.subject, edit.body].filter(Boolean).join("\n\n")}
              />
              <div className="action-approval-card__actions">
                <Button type="button" variant="outline" onClick={() => setEdit(undefined)}>
                  {texts.discardText}
                </Button>
              </div>
            </div>
          )}
        </>
      ) : editing ? (
        <form
          className="draft-card__edit"
          onSubmit={(event) => {
            event.preventDefault();
            save(edit);
          }}
        >
          {edit.of !== revision && (
            <>
              <p role="status">{texts.changedMeanwhile}</p>
              <p className="draft-card__body" dir="auto">
                {[pending.subject, pending.body].filter(Boolean).join("\n\n")}
              </p>
            </>
          )}
          <label htmlFor={`${fieldId}-subject`}>{labels.subject}</label>
          {/* A text input would silently strip pasted line breaks before validation. */}
          <textarea
            id={`${fieldId}-subject`}
            dir="auto"
            value={edit.subject}
            rows={1}
            onChange={(event) => setEdit({ ...edit, subject: event.target.value })}
          />
          <label htmlFor={`${fieldId}-body`}>{texts.message}</label>
          <textarea
            id={`${fieldId}-body`}
            dir="auto"
            value={edit.body}
            rows={6}
            required
            onChange={(event) => setEdit({ ...edit, body: event.target.value })}
          />
          {error && <p role="alert">{error}</p>}
          <div className="action-approval-card__actions">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setAttempt(undefined);
                setEdit(undefined);
              }}
            >
              {texts.discardEdits}
            </Button>
            <Button type="submit" disabled={busy || expired || !isUnsaved || !edit.body.trim()}>
              {texts.saveEdits}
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
            <p role="status">{texts.waiting}</p>
          ) : expired ? (
            <p role="status">{texts.expired}</p>
          ) : (
            <div className="action-approval-card__actions">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void run((current) => actions.respond(current, "cancel"))}
              >
                {texts.cancel}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  setEdit({
                    of: pending.revisionHash,
                    subject: pending.subject ?? "",
                    body: pending.body,
                  })
                }
              >
                {texts.edit}
              </Button>
              <Button
                type="button"
                disabled={busy}
                onClick={() => void run((current) => actions.respond(current, "send"))}
              >
                {texts.send}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function mountDraftCard(
  host: HTMLElement,
  ownCards: OwnCards,
  actions: {
    [Name in keyof DraftCardActions]: (
      ...of: [...Parameters<DraftCardActions[Name]>, stillUp: StillUp]
    ) => Promise<void>;
  },
) {
  const root = createRoot(host);
  const place = ownCards.place(() => show(null));
  let draft: DraftCardState | null = null;
  /** What the owner typed for this one is nowhere else yet, so it outlasts the draft. */
  let unsaved: DraftCardState | null = null;
  function render() {
    const { opening, stillUp } = place.show(
      draft?.draftId,
      draft?.state === "pending",
      draft?.state === "pending" ? draft.revisionHash : undefined,
    );
    const kept = unsaved && unsaved.draftId !== draft?.draftId ? unsaved : null;
    host.hidden = !draft && !kept;
    root.render(
      [kept, draft].map(
        (shown) =>
          shown && (
            <DraftCard
              // It can have text of the owner in it, so it stays and frees its buttons itself.
              key={shown.draftId}
              opening={opening}
              draft={shown}
              actions={{
                respond: (of, action) => actions.respond(of, action, stillUp),
                edit: (of, change) => actions.edit(of, change, stillUp),
              }}
              decided={shown === kept ? cardTexts(ownCards.language()).draft.notOpen : undefined}
              language={ownCards.language()}
              onEdit={onEdit}
            />
          ),
      ),
    );
  }
  function onEdit(draftId: string, isUnsaved: boolean) {
    if (isUnsaved && draft?.draftId === draftId) unsaved = draft;
    if (isUnsaved || unsaved?.draftId !== draftId) return;
    unsaved = null;
    render();
  }
  function show(next: DraftCardState | null) {
    draft = next;
    if (next?.state === "pending" && unsaved?.draftId === next.draftId) unsaved = next;
    render();
  }
  return {
    show,
    /** Nothing that was typed may stay either. */
    forget() {
      unsaved = null;
      show(null);
    },
    clearPending(taskId: string | undefined) {
      if (draft?.state === "pending" && (!taskId || draft.taskId === taskId)) show(null);
    },
  };
}
