import type { Tool, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { outgoingMessageSchema, type OutgoingMessage } from "@overseer/protocol";
import { createHash } from "node:crypto";
import { z } from "zod";
import { HIDDEN_CONTROL_CHARS, LINE_BREAK_CHARS } from "./approval-display.ts";
import { ACCOUNT_ARGUMENT, accountOf } from "./whatsapp-accounts.ts";

/**
 * How a plugin lets the owner see a message before it is sent. The send tool's `_meta` names the
 * read-only tool that returns the exact message, the arguments to pass on, and the argument whose
 * digest binds the two. A tool that also does other things says `when` a call of it sends, and which
 * hints its `otherwise` calls have. A send that has nothing to show names the tool to use instead.
 */
const META_KEY = "heliasar/message-review";

/**
 * Goes with the call that reads the review and asks for the attached files too. It is metadata, not
 * an argument, so a model that calls the same tool never gets a file.
 */
export const REVIEW_WITH_FILES = { [META_KEY]: { files: true } };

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
  z.object({
    name: z.string(),
    size: z.number().nonnegative().optional(),
    mimeType: z.string().optional(),
    sha256: z.string().optional(),
    data: z.base64().optional(),
  }),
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
  /** Set if the owner has several there. */
  account: z.string().min(1).optional(),
  account_label: z.string().min(1).optional(),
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

/** What a call that sends a message says, without the digest, or undefined for any other call. */
export function sentFields(
  meta: Record<string, unknown> | undefined,
  args: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const review = reviewedSend.safeParse(meta?.[META_KEY]).data;
  if (!review || hintsWithoutSending(meta, args)) return;
  return Object.fromEntries(Object.entries(args).filter(([name]) => name !== review.digest));
}

export function sendReviewOf(meta: Record<string, unknown> | undefined): SendReview | undefined {
  if (!canSendMessage(meta)) return undefined;
  const parsed = sendReview.safeParse(meta?.[META_KEY]);
  if (!parsed.success)
    throw new MessageReviewError("The plugin does not say how to show this message to the owner.");
  return parsed.data;
}

/** The same reviewed draft and revision, for connectors with a send/cancel decision. */
export function cancelledDraft(tool: Tool, args: Record<string, unknown>) {
  const meta = tool["_meta"];
  const review = reviewedSend.safeParse(meta?.[META_KEY]).data;
  if (!review || review.when?.decision !== "send" || args.decision !== "send") return;
  const choices = z
    .object({ enum: z.array(z.string()) })
    .safeParse(tool.inputSchema.properties?.decision).data;
  if (!choices?.enum.includes("cancel")) return;
  if (!draftSubject(meta, args) || review.arguments.includes("decision")) return;
  const cancel = { ...args, decision: "cancel" };
  const hints = hintsWithoutSending(meta, cancel);
  if (hints?.destructiveHint !== false || hints.openWorldHint !== false) return;
  return { cancel, hints };
}

/** What this tool takes to cancel a draft, from the fields that its connector returned on saving it. */
export function cancelSavedDraft(tool: Tool, saved: Record<string, unknown>) {
  const review = reviewedSend.safeParse(tool["_meta"]?.[META_KEY]).data;
  if (!review) return;
  const fields = Object.fromEntries(review.arguments.map((name) => [name, saved[name]]));
  return cancelledDraft(tool, { ...fields, decision: "send" })?.cancel;
}

/** The fields by which a send tool recognises one draft, without its revision. */
export function draftSubject(
  meta: Record<string, unknown> | undefined,
  values: unknown,
): string[] | undefined {
  if (!canSendMessage(meta) || !values || typeof values !== "object") return;
  const review = reviewedSend.safeParse(meta?.[META_KEY]).data;
  if (!review) return;
  const data = values as Record<string, unknown>;
  const digest = data[review.digest];
  if (typeof digest !== "string" || !digest) return;
  const fields = review.arguments.filter((name) => name !== review.digest);
  if (!fields.length) return;
  const subject = [review.tool];
  for (const field of fields) {
    const value = data[field];
    // A call can leave out the owner's own account, which the saved draft names.
    if (field === ACCOUNT_ARGUMENT && !accountOf(data)) continue;
    if (typeof value !== "string" || !value) return;
    subject.push(value);
  }
  return subject;
}

/**
 * What a call or an answer has in the argument whose digest a send binds a draft with. It works like
 * a key to that draft.
 */
export function draftKeyIn(
  meta: Record<string, unknown> | undefined,
  values: unknown,
): string | undefined {
  if (!draftSubject(meta, values)) return;
  const { digest } = reviewedSend.parse(meta?.[META_KEY]);
  return (values as Record<string, string>)[digest];
}

/** A text for the log without these keys. Nothing shorter than eight characters is a secret. */
export function withoutDraftKeys(text: string, keys: readonly string[]): string {
  const written = keys
    .filter(({ length }) => length >= 8)
    .flatMap((key) => [key, JSON.stringify(key).slice(1, -1)]);
  if (!written.length) return text;
  // All in one pass, as a key can also be a part of what replaces another.
  const longestFirst = [...new Set(written)].toSorted((one, other) => other.length - one.length);
  return text.replace(new RegExp(longestFirst.map(RegExp.escape).join("|"), "gu"), "[draft key]");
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
      "Call this to send. Overseer checks the draft against the message the owner asked for. If it needs a card, Overseer shows the exact draft and sends it only if they approve. With full access it sends at once.",
    );
    notes.set(
      review.tool,
      `In Overseer this returns the message to you and shows the owner nothing. If the plugin needs approval to send, they see it when you call ${name}, except if they had asked for exactly it. With full access that call sends at once.`,
    );
  }
  return notes;
}

/** Attached files by their place in the message, for as long as its card is up. */
export type ReviewedFiles = ReadonlyMap<number, Uint8Array>;

const PREVIEWS = new Map<string | undefined, "image" | "audio" | "video">([
  ["image/jpeg", "image"],
  ["image/png", "image"],
  ["audio/flac", "audio"],
  ["audio/mp4", "audio"],
  ["audio/mpeg", "audio"],
  ["audio/ogg", "audio"],
  ["audio/wav", "audio"],
  ["audio/webm", "audio"],
  ["video/mp4", "video"],
  ["video/ogg", "video"],
  ["video/quicktime", "video"],
  ["video/webm", "video"],
]);

/** The file the card can show, once it is proven to be the one the review names. */
function previewOf({ mimeType, sha256, size, data }: z.infer<typeof attachments>[number]) {
  const preview = PREVIEWS.get(mimeType);
  if (!preview || data === undefined) return undefined;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length !== size || createHash("sha256").update(bytes).digest("hex") !== sha256)
    throw new MessageReviewError(
      "An attached file is not the one the draft names, so the owner cannot be shown what would be sent.",
    );
  return { preview, bytes };
}

/**
 * What the app has for a draft now, whichever version a call names: whether it went out, and else
 * its digest and what it says, if that can be shown. "uncertain": nobody knows what came of an
 * earlier try, and it cannot be shown either.
 */
export function draftInApp(
  meta: Record<string, unknown> | undefined,
):
  | { is: "sent" }
  | { is: "pending" | "uncertain" }
  | { is: "saved"; digest: string; message?: OutgoingMessage }
  | undefined {
  const { data } = reviewResult.safeParse(meta?.[META_KEY]);
  if (!data) return;
  const status = "kind" in data ? undefined : data.submissionStatus;
  if (status === "sent" || status === "pending") return { is: status };
  const saved = { is: "saved", digest: data.digest } as const;
  try {
    return { ...saved, message: outgoingMessage(meta, data.digest).message };
  } catch {
    return status === "uncertain" ? { is: status } : saved;
  }
}

/** Reads the message a send would deliver, or throws why the owner cannot be shown all of it. */
export function outgoingMessage(
  meta: Record<string, unknown> | undefined,
  expectedDigest: unknown,
): { message: OutgoingMessage; files: ReviewedFiles } {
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
  const files = new Map<number, Uint8Array>();
  const attached = data.attachments.map((file, index) => {
    const shown = previewOf(file);
    if (shown) files.set(index, shown.bytes);
    return {
      name: line(file.name),
      ...(file.size !== undefined && { size: file.size }),
      ...(shown && { preview: shown.preview }),
    };
  });
  const message =
    "kind" in data
      ? {
          kind: data.kind,
          service: line(data.service),
          ...((data.account_label || data.account) && {
            account: line(data.account_label || data.account!),
          }),
          recipient: {
            kind: data.recipient.kind,
            ...(data.recipient.name && { name: line(data.recipient.name) }),
            ...(data.recipient.number && { number: line(data.recipient.number) }),
          },
          ...(data.replyTo && { replyTo: quoted(data.replyTo) }),
          ...(data.reactionTo && { reactionTo: quoted(data.reactionTo) }),
          text: clean(data.text),
          attachments: attached,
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
          attachments: attached,
          mayAlreadyBeSent: submissionStatus === "uncertain",
        };
  if (JSON.stringify(message).length > MAX_SHOWN_CHARS)
    throw new MessageReviewError(
      "This message is too long to show the owner in full. A shorter one, for example without the quoted thread, can be shown.",
    );
  return { message: outgoingMessageSchema.parse({ ...message, hiddenCharacters }), files };
}
