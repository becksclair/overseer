import { LoaderCircle, X } from "lucide-react";
import { useId, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button.tsx";
import type { BtwAskOutcome } from "./btw-client.ts";

export type BtwDrawerExchange =
  | { status: "asking"; question: string; cancelling?: boolean }
  | { status: "answered"; question: string; answer: string; durationMs?: number }
  | { status: "error"; question: string; reason: string }
  | { status: "cancelled"; question: string; reason?: string };

export type BtwDrawerProps = {
  exchange: BtwDrawerExchange | null;
  onAsk?: (question: string) => void;
  onCancel?: () => void;
  onDismiss: () => void;
};

export type BtwDrawerActions = {
  ask(question: string): Promise<BtwAskOutcome>;
  cancel(): void | Promise<void>;
  onOpenChange?: (open: boolean) => void;
};

export type BtwDrawerController = {
  ask(question: string): void;
  dismiss(): void;
  close(): void;
};

/** Matches `/btw <question>`; `/btw` alone and other commands return null. */
export function parseBtwCommand(input: string): string | null {
  const trimmed = input.trim();
  const match = /^\/btw(?:\s+([\s\S]+))?$/iu.exec(trimmed);
  if (!match) return null;
  const question = match[1]?.trim();
  return question ? question : null;
}

export function BtwDrawer({ exchange, onAsk, onCancel, onDismiss }: BtwDrawerProps) {
  const [followUp, setFollowUp] = useState("");
  const followUpId = useId();
  const asking = exchange?.status === "asking";

  const submitFollowUp = () => {
    const raw = followUp.trim();
    const question = parseBtwCommand(raw) ?? raw;
    if (!question || asking) return;
    setFollowUp("");
    onAsk?.(question);
  };

  const dismiss = () => {
    if (asking) onCancel?.();
    onDismiss();
  };

  return (
    <section
      className="btw-drawer"
      role="dialog"
      aria-label="Side question"
      aria-live="polite"
      data-status={exchange?.status ?? "idle"}
    >
      <header className="btw-drawer__header">
        <span className="btw-drawer__badge">Side question · not saved to chat or memory</span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="btw-drawer__dismiss"
          aria-label="Dismiss side question"
          onClick={dismiss}
        >
          <X aria-hidden="true" />
        </Button>
      </header>

      {exchange && (
        <div className="btw-drawer__exchange">
          <p className="btw-drawer__question" dir="auto">
            <span className="btw-drawer__label">You asked</span>
            {exchange.question}
          </p>

          {exchange.status === "asking" && (
            <div className="btw-drawer__status" role="status">
              <LoaderCircle className="btw-drawer__spinner" size={16} aria-hidden="true" />
              <span>{exchange.cancelling ? "Cancelling…" : "Thinking…"}</span>
              {!exchange.cancelling && onCancel && (
                <Button type="button" variant="outline" size="sm" onClick={onCancel}>
                  Cancel
                </Button>
              )}
            </div>
          )}

          {exchange.status === "answered" && (
            <div className="btw-drawer__answer" dir="auto">
              {exchange.answer}
            </div>
          )}

          {exchange.status === "error" && (
            <p className="btw-drawer__error" role="alert">
              {exchange.reason}
            </p>
          )}

          {exchange.status === "cancelled" && (
            <p className="btw-drawer__cancelled" role="status">
              {exchange.reason ?? "Side question cancelled."}
            </p>
          )}
        </div>
      )}

      <form
        className="btw-drawer__followup"
        onSubmit={(event) => {
          event.preventDefault();
          submitFollowUp();
        }}
      >
        <label className="btw-drawer__followup-label" htmlFor={followUpId}>
          Ask another side question
        </label>
        <div className="btw-drawer__followup-row">
          <textarea
            id={followUpId}
            className="btw-drawer__input"
            rows={1}
            dir="auto"
            placeholder="Ask /btw…"
            value={followUp}
            onChange={(event) => setFollowUp(event.target.value)}
          />
          <Button type="submit" size="sm" disabled={asking || !followUp.trim()}>
            Ask
          </Button>
        </div>
      </form>
    </section>
  );
}

/** Imperatively mounts the drawer for the vanilla Desktop and Android renderers. */
export function mountBtwDrawer(host: HTMLElement, actions: BtwDrawerActions): BtwDrawerController {
  const root = createRoot(host);
  let exchange: BtwDrawerExchange | null = null;
  let lastOpen = false;
  let sequence = 0;

  const render = () => {
    const open = exchange !== null;
    host.hidden = !open;
    if (open !== lastOpen) {
      lastOpen = open;
      actions.onOpenChange?.(open);
    }
    root.render(
      exchange ? (
        <BtwDrawer exchange={exchange} onAsk={startAsk} onCancel={cancel} onDismiss={dismiss} />
      ) : null,
    );
  };

  function startAsk(question: string) {
    const trimmed = question.trim();
    if (!trimmed) return;
    if (exchange?.status === "asking") void actions.cancel();
    const id = ++sequence;
    exchange = { status: "asking", question: trimmed };
    render();
    void Promise.resolve()
      .then(() => actions.ask(trimmed))
      .then(
        (outcome) => {
          if (id !== sequence) return;
          exchange = outcome.ok
            ? {
                status: "answered",
                question: trimmed,
                answer: outcome.answer,
                durationMs: outcome.durationMs,
              }
            : outcome.cancelled
              ? { status: "cancelled", question: trimmed, reason: outcome.reason }
              : { status: "error", question: trimmed, reason: outcome.reason };
          render();
        },
        (error: unknown) => {
          if (id !== sequence) return;
          exchange = {
            status: "error",
            question: trimmed,
            reason: error instanceof Error ? error.message : "Side question failed.",
          };
          render();
        },
      );
  }

  function cancel() {
    if (exchange?.status !== "asking") return;
    exchange = { ...exchange, cancelling: true };
    render();
    void Promise.resolve()
      .then(() => actions.cancel())
      .catch(() => undefined);
  }

  function dismiss() {
    if (exchange?.status === "asking") void actions.cancel();
    sequence += 1;
    exchange = null;
    render();
  }

  render();
  return {
    ask(question: string) {
      startAsk(question);
    },
    dismiss,
    close() {
      sequence += 1;
      exchange = null;
      root.unmount();
      host.hidden = true;
    },
  };
}
