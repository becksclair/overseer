import { cardTexts } from "./card-texts.ts";
import type {
  PhoneDecisionCard,
  VoiceLocale,
  PhoneDecisionOption,
  PhoneDecisionReplyRequest,
  PhoneDecisionReplyResponse,
} from "@overseer/protocol";
import { AlertCircle, Check, Send, ShieldAlert } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "./button.tsx";
import { when } from "./objective-words.ts";

export type PhoneDecisionReplyHandler = (
  card: PhoneDecisionCard,
  request: PhoneDecisionReplyRequest,
) => Promise<PhoneDecisionReplyResponse | void>;

export type PhoneDecisionCardProps = {
  language?: VoiceLocale | undefined;
  card: PhoneDecisionCard;
  focused?: boolean;
  /** Set by the host when this snapshot is older than the durable card. */
  stale?: boolean;
  /** Set by the host to hold replies while another operation is pending. */
  disabled?: boolean;
  draft?: { optionId: string; text: string; statusOnly?: boolean };
  onReply: PhoneDecisionReplyHandler;
};

export type PhoneDecisionUrgencyCopy = {
  label: string;
  tone: "low" | "normal" | "high";
};

export function describePhoneDecisionUrgency(
  urgency: PhoneDecisionCard["urgency"],
  language?: VoiceLocale,
): PhoneDecisionUrgencyCopy {
  const copy = cardTexts(language).phone;
  switch (urgency) {
    case "high":
      return { label: copy.high, tone: "high" };
    case "low":
      return { label: copy.low, tone: "low" };
    default:
      return { label: copy.normal, tone: "normal" };
  }
}

type LockedOutcome = {
  message: string;
  tone: "status" | "terminal";
};

function isPast(isoTimestamp: string): boolean {
  const timestamp = Date.parse(isoTimestamp);
  return !Number.isFinite(timestamp) || timestamp <= Date.now();
}

let fallbackRequestCounter = 0;

function createClientRequestId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return `phone-decision-${cryptoApi.randomUUID()}`;
  }
  fallbackRequestCounter += 1;
  return `phone-decision-${Date.now().toString(36)}-${fallbackRequestCounter.toString(36)}`;
}

function optionKindLabel(option: PhoneDecisionOption, language?: VoiceLocale): string {
  const copy = cardTexts(language).phone;
  switch (option.kind) {
    case "yes":
      return copy.yes;
    case "no":
      return copy.no;
    default:
      return copy.other;
  }
}

export function interpretReplyResponse(
  response: PhoneDecisionReplyResponse | void,
  language?: VoiceLocale,
): {
  outcome?: LockedOutcome;
  error?: string;
} {
  const copy = cardTexts(language).phone;
  if (!response) {
    return { outcome: { message: copy.sent, tone: "status" } };
  }
  switch (response.status) {
    case "accepted":
      if (!response.ok) {
        return { error: response.note?.trim() || copy.unconfirmed };
      }
      return {
        outcome: { message: response.note?.trim() || copy.sent, tone: "status" },
      };
    case "already_answered":
      return {
        outcome: {
          message: response.note?.trim() || copy.already,
          tone: "terminal",
        },
      };
    case "stale":
      return {
        outcome: {
          message: response.note?.trim() || copy.changed,
          tone: "terminal",
        },
      };
    case "expired":
      return {
        outcome: {
          message: response.note?.trim() || copy.expired,
          tone: "terminal",
        },
      };
    case "not_found":
      return {
        outcome: {
          message: response.note?.trim() || copy.gone,
          tone: "terminal",
        },
      };
    case "invalid":
      return {
        error: response.note?.trim() || copy.check,
      };
    default:
      return { error: copy.failed };
  }
}

function answeredSummary(card: PhoneDecisionCard): {
  optionLabel?: string;
  freeText?: string;
} {
  const selected = card.selectedOptionId
    ? card.options.find((option) => option.id === card.selectedOptionId)
    : undefined;
  return {
    ...(selected ? { optionLabel: selected.label } : {}),
    ...(card.freeTextReply ? { freeText: card.freeTextReply } : {}),
  };
}

export function PhoneDecisionCard({
  card,
  language,
  focused = false,
  stale = false,
  disabled = false,
  draft,
  onReply,
}: PhoneDecisionCardProps) {
  const copy = cardTexts(language).phone;
  const fieldId = useId();
  const [selectedOptionId, setSelectedOptionId] = useState("");
  const [freeText, setFreeText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [lockedOutcome, setLockedOutcome] = useState<LockedOutcome | null>(null);
  const [expired, setExpired] = useState(() => card.state === "expired" || isPast(card.expiresAt));
  const submittingRef = useRef(false);
  const requestIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (card.state !== "pending") {
      setExpired(true);
      return;
    }
    const expiresAtMs = Date.parse(card.expiresAt);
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
  }, [card.expiresAt, card.state]);

  useEffect(() => {
    setSelectedOptionId("");
    setFreeText("");
    setBusy(false);
    setError("");
    setLockedOutcome(null);
    setExpired(card.state === "expired" || isPast(card.expiresAt));
    submittingRef.current = false;
    requestIdRef.current = null;
  }, [card.cardId, card.revision, card.state]);

  useEffect(() => {
    if (!draft || submittingRef.current) return;
    setSelectedOptionId(draft.optionId);
    setFreeText(draft.text);
    setError("");
    requestIdRef.current = null;
  }, [draft]);

  const urgent = describePhoneDecisionUrgency(card.urgency, language);
  const expiredNow = expired || card.state === "expired" || isPast(card.expiresAt);
  const trimmedFreeText = freeText.trim();
  const selectedOption = card.options.find((option) => option.id === selectedOptionId);
  const otherNeedsFreeText = selectedOption?.kind === "other" && trimmedFreeText.length === 0;
  const hasReply = (selectedOptionId !== "" || trimmedFreeText.length > 0) && !otherNeedsFreeText;
  const lockedByCard = card.state !== "pending";
  const controlsDisabled =
    busy || disabled || stale || expiredNow || lockedByCard || Boolean(lockedOutcome);
  const canSubmit = !controlsDisabled && hasReply;

  const lockedMessage = (() => {
    if (lockedOutcome) return lockedOutcome.message;
    if (card.state === "answered") return null;
    if (card.state === "superseded") {
      return copy.replaced;
    }
    if (expiredNow) return copy.past;
    if (stale) return copy.stale;
    if (disabled) return copy.disabled;
    return null;
  })();

  async function submitReply() {
    if (submittingRef.current || controlsDisabled || !hasReply) return;
    if (!requestIdRef.current) {
      requestIdRef.current = createClientRequestId();
    }
    const request: PhoneDecisionReplyRequest = {
      cardId: card.cardId,
      revision: card.revision,
      clientRequestId: requestIdRef.current,
      singleUseNonce: card.singleUseNonce,
      ...(draft?.statusOnly && selectedOptionId === draft.optionId && freeText === draft.text
        ? { statusOnly: true as const }
        : {}),
      ...(selectedOptionId ? { selectedOptionId } : {}),
      ...(trimmedFreeText ? { freeTextReply: trimmedFreeText } : {}),
    };
    submittingRef.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await onReply(card, request);
      const interpreted = interpretReplyResponse(response, language);
      if (interpreted.outcome) {
        setLockedOutcome(interpreted.outcome);
        requestIdRef.current = null;
      } else {
        setError(interpreted.error ?? copy.failed);
      }
    } catch (failure) {
      setError(failure instanceof Error && failure.message.trim() ? failure.message : copy.failed);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  }

  const handleOptionChange = (optionId: string) => {
    setSelectedOptionId(optionId);
    setError("");
    requestIdRef.current = null;
  };

  const handleFreeTextChange = (value: string) => {
    setFreeText(value);
    setError("");
    requestIdRef.current = null;
  };

  const answered = card.state === "answered" ? answeredSummary(card) : null;

  return (
    <section
      className={`phone-decision-card${focused ? " phone-decision-card--focused" : ""}`}
      role="group"
      aria-label={card.title}
      aria-live="polite"
      tabIndex={-1}
      data-card-id={card.cardId}
      data-revision={card.revision}
      data-state={card.state}
      data-urgency={card.urgency}
      data-focused={String(focused)}
      data-busy={String(busy)}
    >
      <header className="phone-decision-card__header">
        <div className="phone-decision-card__title-group">
          <h3 className="phone-decision-card__title">{card.title}</h3>
          <span
            className="phone-decision-card__urgency"
            data-urgency={urgent.tone}
            data-testid="phone-decision-urgency"
          >
            {urgent.tone === "high" ? (
              <ShieldAlert size={13} aria-hidden="true" />
            ) : (
              <AlertCircle size={13} aria-hidden="true" />
            )}
            <span>{urgent.label}</span>
          </span>
        </div>
        <span className="phone-decision-card__state" data-state={card.state}>
          {card.state === "pending"
            ? !lockedOutcome
              ? copy.pending
              : lockedOutcome.tone === "status"
                ? copy.answered
                : copy.closed
            : card.state === "answered"
              ? copy.answered
              : card.state === "expired"
                ? copy.timedOut
                : copy.superseded}
        </span>
      </header>

      <p className="phone-decision-card__question" dir="auto">
        {card.question}
      </p>
      <p className="phone-decision-card__asked">
        {copy.asked} <time dateTime={card.createdAt}>{when(card.createdAt, language)}</time>
      </p>

      {card.state === "answered" ? (
        <div className="phone-decision-card__outcome" role="status">
          <p className="phone-decision-card__outcome-line">
            <Check size={15} aria-hidden="true" />
            <span>{copy.answeredStatus}</span>
          </p>
          {answered?.optionLabel && (
            <p className="phone-decision-card__answer" dir="auto">
              <span className="phone-decision-card__answer-label">{copy.selected}</span>
              <strong>{answered.optionLabel}</strong>
            </p>
          )}
          {answered?.freeText && (
            <p className="phone-decision-card__answer" dir="auto">
              <span className="phone-decision-card__answer-label">{copy.reply}</span>
              <span>{answered.freeText}</span>
            </p>
          )}
        </div>
      ) : lockedByCard || lockedOutcome ? (
        <div
          className="phone-decision-card__outcome"
          role="status"
          data-tone={lockedOutcome?.tone ?? "terminal"}
        >
          <p className="phone-decision-card__outcome-line">
            {lockedOutcome?.tone === "status" && <Check size={15} aria-hidden="true" />}
            <span>{lockedMessage ?? copy.ended}</span>
          </p>
        </div>
      ) : (
        <form
          className="phone-decision-card__form"
          onSubmit={(event) => {
            event.preventDefault();
            void submitReply();
          }}
        >
          <fieldset className="phone-decision-card__options" disabled={controlsDisabled}>
            <legend className="phone-decision-card__legend">{copy.choose}</legend>
            <div className="phone-decision-card__option-list">
              {card.options.map((option) => {
                const selected = selectedOptionId === option.id;
                return (
                  <label
                    key={option.id}
                    className="phone-decision-card__option"
                    data-kind={option.kind}
                    data-selected={String(selected)}
                  >
                    <input
                      type="radio"
                      className="phone-decision-card__radio"
                      name={`${fieldId}-option`}
                      value={option.id}
                      checked={selected}
                      disabled={controlsDisabled}
                      onChange={() => handleOptionChange(option.id)}
                    />
                    <span className="phone-decision-card__option-text">
                      <span className="phone-decision-card__option-label">{option.label}</span>
                      <span className="phone-decision-card__option-kind">
                        {optionKindLabel(option, language)}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          {card.allowFreeText && (
            <div className="phone-decision-card__free-text">
              <label htmlFor={`${fieldId}-reply`} className="phone-decision-card__label">
                {copy.yourReply}
              </label>
              <textarea
                id={`${fieldId}-reply`}
                className="phone-decision-card__textarea"
                value={freeText}
                rows={3}
                maxLength={600}
                dir="auto"
                placeholder={busy ? copy.sending : copy.type}
                disabled={controlsDisabled}
                aria-describedby={otherNeedsFreeText ? `${fieldId}-other-hint` : undefined}
                onChange={(event) => handleFreeTextChange(event.target.value)}
              />
            </div>
          )}

          {otherNeedsFreeText && (
            <p id={`${fieldId}-other-hint`} className="phone-decision-card__hint" role="status">
              {card.allowFreeText ? copy.needed : copy.noText}
            </p>
          )}

          {lockedMessage && !lockedByCard && !lockedOutcome && (
            <p className="phone-decision-card__notice" role="status">
              {lockedMessage}
            </p>
          )}

          {error && (
            <div className="phone-decision-card__error" role="alert">
              <p>{error}</p>
            </div>
          )}

          <div className="phone-decision-card__actions">
            <Button
              type="submit"
              variant="default"
              size="sm"
              className="phone-decision-card__submit"
              disabled={!canSubmit}
            >
              <Send size={14} aria-hidden="true" />
              <span>{error ? copy.retry : busy ? copy.sending : copy.send}</span>
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
