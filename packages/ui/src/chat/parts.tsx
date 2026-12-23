import { renderWorkLabel } from "../chat-events.ts";
import type { TimeDivider } from "./model.ts";

export function formatDividerLabel(divider: TimeDivider, now: Date = new Date()): string {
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
  return [divider.callStarted && "Call started", day, time].filter(Boolean).join(" · ");
}

export function TimeDividerRow({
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
}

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
