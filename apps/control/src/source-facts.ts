import { areNamed, type SourceKind } from "@overseer/protocol";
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
const OWNER_SOURCES = Object.keys(READERS) as OwnerSource[];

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
  /** The last turn of this thread had no use of any tool, or nobody knows. */
  hadNoToolsBefore: boolean;
  /** What the daemon has such a tool for, whether or not this turn got it. */
  connected: Readonly<Record<OwnerSource, boolean>>;
  /** What a general worker that the turn starts can read. */
  workerReads: { files: boolean; notes: boolean };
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

/** Each place that the turn can look in, by its own tools or a worker, and how. */
function withinReach({ tools, workerReads, usablePlugins }: TurnSources) {
  const reach = new Map<string, string[]>();
  const add = (place: string, how: string) =>
    void reach.set(place, [...(reach.get(place) ?? []), how]);

  for (const source of OWNER_SOURCES) if (tools.has(READERS[source])) add(source, "own tool");
  if (!tools.has(SPAWN_AGENT_TOOL_NAME)) return reach;
  if (workerReads.files) add("files on Overseer's computer", "general worker");
  if (workerReads.notes) add("notes", "general worker");
  for (const plugin of usablePlugins) {
    const sources = pluginSources(plugin);
    // A camera, a screen or a password store is no place to look things up.
    if (!areNamed(sources)) continue;
    const source = OWNER_SOURCES.find((owned) => sources.some(({ kind }) => kind === owned));
    if (source) add(source, `plugin worker with ${plugin}`);
    else add(plugin, "plugin worker");
  }
  return reach;
}

const and = new Intl.ListFormat("en", { type: "conjunction" });
const or = new Intl.ListFormat("en", { type: "disjunction" });

/**
 * Where a turn can and cannot look. What it can is named with the same weight as what it cannot, or
 * the few places it hears of would pass for all there are. Facts only, in an order that says
 * nothing about which place to try.
 */
export function sourceFacts(turn: TurnSources): string | undefined {
  const { tools, connected } = turn;
  const reach = withinReach(turn);
  const unseen = OWNER_SOURCES.filter(
    (source) => !reach.has(source) && !(source === "calendar" && turn.voiceAnswersCalendar),
  );
  const facts: string[] = [];

  if (reach.size) {
    const places = [...reach]
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([place, ways]) => `${place} (${or.format(ways)})`);
    facts.push(`Within reach of this turn, listed alphabetically: ${places.join(", ")}.`);
  } else {
    const inGeneral = toolFacts(turn);
    if (inGeneral) facts.push(inGeneral);
  }
  if (unseen.length)
    facts.push(
      tools.size
        ? `Out of its reach: ${and.format(unseen)}. What is there is unknown here, not empty.`
        : // An earlier turn, or the run that this one finishes, may have read some of it.
          `It cannot reach the owner's ${or.format(unseen)}. What this conversation does not already hold of them is unknown here, not empty.`,
    );

  const told = new Set(turn.voiceHas.flatMap(ambientKinds));
  const heard = unseen.filter((source) => told.has(source));
  if (heard.length)
    facts.push(
      `The voice assistant on this call was given some of the owner's ${and.format(heard)}.`,
    );

  const onDesktop = unseen.filter((source) => connected[source]);
  if (onDesktop.length && turn.desktopApp)
    facts.push(
      turn.desktopApp === "away"
        ? `The Overseer desktop app, where this chat gets tools for the ${and.format(onDesktop)}, is not connected now.`
        : `A request typed in the Overseer desktop app gets tools for the ${and.format(onDesktop)}.`,
    );

  // A turn with a tool of its own finds them by a search.
  if (turn.listsInNotes && reach.has("notes") && !tools.has(READERS.notes))
    facts.push(
      `Overseer's grocery and shopping lists are the notes ${errandNotes.groceries} and ${errandNotes.shopping}.`,
    );

  return facts.length ? facts.join(" ") : undefined;
}
