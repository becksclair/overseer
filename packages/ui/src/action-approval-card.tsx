import type { ActionApproval } from "@overseer/protocol";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button";

type PendingApproval = Extract<ActionApproval, { state: "pending" }>;
type Decision = "approve" | "deny";

const outcomeText: Record<Extract<ActionApproval, { state: "resolved" }>["outcome"], string> = {
  removed: "Watch rule removed.",
  absent: "Watch rule was already absent.",
  denied: "Removal declined.",
  failed: "Watch rule could not be removed.",
  indeterminate: "Removal outcome unknown. Check the watch rules before trying again.",
};

function ActionApprovalCard({
  approval,
  respond,
}: {
  approval: ActionApproval;
  respond: (approval: PendingApproval, decision: Decision) => Promise<void>;
}) {
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const expiresAt = approval.state === "pending" ? approval.expiresAt : undefined;

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  async function decide(decision: Decision) {
    if (approval.state !== "pending" || submitting.current || Date.now() >= approval.expiresAt)
      return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await respond(approval, decision);
      // The daemon's next projection supplies the durable outcome.
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The decision could not be confirmed.");
      submitting.current = false;
      setBusy(false);
    }
  }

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
              <Button
                type="button"
                variant="destructive"
                disabled={busy}
                onClick={() => void decide("approve")}
              >
                Allow once
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function mountActionApprovalCard(
  host: HTMLElement,
  respond: (approval: PendingApproval, decision: Decision) => Promise<void>,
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
