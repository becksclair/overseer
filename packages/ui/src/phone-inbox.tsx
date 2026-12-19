import type {
  PhoneInboxAction,
  PhoneInboxActionKind,
  PhoneInboxItem,
  PhoneInboxItemKind,
  PhoneInboxItemState,
  PhoneInboxPriority,
  PhoneInboxSnapshot,
  PhoneLineTranscriptEntry,
} from "@overseer/protocol";
import {
  AlertTriangle,
  Bell,
  CalendarDays,
  Check,
  ChevronDown,
  Clock,
  FileText,
  Link2,
  ListChecks,
  MessageSquare,
  Phone,
  Send,
  Trash2,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "./button.tsx";
import { PhoneDecisionCard, type PhoneDecisionReplyHandler } from "./phone-decision-card.tsx";

export type PhoneInboxActionResult = {
  ok?: boolean;
  reason?: string;
};

export type PhoneInboxOperationResult = PhoneInboxActionResult | void;

export type PhoneInboxActionHandler = (
  item: PhoneInboxItem,
  action: PhoneInboxAction,
) => Promise<PhoneInboxOperationResult>;

export type PhoneInboxItemHandler = (item: PhoneInboxItem) => Promise<PhoneInboxOperationResult>;

export type PhoneInboxLinkHandler = (item: PhoneInboxItem, id: string) => void;

export type PhoneInboxItemCardProps = {
  item: PhoneInboxItem;
  focused?: boolean;
  /** Set by the host when this snapshot is older than the durable inbox. */
  stale?: boolean;
  onAction?: PhoneInboxActionHandler;
  onReview?: PhoneInboxItemHandler;
  onDelete?: PhoneInboxItemHandler;
  onOpenCalendarEvent?: PhoneInboxLinkHandler;
  onOpenNowFollowup?: PhoneInboxLinkHandler;
  onOpenDecisionCard?: PhoneInboxLinkHandler;
};

export type PhoneInboxProps = {
  snapshot: PhoneInboxSnapshot | null;
  focusedItemId?: string | null;
  focusedCardId?: string | null;
  stale?: boolean;
  emptyMessage?: string;
  onReply: PhoneDecisionReplyHandler;
  onAction?: PhoneInboxActionHandler;
  onReview?: PhoneInboxItemHandler;
  onDelete?: PhoneInboxItemHandler;
  onOpenCalendarEvent?: PhoneInboxLinkHandler;
  onOpenNowFollowup?: PhoneInboxLinkHandler;
  onOpenDecisionCard?: PhoneInboxLinkHandler;
};

const KIND_LABELS: Record<PhoneInboxItemKind, string> = {
  call_summary: "Call summary",
  errand_update: "Errand update",
  owner_decision: "Owner decision",
  callback_update: "Callback update",
  device_health: "Device health",
  auth_alert: "Auth alert",
};

const PRIORITY_LABELS: Record<PhoneInboxPriority, string> = {
  critical: "Critical",
  high: "High",
  normal: "Normal",
  quiet: "Quiet",
};

const STATE_LABELS: Record<PhoneInboxItemState, string> = {
  unread: "Unread",
  read: "Read",
  acted: "Handled",
  dismissed: "Dismissed",
  expired: "Expired",
};

const TRANSCRIPT_ROLE_LABELS: Record<PhoneLineTranscriptEntry["role"], string> = {
  caller: "Caller",
  assistant: "Assistant",
  whisper: "Whisper",
  system: "System",
};

type ItemOperation =
  | { kind: "action"; action: PhoneInboxAction }
  | { kind: "review" }
  | { kind: "delete" };

type ItemError = {
  message: string;
  operation: ItemOperation;
};

function isPast(isoTimestamp: string): boolean {
  const timestamp = Date.parse(isoTimestamp);
  return !Number.isFinite(timestamp) || timestamp <= Date.now();
}

function kindIcon(kind: PhoneInboxItemKind) {
  switch (kind) {
    case "call_summary":
      return <Phone size={14} aria-hidden="true" />;
    case "callback_update":
      return <Bell size={14} aria-hidden="true" />;
    case "auth_alert":
      return <AlertTriangle size={14} aria-hidden="true" />;
    case "device_health":
      return <Clock size={14} aria-hidden="true" />;
    case "owner_decision":
      return <ListChecks size={14} aria-hidden="true" />;
    default:
      return <FileText size={14} aria-hidden="true" />;
  }
}

function actionSuccessMessage(kind: PhoneInboxActionKind): string {
  switch (kind) {
    case "correct":
      return "Correction sent.";
    case "callback":
      return "Callback requested.";
    case "cancel":
      return "Cancelled.";
    default:
      return "Action sent.";
  }
}

function actionFallbackError(kind: PhoneInboxActionKind): string {
  switch (kind) {
    case "correct":
      return "Could not send the correction.";
    case "callback":
      return "Could not request the callback.";
    case "cancel":
      return "Could not cancel.";
    default:
      return "Could not complete the action.";
  }
}

function variantForAction(kind: PhoneInboxActionKind): "default" | "outline" | "destructive" {
  if (kind === "cancel") return "destructive";
  if (kind === "no" || kind === "other" || kind === "open") return "outline";
  return "default";
}

export function PhoneInboxItemCard({
  item,
  focused = false,
  stale = false,
  onAction,
  onReview,
  onDelete,
  onOpenCalendarEvent,
  onOpenNowFollowup,
  onOpenDecisionCard,
}: PhoneInboxItemCardProps) {
  const [busyOperation, setBusyOperation] = useState<"action" | "review" | "delete" | null>(null);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [error, setError] = useState<ItemError | null>(null);
  const [status, setStatus] = useState("");
  const [expired, setExpired] = useState(() => item.state === "expired" || isPast(item.expiresAt));
  const inFlightRef = useRef(false);
  const transcriptId = useId();

  useEffect(() => {
    if (item.state === "expired") return;
    const expiresAtMs = Date.parse(item.expiresAt);
    if (!Number.isFinite(expiresAtMs)) {
      setExpired(true);
      return;
    }
    if (expiresAtMs <= Date.now()) {
      setExpired(true);
      return;
    }
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAtMs - Date.now()));
    return () => clearTimeout(timer);
  }, [item.expiresAt, item.state]);

  useEffect(() => {
    setBusyOperation(null);
    setBusyActionId(null);
    setError(null);
    setStatus("");
    setExpired(item.state === "expired" || isPast(item.expiresAt));
    inFlightRef.current = false;
  }, [item.itemId, item.state, item.updatedAt]);

  const expiredNow = item.state === "expired" || expired || isPast(item.expiresAt);
  const alreadyHandled = item.state === "acted" || item.state === "dismissed";
  const busy = busyOperation !== null;
  const actionLocked = busy || stale || expiredNow || alreadyHandled;
  const deleteLocked = busy || stale || expiredNow;
  const reviewAvailable = !item.reviewedAt && (item.state === "unread" || item.state === "read");
  const unread = item.state === "unread";

  async function run(operation: ItemOperation) {
    if (inFlightRef.current) return;
    const itemExpired = item.state === "expired" || isPast(item.expiresAt);
    const itemHandled = item.state === "acted" || item.state === "dismissed";
    const operationLocked =
      stale || itemExpired || (operation.kind === "delete" ? false : itemHandled);
    if (operationLocked) return;
    if (operation.kind === "action" && !onAction) return;
    if (operation.kind === "review" && !onReview) return;
    if (operation.kind === "delete" && !onDelete) return;

    inFlightRef.current = true;
    setBusyOperation(operation.kind);
    setBusyActionId(operation.kind === "action" ? operation.action.id : null);
    setError(null);
    setStatus("");
    try {
      let result: PhoneInboxOperationResult;
      if (operation.kind === "action") {
        result = await onAction!(item, operation.action);
      } else if (operation.kind === "review") {
        result = await onReview!(item);
      } else {
        result = await onDelete!(item);
      }
      if (result && result.ok === false) {
        const fallback =
          operation.kind === "action"
            ? actionFallbackError(operation.action.kind)
            : operation.kind === "review"
              ? "Could not mark this item reviewed."
              : "Could not delete this item.";
        setError({
          message: result.reason?.trim() || fallback,
          operation,
        });
        return;
      }
      if (operation.kind === "action") {
        setStatus(actionSuccessMessage(operation.action.kind));
      } else if (operation.kind === "review") {
        setStatus("Marked reviewed.");
      } else {
        setStatus("Deleted.");
      }
    } catch (failure) {
      const fallback =
        operation.kind === "action"
          ? actionFallbackError(operation.action.kind)
          : operation.kind === "review"
            ? "Could not mark this item reviewed."
            : "Could not delete this item.";
      setError({
        message: failure instanceof Error && failure.message.trim() ? failure.message : fallback,
        operation,
      });
    } finally {
      inFlightRef.current = false;
      setBusyOperation(null);
      setBusyActionId(null);
    }
  }

  const blockedMessage = (() => {
    if (stale) return "This inbox is out of date. Refresh to try again.";
    if (expiredNow) return "This item expired. Actions are disabled.";
    if (item.state === "acted") return "This item was already handled.";
    if (item.state === "dismissed") return "This item was dismissed.";
    return "";
  })();

  return (
    <article
      className={`phone-inbox__item phone-inbox__item--${item.kind}${focused ? " phone-inbox__item--focused" : ""}`}
      aria-label={item.title}
      data-item-id={item.itemId}
      data-kind={item.kind}
      data-priority={item.priority}
      data-state={item.state}
      data-unread={String(unread)}
      data-focused={String(focused)}
      data-busy={String(busy)}
    >
      <header className="phone-inbox__item-header">
        <div className="phone-inbox__item-title-group">
          <span className="phone-inbox__kind" data-kind={item.kind}>
            {kindIcon(item.kind)}
            <span>{KIND_LABELS[item.kind]}</span>
          </span>
          <span className="phone-inbox__priority" data-priority={item.priority}>
            {PRIORITY_LABELS[item.priority]}
          </span>
          {unread && (
            <span className="phone-inbox__unread-badge">
              <span className="phone-inbox__unread-dot" aria-hidden="true" />
              <span>Unread</span>
            </span>
          )}
          {!unread && (
            <span className="phone-inbox__state" data-state={item.state}>
              {STATE_LABELS[item.state]}
            </span>
          )}
        </div>
      </header>

      <h3 className="phone-inbox__item-title" dir="auto">
        {item.title}
      </h3>
      <p className="phone-inbox__summary" dir="auto">
        {item.summary}
      </p>

      {item.agreements && item.agreements.length > 0 && (
        <section className="phone-inbox__detail-section" aria-label="Agreements">
          <h4 className="phone-inbox__subheading">
            <Check size={14} aria-hidden="true" />
            <span>Agreements</span>
          </h4>
          <ul className="phone-inbox__detail-list">
            {item.agreements.map((agreement, index) => (
              <li key={`${item.itemId}-agreement-${index}`} dir="auto">
                {agreement}
              </li>
            ))}
          </ul>
        </section>
      )}

      {item.openItems && item.openItems.length > 0 && (
        <section className="phone-inbox__detail-section" aria-label="Open items">
          <h4 className="phone-inbox__subheading">
            <ListChecks size={14} aria-hidden="true" />
            <span>Open items</span>
          </h4>
          <ul className="phone-inbox__detail-list">
            {item.openItems.map((openItem, index) => (
              <li key={`${item.itemId}-open-${index}`} dir="auto">
                {openItem}
              </li>
            ))}
          </ul>
        </section>
      )}

      {item.scrubbedTranscript && item.scrubbedTranscript.length > 0 && (
        <details className="phone-inbox__transcript" aria-controls={transcriptId}>
          <summary className="phone-inbox__transcript-summary">
            <ChevronDown size={14} aria-hidden="true" />
            <span>Scrubbed transcript ({item.scrubbedTranscript.length})</span>
          </summary>
          <p className="phone-inbox__transcript-note">
            Passphrase-scrubbed. Call audio is not recorded.
          </p>
          <ol id={transcriptId} className="phone-inbox__transcript-list">
            {item.scrubbedTranscript.map((entry) => (
              <li key={entry.id} className="phone-inbox__turn" data-role={entry.role}>
                <span className="phone-inbox__turn-role">{TRANSCRIPT_ROLE_LABELS[entry.role]}</span>
                <span className="phone-inbox__turn-text" dir="auto">
                  {entry.text}
                </span>
              </li>
            ))}
          </ol>
        </details>
      )}

      {((item.linkedCalendarEventId && onOpenCalendarEvent) ||
        (item.linkedNowFollowupId && onOpenNowFollowup) ||
        (item.decisionCardId && onOpenDecisionCard)) && (
        <div className="phone-inbox__links">
          {item.linkedCalendarEventId && onOpenCalendarEvent && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="phone-inbox__link"
              disabled={busy}
              onClick={() => onOpenCalendarEvent(item, item.linkedCalendarEventId!)}
            >
              <CalendarDays size={14} aria-hidden="true" />
              <span>Calendar event</span>
            </Button>
          )}
          {item.linkedNowFollowupId && onOpenNowFollowup && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="phone-inbox__link"
              disabled={busy}
              onClick={() => onOpenNowFollowup(item, item.linkedNowFollowupId!)}
            >
              <Link2 size={14} aria-hidden="true" />
              <span>Follow-up</span>
            </Button>
          )}
          {item.decisionCardId && onOpenDecisionCard && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="phone-inbox__link"
              disabled={busy}
              onClick={() => onOpenDecisionCard(item, item.decisionCardId!)}
            >
              <MessageSquare size={14} aria-hidden="true" />
              <span>Decision</span>
            </Button>
          )}
        </div>
      )}

      {item.actions.length > 0 && (
        <div className="phone-inbox__actions" role="group" aria-label={`Actions for ${item.title}`}>
          {item.actions.map((action) => {
            const actionBusy = busyActionId === action.id;
            return (
              <Button
                key={action.id}
                type="button"
                variant={variantForAction(action.kind)}
                size="sm"
                className="phone-inbox__action"
                data-kind={action.kind}
                data-action-id={action.id}
                disabled={actionLocked || !onAction}
                onClick={() => void run({ kind: "action", action })}
              >
                {actionBusy ? <Send size={14} aria-hidden="true" /> : null}
                <span>{actionBusy ? "Sending…" : action.label}</span>
              </Button>
            );
          })}
        </div>
      )}

      {(onReview || onDelete) && (
        <div className="phone-inbox__manage">
          {onReview && reviewAvailable && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="phone-inbox__review"
              disabled={actionLocked}
              onClick={() => void run({ kind: "review" })}
            >
              <Check size={14} aria-hidden="true" />
              <span>{busyOperation === "review" ? "Saving…" : "Review"}</span>
            </Button>
          )}
          {onDelete && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="phone-inbox__delete"
              disabled={deleteLocked}
              onClick={() => void run({ kind: "delete" })}
            >
              <Trash2 size={14} aria-hidden="true" />
              <span>{busyOperation === "delete" ? "Deleting…" : "Delete"}</span>
            </Button>
          )}
        </div>
      )}

      {blockedMessage && (
        <p className="phone-inbox__blocked" role="status">
          {blockedMessage}
        </p>
      )}

      {error && (
        <div className="phone-inbox__error" role="alert">
          <p>{error.message}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="phone-inbox__retry"
            disabled={busy}
            onClick={() => void run(error.operation)}
          >
            Retry
          </Button>
        </div>
      )}

      {status && !error && (
        <p className="phone-inbox__status" role="status">
          {status}
        </p>
      )}
    </article>
  );
}

export function PhoneInbox({
  snapshot,
  focusedItemId = null,
  focusedCardId = null,
  stale = false,
  emptyMessage = "You're all caught up.",
  onReply,
  onAction,
  onReview,
  onDelete,
  onOpenCalendarEvent,
  onOpenNowFollowup,
  onOpenDecisionCard,
}: PhoneInboxProps) {
  const decisionsLabelId = useId();
  const itemsLabelId = useId();

  if (!snapshot) return null;

  const hasItems = snapshot.items.length > 0;
  const hasDecisions = snapshot.pendingDecisions.length > 0;

  return (
    <section
      className="phone-inbox"
      role="region"
      aria-label="Phone inbox"
      data-stale={String(stale)}
      data-unread-count={snapshot.unreadCount}
    >
      <header className="phone-inbox__header">
        <div className="phone-inbox__heading-group">
          <h2 className="phone-inbox__heading">Phone inbox</h2>
          <span
            className="phone-inbox__unread-count"
            data-empty={String(snapshot.unreadCount === 0)}
          >
            {snapshot.unreadCount === 0 ? "No unread" : `${snapshot.unreadCount} unread`}
          </span>
        </div>
        <span className="phone-inbox__privacy">No call audio recorded</span>
      </header>

      {stale && (
        <p className="phone-inbox__notice" role="status">
          This inbox is out of date. Refresh to see the latest updates.
        </p>
      )}

      {hasDecisions && (
        <section className="phone-inbox__decisions" aria-labelledby={decisionsLabelId}>
          <p id={decisionsLabelId} className="phone-inbox__section-label">
            Pending decisions ({snapshot.pendingDecisions.length})
          </p>
          <div className="phone-inbox__decision-list">
            {snapshot.pendingDecisions.map((card) => (
              <PhoneDecisionCard
                key={`${card.cardId}:${card.revision}`}
                card={card}
                focused={focusedCardId === card.cardId}
                stale={stale}
                onReply={onReply}
              />
            ))}
          </div>
        </section>
      )}

      <section className="phone-inbox__items" aria-labelledby={itemsLabelId}>
        <p id={itemsLabelId} className="phone-inbox__section-label">
          Updates ({snapshot.items.length})
        </p>
        {!hasItems ? (
          <p className="phone-inbox__empty" role="status">
            {hasDecisions ? "No updates yet." : emptyMessage}
          </p>
        ) : (
          <div className="phone-inbox__item-list">
            {snapshot.items.map((item) => (
              <PhoneInboxItemCard
                key={item.itemId}
                item={item}
                focused={focusedItemId === item.itemId}
                stale={stale}
                onAction={onAction}
                onReview={onReview}
                onDelete={onDelete}
                onOpenCalendarEvent={onOpenCalendarEvent}
                onOpenNowFollowup={onOpenNowFollowup}
                onOpenDecisionCard={onOpenDecisionCard}
              />
            ))}
          </div>
        )}
      </section>
    </section>
  );
}
