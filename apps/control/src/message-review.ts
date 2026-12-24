import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { outgoingMessageSchema, type OutgoingMessage } from "@overseer/protocol";
import { z } from "zod";
import { HIDDEN_CONTROL_CHARS, LINE_BREAK_CHARS } from "./approval-display.ts";

/**
 * How a plugin lets the owner see a message before it is sent. The send tool's `_meta` names the
 * read-only tool that returns the exact message, the arguments to pass on, and the argument whose
 * digest binds the two. A tool that also does other things says `when` a call of it sends, and which
 * hints its `otherwise` calls have. A send that has nothing to show names the tool to use instead.
 */
const META_KEY = "heliasar/message-review";

const reviewedSend = z.object({
  tool: z.string().min(1),
  arguments: z.array(z.string().min(1)),
  digest: z.string().min(1),
  /** The argument values that make a call a send, for required enums. Without this every call is one. */
  when: z.record(z.string(), z.string()).optional(),
  otherwise: z
    .object({
      readOnlyHint: z.boolean().optional(),
      destructiveHint: z.boolean().optional(),
      openWorldHint: z.boolean().optional(),
    })
    .optional(),
});
const unreviewedSend = z.object({ instead: z.string().min(1) });
const sendReview = z.union([reviewedSend, unreviewedSend]);

const address = z.object({ name: z.string().optional(), email: z.string() });
const attachments = z.array(
  z.object({ name: z.string(), size: z.number().nonnegative().optional() }),
);
const emailReview = z.object({
  version: z.literal(1),
  digest: z.string().min(1),
  from: z.array(address),
  replyTo: z.array(address),
  to: z.array(address),
  cc: z.array(address),
  bcc: z.array(address),
  subject: z.string(),
  text: z.string(),
  plainText: z.string().optional(),
  attachments,
  complete: z.boolean(),
  submissionStatus: z.enum(["sent", "pending", "uncertain"]).optional(),
});

const quotedMessage = z.object({ sender: z.string(), text: z.string() });
const chatReview = z.object({
  version: z.literal(1),
  kind: z.literal("chat"),
  digest: z.string().min(1),
  service: z.string().min(1),
  recipient: z
    .object({
      kind: z.enum(["person", "group", "self"]),
      name: z.string().min(1).optional(),
      number: z.string().min(1).optional(),
    })
    .refine(({ name, number }) => name || number),
  replyTo: quotedMessage.optional(),
  reactionTo: quotedMessage.optional(),
  text: z.string(),
  attachments,
  disappearsAfterSeconds: z.number().int().nonnegative().optional(),
  complete: z.boolean(),
});
const reviewResult = z.union([chatReview, emailReview]);

/** More than this cannot be read on a card, so the send is refused instead of the text being cut. */
const MAX_SHOWN_CHARS = 200_000;

export type SendReview = z.infer<typeof sendReview>;

/** Why a message cannot be put in front of the owner, as a fact the model can act on. */
export class MessageReviewError extends Error {}

/** A tool that names a review sends a message, whatever its other hints say. */
export const canSendMessage = (meta: Record<string, unknown> | undefined): boolean =>
  meta?.[META_KEY] !== undefined;

/**
 * The hints of a call that does not send although its tool can, such as cancelling a draft, or
 * undefined for a call that does.
 */
export function hintsWithoutSending(
  meta: Record<string, unknown> | undefined,
  args: Record<string, unknown>,
): ToolAnnotations | undefined {
  const review = sendReview.safeParse(meta?.[META_KEY]).data;
  if (!review || !("when" in review) || !review.when || !review.otherwise) return undefined;
  const sends = Object.entries(review.when).every(([name, value]) => args[name] === value);
  return sends ? undefined : review.otherwise;
}

export function sendReviewOf(meta: Record<string, unknown> | undefined): SendReview | undefined {
  if (!canSendMessage(meta)) return undefined;
  const parsed = sendReview.safeParse(meta?.[META_KEY]);
  if (!parsed.success)
    throw new MessageReviewError("The plugin does not say how to show this message to the owner.");
  return parsed.data;
}

/**
 * What a send tool, or the tool it names for the review, does here. Plugins describe the view that
 * other apps show for them, and a worker that believes it reports a card that nobody sees.
 */
export function describeSendReviews(
  tools: readonly { name: string; _meta?: Record<string, unknown> }[],
): Map<string, string> {
  const notes = new Map<string, string>();
  for (const { name, _meta } of tools) {
    if (!canSendMessage(_meta)) continue;
    const review = sendReview.safeParse(_meta?.[META_KEY]).data;
    if (!review || "instead" in review) continue;
    notes.set(
      name,
      "In Overseer this call is what puts the message in front of the owner. Unless the plugin has full access, it shows them the exact message, waits, and sends it only if they approve. With full access it sends at once.",
    );
    notes.set(
      review.tool,
      `In Overseer this returns the message to you and shows the owner nothing. If the plugin needs approval to send, they see it when you call ${name}. With full access that call sends at once.`,
    );
  }
  return notes;
}

/** Reads the message a send would deliver, or throws why the owner cannot be shown all of it. */
export function outgoingMessage(
  meta: Record<string, unknown> | undefined,
  expectedDigest: unknown,
): OutgoingMessage {
  const parsed = reviewResult.safeParse(meta?.[META_KEY]);
  if (!parsed.success)
    throw new MessageReviewError("The plugin did not return the message to show the owner.");
  const { data } = parsed;
  if (data.digest !== expectedDigest)
    throw new MessageReviewError(
      "The draft is not the version this call names: it changed since it was last read. Read it again before asking to send it.",
    );
  const submissionStatus = "kind" in data ? undefined : data.submissionStatus;
  if (submissionStatus === "sent")
    throw new MessageReviewError("This draft was already sent, so it was not sent again.");
  if (submissionStatus === "pending")
    throw new MessageReviewError("An earlier attempt to send this draft is still running.");
  if (!data.complete)
    throw new MessageReviewError(
      "Part of this message could not be read, so the owner cannot be shown all of it.",
    );

  let hiddenCharacters = false;
  const clean = (text: string) => {
    const shown = text.replace(HIDDEN_CONTROL_CHARS, "").replace(/[\p{Zl}\p{Zp}]/gu, "\n");
    hiddenCharacters ||= shown.length !== text.length;
    return shown;
  };
  const line = (text: string) => clean(text).replace(LINE_BREAK_CHARS, " ").trim();
  const people = (list: z.infer<typeof address>[]) =>
    list.map(({ name, email }) => ({ ...(name && { name: line(name) }), email: line(email) }));
  const quoted = (message: z.infer<typeof quotedMessage>) => ({
    sender: line(message.sender),
    text: clean(message.text),
  });
  const files = data.attachments.map(({ name, size }) => ({
    name: line(name),
    ...(size !== undefined && { size }),
  }));
  const message =
    "kind" in data
      ? {
          kind: data.kind,
          service: line(data.service),
          recipient: {
            kind: data.recipient.kind,
            ...(data.recipient.name && { name: line(data.recipient.name) }),
            ...(data.recipient.number && { number: line(data.recipient.number) }),
          },
          ...(data.replyTo && { replyTo: quoted(data.replyTo) }),
          ...(data.reactionTo && { reactionTo: quoted(data.reactionTo) }),
          text: clean(data.text),
          attachments: files,
          ...(data.disappearsAfterSeconds && {
            disappearsAfterSeconds: data.disappearsAfterSeconds,
          }),
        }
      : {
          from: people(data.from),
          replyTo: people(data.replyTo),
          to: people(data.to),
          cc: people(data.cc),
          bcc: people(data.bcc),
          subject: line(data.subject),
          text: clean(data.text),
          ...(data.plainText !== undefined && { plainText: clean(data.plainText) }),
          attachments: files,
          mayAlreadyBeSent: submissionStatus === "uncertain",
        };
  if (JSON.stringify(message).length > MAX_SHOWN_CHARS)
    throw new MessageReviewError(
      "This message is too long to show the owner in full. A shorter one, for example without the quoted thread, can be shown.",
    );
  return outgoingMessageSchema.parse({ ...message, hiddenCharacters });
}
