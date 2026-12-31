import type { VoiceLocale } from "@overseer/protocol";
import {
  areNamed,
  fromStored,
  type Objective,
  type ObjectiveEvidence,
  type ObjectiveInterval,
  type ObjectiveLimit,
  type ObjectiveOutput,
  type ObjectiveStep,
  type ObjectiveSummary,
  type SourceKind,
} from "@overseer/protocol";
import cronstrue from "cronstrue";
import { calendarDayIndex } from "./chat/model.ts";

const SOURCE_NAMES: Record<SourceKind, string> = {
  calendar: "Calendar",
  notes: "Notes",
  whatsapp: "WhatsApp",
  texts: "Text messages",
  mail: "Mail",
  contacts: "Contacts",
  location: "Location",
  web: "Web",
  files: "Files",
  coding: "Coding work",
  script: "Script",
  memory: "Memory",
  session: "Another conversation",
  phone: "Phone call",
  connector: "Connected service",
  outside: "Someone else",
  shown: "Camera or screen",
};
export const OUTPUT_NAMES: Record<ObjectiveOutput["kind"], string> = {
  message: "Message",
  route: "Route",
  note: "Note",
  calendar: "Calendar",
  other: "Result",
};
export const STEP_STATES: Record<ObjectiveStep["status"], string> = {
  pending: "To do",
  in_progress: "In progress",
  blocked: "Blocked",
  done: "Done",
};
const WAITS = {
  event: "Waiting for something to happen",
  person: "Waiting for someone",
  owner: "Needs you",
};

export const RESULT_CORRECTED = "The result rests on something that was corrected later.";
export const MERGED = "Another objective has its work now.";

/** The day as the owner would say it, with the time. */
export function when(at: string, language: VoiceLocale = "en"): string {
  const locale = language === "en" ? undefined : language;
  const date = new Date(at);
  const now = new Date();
  const days = calendarDayIndex(date) - calendarDayIndex(now);
  const near = {
    en: ["yesterday", "today", "tomorrow"],
    "es-ES": ["ayer", "hoy", "mañana"],
    "it-IT": ["ieri", "oggi", "domani"],
  }[language][days + 1];
  const day =
    near ??
    date.toLocaleDateString(
      locale,
      Math.abs(days) < 7
        ? { weekday: "long" }
        : {
            day: "numeric",
            month: "short",
            ...(date.getFullYear() !== now.getFullYear() && { year: "numeric" }),
          },
    );
  return `${day}, ${date.toLocaleTimeString(locale, { timeStyle: "short" })}`;
}

export const nextCheckText = (at: string): string =>
  Date.parse(at) <= Date.now() ? "Next check due now" : `Next check ${when(at)}`;

const UNITS = [
  [10_080, "week"],
  [1440, "day"],
  [60, "hour"],
  [1, "minute"],
] as const;

export function everyText(every: ObjectiveInterval): string {
  if ("minutes" in every) {
    const [size, unit] = UNITS.find(([minutes]) => every.minutes % minutes === 0)!;
    const count = every.minutes / size;
    return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
  }
  const { timeZone, hour12 } = new Intl.DateTimeFormat([], { hour: "numeric" }).resolvedOptions();
  const words = cronstrue.toString(every.cron, {
    verbose: true,
    use24HourTimeFormat: !hour12,
    throwExceptionOnParseError: false,
  });
  if (every.timezone === timeZone) return words;
  return `${words} (${every.timezone.split("/").at(-1)!.replaceAll("_", " ")} time)`;
}

export function stateText({ state, isPaused, waitingFor }: ObjectiveSummary | Objective): string {
  if (state === "done") return "Done";
  if (state === "stopped") return "Stopped";
  if (isPaused) return "Paused";
  return waitingFor ? WAITS[waitingFor.kind] : "Active";
}

export function sourcesText({ sources }: Pick<ObjectiveEvidence, "sources">): string {
  if (!areNamed(sources)) return "Kept out of memory";
  if (sources.length === 0) return "From your conversation";
  return fromStored(sources)
    .map(({ kind, name }) => {
      const source = SOURCE_NAMES[kind];
      // Words of someone whom nobody recorded are stored with "someone else" for a name.
      return name && name.toLowerCase() !== source.toLowerCase() ? `${source}: ${name}` : source;
    })
    .join(", ");
}

/** The amount that counts, which can differ from the words beside it. */
export const amountText = ({ max, currency }: NonNullable<ObjectiveLimit["spend"]>): string =>
  max.toLocaleString([], { style: "currency", currency, trailingZeroDisplay: "stripIfInteger" });

export const counted = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;
