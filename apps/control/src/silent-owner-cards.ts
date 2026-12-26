/**
 * A follow-up that Overseer starts after a reply has no new word from the owner. What she asked them
 * in that reply is still open, so nothing goes out, is destroyed or changes what holds later
 * without a card.
 *
 * Every tool of Overseer's own has a rule here. One without a rule asks like a script does, and
 * binding it reports an error, which fails the tests that bind it.
 */
import { currentModelToolName } from "@overseer/operator-contract";
import type { ActionDetails } from "./action-review.ts";
import { forCard } from "./approval-display.ts";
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
import { PEEK_CONTEXT_TOOL_NAME, SEARCH_POINTERS_TOOL_NAME } from "./context-pointer-peek.ts";
import { createReminderTool } from "./daemon-reminder-creates.ts";
import { fastmailReadToolName } from "./fastmail-read.ts";
import { gmailLabelReadToolName } from "./gmail-label-read.ts";
import { googleCalendarReadToolName } from "./google-calendar-read.ts";
import { googleContactsReadToolName } from "./google-contacts-read.ts";
import { googleDriveReadToolName } from "./google-drive-read.ts";
import {
  learnFromPreviousToolName,
  markCorrectionToolName,
} from "./learning/brain-learning-tools.ts";
import { findProceduresToolName, readProcedureToolName } from "./learning/discovery.ts";
import {
  NODE_REPL_ADD_MODULE_DIR_TOOL_NAME,
  NODE_REPL_JS_TOOL_NAME,
  NODE_REPL_RESET_TOOL_NAME,
} from "./node-repl-worker.ts";
import { obsidianFindNotesToolName, obsidianReadNoteToolName } from "./obsidian-read.ts";
import { OP_LIST_ITEMS_TOOL_NAME, OP_RESOLVE_SECRET_TOOL_NAME } from "./onepassword-secrets.ts";
import { placeOutboundPhoneErrandToolName } from "./outbound-errand.ts";
import { endPhoneCallToolName, sendDtmfToolName } from "./phone-call-tools.ts";
import type {
  OwnCallOutcome,
  PhoneActionOpen,
  PortableMcpCallAuthorization,
} from "./portable-mcp-pool.ts";
import { PUBLIC_WEB_FETCH_TOOL_NAME, PUBLIC_WEB_SEARCH_TOOL_NAME } from "./public-web-verify.ts";
import { changeReminderTool, deleteReminderTool } from "./reminder-changes.ts";
import {
  SESSION_PLAN_READ_TOOL_NAME,
  SESSION_PLAN_UPDATE_TOOL_NAME,
} from "./session-plan-store.ts";
import { showInConversation } from "./show-files.ts";
import {
  listT3ThreadsTool,
  stopWatchingT3ThreadTool,
  watchT3ThreadTool,
} from "./t3-watch-tools.ts";
import { endVoiceCallToolName } from "./voice-call-tools.ts";
import { voicePlaces } from "./voice-places.ts";
import { saveReminderTool } from "./voice-reminders.ts";
import { sceneHostTool } from "./voice-scenes.ts";

/**
 * `free`: it only reads, saves something new, shows something on the owner's own screen, or the
 * owner decided so. `card`: it asks on a card, and `destroys` also says there that something is
 * lost. `own_card`: it asks by itself. `refused`: only the owner's own words can call for it.
 */
export type SilentOwnerRule = "free" | "card" | "destroys" | "own_card" | "refused";

export const SILENT_OWNER_RULES: ReadonlyMap<string, SilentOwnerRule> = new Map<
  string,
  SilentOwnerRule
>([
  // A rule holds for every later request, and a changed one replaces what the owner had said.
  ["add_standing_instruction", "card"],
  ["update_standing_instruction", "destroys"],
  ["delete_standing_instruction", "destroys"],
  [deleteReminderTool.name, "destroys"],
  // A link, an app or a script can carry anything out, and nothing here can tell what it does.
  ["open_link", "card"],
  // Asking a page for its text can also press a button, such as the one of a mail that cancels a
  // booking. What the public web itself offered in this conversation needs no card. For this and for
  // links, service.ts also asks for an address that was put together after the request had read
  // someone's text.
  [PUBLIC_WEB_FETCH_TOOL_NAME, "card"],
  ["run_android_intent", "card"],
  [NODE_REPL_JS_TOOL_NAME, "destroys"],
  [sendDtmfToolName, "card"],

  ["remove_watch_rule", "own_card"],
  ["draft_message", "own_card"],
  [createReminderTool.name, "own_card"],
  ["delegate_coding", "own_card"],
  ["coding_steer", "own_card"],
  ["coding_cancel", "own_card"],
  [placeOutboundPhoneErrandToolName, "own_card"],
  [SUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME, "own_card"],
  [UPDATE_CONNECTOR_EVENT_SUBSCRIPTION_TOOL_NAME, "own_card"],
  [UNSUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME, "own_card"],

  [learnFromPreviousToolName, "refused"],
  [markCorrectionToolName, "refused"],
  [watchT3ThreadTool.name, "refused"],
  [stopWatchingT3ThreadTool.name, "refused"],

  // The owner decided that a reminder changes without a card. It can be changed back.
  [changeReminderTool.name, "free"],
  [saveReminderTool.name, "free"],
  // Their plugin calls ask by themselves, and so do those of a worker that is prompted.
  [SPAWN_AGENT_TOOL_NAME, "free"],
  [SEND_INPUT_TOOL_NAME, "free"],
  [WAIT_AGENT_TOOL_NAME, "free"],
  [CLOSE_AGENT_TOOL_NAME, "free"],
  // On the owner's own screen, or in this conversation alone.
  [showInConversation.name, "free"],
  [sceneHostTool.name, "free"],
  ["walk_to_place", "free"],
  ["open_map", "free"],
  ["send_walking_directions_to_phone", "free"],
  ["cancel_after_call_playback", "free"],
  [SESSION_PLAN_UPDATE_TOOL_NAME, "free"],
  [NODE_REPL_RESET_TOOL_NAME, "free"],
  [NODE_REPL_ADD_MODULE_DIR_TOOL_NAME, "free"],
  [endPhoneCallToolName, "free"],
  [endVoiceCallToolName, "free"],

  // These only read. A secret goes to the same model as in any request.
  [OP_LIST_ITEMS_TOOL_NAME, "free"],
  [OP_RESOLVE_SECRET_TOOL_NAME, "free"],
  [PUBLIC_WEB_SEARCH_TOOL_NAME, "free"],
  ["memory_recall", "free"],
  ["list_standing_instructions", "free"],
  ["list_watch_rules", "free"],
  ["list_reminders", "free"],
  ["list_routines", "free"],
  [currentModelToolName, "free"],
  ["get_session_voice", "free"],
  ["get_daemon_health", "free"],
  ["get_call_weather", "free"],
  ["find_android_intents", "free"],
  ["find_nearby_place", "free"],
  [voicePlaces.name, "free"],
  ["coding_status", "free"],
  [listT3ThreadsTool.name, "free"],
  [LIST_PLUGINS_TOOL_NAME, "free"],
  [LIST_AGENTS_TOOL_NAME, "free"],
  [READ_AGENT_TOOL_NAME, "free"],
  [LIST_CONNECTOR_EVENTS_TOOL_NAME, "free"],
  [LIST_CONNECTOR_EVENT_SUBSCRIPTIONS_TOOL_NAME, "free"],
  [PEEK_CONTEXT_TOOL_NAME, "free"],
  [SEARCH_POINTERS_TOOL_NAME, "free"],
  [SESSION_PLAN_READ_TOOL_NAME, "free"],
  [findProceduresToolName, "free"],
  [readProcedureToolName, "free"],
  [obsidianFindNotesToolName, "free"],
  [obsidianReadNoteToolName, "free"],
  [fastmailReadToolName, "free"],
  [gmailLabelReadToolName, "free"],
  [googleCalendarReadToolName, "free"],
  [googleContactsReadToolName, "free"],
  [googleDriveReadToolName, "free"],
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

/**
 * Says what a call is about in place of the arguments that `covers` names, or nothing if one of the
 * lines is unknown.
 */
export function aboutCall(
  covers: string[],
  lines: Record<string, unknown>,
): ActionDetails | undefined {
  if (Object.values(lines).some((value) => typeof value !== "string")) return;
  const card = forCard(lines, true);
  if (!card) return;
  const details = Object.entries(card.shown).map(([label, value]) => ({
    label,
    value: `${value}`,
  }));
  return { details: [...details, ...card.hidden], covers };
}

/** Shows the owner a card for a tool of Overseer's own. Returns why it must not run, if so. */
export async function refusedOnCard(
  authorize: PortableMcpCallAuthorization | undefined,
  call: {
    tool: string;
    args: unknown;
    /** The owner has spoken, and it asks because the request has read text that is not theirs. */
    isAfterReading?: boolean | undefined;
    /** What the call is about, when its arguments alone do not say. */
    details?: ActionDetails | undefined;
    signal?: AbortSignal | undefined;
    /** How the call ended, once it was approved. */
    outcome?: Promise<OwnCallOutcome> | undefined;
    /** The owner saw the card and said no. */
    onDeclined?: (() => void) | undefined;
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
    permissionTier: "ask",
    decision: "require_approval",
    ...(call.isAfterReading && { tainted: true }),
    ...(call.details && { details: call.details }),
    ...(call.signal && { signal: call.signal }),
    ...(call.outcome && { ownOutcome: call.outcome }),
    refuse(why, isDeclined) {
      reason = why;
      if (isDeclined) call.onDeclined?.();
    },
  });
  const why = call.isAfterReading
    ? "This request has read text that is not the owner's, so an address that no search, opened page or word of the owner gave needed their approval."
    : "The owner had said nothing since the last reply, so this needed their approval.";
  return isApproved ? undefined : `Nothing was done. ${why} ${reason}`;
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
