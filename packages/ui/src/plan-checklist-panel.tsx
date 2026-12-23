import type {
  SessionPlan,
  SessionPlanItem,
  SessionPlanItemPatchRequest,
  SessionPlanItemStatus,
  SessionPlanMutationResult,
  SessionPlanReplaceRequest,
} from "@overseer/protocol";
import { ChevronDown, ListChecks, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { SelectField } from "./select-field.tsx";

export type PlanChecklistPanelApi = {
  getPlan(sessionId: string): Promise<SessionPlan>;
  replacePlan(
    sessionId: string,
    request: SessionPlanReplaceRequest,
  ): Promise<SessionPlanMutationResult>;
  patchItem(
    sessionId: string,
    itemId: string,
    request: SessionPlanItemPatchRequest,
  ): Promise<SessionPlanMutationResult>;
};

export interface PlanChecklistPanelProps {
  sessionId?: string;
  api: PlanChecklistPanelApi;
  initialPlan?: SessionPlan | null;
  externalPlan?: SessionPlan | null;
  defaultCollapsed?: boolean;
  onPlanChange?: (plan: SessionPlan) => void;
}

export function formatPlanConflictNotice(revision: number): string {
  return `Updated elsewhere — refreshed to rev ${revision}; please reapply if needed`;
}

export function nextStatusForToggle(status: SessionPlanItemStatus): SessionPlanItemStatus {
  return status === "done" ? "pending" : "done";
}

export function planProgress(plan: Pick<SessionPlan, "items">) {
  const done = plan.items.filter((item) => item.status === "done").length;
  return { done, total: plan.items.length };
}

/**
 * Prevents late HTTP responses or broadcasts from moving a displayed plan backward within the
 * same `(sessionId, threadGeneration)`. Switching sessions or advancing `threadGeneration`
 * (for example after Reset) always accepts the incoming plan.
 */
export function shouldApplyPlanUpdate(current: SessionPlan | null, incoming: SessionPlan): boolean {
  if (!current) return true;
  if (current.sessionId !== incoming.sessionId) return true;
  if (current.threadGeneration !== incoming.threadGeneration) {
    return incoming.threadGeneration > current.threadGeneration;
  }
  return incoming.revision >= current.revision;
}

function newPlanItemId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `item_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `item_${Date.now().toString(36)}`;
}

const STATUS_LABELS: Record<SessionPlanItemStatus, string> = {
  pending: "Pending",
  in_progress: "In progress",
  done: "Done",
  blocked: "Blocked",
};

export function PlanChecklistPanel({
  sessionId,
  api,
  initialPlan,
  externalPlan,
  defaultCollapsed = false,
  onPlanChange,
}: PlanChecklistPanelProps) {
  const [plan, setPlan] = useState<SessionPlan | null>(() => {
    const initial = initialPlan ?? externalPlan ?? null;
    return initial && (!sessionId || initial.sessionId === sessionId) ? initial : null;
  });
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [newItemText, setNewItemText] = useState("");
  const requestGeneration = useRef(0);
  const inFlightRef = useRef(false);
  const planRef = useRef<SessionPlan | null>(plan);
  planRef.current = plan;

  function applyPlan(incoming: SessionPlan, notifyParent = false): boolean {
    if (!shouldApplyPlanUpdate(planRef.current, incoming)) return false;
    planRef.current = incoming;
    setPlan(incoming);
    if (notifyParent) onPlanChange?.(incoming);
    return true;
  }

  useEffect(() => {
    requestGeneration.current += 1;
    const generation = requestGeneration.current;
    inFlightRef.current = false;
    setBusy(false);
    setDrafts({});
    setError("");
    setNotice("");
    setNewItemText("");
    if (!sessionId) {
      planRef.current = null;
      setPlan(null);
      setLoading(false);
      return;
    }
    if (initialPlan && initialPlan.sessionId === sessionId) {
      planRef.current = initialPlan;
      setPlan(initialPlan);
      setLoading(false);
      return;
    }
    setLoading(true);
    void api
      .getPlan(sessionId)
      .then((loaded) => {
        if (generation !== requestGeneration.current) return;
        applyPlan(loaded, true);
      })
      .catch((failure: unknown) => {
        if (generation !== requestGeneration.current) return;
        setError(failure instanceof Error ? failure.message : "Unable to load the plan.");
      })
      .finally(() => {
        if (generation === requestGeneration.current) setLoading(false);
      });
    // initialPlan seeds only the mount-time render; later live updates arrive through externalPlan.
  }, [api, sessionId]);

  useEffect(() => {
    if (!externalPlan || !sessionId || externalPlan.sessionId !== sessionId) return;
    if (applyPlan(externalPlan)) setDrafts({});
    setLoading(false);
  }, [externalPlan, sessionId]);

  async function mutate(action: () => Promise<SessionPlanMutationResult>): Promise<boolean> {
    if (inFlightRef.current) return false;
    const generation = requestGeneration.current;
    inFlightRef.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await action();
      if (generation !== requestGeneration.current) return false;
      if (result.ok) {
        if (applyPlan(result.plan, true)) setDrafts({});
        setNotice("");
        return true;
      }
      if ("conflict" in result && result.conflict) {
        if (applyPlan(result.current, true)) setDrafts({});
        setNotice(formatPlanConflictNotice(result.current.revision));
        return false;
      }
      if ("notFound" in result && result.notFound) {
        if (applyPlan(result.current, true)) setDrafts({});
        setNotice("");
        setError("That plan item is no longer present; refreshed the current plan.");
        return false;
      }
      return false;
    } catch (failure) {
      if (generation === requestGeneration.current) {
        setError(failure instanceof Error ? failure.message : "Unable to update the plan.");
      }
      return false;
    } finally {
      if (generation === requestGeneration.current) {
        inFlightRef.current = false;
        setBusy(false);
      }
    }
  }

  if (!sessionId) return null;

  const headerRevision = plan?.revision ?? 0;
  const progress = plan ? planProgress(plan) : { done: 0, total: 0 };
  const headerTitle = plan?.title?.trim() || "Plan";
  const toggleLabel = collapsed ? "Expand plan" : "Collapse plan";

  return (
    <section
      className="plan-checklist"
      aria-label="Plan checklist"
      data-collapsed={collapsed || undefined}
    >
      <header className="plan-checklist__header">
        <button
          type="button"
          className="plan-checklist__toggle"
          aria-expanded={!collapsed}
          aria-label={toggleLabel}
          aria-description={
            collapsed && progress.total
              ? `${headerTitle}, ${progress.done} of ${progress.total} done`
              : undefined
          }
          title={collapsed ? headerTitle : toggleLabel}
          onClick={() => setCollapsed((value) => !value)}
        >
          {collapsed ? (
            <>
              <ListChecks aria-hidden="true" size={18} />
              <span className="plan-checklist__label">{headerTitle}</span>
              {progress.total > 0 && (
                <span className="plan-checklist__count">
                  {progress.done}/{progress.total}
                </span>
              )}
            </>
          ) : (
            <ChevronDown aria-hidden="true" size={20} />
          )}
        </button>
        {!collapsed && (
          <div className="plan-checklist__heading">
            <strong>{headerTitle}</strong>
            <span className="plan-checklist__meta">
              {progress.total > 0 && (
                <span
                  className="plan-checklist__progress"
                  aria-label={`${progress.done} of ${progress.total} done`}
                >
                  {progress.done}/{progress.total}
                </span>
              )}
              {headerRevision > 0 && (
                <span className="plan-checklist__revision">Rev {headerRevision}</span>
              )}
            </span>
          </div>
        )}
      </header>

      {!collapsed && (
        <div className="plan-checklist__body">
          {notice && (
            <p className="plan-checklist__notice" role="status">
              {notice}
            </p>
          )}
          {error && (
            <p className="plan-checklist__error" role="alert">
              {error}
            </p>
          )}
          {loading && !plan && (
            <p className="plan-checklist__status" role="status">
              Loading plan…
            </p>
          )}
          {plan && plan.items.length === 0 && (
            <p className="plan-checklist__empty">No plan items yet.</p>
          )}
          {plan && plan.items.length > 0 && (
            <ul className="plan-checklist__items">
              {plan.items.map((item) => {
                const draftText = drafts[item.id] ?? item.text;
                const done = item.status === "done";
                return (
                  <li
                    key={item.id}
                    className="plan-checklist__item"
                    data-status={item.status}
                    data-done={done || undefined}
                  >
                    <label className="plan-checklist__check">
                      <input
                        type="checkbox"
                        checked={done}
                        disabled={busy}
                        aria-label={`Mark "${item.text}" as ${done ? "pending" : "done"}`}
                        onChange={() =>
                          void mutate(() =>
                            api.patchItem(sessionId, item.id, {
                              expectedRevision: plan.revision,
                              status: nextStatusForToggle(item.status),
                            }),
                          )
                        }
                      />
                    </label>
                    <input
                      type="text"
                      className="plan-checklist__text"
                      value={draftText}
                      disabled={busy}
                      aria-label={`Edit plan item ${item.text}`}
                      onChange={(event) =>
                        setDrafts((current) => ({ ...current, [item.id]: event.target.value }))
                      }
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          event.currentTarget.blur();
                        } else if (event.key === "Escape") {
                          setDrafts((current) => {
                            const next = { ...current };
                            delete next[item.id];
                            return next;
                          });
                        }
                      }}
                      onBlur={(event) => {
                        if (busy) return;
                        const nextText = event.currentTarget.value.trim();
                        if (!nextText) {
                          setDrafts((current) => {
                            const next = { ...current };
                            delete next[item.id];
                            return next;
                          });
                          return;
                        }
                        if (nextText === item.text) return;
                        void mutate(() =>
                          api.patchItem(sessionId, item.id, {
                            expectedRevision: plan.revision,
                            text: nextText,
                          }),
                        );
                      }}
                    />
                    <SelectField
                      kind="list"
                      value={item.status}
                      disabled={busy}
                      label={`Status for ${item.text}`}
                      options={Object.entries(STATUS_LABELS).map(([value, label]) => ({
                        value,
                        label,
                        disabled: false,
                      }))}
                      onSelect={(status) =>
                        void mutate(() =>
                          api.patchItem(sessionId, item.id, {
                            expectedRevision: plan.revision,
                            status: status as SessionPlanItemStatus,
                          }),
                        )
                      }
                    />
                    <button
                      type="button"
                      className="plan-checklist__delete"
                      disabled={busy}
                      aria-label={`Delete plan item ${item.text}`}
                      title="Delete item"
                      onClick={() =>
                        void mutate(() =>
                          api.patchItem(sessionId, item.id, {
                            expectedRevision: plan.revision,
                            delete: true,
                          }),
                        )
                      }
                    >
                      <Trash2 aria-hidden="true" size={14} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {plan && (
            <form
              className="plan-checklist__add"
              onSubmit={(event: FormEvent<HTMLFormElement>) => {
                event.preventDefault();
                const text = newItemText.trim();
                if (!text || busy) return;
                const item: SessionPlanItem = {
                  id: newPlanItemId(),
                  text,
                  status: "pending",
                };
                void mutate(async () => {
                  const result = await api.replacePlan(sessionId, {
                    expectedRevision: plan.revision,
                    ...(plan.title !== undefined ? { title: plan.title } : {}),
                    items: [...plan.items, item],
                  });
                  if (result.ok) setNewItemText("");
                  return result;
                });
              }}
            >
              <input
                type="text"
                value={newItemText}
                disabled={busy}
                aria-label="New plan item"
                placeholder="Add a plan item…"
                onChange={(event) => setNewItemText(event.target.value)}
              />
              <button type="submit" disabled={busy || !newItemText.trim()}>
                Add item
              </button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}

export function mountPlanChecklistPanel(
  host: HTMLElement,
  options: {
    api: PlanChecklistPanelApi;
    defaultCollapsed?: boolean;
  },
) {
  const root = createRoot(host);
  let sessionId: string | undefined;
  let sessionKey = "";
  let externalPlan: SessionPlan | null = null;
  function render() {
    root.render(
      <PlanChecklistPanel
        key={`${sessionId ?? "none"}:${sessionKey}`}
        sessionId={sessionId}
        api={options.api}
        externalPlan={externalPlan}
        defaultCollapsed={options.defaultCollapsed}
      />,
    );
  }
  return {
    setSession(nextSessionId: string | undefined, plan?: SessionPlan | null, nextSessionKey = "") {
      sessionId = nextSessionId;
      externalPlan = plan ?? null;
      sessionKey = nextSessionKey;
      render();
    },
    updatePlan(forSessionId: string, plan: SessionPlan) {
      if (forSessionId !== sessionId) return;
      externalPlan = plan;
      render();
    },
    destroy() {
      root.unmount();
    },
  };
}
