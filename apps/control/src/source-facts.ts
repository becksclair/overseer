import type { SourceKind } from "@overseer/protocol";
import type { AmbientSource } from "./ambient-context.ts";
import { SPAWN_AGENT_TOOL_NAME } from "./brain-subagents.ts";
import { fastmailReadToolName } from "./fastmail-read.ts";
import { googleCalendarReadToolName } from "./google-calendar-read.ts";
import { errandNotes } from "./live-context-briefing.ts";
import { obsidianFindNotesToolName } from "./obsidian-read.ts";
import { ambientKinds, pluginSources } from "./source-labels.ts";

/** The tool that looks through each source. One that only counts or opens a known path does not. */
const READERS = {
  calendar: googleCalendarReadToolName,
  mail: fastmailReadToolName,
  notes: obsidianFindNotesToolName,
} as const satisfies Partial<Record<SourceKind, string>>;
export type OwnerSource = keyof typeof READERS;
export const OWNER_SOURCES = Object.keys(READERS) as OwnerSource[];

/** The sources that none of these tools looks through. */
export const missingSources = (tools: ReadonlySet<string>) =>
  OWNER_SOURCES.filter((source) => !tools.has(READERS[source]));
/** The tools without those that look through a source. */
export function withoutSources(tools: ReadonlySet<string>): ReadonlySet<string> {
  const left = new Set(tools);
  for (const reader of Object.values(READERS)) left.delete(reader);
  return left;
}

/** What a turn without tools cannot do. It names no source, so any persona may hear it. */
export const NO_TOOLS =
  "This turn has no tools, so it cannot look anything up, start or ask a worker, or act.";
const ONLY_FOLLOWS =
  "Another app has this conversation now, so the tools of this turn can follow what was already started, but look up or begin nothing new.";

export type TurnSources = {
  /** Every tool the turn can use, also those that wait behind a search. */
  tools: ReadonlySet<string>;
  /** It has no use of its tools, except to follow what its request already started. */
  isSuspended?: boolean;
  /** What the daemon has such a tool for, whether or not this turn got it. */
  connected: Readonly<Record<OwnerSource, boolean>>;
  /** Whether a general worker that the turn starts can read the owner's notes. */
  workerReadsNotes: boolean;
  /**
   * What the last turn of this thread lacked. It said so, and that stays in the history. All of
   * them if nobody knows.
   */
  lackedBefore: readonly OwnerSource[];
  /** The last turn of this thread had no use of any tool, or nobody knows. */
  hadNoToolsBefore: boolean;
  /** Whether Overseer reads the owner's errand lists from the notes. */
  listsInNotes: boolean;
  /** The plugins that a worker can use now, as far as that is known. */
  usablePlugins: readonly string[];
  /** What the voice assistant of the call that is under way was given. */
  voiceHas: readonly AmbientSource[];
  /** The call shares the device's calendar, which the device context already explains. */
  voiceAnswersCalendar: boolean;
  /**
   * Where the tools it lacks are bound: to a request typed in the desktop app, or to this chat once
   * its own desktop app is back. Undefined if this already is such a request.
   */
  desktopApp?: "elsewhere" | "away";
};

/** What a turn has to know of its tools as a whole, if anything. Any persona may hear it. */
export function toolFacts({
  tools,
  isSuspended,
  hadNoToolsBefore,
}: Pick<TurnSources, "tools" | "isSuspended" | "hadNoToolsBefore">): string | undefined {
  if (!tools.size) return isSuspended ? ONLY_FOLLOWS : NO_TOOLS;
  return hadNoToolsBefore ? "This turn has tools." : undefined;
}

const and = new Intl.ListFormat("en", { type: "conjunction" });
const or = new Intl.ListFormat("en", { type: "disjunction" });

/**
 * What a turn can and cannot look at, so that a source out of its reach is not taken for an empty
 * one. Facts only. Undefined if it can look at all of them and the turn before could too.
 */
export function sourceFacts(turn: TurnSources): string | undefined {
  const { tools, connected } = turn;
  const mayStartWorker = tools.has(SPAWN_AGENT_TOOL_NAME);
  const missing = missingSources(tools);
  const notesByWorker = missing.includes("notes") && mayStartWorker && turn.workerReadsNotes;
  const unseen = missing.filter(
    (source) =>
      !(source === "notes" && notesByWorker) &&
      !(source === "calendar" && turn.voiceAnswersCalendar),
  );
  const back = turn.lackedBefore.filter((source) => !missing.includes(source));
  const facts: string[] = [];

  const inGeneral = toolFacts(turn);
  // Naming a source that is back says as much.
  if (inGeneral && !(tools.size && back.length)) facts.push(inGeneral);
  if (!tools.size) {
    // An earlier turn, or the run that this one finishes, may have read some of it.
    if (unseen.length)
      facts.push(
        `It cannot reach the owner's ${or.format(unseen)}. What this conversation does not already hold of them is unknown here, not empty.`,
      );
  } else {
    if (back.length)
      facts.push(
        `This turn has tools, loaded or deferred, that search the owner's ${and.format(back)}.`,
      );
    if (unseen.length)
      facts.push(
        `This turn has no tool, loaded or deferred, that searches the owner's ${or.format(unseen)}.`,
        "What is there is unknown here, not empty.",
      );
  }

  const told = new Set(turn.voiceHas.flatMap(ambientKinds));
  const heard = unseen.filter((source) => told.has(source));
  if (heard.length)
    facts.push(
      `The voice assistant on this call was given some of the owner's ${and.format(heard)}.`,
    );

  for (const source of mayStartWorker ? unseen : []) {
    const plugins = turn.usablePlugins.filter((plugin) => {
      const kinds = pluginSources(plugin);
      return Array.isArray(kinds) && kinds.some(({ kind }) => kind === source);
    });
    if (plugins.length)
      facts.push(`A plugin worker can reach the ${source} with ${or.format(plugins)}.`);
  }

  const onDesktop = unseen.filter((source) => connected[source]);
  if (onDesktop.length && turn.desktopApp)
    facts.push(
      turn.desktopApp === "away"
        ? `The Overseer desktop app, where this chat gets tools for the ${and.format(onDesktop)}, is not connected now.`
        : `A request typed in the Overseer desktop app gets tools for the ${and.format(onDesktop)}.`,
    );

  if (notesByWorker)
    facts.push(
      `The owner's notes are files on the computer Overseer runs on. This turn has no tool that searches them, but a general worker started with ${SPAWN_AGENT_TOOL_NAME} can.`,
      ...(turn.listsInNotes
        ? [
            `A grocery or shopping list kept for Overseer is ${errandNotes.groceries} or ${errandNotes.shopping} there.`,
          ]
        : []),
    );

  return facts.length ? facts.join(" ") : undefined;
}
