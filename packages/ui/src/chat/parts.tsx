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

/** The chat shows each request where it was asked, so more of them are only counted here. */
const QUEUED_SHOWN = 2;

/** What runs or waits on another device. It is only told here, and answered there. */
export function OpenElsewhere({ work }: { work: readonly WorkElsewhere[] }) {
  /** One card for each request, but one for all that wait their turn in the same place. */
  const cards = new Map<string, WorkElsewhere[]>();
  for (const task of work) {
    const key = task.state === "queued" ? `queued ${task.place}` : task.taskId;
    const card = cards.get(key);
    if (card) card.push(task);
    else cards.set(key, [task]);
  }
  return (
    <ul className="chat-elsewhere" aria-label="On your other devices">
      {Array.from(cards, ([key, tasks]) => {
        const { state, place } = tasks[0]!;
        const more = tasks.length - QUEUED_SHOWN;
        return (
          <li key={key} data-state={state}>
            <strong>
              {tasks.length > 1 ? "Waiting their turn" : ELSEWHERE[state]} {place}
            </strong>
            {tasks.slice(0, QUEUED_SHOWN).map(
              ({ taskId, text }) =>
                text && (
                  <span key={taskId} dir="auto">
                    {text}
                  </span>
                ),
            )}
            {more > 0 && <span>and {more} more</span>}
          </li>
        );
      })}
    </ul>
  );
}
