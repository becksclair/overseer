import { cardTexts } from "../card-texts.ts";
import type { VoiceLocale } from "@overseer/protocol";
import { memo } from "react";
import { renderWorkLabel } from "../chat-events.ts";
import { calendarDayIndex, type TimeDivider, type WorkElsewhere } from "./model.ts";

/** Today and yesterday by their names, any other day by its date. */
function dayName(date: Date, now: Date, language?: string): string {
  const ago = calendarDayIndex(now) - calendarDayIndex(date);
  if (ago === 0 || ago === 1) {
    const names = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
    const name = names.format(ago ? -1 : 0, "day");
    return name.charAt(0).toLocaleUpperCase(language) + name.slice(1);
  }
  return date.toLocaleDateString(language, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}
const timeOfDay = (date: Date, language?: string) =>
  date.toLocaleTimeString(language, { hour: "numeric", minute: "2-digit" });

/** In the time zone of this device, and in its language unless another one is given. */
export function formatDividerLabel(
  { at, newDay }: Pick<TimeDivider, "at" | "newDay">,
  now: Date = new Date(),
  language?: string,
): string {
  const date = new Date(at);
  const time = timeOfDay(date, language);
  return newDay ? `${dayName(date, now, language)} · ${time}` : time;
}

/** When a message was said. A screen reader always finds it, also while nobody sees it. */
export function MessageTime({ at, language }: { at: number; language?: VoiceLocale | undefined }) {
  const locale = language === "en" ? undefined : language;
  const date = new Date(at);
  return (
    <time dateTime={date.toISOString()} title={date.toLocaleString(locale)}>
      {timeOfDay(date, locale)}
    </time>
  );
}

export const TimeDividerRow = memo(function TimeDividerRow({
  language,
  divider,
  entering,
}: {
  language?: VoiceLocale | undefined;
  divider: TimeDivider;
  entering?: boolean;
}) {
  const locale = language === "en" ? undefined : language;
  const label = formatDividerLabel(divider, undefined, locale);
  const date = new Date(divider.at);
  return (
    <div
      className="chat-divider"
      // A screen reader can go from one day to the next.
      {...(divider.newDay
        ? { role: "heading", "aria-level": 3 }
        : { role: "separator", "aria-label": label })}
      data-entering={entering || undefined}
    >
      <time dateTime={date.toISOString()} title={date.toLocaleString(locale)}>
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

/** The chat shows each request where it was asked, so more of them are only counted here. */
const QUEUED_SHOWN = 2;

/** What runs or waits on another device. It is only told here, and answered there. */
export function OpenElsewhere({
  work,
  language,
}: {
  work: readonly WorkElsewhere[];
  language?: VoiceLocale | undefined;
}) {
  const texts = cardTexts(language).chat;
  /** One card for each request, but one for all that wait their turn in the same place. */
  const cards = new Map<string, WorkElsewhere[]>();
  for (const task of work) {
    const key = task.state === "queued" ? `queued ${task.place}` : task.taskId;
    const card = cards.get(key);
    if (card) card.push(task);
    else cards.set(key, [task]);
  }
  return (
    <ul className="chat-elsewhere" aria-label={texts.elsewhere}>
      {Array.from(cards, ([key, tasks]) => {
        const { state, place } = tasks[0]!;
        const more = tasks.length - QUEUED_SHOWN;
        return (
          <li key={key} data-state={state}>
            <strong>
              {tasks.length > 1 ? texts.many : texts[state]} {place}
            </strong>
            {tasks.slice(0, QUEUED_SHOWN).map(
              ({ taskId, text }) =>
                text && (
                  <span key={taskId} dir="auto">
                    {text}
                  </span>
                ),
            )}
            {more > 0 && (
              <span>
                {language === "es-ES"
                  ? `y ${more} más`
                  : language === "it-IT"
                    ? `e altri ${more}`
                    : `and ${more} more`}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
