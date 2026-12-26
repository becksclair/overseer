import { z } from "zod";
import { approvalText, approvalLine, quotedText } from "./approval-text.ts";

export function isDaemonApprovalId(id: string): boolean {
  return id.startsWith("daemon:");
}

const uuid = z.uuid();

const watchRemoval = {
  approvalId: z.string().startsWith("daemon:watch:"),
  tool: z.literal("remove_watch_rule"),
  args: z.strictObject({ ruleId: uuid }),
};

const watchApproval = z.discriminatedUnion("state", [
  z.strictObject({
    ...watchRemoval,
    state: z.literal("pending"),
    taskId: z.string().min(1),
    ruleName: z.string().min(1),
    reason: z.string().min(1),
    expiresAt: z.number().int().positive(),
  }),
  z.strictObject({
    ...watchRemoval,
    state: z.literal("resolved"),
    outcome: z.enum(["removed", "absent", "denied", "failed", "indeterminate"]),
  }),
]);

const CODING_APPROVAL_PREFIX = "daemon:coding:";

const codingApprovalId = z
  .string()
  .startsWith(CODING_APPROVAL_PREFIX)
  .refine((id) => uuid.safeParse(id.slice(CODING_APPROVAL_PREFIX.length)).success, {
    message: "Coding approval ID must end with a UUID",
  });

export const codingInstructionSchema = approvalText.max(8_000);

const codingTarget = z.strictObject({
  projectId: approvalLine,
  instanceId: approvalLine,
  model: approvalLine,
  reasoningEffort: approvalLine.optional(),
});

const codingApprovalBase = {
  state: z.literal("pending"),
  taskId: z.string().min(1),
  approvalId: codingApprovalId,
  expiresAt: z.number().int().positive(),
  reason: z.string().min(1),
  target: codingTarget,
};

const codingApproval = z.discriminatedUnion("tool", [
  z.strictObject({
    ...codingApprovalBase,
    tool: z.literal("delegate_coding"),
    args: z.strictObject({ task: codingInstructionSchema }),
  }),
  z.strictObject({
    ...codingApprovalBase,
    tool: z.literal("coding_steer"),
    args: z.strictObject({ jobId: uuid, message: codingInstructionSchema }),
  }),
  z.strictObject({
    ...codingApprovalBase,
    tool: z.literal("coding_cancel"),
    args: z.strictObject({ jobId: uuid }),
  }),
]);

const PLUGIN_APPROVAL_PREFIX = "daemon:plugin:";

const pluginApprovalId = z
  .string()
  .startsWith(PLUGIN_APPROVAL_PREFIX)
  .refine((id) => uuid.safeParse(id.slice(PLUGIN_APPROVAL_PREFIX.length)).success, {
    message: "Plugin approval ID must end with a UUID",
  });

const messageAddress = z.strictObject({ name: quotedText.optional(), email: quotedText });

const messageAttachments = z.array(
  z.strictObject({
    name: quotedText,
    size: z.number().nonnegative().optional(),
    /** The daemon holds this file for the card, which asks for it with `approval.file.request`. */
    preview: z.enum(["image", "audio", "video"]).optional(),
  }),
);

const outgoingEmailSchema = z.strictObject({
  from: z.array(messageAddress),
  replyTo: z.array(messageAddress),
  to: z.array(messageAddress),
  cc: z.array(messageAddress),
  bcc: z.array(messageAddress),
  subject: quotedText,
  text: quotedText,
  /** The plain-text version, when it says something other than `text`. */
  plainText: quotedText.optional(),
  attachments: messageAttachments,
  /** Characters a reader cannot see were left out of what is shown. */
  hiddenCharacters: z.boolean(),
  /** An earlier attempt to send it may have gone through. */
  mayAlreadyBeSent: z.boolean(),
});

const quotedChatMessage = z.strictObject({ sender: quotedText, text: quotedText });

const outgoingChatSchema = z.strictObject({
  kind: z.literal("chat"),
  /** The chat app it goes out through. */
  service: quotedText,
  recipient: z.strictObject({
    kind: z.enum(["person", "group", "self"]),
    name: quotedText.optional(),
    number: quotedText.optional(),
  }),
  /** The message this one answers or, when `text` is a reaction, reacts to. */
  replyTo: quotedChatMessage.optional(),
  reactionTo: quotedChatMessage.optional(),
  text: quotedText,
  attachments: messageAttachments,
  /** The chat deletes its messages after this long. */
  disappearsAfterSeconds: z.number().int().positive().optional(),
  /** An earlier attempt to send it may have gone through. */
  mayAlreadyBeSent: z.literal(true).optional(),
  hiddenCharacters: z.boolean(),
});

/** The exact message an approved send delivers. Nothing in it may be shortened: a longer one is refused. */
export const outgoingMessageSchema = z.union([outgoingEmailSchema, outgoingChatSchema]);

/** Overseer's own tools ask under this name. A plugin cannot have it, because those are lower case. */
const OWN_TOOLS = "Overseer";
/** Asks before the last click of a purchase on the owner's computer. */
export const PURCHASE_CARD_TOOL = "ask_to_buy";

const OWN_CARD_TITLES = new Map([
  [PURCHASE_CARD_TOOL, "Buy this?"],
  ["place_outbound_phone_errand", "Make this phone call?"],
  ["js", "Run this script?"],
  ["delete_reminder", "Delete this reminder?"],
  ["update_standing_instruction", "Change this standing instruction?"],
  ["delete_standing_instruction", "Delete this standing instruction?"],
]);

/** What the card of one of Overseer's own tools asks, or nothing if a plugin asks. */
export const ownCardTitle = ({ plugin, mcpTool }: { plugin: string; mcpTool: string }) =>
  plugin === OWN_TOOLS ? (OWN_CARD_TITLES.get(mcpTool) ?? "Allow this?") : undefined;

/** The longest summary that every app shows. A longer one needs `longApprovalCards`. */
export const SHORT_APPROVAL_SUMMARY = 2_000;

export const pluginMcpApprovalSchema = z.strictObject({
  state: z.literal("pending"),
  taskId: z.string().min(1),
  approvalId: pluginApprovalId,
  expiresAt: z.number().int().positive(),
  reason: z.string().min(1),
  tool: z.literal("plugin_mcp_call"),
  args: z.strictObject({
    plugin: approvalLine,
    server: approvalLine,
    mcpTool: approvalLine,
    /** All of what is approved, unless it is a message. A line that starts with a space goes on. */
    summary: approvalText,
    destructive: z.boolean(),
    /**
     * Only sent to a client that says it can show it: an email needs `messageApprovalCards` and a
     * chat message `chatApprovalCards`. Attachments name a `preview` only with `approvalFilePreviews`,
     * and "video" only from its version 2. A chat message says `mayAlreadyBeSent` only with
     * `chatRepeatWarnings`.
     */
    message: outgoingMessageSchema.optional(),
  }),
});

const actionApproval = z.union([watchApproval, codingApproval, pluginMcpApprovalSchema]);

export const actionApprovalControlMessageSchema = z.strictObject({
  type: z.literal("action.approval"),
  sessionId: z.string().min(1),
  connectionEpoch: z.number().int().positive(),
  approval: actionApproval.nullable(),
});

const approvalFileRequestId = z.string().trim().min(1).max(128);

/** Asks for a file on the approval card that is on screen now, from `offset` on. */
export const approvalFileRequestSchema = z.strictObject({
  type: z.literal("approval.file.request"),
  requestId: approvalFileRequestId,
  sessionId: z.string().min(1).max(512),
  approvalId: pluginApprovalId,
  /** Its place in the message's attachments. */
  index: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
});

// Android closes its control socket on frames over 256 KiB, so a file arrives in parts.
export const approvalFileResponseSchema = z.union([
  z.strictObject({
    type: z.literal("approval.file.response"),
    requestId: approvalFileRequestId,
    data: z.base64(),
    nextOffset: z.number().int().positive().optional(),
  }),
  z.strictObject({
    type: z.literal("approval.file.response"),
    requestId: approvalFileRequestId,
    reason: z.string().min(1),
  }),
]);

export type CodingApproval = z.infer<typeof codingApproval>;
export type PluginMcpApproval = z.infer<typeof pluginMcpApprovalSchema>;
export type OutgoingEmail = z.infer<typeof outgoingEmailSchema>;
export type OutgoingChat = z.infer<typeof outgoingChatSchema>;
export type OutgoingMessage = z.infer<typeof outgoingMessageSchema>;
export type ApprovalFileRequest = z.infer<typeof approvalFileRequestSchema>;
export type ApprovalFileResponse = z.infer<typeof approvalFileResponseSchema>;
export type ActionApproval = z.infer<typeof actionApproval>;
export type ActionApprovalControlMessage = z.infer<typeof actionApprovalControlMessageSchema>;
