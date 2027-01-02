/**
 * A follow-up that Overseer starts after a reply has no new word from the owner. It can finish what
 * they asked for. What she asked them in that reply is still open, so what their words do not ask for
 * is not destroyed, and does not change what holds later, without a card.
 *
 * Every tool of Overseer's own has a rule here. One without a rule asks on a card, and
 * binding it reports an error, which fails the tests that bind it.
 */
import { currentModelToolName, NothingDoneError } from "@overseer/operator-contract";
import { defineLocaleCatalog, PURCHASE_CARD_TOOL, type VoiceLocale } from "@overseer/protocol";
import cronstrue from "cronstrue/i18n";
import { aboutCall, type ActionDetails } from "./action-review.ts";
import {
  CLOSE_AGENT_TOOL_NAME,
  LIST_AGENTS_TOOL_NAME,
  LIST_PLUGINS_TOOL_NAME,
  READ_AGENT_TOOL_NAME,
  SEND_INPUT_TOOL_NAME,
  SPAWN_AGENT_TOOL_NAME,
  WAIT_AGENT_TOOL_NAME,
} from "./brain-subagents.ts";
import {
  LIST_CONNECTOR_EVENT_SUBSCRIPTIONS_TOOL_NAME,
  LIST_CONNECTOR_EVENTS_TOOL_NAME,
  SUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME,
  UNSUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME,
  UPDATE_CONNECTOR_EVENT_SUBSCRIPTION_TOOL_NAME,
} from "./connector-event-tools.ts";
import { callCalendarTool } from "./call-calendars.ts";
import { PEEK_CONTEXT_TOOL_NAME, SEARCH_POINTERS_TOOL_NAME } from "./context-pointer-peek.ts";
import { fastmailReadToolName } from "./fastmail-read.ts";
import { gmailLabelReadToolName } from "./gmail-label-read.ts";
import { googleCalendarReadToolName } from "./google-calendar-read.ts";
import { googleContactsReadToolName } from "./google-contacts-read.ts";
import { googleDriveReadToolName } from "./google-drive-read.ts";
import {
  changeProcedureToolName,
  findProceduresToolName,
  readProcedureToolName,
  saveProcedureToolName,
} from "./learning/discovery.ts";
import { wasUndone } from "./leg-reads.ts";
import {
  NODE_REPL_ADD_MODULE_DIR_TOOL_NAME,
  NODE_REPL_JS_TOOL_NAME,
  NODE_REPL_RESET_TOOL_NAME,
} from "./node-repl-worker.ts";
import { obsidianFindNotesToolName, obsidianReadNoteToolName } from "./obsidian-read.ts";
import { OP_RESOLVE_SECRET_TOOL_NAME } from "./looked-up-passwords.ts";
import { OP_LIST_ITEMS_TOOL_NAME } from "./onepassword-secrets.ts";
import { readOpenMattersToolName } from "./open-matters.ts";
import {
  decidePhoneErrandToolName,
  phonesForCallsToolName,
  placeOutboundPhoneErrandToolName,
} from "./outbound-errand.ts";
import { endPhoneCallToolName, sendDtmfToolName } from "./phone-call-tools.ts";
import { removeAppointment, saveAppointment } from "./phone-appointments.ts";
import { phoneContactsTool } from "./phone-contacts.ts";
import { runOnPhoneTool } from "./phone-commands.ts";
import { phonePhotoTools } from "./phone-photos.ts";
import { phoneFileReadNames, saveToPhone } from "./phone-files.ts";
import { phoneTextsTool } from "./phone-texts.ts";
import type {
  OwnCallOutcome,
  PhoneActionOpen,
  PortableMcpCallAuthorization,
} from "./portable-mcp-pool.ts";
import { PUBLIC_WEB_FETCH_TOOL_NAME, PUBLIC_WEB_SEARCH_TOOL_NAME } from "./public-web-verify.ts";
import { changeReminderTool, deleteReminderTool } from "./reminder-changes.ts";
import type { ReminderDefinition } from "./reminders.ts";
import { spokenTime } from "./spoken-clock.ts";
import {
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_UPDATE_TOOL_NAME,
} from "./session-plan-store.ts";
import { askOwnerTool } from "./ask-owner.ts";
import { lookAtPhoneScreen } from "./phone-screen.ts";
import { requestTools } from "./request-tools.ts";
import { showInConversation } from "./show-files.ts";
import {
  listT3ThreadsTool,
  stopWatchingT3ThreadTool,
  watchT3ThreadTool,
} from "./t3-watch-tools.ts";
import { useComputerTool } from "./use-computer.ts";
import { endVoiceCallToolName } from "./voice-call-tools.ts";
import { voicePlaces } from "./voice-places.ts";
import { saveReminderTool } from "./voice-reminders.ts";
import { sceneHostTool } from "./voice-scenes.ts";

/**
 * These only read, so one that breaks off has done nothing. A secret goes to the same model as in any
 * request.
 */
export const ONLY_READ: ReadonlySet<string> = new Set([
  OP_LIST_ITEMS_TOOL_NAME,
  OP_RESOLVE_SECRET_TOOL_NAME,
  PUBLIC_WEB_SEARCH_TOOL_NAME,
  "memory_recall",
  "read_phone_location",
  "read_phone_calendar",
  phoneTextsTool.name,
  phoneContactsTool.name,
  ...phoneFileReadNames,
  "read_errand_lists",
  readOpenMattersToolName,
  "find_files",
  "read_file",
  "find_vault_notes",
  "list_connected_reads",
  "read_connected_app",
  "watch_video",
  "list_standing_instructions",
  "list_watch_rules",
  "list_reminders",
  "list_routines",
  currentModelToolName,
  "get_session_voice",
  "get_daemon_health",
  "get_call_weather",
  callCalendarTool.name,
  "find_android_intents",
  "find_nearby_place",
  voicePlaces.name,
  lookAtPhoneScreen.name,
  listT3ThreadsTool.name,
  LIST_PLUGINS_TOOL_NAME,
  LIST_AGENTS_TOOL_NAME,
  READ_AGENT_TOOL_NAME,
  LIST_CONNECTOR_EVENTS_TOOL_NAME,
  LIST_CONNECTOR_EVENT_SUBSCRIPTIONS_TOOL_NAME,
  PEEK_CONTEXT_TOOL_NAME,
  SEARCH_POINTERS_TOOL_NAME,
  SESSION_PLAN_READ_TOOL_NAME,
  findProceduresToolName,
  readProcedureToolName,
  obsidianFindNotesToolName,
  obsidianReadNoteToolName,
  fastmailReadToolName,
  gmailLabelReadToolName,
  googleCalendarReadToolName,
  googleContactsReadToolName,
  googleDriveReadToolName,
]);

/** Their one effect is one transaction in the ledger, which a failure takes back whole. */
const SAVED_WHOLE: ReadonlySet<string> = new Set([
  "add_standing_instruction",
  "update_standing_instruction",
  "delete_standing_instruction",
  saveReminderTool.name,
  changeReminderTool.name,
  deleteReminderTool.name,
]);

/** What is known of a tool of Overseer's own that broke off with this error. */
export const brokenOff = (tool: string, error: unknown): unknown =>
  ONLY_READ.has(tool) || (SAVED_WHOLE.has(tool) && wasUndone(error))
    ? new NothingDoneError(error)
    : error;

/**
 * `free`: it only reads, saves something new, shows something on the owner's own screen, or the
 * owner decided so. `card`: it asks on a card, and `destroys` also says there that something is
 * lost. `own_card`: it asks by itself. `refused`: only the owner's own words can call for it. What
 * their request asked for already is free in any case.
 */
export type SilentOwnerRule = "free" | "card" | "destroys" | "own_card" | "refused";

export const SILENT_OWNER_RULES: ReadonlyMap<string, SilentOwnerRule> = new Map<
  string,
  SilentOwnerRule
>([
  // A changed one replaces what the owner had said. A new one they can see and delete in Settings.
  ["objectives", "free"],
  ["update_standing_instruction", "destroys"],
  ["delete_standing_instruction", "destroys"],
  ["add_standing_instruction", "free"],
  [deleteReminderTool.name, "destroys"],

  [PURCHASE_CARD_TOOL, "own_card"],
  ["draft_message", "own_card"],
  [placeOutboundPhoneErrandToolName, "free"],
  [decidePhoneErrandToolName, "refused"],
  [phonesForCallsToolName, "free"],

  ["check_memory_and_skills", "refused"],
  [watchT3ThreadTool.name, "refused"],
  [stopWatchingT3ThreadTool.name, "refused"],
  ...requestTools.map(({ name }) => [name, "refused"] as const),
  [askOwnerTool.name, "free"],

  // The owner is never asked about an address.
  ["open_link", "free"],
  [PUBLIC_WEB_FETCH_TOOL_NAME, "free"],
  // The owner decided that a reminder is saved and changed without a card. It can be changed back.
  [changeReminderTool.name, "free"],
  [saveReminderTool.name, "free"],
  // The versions before stay on disk and can be put back, and so can one that is forgotten.
  [saveProcedureToolName, "free"],
  [changeProcedureToolName, "free"],
  // What Overseer watches for, a job that is stopped and an app that opens are not lost for good, and
  // the owner sees them. A phone menu does not wait for a card.
  ["remove_watch_rule", "free"],
  [SUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME, "free"],
  [UPDATE_CONNECTOR_EVENT_SUBSCRIPTION_TOOL_NAME, "free"],
  [UNSUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME, "free"],
  ["delegate_coding", "free"],
  ["coding_steer", "free"],
  ["coding_cancel", "free"],
  ["run_android_intent", "free"],
  [sendDtmfToolName, "free"],
  // It also carries on with what was asked for before: an instruction on its way, or a stop.
  ["coding_status", "free"],
  // Their plugin calls ask by themselves, and so do those of a worker that is prompted.
  [SPAWN_AGENT_TOOL_NAME, "free"],
  [SEND_INPUT_TOOL_NAME, "free"],
  [WAIT_AGENT_TOOL_NAME, "free"],
  [CLOSE_AGENT_TOOL_NAME, "free"],
  // It adds a file to the owner's own phone and replaces none.
  [saveToPhone.name, "free"],
  // The owner decided that their calendar changes without a card. The answer has what was there before.
  [saveAppointment.name, "free"],
  [removeAppointment.name, "free"],
  // On the owner's own screen, or in this conversation alone.
  [showInConversation.name, "free"],
  ["create_picture", "free"],
  ["edit_pictures", "free"],
  ["picture_settings", "free"],
  [sceneHostTool.name, "free"],
  ["walk_to_place", "free"],
  ["open_map", "free"],
  ["send_walking_directions_to_phone", "free"],
  ["cancel_after_call_playback", "free"],
  [SESSION_PLAN_UPDATE_TOOL_NAME, "free"],
  // The owner decided that her JavaScript session never asks.
  [NODE_REPL_JS_TOOL_NAME, "free"],
  [NODE_REPL_RESET_TOOL_NAME, "free"],
  [NODE_REPL_ADD_MODULE_DIR_TOOL_NAME, "free"],
  // They add pictures to the owner's own gallery and replace none.
  ...phonePhotoTools.map(({ name }) => [name, "free"] as const),
  // It runs scripts as that session does.
  [runOnPhoneTool.name, "free"],
  // The same reach by hand. A purchase there asks by itself.
  [useComputerTool.name, "free"],
  [endPhoneCallToolName, "free"],
  [endVoiceCallToolName, "free"],

  ...[...ONLY_READ].map((name) => [name, "free"] as const),
]);

/** The rule of a tool while the owner is silent. One that nobody has judged could do anything. */
export const silentOwnerRule = (tool: string): SilentOwnerRule =>
  SILENT_OWNER_RULES.get(tool) ?? "destroys";

export class UnjudgedToolError extends Error {
  constructor(tool: string) {
    super(`The tool "${tool}" has no rule in silent-owner-cards.ts`);
  }
}

export const NEEDS_OWNERS_WORDS =
  "Nothing was done. Only the owner's own words can ask for this, and they have said nothing since the last reply.";

/** What the cards of these tools call what they are about. */
export const OWN_CARD_LABELS = defineLocaleCatalog<
  Record<"reminder" | "when" | "repeats" | "now" | "next" | "instruction", string>
>({
  en: {
    reminder: "Reminder",
    when: "When",
    repeats: "Repeats",
    now: "The instruction now",
    next: "Would become",
    instruction: "Standing instruction",
  },
  "es-ES": {
    reminder: "Recordatorio",
    when: "Cuándo",
    repeats: "Se repite",
    now: "Instrucción actual",
    next: "Nueva instrucción",
    instruction: "Instrucción permanente",
  },
  "it-IT": {
    reminder: "Promemoria",
    when: "Quando",
    repeats: "Si ripete",
    now: "Istruzione attuale",
    next: "Nuova istruzione",
    instruction: "Istruzione permanente",
  },
});

/** A reminder with what tells it from another of the same title: when it is due, where and how often. */
export function aboutReminder(reminder: ReminderDefinition): ActionDetails | undefined {
  const { title, dueAt, cron, timezone } = reminder;
  const inZone = (words: string) => `${words} (${timezone})`;
  const about = (language: VoiceLocale) =>
    aboutCall(
      ["reminderId", "revision"],
      {
        reminder: title,
        ...(dueAt && {
          when: inZone(
            spokenTime(Date.parse(dueAt), timezone, language === "en" ? undefined : language),
          ),
        }),
        ...(cron && {
          repeats: inZone(
            cronstrue.toString(cron, {
              locale: language.slice(0, 2),
              verbose: true,
              use24HourTimeFormat: true,
              throwExceptionOnParseError: false,
            }),
          ),
        }),
      },
      OWN_CARD_LABELS,
    );
  const first = about("en");
  return first && { ...first, details: (language) => about(language)!.details(language) };
}

const titleKey = ({ title }: ReminderDefinition) => title.trim().toLowerCase();
/** The others that the owner can mean by the title of this one, for who compares it with their words. */
export function sameTitle(all: readonly ReminderDefinition[], given: unknown) {
  const { reminderId } = given as { reminderId?: unknown };
  const own = all.find(({ id }) => id === reminderId);
  return all.flatMap((other) =>
    own && other !== own && titleKey(other) === titleKey(own)
      ? (aboutReminder(other)?.details("en") ?? []).map(({ label, value }) => ({
          label: `Another reminder, which stays. ${label}`,
          value,
        }))
      : [],
  );
}

/** Shows the owner a card for a tool of Overseer's own. Returns why it must not run, if so. */
export async function refusedOnCard(
  authorize: PortableMcpCallAuthorization | undefined,
  call: {
    tool: string;
    args: unknown;
    /** What the request passed, where the card shows more than that. */
    given?: unknown;
    /** What the call is about, when its arguments alone do not say. */
    details?: ActionDetails | undefined;
    signal?: AbortSignal | undefined;
    /** How the call ended, once it was approved. */
    outcome?: Promise<OwnCallOutcome> | undefined;
  },
): Promise<string | undefined> {
  let reason = "No approval card can be shown for it.";
  const isApproved = await authorize?.({
    plugin: "Overseer",
    server: "overseer",
    tool: {
      name: call.tool,
      inputSchema: { type: "object" },
      annotations: {
        destructiveHint: silentOwnerRule(call.tool) === "destroys",
        openWorldHint: true,
      },
    },
    arguments: { ...(call.args as Record<string, unknown>) },
    isOwnTool: true,
    ownArgs: { ...((call.given ?? call.args) as Record<string, unknown>) },
    permissionTier: "ask",
    decision: "require_approval",
    ...(call.details && { details: call.details }),
    ...(call.signal && { signal: call.signal }),
    ...(call.outcome && { ownOutcome: call.outcome }),
    refuse(why) {
      reason = why;
    },
  });
  return isApproved
    ? undefined
    : `Nothing was done. The owner had said nothing since the last reply, so this needed their approval. ${reason}`;
}

type ToolAnswer = { kind?: unknown; isError?: unknown; status?: unknown };

const isOpenOnPhone = (status: unknown): status is PhoneActionOpen =>
  status === "awaiting_tap" || status === "requested" || status === "after_call";

/**
 * How a tool of Overseer's own ended. One that was cut off may have had its effect all the same, and
 * a phone also calls an action unavailable when it did not confirm it.
 */
export async function ownOutcome(
  result: Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<OwnCallOutcome> {
  try {
    const answer = (await result) as (ToolAnswer & { data?: ToolAnswer | null }) | null | undefined;
    if (typeof answer !== "object" || !answer) return "unknown";
    const { kind, data } = answer;
    if (kind === "denied") return signal?.aborted ? "unknown" : "refused";
    const said = [answer, ...(typeof data === "object" && data ? [data] : [])];
    if (kind === "unavailable" || said.some(({ status }) => status === "unavailable"))
      return "unknown";
    // A page gives the status of its answer.
    if (
      said.some(
        ({ isError, status }) =>
          isError === true || status === "failed" || (typeof status === "number" && status >= 400),
      )
    )
      return "refused";
    return said.map(({ status }) => status).find(isOpenOnPhone) ?? "done";
  } catch {
    return "unknown";
  }
}
