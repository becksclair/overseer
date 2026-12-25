import { memo } from "react";
import { renderWorkLabel } from "../chat-events.ts";
import type { TimeDivider, WorkElsewhere } from "./model.ts";

export function formatDividerLabel(
  divider: Pick<TimeDivider, "at" | "newDay">,
  now: Date = new Date(),
): string {
  const date = new Date(divider.at);
  const day = divider.newDay
    ? date.toLocaleDateString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
      })
    : undefined;
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return [day, time].filter(Boolean).join(" · ");
}

export const TimeDividerRow = memo(function TimeDividerRow({
  divider,
  entering,
}: {
  divider: TimeDivider;
  entering?: boolean;
}) {
  const label = formatDividerLabel(divider);
  const date = new Date(divider.at);
  return (
    <div
      className="chat-divider"
      role="separator"
      aria-label={label}
      data-entering={entering || undefined}
    >
      <time dateTime={date.toISOString()} title={date.toLocaleString()}>
        {label}
      </time>
    </div>
  );
});

/** Work the call stage does not already show. `animate` adds motion and never hides the words. */
export function WorkStatus({
  label,
  animate,
  announce = true,
}: {
  label: string;
  animate: boolean;
  announce?: boolean;
}) {
  return (
    <div
      className="chat-thinking"
      role={announce ? "status" : undefined}
      ref={(element) => {
        if (element) renderWorkLabel(element, label, animate);
      }}
    />
  );
}

const ELSEWHERE: Record<WorkElsewhere["state"], string> = {
  working: "Working",
  queued: "Waiting its turn",
  question: "Waiting for your answer",
  approval: "Waiting for your approval",
};

/** What runs or waits on another device. It is only told here, and answered there. */
export function OpenElsewhere({ work }: { work: readonly WorkElsewhere[] }) {
  return (
    <ul className="chat-elsewhere" aria-label="On your other devices">
      {work.map(({ taskId, state, place, text }) => (
        <li key={taskId} data-state={state}>
          <strong>
            {ELSEWHERE[state]} {place}
          </strong>
          {text && <span dir="auto">{text}</span>}
        </li>
      ))}
    </ul>
  );
}
