import { z } from "zod";
import { phoneLineTranscriptEntrySchema } from "./phone-line.ts";

const loneSurrogate = /\p{Surrogate}/u;
const hasControlChars = (value: string) => /[\r\n\0\p{Cc}]/u.test(value);

const boundedSafeString = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !loneSurrogate.test(value) && !value.includes("\0"));

const lockScreenSafeString = (max: number) =>
  boundedSafeString(max).refine(
    (value) => !hasControlChars(value),
    "Lock-screen text must not contain control characters",
  );

/** Simple review-then-delete retention defaults for Phone Inbox items and decision cards. */
export const PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS = 72 * 60 * 60 * 1000;
export const PHONE_INBOX_POST_REVIEW_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * A question stays for as long as somebody waits for the answer, so this never ends one. The apps
 * need some time ahead, which the daemon renews. A browser's timer holds no more than 24 days.
 */
export const PHONE_QUESTION_RENEWED_FOR_MS = 21 * 24 * 60 * 60 * 1000;

export const PHONE_INBOX_RETENTION_POLICY = {
  unreviewedTtlMs: PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  postReviewTtlMs: PHONE_INBOX_POST_REVIEW_TTL_MS,
  questionRenewedForMs: PHONE_QUESTION_RENEWED_FOR_MS,
  // Inbox items never contain recordings. The owner archive survives inbox expiry.
  recordCalls: false,
} as const;

export const PHONE_INBOX_ITEM_KINDS = [
  "call_summary",
  "errand_update",
  "owner_decision",
  "callback_update",
  "device_health",
  "auth_alert",
  "whatsapp",
  "job_result",
  "assistant_message",
] as const;

/** How a job that the owner delegated by voice stands. */
export const PHONE_INBOX_JOB_STATUSES = ["finished", "failed", "needs_decision"] as const;
export type PhoneInboxJobStatus = (typeof PHONE_INBOX_JOB_STATUSES)[number];
/** A longer result is cut where the item says so. The conversation keeps all of it. */
export const PHONE_INBOX_SUMMARY_MAX = 40_000;
const LINK_MAX = 300;
const ITEM_LINK = "overseer://phone-inbox/";

export const phoneInboxItemKindSchema = z.enum(PHONE_INBOX_ITEM_KINDS);
export type PhoneInboxItemKind = z.infer<typeof phoneInboxItemKindSchema>;

export const PHONE_INBOX_PRIORITIES = ["critical", "high", "normal", "quiet"] as const;
export const phoneInboxPrioritySchema = z.enum(PHONE_INBOX_PRIORITIES);
export type PhoneInboxPriority = z.infer<typeof phoneInboxPrioritySchema>;

export const PHONE_INBOX_ITEM_STATES = ["unread", "read", "acted", "dismissed", "expired"] as const;
export const phoneInboxItemStateSchema = z.enum(PHONE_INBOX_ITEM_STATES);
export type PhoneInboxItemState = z.infer<typeof phoneInboxItemStateSchema>;

export const PHONE_INBOX_ACTION_KINDS = [
  "yes",
  "no",
  "other",
  "correct",
  "callback",
  "cancel",
  "open",
] as const;
export const phoneInboxActionKindSchema = z.enum(PHONE_INBOX_ACTION_KINDS);
export type PhoneInboxActionKind = z.infer<typeof phoneInboxActionKindSchema>;

export const phoneInboxActionSchema = z
  .object({
    id: boundedSafeString(80),
    label: boundedSafeString(80),
    kind: phoneInboxActionKindSchema,
  })
  .strict();
export type PhoneInboxAction = z.infer<typeof phoneInboxActionSchema>;

/** Audio attached to a WhatsApp message. Only voice notes can be transcribed. */
export const whatsappAudioSchema = z
  .object({
    attachmentId: boundedSafeString(256),
    seconds: z.number().nonnegative().optional(),
    transcript: z
      .discriminatedUnion("status", [
        z.strictObject({ status: z.literal("pending") }),
        z.strictObject({ status: z.literal("complete"), text: boundedSafeString(10_000) }),
        z.strictObject({ status: z.literal("unavailable"), reason: boundedSafeString(300) }),
      ])
      .optional(),
  })
  .strict();
export type WhatsAppAudio = z.infer<typeof whatsappAudioSchema>;

/**
 * What a notification says: who wrote, and what. The daemon adds it to an entry that alerts the owner,
 * for an app that asked for it, as older apps reject the field. It is not saved.
 */
export const inboxAlertSchema = z.strictObject({ title: z.string(), text: z.string() });
export type InboxAlert = z.infer<typeof inboxAlertSchema>;

export const phoneInboxItemSchema = z
  .object({
    itemId: boundedSafeString(128),
    kind: phoneInboxItemKindSchema,
    priority: phoneInboxPrioritySchema,
    state: phoneInboxItemStateSchema,
    errandId: boundedSafeString(128).optional(),
    callSessionId: boundedSafeString(160).optional(),
    sessionId: boundedSafeString(160).optional(),
    title: boundedSafeString(160),
    summary: boundedSafeString(PHONE_INBOX_SUMMARY_MAX),
    whatsappMessage: z
      .object({
        chatId: boundedSafeString(256),
        messageId: boundedSafeString(256),
        /** The WhatsApp account that it came to, unless that is the owner's own. */
        account: boundedSafeString(64).optional(),
      })
      .strict()
      .optional(),
    whatsappAudio: whatsappAudioSchema.optional(),
    /** The event is the one in the conversation that the item tells about, if there is one. */
    job: z
      .strictObject({
        status: z.enum(PHONE_INBOX_JOB_STATUSES),
        eventSequence: z.number().int().positive().optional(),
      })
      .optional(),
    lockScreenSummary: lockScreenSafeString(160),
    agreements: z.array(boundedSafeString(300)).max(16).optional(),
    openItems: z.array(boundedSafeString(300)).max(16).optional(),
    scrubbedTranscript: z.array(phoneLineTranscriptEntrySchema).optional(),
    linkedCalendarEventId: boundedSafeString(200).optional(),
    linkedNowFollowupId: boundedSafeString(128).optional(),
    decisionCardId: boundedSafeString(128).optional(),
    actions: z.array(phoneInboxActionSchema).max(8),
    deepLink: boundedSafeString(LINK_MAX),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }),
    reviewedAt: z.iso.datetime({ offset: true }).optional(),
    dedupeKey: boundedSafeString(200),
    alert: inboxAlertSchema.optional(),
  })
  .strict();

/** Something about a device that only the owner can fix. A null alert says that it is over. */
export const deviceHealthReportSchema = z.strictObject({
  key: boundedSafeString(120),
  alert: z
    .strictObject({
      title: boundedSafeString(160),
      summary: boundedSafeString(PHONE_INBOX_SUMMARY_MAX),
      expiresAt: z.iso.datetime({ offset: true }),
    })
    .nullable(),
});
export type DeviceHealthReport = z.infer<typeof deviceHealthReportSchema>;

export const PhoneInboxItemSchema = phoneInboxItemSchema;
export type PhoneInboxItem = z.infer<typeof phoneInboxItemSchema>;

const MESSAGE = "#message-";
const ALSO = "?also=";
/**
 * Older apps reject the entire snapshot on an unknown kind or field. On disk and on that
 * wire, use the existing result envelope. Objectives keep their status. The link encodes both the
 * message kind and its precise destination. Older apps can still show the title and text.
 */
export const assistantMessageLink = (itemId: string, sequence: number) =>
  `${ITEM_LINK}${itemId}${MESSAGE}${sequence}`;

export function assistantMessageSequence(item: PhoneInboxItem): number | undefined {
  if ((item.kind !== "job_result" && item.kind !== "assistant_message") || !item.sessionId) return;
  const [link, place] = item.deepLink.split(MESSAGE) as [string, string?];
  const sequence = Number(place);
  const itemLink = `${ITEM_LINK}${item.itemId}`;
  if (
    Number.isSafeInteger(sequence) &&
    sequence > 0 &&
    (!item.job || item.job.eventSequence === sequence) &&
    (link === itemLink || link.startsWith(itemLink + ALSO))
  )
    return sequence;
}

/** Tells the items of one inbox apart, and leaves room to name many in one link. */
const shortId = (itemId: string) => itemId.slice(0, 8);
/**
 * The link of a row. It names all that the row holds, also if that is one item: a device can still
 * have the notification of any, and what the owner reviews or deletes is what the row held as they
 * saw it. A row with a message on top opens that in the chat. Undefined if there is no room for so
 * many.
 */
export function inboxRowLink(
  [itemId, ...others]: readonly string[],
  message?: number,
): string | undefined {
  const row = `${ITEM_LINK}${itemId}${ALSO}${others.map(shortId).join(",")}`;
  const link = message ? `${row}${MESSAGE}${message}` : row;
  return link.length > LINK_MAX ? undefined : link;
}
/** What a review or a removal is about: an item, or a row with all that it held on that device. */
export const inboxRefSchema = boundedSafeString(LINK_MAX);
export const inboxRef = ({ itemId, deepLink }: PhoneInboxItem): string =>
  deepLink.startsWith(`${ITEM_LINK}${itemId}${ALSO}`) ? deepLink.slice(ITEM_LINK.length) : itemId;
/** The item that it is named after, and whether it says what else it stands for, or that it is alone. */
export function readInboxRef(ref: string) {
  const [itemId, others] = ref.split(MESSAGE)[0]!.split(ALSO) as [string, string?];
  const also = new Set(others?.split(","));
  return {
    itemId,
    holds: (id: string) => id === itemId || also.has(shortId(id)),
    isList: others !== undefined,
  };
}
/** The row in which this item is to be read. */
export const inboxRowOf = (
  items: readonly PhoneInboxItem[],
  itemId: string,
): PhoneInboxItem | undefined =>
  items.find((item) => item.itemId === itemId) ??
  items.find((item) => readInboxRef(inboxRef(item)).holds(itemId));

const LEADS = "?leads=";
/** The link of a question that still waits, which leads the row with all that came of its request. */
export const inboxQuestionLink = (itemId: string, rowId: string) =>
  `${ITEM_LINK}${itemId}${LEADS}${rowId}`;

/** What the inbox shows as one: a row, or a question with the row of its request `below` it. */
export type InboxEntry = { item: PhoneInboxItem; below?: PhoneInboxItem };
/** Both stay items of their own and alert by themselves. An app that does not know the link shows both. */
export function inboxEntries(items: readonly PhoneInboxItem[]): InboxEntry[] {
  const known = new Map(items.map((item) => [item.itemId, item]));
  const rowOf = ({ deepLink }: PhoneInboxItem) => known.get(deepLink.split(LEADS)[1] ?? "");
  const questions = new Map(items.map((item) => [rowOf(item), item]));
  const entries = new Map<PhoneInboxItem, InboxEntry>();
  for (const one of items) {
    const item = questions.get(one) ?? one;
    const below = rowOf(item);
    entries.set(item, below ? { item, below } : { item });
  }
  return [...entries.values()];
}
export const isUnreadEntry = ({ item, below }: InboxEntry) =>
  item.state === "unread" || below?.state === "unread";

/** Decode the complete snapshot before rendering or passing it to a native app. */
export function inboxForDisplay(snapshot: PhoneInboxSnapshot): PhoneInboxSnapshot {
  for (const item of snapshot.items) {
    if (assistantMessageSequence(item)) item.kind = "assistant_message";
  }
  return snapshot;
}

/** The inbox has one item for a card that waits for the owner. Its key says which card. */
export const cardItemKey = ({ taskId, cardId }: { taskId: string; cardId: string }) =>
  `job:${taskId}:card:${cardId}`;
const CARD_ITEM = /^job:.*:card:(.*)$/s;
export const alertedCard = ({
  kind,
  dedupeKey,
}: Pick<PhoneInboxItem, "kind" | "dedupeKey">): string | undefined =>
  kind === "job_result" ? CARD_ITEM.exec(dedupeKey)?.[1] : undefined;

/** The key of what a coding job asks, which is also the ID of its card. `id` is that of the request. */
export const codingQuestionKey = (jobId: string, id: string) => `coding:${jobId}:question-${id}`;
/** Whether an item is what a coding job asked. Its words are an agent's, and are shown as text. */
export const isCodingQuestion = ({ dedupeKey }: Pick<PhoneInboxItem, "dedupeKey">): boolean =>
  /^coding:[^:]+:question-/.test(dedupeKey);
/** The card that an item asks to be answered, in the conversation or in the inbox alone. */
export const askedCard = (item: Pick<PhoneInboxItem, "kind" | "dedupeKey">): string | undefined =>
  item.kind === "job_result" && isCodingQuestion(item) ? item.dedupeKey : alertedCard(item);

export const PHONE_DECISION_CARD_STATES = ["pending", "answered", "expired", "superseded"] as const;
export const phoneDecisionCardStateSchema = z.enum(PHONE_DECISION_CARD_STATES);
export type PhoneDecisionCardState = z.infer<typeof phoneDecisionCardStateSchema>;

export const PHONE_DECISION_CARD_URGENCIES = ["low", "normal", "high"] as const;
export const phoneDecisionCardUrgencySchema = z.enum(PHONE_DECISION_CARD_URGENCIES);
export type PhoneDecisionCardUrgency = z.infer<typeof phoneDecisionCardUrgencySchema>;

export const phoneDecisionOptionSchema = z
  .object({
    id: boundedSafeString(80),
    label: boundedSafeString(100),
    kind: z.enum(["yes", "no", "other"]),
    value: boundedSafeString(240).optional(),
  })
  .strict();
export type PhoneDecisionOption = z.infer<typeof phoneDecisionOptionSchema>;

export const phoneDecisionCardSchema = z
  .object({
    cardId: boundedSafeString(128),
    errandId: boundedSafeString(128).optional(),
    sessionId: boundedSafeString(160),
    revision: z.number().int().positive(),
    title: boundedSafeString(160),
    question: boundedSafeString(1_003),
    lockScreenPrompt: lockScreenSafeString(160),
    urgency: phoneDecisionCardUrgencySchema,
    state: phoneDecisionCardStateSchema,
    options: z.array(phoneDecisionOptionSchema).min(1).max(8),
    allowFreeText: z.boolean(),
    createdAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }),
    answeredAt: z.iso.datetime({ offset: true }).optional(),
    selectedOptionId: boundedSafeString(80).optional(),
    freeTextReply: boundedSafeString(600).optional(),
    singleUseNonce: boundedSafeString(128),
    alert: inboxAlertSchema.optional(),
  })
  .strict();

export const PhoneDecisionCardSchema = phoneDecisionCardSchema;
export type PhoneDecisionCard = z.infer<typeof phoneDecisionCardSchema>;

export const phoneDecisionReplyRequestSchema = z
  .object({
    cardId: boundedSafeString(128),
    revision: z.number().int().positive(),
    clientRequestId: boundedSafeString(128),
    singleUseNonce: boundedSafeString(128).optional(),
    selectedOptionId: boundedSafeString(80).optional(),
    statusOnly: z.literal(true).optional(),
    freeTextReply: boundedSafeString(600).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.selectedOptionId && !value.freeTextReply) {
      ctx.addIssue({
        code: "custom",
        message: "At least one of selectedOptionId or freeTextReply is required",
        path: ["selectedOptionId"],
      });
    }
  });

export const PhoneDecisionReplyRequestSchema = phoneDecisionReplyRequestSchema;
export type PhoneDecisionReplyRequest = z.infer<typeof phoneDecisionReplyRequestSchema>;

export const PHONE_DECISION_REPLY_STATUSES = [
  "accepted",
  "already_answered",
  "stale",
  "expired",
  "not_found",
  "invalid",
] as const;

export const phoneDecisionReplyStatusSchema = z.enum(PHONE_DECISION_REPLY_STATUSES);
export type PhoneDecisionReplyStatus = z.infer<typeof phoneDecisionReplyStatusSchema>;

export const phoneDecisionReplyResponseSchema = z
  .object({
    ok: z.boolean(),
    status: phoneDecisionReplyStatusSchema,
    card: phoneDecisionCardSchema.optional(),
    errandId: boundedSafeString(128).optional(),
    resumed: z.boolean().optional(),
    note: boundedSafeString(500).optional(),
  })
  .strict();

export const PhoneDecisionReplyResponseSchema = phoneDecisionReplyResponseSchema;
export type PhoneDecisionReplyResponse = z.infer<typeof phoneDecisionReplyResponseSchema>;

/** The chat event that shows an owner message. The same turn is never added twice. */
export const ownerMessageEventId = (turnId: string) =>
  `owner-msg:turn:${turnId.trim().slice(0, 200)}`;
/** Says that a card for the owner went up in a turn that an event of a connected app began. */
export const eventCardId = (commandId: string) => `event-card:${commandId}`;
/** The owner message that asks what to do on a call. Its first line is its heading. */
export const callQuestionTurnId = (escalationId: string) => `escalation:${escalationId}`;
/** The owner message with the outcome of a call with someone else. */
export const callOutcomeTurnId = (
  kind: "summary" | "callback",
  errandId: string,
  /** Or `resolved` for the one that settles the errand, whichever call that was. */
  callSessionId: string,
) => `errand-${kind}:${errandId}:${callSessionId}`;

export const phoneInboxSnapshotSchema = z
  .object({
    items: z.array(phoneInboxItemSchema).max(200),
    pendingDecisions: z.array(phoneDecisionCardSchema).max(50),
    unreadCount: z.number().int().nonnegative(),
    updatedAt: z.iso.datetime({ offset: true }),
    recordCalls: z.literal(false),
  })
  .strict();

export const PhoneInboxSnapshotSchema = phoneInboxSnapshotSchema;

const session = boundedSafeString(160);
const offset = z.number().int().nonnegative();
export const recordingRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list"), offset }),
  z.strictObject({ kind: z.literal("read"), session, offset }),
  z.strictObject({ kind: z.literal("delete"), session }),
]);
export type RecordingRequest = z.infer<typeof recordingRequestSchema>;
export const recordingResultSchema = z.union([
  z.strictObject({ status: z.enum(["absent", "pending", "failed"]) }),
  z.strictObject({
    status: z.literal("ready"),
    data: z.base64(),
    more: z.boolean(),
    incomplete: z.literal(true).optional(),
  }),
  z.strictObject({
    status: z.literal("list"),
    calls: z.array(z.strictObject({ session, started: z.number() })),
  }),
]);
export type RecordingResult = z.infer<typeof recordingResultSchema>;
export type RecordingApi = {
  request(command: RecordingRequest): Promise<RecordingResult>;
  save?(blob: Blob): Promise<void>;
};

const inboxRequest = { type: z.literal("phone_inbox.request"), requestId: boundedSafeString(128) };
export const phoneInboxWsRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...inboxRequest,
    action: z.literal("recording"),
    request: recordingRequestSchema,
  }),
  z.strictObject({ ...inboxRequest, action: z.literal("get") }),
  z.strictObject({
    ...inboxRequest,
    action: z.literal("unlock"),
    nonce: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.strictObject({
    ...inboxRequest,
    action: z.literal("reply"),
    reply: phoneDecisionReplyRequestSchema.refine((value) => Boolean(value.singleUseNonce)),
  }),
  z.strictObject({
    ...inboxRequest,
    action: z.enum(["review", "remove"]),
    itemId: inboxRefSchema,
  }),
  z.strictObject({
    ...inboxRequest,
    action: z.literal("audio"),
    itemId: phoneInboxItemSchema.shape.itemId,
    offset: z.number().int().nonnegative(),
  }),
]);
export type PhoneInboxWsRequest = z.infer<typeof phoneInboxWsRequestSchema>;

const inboxResponse = {
  type: z.literal("phone_inbox.response"),
  requestId: inboxRequest.requestId,
};
export const phoneInboxWsResponseSchema = z.union([
  z.strictObject({
    ...inboxResponse,
    ok: z.literal(true),
    action: z.literal("recording"),
    result: recordingResultSchema,
  }),
  z.strictObject({ ...inboxResponse, ok: z.literal(false), reason: boundedSafeString(160) }),
  z.strictObject({
    ...inboxResponse,
    ok: z.literal(true),
    action: z.literal("get"),
    snapshot: phoneInboxSnapshotSchema,
    /** Further items follow under the same request ID. */
    more: z.literal(true).optional(),
    unlock: z
      .strictObject({
        nonce: z.string().regex(/^[a-f0-9]{64}$/),
        expiresAt: z.iso.datetime({ offset: true }),
      })
      .optional(),
  }),
  z.strictObject({
    ...inboxResponse,
    ok: z.literal(true),
    action: z.literal("reply"),
    result: phoneDecisionReplyResponseSchema,
  }),
  // Android closes its control socket on frames over 256 KiB, so large replies arrive in parts.
  z.strictObject({
    ...inboxResponse,
    ok: z.literal(true),
    action: z.literal("audio"),
    audio: z.union([
      z.strictObject({ data: z.base64(), nextOffset: z.number().int().positive().optional() }),
      z.strictObject({ reason: boundedSafeString(300) }),
    ]),
  }),
  z.strictObject({
    ...inboxResponse,
    ok: z.literal(true),
    action: z.enum(["review", "remove", "unlock"]),
  }),
]);
export type PhoneInboxWsResponse = z.infer<typeof phoneInboxWsResponseSchema>;
export type PhoneInboxSnapshot = z.infer<typeof phoneInboxSnapshotSchema>;
