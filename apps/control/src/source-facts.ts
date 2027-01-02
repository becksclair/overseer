import { areNamed, type SourceKind } from "@overseer/protocol";
import type { AmbientSource } from "./ambient-context.ts";
import { SPAWN_AGENT_TOOL_NAME } from "./brain-subagents.ts";
import { callCalendarTool } from "./call-calendars.ts";
import { fastmailReadToolName } from "./fastmail-read.ts";
import { googleCalendarReadToolName } from "./google-calendar-read.ts";
import { errandNotes } from "./live-context-briefing.ts";
import { obsidianFindNotesToolName } from "./obsidian-read.ts";
import { phoneContactsTool } from "./phone-contacts.ts";
import { removeAppointment, saveAppointment } from "./phone-appointments.ts";
import { runOnPhoneTool } from "./phone-commands.ts";
import { phonePhotoTools } from "./phone-photos.ts";
import { findPhoneFilesTool, openPhoneFileTool, saveToPhone } from "./phone-files.ts";
import { phoneTextsTool, WHAT_TEXTS_ARE } from "./phone-texts.ts";
import { TWO_ACCOUNTS } from "./whatsapp-accounts.ts";
import { ambientKinds, pluginSources } from "./source-labels.ts";
import { NOTHING_TO_ADD } from "./voice-note.ts";

/** The tool that looks through each source. One that only counts or opens a known path does not. */
const READERS = {
  calendar: googleCalendarReadToolName,
  mail: fastmailReadToolName,
  notes: obsidianFindNotesToolName,
} as const satisfies Partial<Record<SourceKind, string>>;
export type OwnerSource = keyof typeof READERS;
const OWNER_SOURCES = Object.keys(READERS) as OwnerSource[];
/** What these plugins hold, as the label of a result names no more than one kind. */
const HOLD_SEVERAL: ReadonlyMap<string, readonly SourceKind[]> = new Map([
  ["fastmail", ["calendar", "contacts", "mail"]],
  ["fastmail-mcp", ["calendar", "contacts", "mail"]],
]);

/**
 * What else holds something of the owner's that a tool of Overseer's own can search. A tool in
 * neither list is named as it is, so that a new one cannot be left out unnoticed.
 */
const OTHER_READERS: Readonly<Record<string, string>> = {
  [callCalendarTool.name]: "calendar shared with the call",
  read_phone_calendar: "calendar shared by phone",
  read_phone_location: "phone location",
  [phoneTextsTool.name]: "text messages",
  [phoneContactsTool.name]: "contacts",
  [findPhoneFilesTool.name]: "phone photos and files",
  read_errand_lists: "errand lists",
  find_files: "files",
  find_vault_notes: "notes",
  read_connected_app: "connected apps",
  contacts_find_name: "contacts",
  list_reminders: "reminders",
  memory_recall: "long-term memory",
  search_pointers: "past conversations",
};
const PLACES = new Map([
  ...Object.entries(READERS).map(([source, reader]) => [reader as string, source] as const),
  ...Object.entries(OTHER_READERS),
]);
/** They act, look at the world outside, or open, count or manage what is known already. */
const NO_PLACES: ReadonlySet<string> = new Set([
  // The world outside, which holds nothing of the owner's.
  "find_nearby_place",
  "get_call_weather",
  "nearby_places",
  "public_web_fetch",
  "public_web_search",
  // They open one thing by its name or path, or only count.
  "list_connected_reads",
  "read_file",
  "watch_video",
  openPhoneFileTool.name,
  "drive_doc_modified_time",
  "gmail_label_count",
  "obsidian_read_note",
  "peek_context",
  // What the owner shares right now. The request itself says so.
  "look_at_phone_screen",
  // A password store is no place to look things up.
  "op_list_items",
  "op_resolve_secret",
  // Overseer itself, its rules and how it does things.
  "find_procedures",
  "get_current_model",
  "get_daemon_health",
  "get_session_voice",
  "list_connector_event_subscriptions",
  "list_connector_events",
  "list_routines",
  "list_standing_instructions",
  "list_watch_rules",
  "read_procedure",
  "read_open_matters",
  "session_plan_read",
  // The work of this conversation. Workers count by the places that they can reach.
  "coding_cancel",
  "coding_status",
  "coding_steer",
  "delegate_coding",
  "close_agent",
  "list_agents",
  "list_plugins",
  "read_agent",
  "send_input",
  "spawn_agent",
  "wait_agent",
  // Coding threads, which hold nothing of the owner's to look up.
  "list_t3_threads",
  // They act.
  "add_standing_instruction",
  "ask_owner",
  "apparition_host",
  "ask_to_buy",
  "cancel_after_call_playback",
  "change_procedure",
  "change_reminder",
  "change_request",
  "delete_reminder",
  "delete_standing_instruction",
  "draft_message",
  "end_phone_call",
  "end_voice_call",
  "find_android_intents",
  "js",
  "js_add_node_module_dir",
  "js_reset",
  "memory_retain",
  "open_link",
  "open_map",
  "place_outbound_phone_errand",
  "decide_phone_errand",
  // How the owner's phones are. No source says it.
  "phones_for_calls",
  removeAppointment.name,
  "remove_watch_rule",
  "run_android_intent",
  ...phonePhotoTools.map((tool) => tool.name),
  runOnPhoneTool.name,
  "save_procedure",
  saveAppointment.name,
  saveToPhone.name,
  "save_reminder",
  "send_dtmf",
  "send_walking_directions_to_phone",
  "session_plan_update",
  "stop_request",
  "stop_watching_t3_thread",
  "show_in_conversation",
  "create_picture",
  "edit_pictures",
  "picture_settings",
  "subscribe_connector_event",
  "unsubscribe_connector_event",
  "update_connector_event_subscription",
  "update_standing_instruction",
  "use_computer",
  "walk_to_place",
  "check_memory_and_skills",
  "watch_t3_thread",
]);

/** The place that a tool of Overseer's own searches, if any. */
export function placeOf(tool: string): string | undefined {
  // The configured status reads each give one short word.
  if (NO_PLACES.has(tool) || tool.startsWith("portable_status")) return;
  return PLACES.get(tool) ?? tool;
}

/** What a turn without tools cannot do. It names no source, so any persona may hear it. */
export const NO_TOOLS =
  "This turn has no tools, so it cannot look anything up, start or ask a worker, or act.";
/**
 * Without it, the Brain answered a wish for a draft with the words of one and saved it nowhere. In
 * the chat such words stand where the owner asked for them, so what they typed goes without it.
 */
const KEPT_BY_TOOLS =
  "Your reply saves nothing. A draft, a note or a reminder for later is kept only by a tool whose result says so. What long-term memory keeps by itself, such as a wish, needs none of these: whether it does stands in the description of memory_recall. A draft of a message to somebody belongs in the app that would send it, also when they want to look at it first: a worker with its plugin can save it there without sending it, and change it there later. If nothing in reach keeps what the owner wants kept, tell them plainly that it is not saved.";
/** Goes with words of the owner that were spoken. What they typed goes without it. */
export const HEARD = `The owner said this on a call and speech recognition wrote it down, so a name in it is spelled by its sound. A spelling that they typed, or that a contact, a chat, a note or a place's own page has, is how it is written. Only the letters are in doubt: what the owner wants is as sure as they said it, also in what you save. There, a word beside a name that it was heard tells whoever reads it later to look it up. Without one, it passes for written. Other people know nothing of speech recognition, so in a message to them a doubt about a name reads as the owner's own doubt about what they want. ${KEPT_BY_TOOLS}`;
/** For what is added to a request that already said the rest. */
export const HEARD_TOO = "This was said on the call too.";
export const STOPPED_MAC =
  "These same words already stopped further work on the Mac. The owner may have meant only that. Use the conversation and what is saved to judge whether they also wanted anything else changed.";
/** For what was said on a call that has ended by the time the work gets it. */
export const CALL_OVER = `The call on which the owner said this has ended, or is just ending. That settles all that they or the voice assistant said there about hanging up or ending it: it needs no tool, and there is nothing to tell them about it. Whatever else they asked for still stands. If there is nothing else to do or to tell, answer with only ${NOTHING_TO_ADD}, and they get no message.`;
/** For what the owner typed in the chat and the thread there passed on. */
export const TYPED_TOO =
  "The owner typed this in the chat while you were at work, and it is passed on to you word for word. The thread of the chat answers there what in it is not about this work.";
/** Comes before such words in a message to a helper or a coding job. */
export const PASSED_ON =
  "The owner has said this about your work. It is passed on to you word for word.";
/** Goes with words that were passed on for a request, if its work is for more than one. */
export const ABOUT_REQUEST = (request: string) =>
  `It was passed on for this request of theirs: ${JSON.stringify(request)}.`;
/** The same for one that they call off with them. */
export const CALLED_OFF = (request: string) =>
  `With it they call off this request of theirs: ${JSON.stringify(request)}. Do nothing more for that, and go on with what else you are doing for them.`;
/** What the work may not know of, as a helper of its can have made it: without it, a second is made. */
export const STANDS_ALREADY = (made: string) =>
  `This was already made for that request and still stands: ${made}. What they want now is in their message.`;
/** The prompt of such words from another device, which then come beside it. */
export const TYPED_ELSEWHERE =
  "The owner has typed something for this work on another device. It comes with this message, unless it was taken back in the meantime.";
/** For what the owner typed about a request before its work began. */
export const TYPED_BEFORE =
  "After the request above and before you began, the owner typed this in the chat, and it is passed on to you word for word. It is the newer word on this work. The thread of the chat answers there what in it is not about this work.";
/**
 * Goes with words in which the judge of a turn heard something that should stay. Without a word on
 * where such a wish is kept, the Brain looked for an entry to correct in the owner's lists, found
 * none and saved nothing. Told only that, it still did so for wishes dropped into other talk, until it
 * was also told that no entry is needed.
 */
export const HEARD_LASTING =
  "A check of these words heard a wish in them for how things are to be from now on, also where it takes the place of an earlier one, or a correction of a reminder. Such a wish is kept as a standing rule, and every later request is given those. What stands in a note, a list, the long-term memory or an earlier conversation reaches a later request only if that looks for it. For this wish, no standing rule and no reminder has been saved, changed or removed yet. Only the tools for these do that, and nothing in a reply does. It needs no entry anywhere that it would correct: where there is none, it is a new rule. The check can be wrong.";
/** Goes with words that may answer something which stays with the voice. */
export const AFTER_HIDDEN_QUESTION =
  "On the call, the voice assistant had said something private to the owner before this. It is not passed on, and it may have been a question. In what you are given of the call, a line stands in its place. Without such a line, it came before all of that. If these words name what they are about, they mean that. If they answer something that the assistant asked after the line, they are an ordinary answer to it. If they only agree or refuse, and nothing that you are shown after the line is what they answer, they can be the answer to what was private, so they are no consent to anything that was proposed or is still open. If something needs the owner's consent then, ask them for it and name what it is for.";
/** The same where others may be listening. It does not say where the owner keeps names. */
export const HEARD_IN_PUBLIC =
  "This was said on a call and speech recognition wrote it down, so a name in it is spelled by its sound. Only the letters are in doubt, not what was meant. Where the matter itself or something you looked up has the name, that spelling is how it is written, also in what you save or hand on. Whoever later reads what you save can tell that a name was only heard if the text says so.";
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
  /** Whether Overseer has a WhatsApp number beside the owner's. */
  hasOwnWhatsApp?: boolean;
  /** What the voice assistant of the call that is under way was given. */
  voiceHas: readonly AmbientSource[];
  desktopApp?: "away";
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

/** The places that the turn can look in, by the ways that lead there. */
function withinReach({ tools, workerReads, usablePlugins, listsInNotes }: TurnSources) {
  const own = [...new Set([...tools].flatMap((tool) => placeOf(tool) ?? []))].toSorted();
  const seen = new Set(own);
  if (tools.has(callCalendarTool.name) || tools.has("read_phone_calendar")) seen.add("calendar");
  const files: string[] = [];
  const plugins: string[] = [];
  let hasUnknown = false;
  if (tools.has(SPAWN_AGENT_TOOL_NAME)) {
    if (workerReads.files) files.push("files on Overseer's computer");
    if (workerReads.notes) {
      // A turn with a tool of its own finds the lists by a search.
      const lists = listsInNotes && !seen.has("notes");
      files.push(
        lists
          ? `notes with the lists ${errandNotes.groceries} and ${errandNotes.shopping}`
          : "notes",
      );
      seen.add("notes");
    }
    for (const plugin of usablePlugins) {
      const sources = pluginSources(plugin);
      // A password store is no place to look things up.
      if (!areNamed(sources)) continue;
      const held =
        HOLD_SEVERAL.get(plugin) ??
        OWNER_SOURCES.filter((owned) => sources.some(({ kind }) => kind === owned));
      for (const source of held) seen.add(source);
      hasUnknown ||= !held.length && sources.some(({ kind }) => kind === "connector");
      plugins.push(held.length ? `${plugin} for ${and.format(held)}` : plugin);
    }
  }
  const ways = Object.entries({
    "own tools": own,
    "general worker": files,
    // What one of them holds is a list of its own.
    "plugin worker": plugins.length ? [plugins.join("; ")] : [],
  }).flatMap(([way, places]) => (places.length ? `${way} (${places.join(", ")})` : []));
  return { ways, seen, hasUnknown };
}

export const NO_SMS =
  "No paired phone shares its SMS yet, so what is there is unknown. The owner can allow it in the phone app’s settings.";
const and = new Intl.ListFormat("en", { type: "conjunction" });
const or = new Intl.ListFormat("en", { type: "disjunction" });

/**
 * Where a turn can and cannot look. What it can is named with the same weight as what it cannot, or
 * the few places it hears of would pass for all there are. Facts only, and none on which place to
 * try.
 */
export function sourceFacts(turn: TurnSources): string | undefined {
  const { tools, connected } = turn;
  const { ways, seen, hasUnknown } = withinReach(turn);
  const unseen = OWNER_SOURCES.filter((source) => !seen.has(source));
  const facts: string[] = [];

  if (ways.length) facts.push(`Owner data in reach (no order): ${ways.join(", ")}.`);
  else {
    const inGeneral = toolFacts(turn);
    if (inGeneral) facts.push(inGeneral);
  }
  if (unseen.length)
    facts.push(
      tools.size
        ? // Nobody here knows what a plugin without a known kind can read.
          `${hasUnknown ? "Not known to be in reach" : "Out of reach"}: ${and.format(unseen)}, so what is there is unknown here, not empty.`
        : // An earlier turn, or the run that this one finishes, may have read some of it.
          `It cannot reach the owner's ${or.format(unseen)}. What this conversation does not already hold of them is unknown here, not empty.`,
    );

  const told = new Set(turn.voiceHas.flatMap(ambientKinds));
  const heard = unseen.filter((source) => told.has(source));
  if (heard.length)
    facts.push(
      `The voice assistant on this call was given some of the owner's ${and.format(heard)}.`,
    );

  if (!connected.calendar && unseen.includes("calendar"))
    facts.push(
      "No Google Calendar is connected to Overseer. A paired Android phone can share its calendar and take changes to it through the app’s calendar setting. An iPad can share its calendar during a private call.",
    );
  // The voice knows only the days around the call, so where the rest can be read still counts.
  const elsewhere = unseen.filter((source) => connected[source]);
  if (elsewhere.length && turn.desktopApp === "away")
    facts.push(
      `The request has no active connection to resume its tools for the ${and.format(elsewhere)}.`,
    );
  if (tools.size) facts.push(WHAT_TEXTS_ARE);
  if (tools.size && turn.hasOwnWhatsApp) facts.push(TWO_ACCOUNTS);
  if (tools.size && !tools.has(phoneTextsTool.name)) facts.push(NO_SMS);
  return facts.length ? facts.join(" ") : undefined;
}
