/**
 * A follow-up that Overseer starts after a reply has no new word from the owner. What she asked them
 * in that reply is still open, so nothing goes out or is destroyed there without a card.
 *
 * Plugin calls, coding jobs and phone errands ask through the cards they already have. This is for
 * the tools that act at once and have none. What only reads, saves something new or shows something
 * on the owner's own screen stays free.
 */
import type { ActionDetails } from "./action-review.ts";
import { NODE_REPL_JS_TOOL_NAME } from "./node-repl-worker.ts";
import { sendDtmfToolName } from "./phone-call-tools.ts";
import type { PortableMcpCallAuthorization } from "./portable-mcp-pool.ts";
import { deleteReminderTool } from "./reminder-changes.ts";

/** By name, whether it destroys something. */
const ACTS_AT_ONCE = new Map<string, boolean>([
  [deleteReminderTool.name, true],
  ["delete_standing_instruction", true],
  // A link, an app or a script can carry anything out, and nothing here can tell what it does.
  ["open_link", false],
  ["run_android_intent", false],
  [NODE_REPL_JS_TOOL_NAME, true],
  [sendDtmfToolName, false],
]);

export const actsAtOnce = (tool: string) => ACTS_AT_ONCE.has(tool);

/** Names what a call is about in place of the argument that only has its ID. */
export const cardLine = (
  label: string,
  value: string | undefined,
  argument: string,
): ActionDetails | undefined =>
  value === undefined ? undefined : { details: [{ label, value }], covers: [argument] };

/** Shows the owner a card for a tool of Overseer's own. Returns why it must not run, if so. */
export async function refusedOnCard(
  authorize: PortableMcpCallAuthorization | undefined,
  call: {
    tool: string;
    args: unknown;
    /** What the call is about, when its arguments alone do not say. */
    details?: ActionDetails | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<string | undefined> {
  let reason = "No approval card can be shown for it.";
  const isApproved = await authorize?.({
    plugin: "Overseer",
    server: "overseer",
    tool: {
      name: call.tool,
      inputSchema: { type: "object" },
      annotations: { destructiveHint: ACTS_AT_ONCE.get(call.tool) === true, openWorldHint: true },
    },
    arguments: { ...(call.args as Record<string, unknown>) },
    permissionTier: "ask",
    decision: "require_approval",
    ...(call.details && { details: call.details }),
    ...(call.signal && { signal: call.signal }),
    refuse(why) {
      reason = why;
    },
  });
  return isApproved
    ? undefined
    : `Nothing was done. The owner has said nothing since the last reply, so this needs their approval. ${reason}`;
}
