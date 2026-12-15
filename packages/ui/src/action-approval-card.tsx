import type { ActionApproval, CodingApproval } from "@overseer/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button";

type PendingApproval = Extract<ActionApproval, { state: "pending" }>;
export type ApprovalDecision = "approve" | "deny";
export type ApprovalDecisionState = { busy: boolean; expired: boolean; error: string };

const outcomeText: Record<Extract<ActionApproval, { state: "resolved" }>["outcome"], string> = {
  removed: "Watch rule removed.",
  absent: "Watch rule was already absent.",
  denied: "Removal declined.",
  failed: "Watch rule could not be removed.",
  indeterminate: "Removal outcome unknown. Check the watch rules before trying again.",
};

const codingCopy: Record<CodingApproval["tool"], { heading: string; scope: string }> = {
  delegate_coding: {
    heading: "Start coding job",
    scope:
      "Runs in stock T3 Code with full access: its harness, shell, and configured connectors can run commands and read or change files beyond this project. Approving allows this exact request once.",
  },
  coding_steer: {
    heading: "Send coding follow-up",
    scope:
      "Sends this follow-up to the full-access T3 Code job: its harness, shell, and configured connectors can run commands and read or change files beyond this project. Approving allows this exact follow-up once.",
  },
  coding_cancel: {
    heading: "Cancel coding job",
    scope:
      "Requests a stop for this full-access T3 Code job (which has access to its harness, shell, and configured connectors). Work already started may continue until T3 Code confirms the stop. Approving allows this cancel request once.",
  },
};

function codingPayload(approval: CodingApproval): { label: string; text: string } | undefined {
  switch (approval.tool) {
    case "delegate_coding":
      return { label: "Instruction", text: approval.args.task };
    case "coding_steer":
      return { label: "Message", text: approval.args.message };
    case "coding_cancel":
      return undefined;
  }
}

function isLongPayload(text: string): boolean {
  return text.length > 320 || text.split("\n").length > 6;
}

/**
 * Enforces one-shot submission, expiry gating, and failure recovery for a single pending approval.
 * Once a decision succeeds, submission stays locked until the daemon clears or resolves the card.
 */
export class ApprovalDecisionController {
  #state: ApprovalDecisionState;
  #submitting = false;
  readonly #listeners = new Set<(state: ApprovalDecisionState) => void>();
  readonly #approval: ActionApproval;
  readonly #respond: (approval: PendingApproval, decision: ApprovalDecision) => Promise<void>;
  readonly #now: () => number;

  constructor(
    approval: ActionApproval,
    respond: (approval: PendingApproval, decision: ApprovalDecision) => Promise<void>,
    now: () => number = Date.now,
  ) {
    this.#approval = approval;
    this.#respond = respond;
    this.#now = now;
    this.#state = {
      busy: false,
      expired: approval.state === "pending" && approval.expiresAt <= now(),
      error: "",
    };
  }

  get state(): ApprovalDecisionState {
    return this.#state;
  }

  subscribe(listener: (state: ApprovalDecisionState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  markExpired(): void {
    if (this.#state.expired) return;
    this.#set({ ...this.#state, expired: true });
  }

  async decide(decision: ApprovalDecision): Promise<void> {
    if (this.#approval.state !== "pending" || this.#submitting) return;
    if (this.#now() >= this.#approval.expiresAt) {
      this.markExpired();
      return;
    }
    this.#submitting = true;
    this.#set({ ...this.#state, busy: true, error: "" });
    try {
      await this.#respond(this.#approval, decision);
      // The daemon's next projection supplies the durable outcome or clears the card.
    } catch (failure) {
      const error =
        failure instanceof Error ? failure.message : "The decision could not be confirmed.";
      const expired = this.#now() >= this.#approval.expiresAt;
      this.#submitting = false;
      this.#set({ busy: false, expired, error });
    }
  }

  #set(next: ApprovalDecisionState): void {
    this.#state = next;
    for (const listener of this.#listeners) listener(next);
  }
}

function ApprovalActions({
  state,
  onDecide,
}: {
  state: ApprovalDecisionState;
  onDecide: (decision: ApprovalDecision) => void;
}) {
  return (
    <>
      {state.error && <p role="alert">{state.error}</p>}
      {state.expired && !state.busy ? (
        <p role="status">Approval expired.</p>
      ) : (
        <div className="action-approval-card__actions">
          <Button
            type="button"
            variant="outline"
            disabled={state.busy}
            onClick={() => onDecide("deny")}
          >
            Deny
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={state.busy}
            onClick={() => onDecide("approve")}
          >
            Allow once
          </Button>
        </div>
      )}
    </>
  );
}

export function ActionApprovalCard({
  approval,
  respond,
  controller,
  now,
  defaultExpanded = false,
}: {
  approval: ActionApproval;
  respond: (approval: PendingApproval, decision: ApprovalDecision) => Promise<void>;
  /** Optional externally owned controller for deterministic state tests. */
  controller?: ApprovalDecisionController;
  /** Fixed timestamp for deterministic rendering tests; defaults to Date.now. */
  now?: number;
  defaultExpanded?: boolean;
}) {
  const respondRef = useRef(respond);
  respondRef.current = respond;
  const [ownController] = useState(
    () =>
      new ApprovalDecisionController(
        approval,
        (pending, decision) => respondRef.current(pending, decision),
        now !== undefined ? () => now : Date.now,
      ),
  );
  const activeController = controller ?? ownController;
  const [state, setState] = useState(activeController.state);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const payloadId = useId();
  const expiresAt = approval.state === "pending" ? approval.expiresAt : undefined;

  useEffect(() => {
    setState(activeController.state);
    return activeController.subscribe(setState);
  }, [activeController]);

  useEffect(() => {
    if (expiresAt === undefined) return;
    const remaining = expiresAt - (now ?? Date.now());
    if (remaining <= 0) {
      activeController.markExpired();
      return;
    }
    const timer = setTimeout(() => activeController.markExpired(), remaining);
    return () => clearTimeout(timer);
  }, [activeController, expiresAt, now]);

  if (approval.tool === "remove_watch_rule") {
    return (
      <section className="action-approval-card" aria-label="Remove watch rule" aria-live="polite">
        <h2>Remove watch rule</h2>
        <dl>
          {approval.state === "pending" && (
            <>
              <dt>Rule</dt>
              <dd>{approval.ruleName}</dd>
            </>
          )}
          <dt>Rule ID</dt>
          <dd>
            <code>{approval.args.ruleId}</code>
          </dd>
          <dt>Tool</dt>
          <dd>
            <code>{approval.tool}</code>
          </dd>
        </dl>
        {approval.state === "resolved" ? (
          <p role="status">{outcomeText[approval.outcome]}</p>
        ) : (
          <>
            <p>{approval.reason}</p>
            <ApprovalActions
              state={state}
              onDecide={(decision) => void activeController.decide(decision)}
            />
          </>
        )}
      </section>
    );
  }

  const copy = codingCopy[approval.tool];
  const payload = codingPayload(approval);
  const longPayload = payload ? isLongPayload(payload.text) : false;

  return (
    <section
      className="action-approval-card action-approval-card--coding"
      aria-label={copy.heading}
      aria-live="polite"
    >
      <h2>{copy.heading}</h2>
      <dl>
        <dt>Tool</dt>
        <dd>
          <code>{approval.tool}</code>
        </dd>
        <dt>Project</dt>
        <dd>
          <code>{approval.target.projectId}</code>
        </dd>
        <dt>Model</dt>
        <dd>
          <code>{approval.target.model}</code>{" "}
          <span className="action-approval-card__meta">({approval.target.instanceId})</span>
        </dd>
        {approval.target.reasoningEffort && (
          <>
            <dt>Effort</dt>
            <dd>
              <code>{approval.target.reasoningEffort}</code>
            </dd>
          </>
        )}
        {"jobId" in approval.args && (
          <>
            <dt>Job ID</dt>
            <dd>
              <code>{approval.args.jobId}</code>
            </dd>
          </>
        )}
        <dt>Reason</dt>
        <dd className="action-approval-card__verbatim">{approval.reason}</dd>
      </dl>
      {payload && (
        <div className="action-approval-card__payload-group">
          <div className="action-approval-card__payload-header">
            <span className="action-approval-card__payload-label">{payload.label}</span>
            {longPayload && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-expanded={expanded}
                aria-controls={payloadId}
                onClick={() => setExpanded((current) => !current)}
              >
                {expanded ? "Collapse" : "Expand"}
              </Button>
            )}
          </div>
          <pre
            id={payloadId}
            className={`action-approval-card__payload${expanded ? " action-approval-card__payload--expanded" : ""}`}
            aria-label={payload.label}
            tabIndex={0}
          >
            {payload.text}
          </pre>
        </div>
      )}
      <p className="action-approval-card__scope">{copy.scope}</p>
      <ApprovalActions
        state={state}
        onDecide={(decision) => void activeController.decide(decision)}
      />
    </section>
  );
}

export function mountActionApprovalCard(
  host: HTMLElement,
  respond: (approval: PendingApproval, decision: ApprovalDecision) => Promise<void>,
) {
  const root = createRoot(host);
  let approval: ActionApproval | null = null;
  function show(next: ActionApproval | null) {
    approval = next;
    host.hidden = next === null;
    root.render(
      next ? <ActionApprovalCard key={next.approvalId} approval={next} respond={respond} /> : null,
    );
  }
  return {
    show,
    clearPending(taskId: string | undefined) {
      if (approval?.state === "pending" && (!taskId || approval.taskId === taskId)) show(null);
    },
  };
}
