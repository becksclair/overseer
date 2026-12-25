import type { SessionPlanItem, SessionPlanItemStatus } from "@overseer/protocol";
import { Trash2 } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { SelectField } from "./select-field.tsx";

const STATUS_LABELS: Record<SessionPlanItemStatus, string> = {
  pending: "Pending",
  in_progress: "In progress",
  done: "Done",
  blocked: "Blocked",
};

export function nextStatusForToggle(status: SessionPlanItemStatus): SessionPlanItemStatus {
  return status === "done" ? "pending" : "done";
}

export type PlanItemPatch = { text: string } | { status: SessionPlanItemStatus } | { delete: true };

/** The rows of a checklist. What was typed is dropped once the items change. */
export function PlanItems<T extends Omit<SessionPlanItem, "notes">>({
  items,
  busy,
  onPatch,
  renderDetails,
}: {
  items: readonly T[];
  busy: boolean;
  onPatch: (itemId: string, patch: PlanItemPatch) => void;
  renderDetails?: (item: T) => ReactNode;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  useEffect(() => setDrafts({}), [items]);
  const discard = (itemId: string) =>
    setDrafts((current) => {
      const { [itemId]: _, ...others } = current;
      return others;
    });

  return (
    <ul className="plan-checklist__items">
      {items.map((item) => {
        const done = item.status === "done";
        const details = renderDetails?.(item);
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
                onChange={() => onPatch(item.id, { status: nextStatusForToggle(item.status) })}
              />
            </label>
            <input
              type="text"
              className="plan-checklist__text"
              value={drafts[item.id] ?? item.text}
              disabled={busy}
              aria-label={`Edit plan item ${item.text}`}
              onChange={(event) =>
                setDrafts((current) => ({ ...current, [item.id]: event.target.value }))
              }
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.currentTarget.blur();
                } else if (event.key === "Escape") discard(item.id);
              }}
              onBlur={(event) => {
                if (busy) return;
                const text = event.currentTarget.value.trim();
                if (!text) discard(item.id);
                else if (text !== item.text) onPatch(item.id, { text });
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
              onSelect={(status) => onPatch(item.id, { status: status as SessionPlanItemStatus })}
            />
            <button
              type="button"
              className="plan-checklist__delete"
              disabled={busy}
              aria-label={`Delete plan item ${item.text}`}
              title="Delete item"
              onClick={() => onPatch(item.id, { delete: true })}
            >
              <Trash2 aria-hidden="true" size={14} />
            </button>
            {details && <div className="plan-checklist__details">{details}</div>}
          </li>
        );
      })}
    </ul>
  );
}
