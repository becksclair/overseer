import { z } from "zod";
import { outgoingMessageSchema } from "./action-approval.ts";

/** "asked": nothing has begun yet. "waiting": for the owner, to answer something or tap a card. */
export const requestStateSchema = z.enum([
  "asked",
  "working",
  "waiting",
  "done",
  "failed",
  "stopped",
]);

/** Something that a request left and that outlives it, as it is now. It can be gone. */
const madeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("draft"),
    stands: z.boolean(),
    /** The app that has it, by the name that people know. */
    plugin: z.string().min(1),
    /** As it was last saved. Missing if it could not be read then. */
    message: outgoingMessageSchema.optional(),
  }),
  z.object({
    kind: z.literal("reminder"),
    stands: z.boolean(),
    text: z.string().optional(),
    dueAt: z.iso.datetime().optional(),
    wentOffAt: z.iso.datetime().optional(),
  }),
  z.object({ kind: z.literal("rule"), stands: z.boolean(), text: z.string().optional() }),
]);

/** One request of the owner's as the apps show it, from the one list of them. */
export const sessionRequestSchema = z.object({
  id: z.string().min(1),
  /** What they asked for. Missing if the chat does not show it either. */
  words: z.string().min(1).optional(),
  state: requestStateSchema,
  /** What it needs to know from them. Missing if it waits for a tap on a card, which says so itself. */
  asks: z.string().min(1).optional(),
  /**
   * Whether they have heard all that came of it. It only decides whether that is folded, and never
   * whether it is shown. Missing until the call was read.
   */
  isTold: z.boolean().optional(),
  /** All that came of it, oldest first. None replaces one before it. */
  results: z.array(
    z.object({
      at: z.iso.datetime(),
      /** What it is from. "answer": what she wrote to them herself. */
      by: z.enum(["answer", "helper", "coding", "call", "goal", "watch"]),
      /** Not in the words of the helper, but by the record of its cards: what was sent or done, or not. */
      isRecord: z.literal(true).optional(),
      /** The messages of the chat that have it: each part, then the end of the task. */
      eventIds: z.array(z.string().min(1)).min(1).optional(),
      /** Of an answer: whether they have heard it. Missing until the call was read. */
      isTold: z.boolean().optional(),
      /** The words, if no message has them. */
      text: z.string().min(1).optional(),
      /** What was left open in it. */
      uncertain: z.string().min(1).optional(),
    }),
  ),
  made: z.array(madeSchema),
  /**
   * Where it was searched for, and whether that could be read: "notes", "files", or an app by the name
   * that people know.
   */
  lookedAt: z.array(
    z.object({ place: z.string().min(1), state: z.enum(["reading", "read", "unread"]) }),
  ),
});
export type SessionRequest = z.infer<typeof sessionRequestSchema>;
