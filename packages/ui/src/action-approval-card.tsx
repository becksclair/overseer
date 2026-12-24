import type { ActionApproval, CodingApproval, OutgoingMessage } from "@overseer/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button";

type PendingApproval = Extract<ActionApproval, { state: "pending" }>;
type ApprovalDecision = "approve" | "deny";
type ApprovalDecisionState = { busy: boolean; expired: boolean; error: string };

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
      "T3 runs this job with full access. The shell and configured connectors can read and change files outside this project.",
  },
  coding_steer: {
    heading: "Send coding follow-up",
    scope:
      "Sends this message once to the full-access T3 job. Its shell and configured connectors can change files outside this project.",
  },
  coding_cancel: {
    heading: "Cancel coding job",
    scope:
      "Asks T3 to stop this full-access job. The shell and configured connectors may keep working until T3 confirms the stop.",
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

function fileSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  const step = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(1, bytes)) / 3));
  return `${Number((bytes / 1000 ** step).toFixed(1))} ${units[step]}`;
}

function People({ label, people }: { label: string; people: OutgoingMessage["to"] }) {
  if (people.length === 0) return null;
  return (
    <>
      <dt>{label}</dt>
      {people.map(({ name, email }, index) => (
        <dd key={index}>
          {name && (
            <>
              <bdi>{name}</bdi>{" "}
            </>
          )}
          <bdi>{name ? `<${email}>` : email}</bdi>
        </dd>
      ))}
    </>
  );
}

/** Shows the whole message as plain text, so what is approved is what the reader has seen. */
function OutgoingEmail({ message }: { message: OutgoingMessage }) {
  return (
    <>
      {message.mayAlreadyBeSent && (
        <p className="action-approval-card__scope">
          An earlier try to send this may have worked. Check Sent first, or it could arrive twice.
        </p>
      )}
      {message.hiddenCharacters && (
        <p className="action-approval-card__scope">
          This email contains invisible characters that can't be shown here.
        </p>
      )}
      <dl>
        <People label="From" people={message.from} />
        <People label="To" people={message.to} />
        <People label="Cc" people={message.cc} />
        <People label="Bcc" people={message.bcc} />
        <People label="Replies go to" people={message.replyTo} />
        <dt>Subject</dt>
        <dd>
          <bdi>{message.subject || "(none)"}</bdi>
        </dd>
        {message.attachments.length > 0 && (
          <>
            <dt>Attached</dt>
            {message.attachments.map(({ name, size }, index) => (
              <dd key={index}>
                <bdi>{name}</bdi>
                {size !== undefined && (
                  <span className="action-approval-card__meta"> ({fileSize(size)})</span>
                )}
              </dd>
            ))}
          </>
        )}
      </dl>
      <pre
        className="action-approval-card__payload"
        aria-label="Email text"
        dir="auto"
        tabIndex={0}
      >
        {message.text || "(no text)"}
      </pre>
      {message.plainText !== undefined && (
        <>
          <p>Mail apps that show plain text will show this version instead:</p>
          <pre
            className="action-approval-card__payload"
            aria-label="Plain text version"
            dir="auto"
            tabIndex={0}
          >
            {message.plainText}
          </pre>
        </>
      )}
    </>
  );
}

function ApprovalActions({
  state,
  onDecide,
  labels = { deny: "Deny", approve: "Allow once" },
}: {
  state: ApprovalDecisionState;
  onDecide: (decision: ApprovalDecision) => void;
  labels?: Record<ApprovalDecision, string>;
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
            {labels.deny}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={state.busy}
            onClick={() => onDecide("approve")}
          >
            {labels.approve}
          </Button>
        </div>
      )}
    </>
  );
}

export function ActionApprovalCard({
  approval,
  respond,
}: {
  approval: ActionApproval;
  respond: (approval: PendingApproval, decision: ApprovalDecision) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const payloadId = useId();
  const expiresAt = approval.state === "pending" ? approval.expiresAt : undefined;
  const [expired, setExpired] = useState(() => expiresAt !== undefined && expiresAt <= Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  async function decide(decision: ApprovalDecision) {
    if (approval.state !== "pending" || submitting.current || Date.now() >= approval.expiresAt)
      return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await respond(approval, decision);
      // A receipt keeps the buttons locked until the daemon resolves or clears the card.
    } catch (failure) {
      submitting.current = false;
      setBusy(false);
      setError(failure instanceof Error ? failure.message : "The decision could not be confirmed.");
    }
  }

  const actions = <ApprovalActions state={{ busy, expired, error }} onDecide={decide} />;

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
            {actions}
          </>
        )}
      </section>
    );
  }

  if (approval.tool === "plugin_mcp_call" && approval.args.message) {
    return (
      <section
        className="action-approval-card action-approval-card--message"
        aria-label="Send this email?"
      >
        <h2 aria-live="polite">Send this email?</h2>
        <OutgoingEmail message={approval.args.message} />
        <ApprovalActions
          state={{ busy, expired, error }}
          onDecide={decide}
          labels={{ deny: "Don't send", approve: "Send" }}
        />
      </section>
    );
  }

  if (approval.tool === "plugin_mcp_call") {
    const heading = approval.args.destructive
      ? "Confirm destructive plugin action"
      : "Confirm plugin action";
    return (
      <section className="action-approval-card" aria-label={heading} aria-live="polite">
        <h2>{heading}</h2>
        <dl>
          <dt>Plugin</dt>
          <dd>
            <code>{approval.args.plugin}</code>
          </dd>
          <dt>Server</dt>
          <dd>
            <code>{approval.args.server}</code>
          </dd>
          <dt>Action</dt>
          <dd>
            <code>{approval.args.mcpTool}</code>
          </dd>
          <dt>Arguments</dt>
          <dd>
            <code>{approval.args.summary}</code>
          </dd>
        </dl>
        <p>{approval.reason}</p>
        {actions}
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
      {actions}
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
      if (approval?.state !== "pending") return;
      // A message waits for its answer after the task that wrote it has ended. The daemon says when.
      const outlivesTask = approval.tool === "plugin_mcp_call" && approval.args.message;
      if (taskId && (approval.taskId !== taskId || outlivesTask)) return;
      show(null);
    },
  };
}
