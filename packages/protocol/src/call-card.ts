import { z } from "zod";

/** The event ID of a spoken turn. It names the leg, the provider connection that carried it. */
export const voiceTurnId = (leg: string, role: "user" | "assistant", startMs: number) =>
  `voice:${leg}:${role}:${startMs}`;

const VOICE_TURN_ID = /^voice:(.+):(?:user|assistant):[^:]+$/;

/** The leg that carried this event's words, or undefined for anything that was not spoken. */
export const voiceTurnLeg = (eventId: string): string | undefined =>
  VOICE_TURN_ID.exec(eventId)?.[1];

/**
 * One logical voice call as the chat shows it. Reconnects add legs to the same call. This is a
 * record beside the conversation: it is no session event, so it never reaches the assistant.
 */
export const sessionCallSchema = z.object({
  callId: z.string().min(1),
  legs: z.array(z.string().min(1)).min(1),
  startedAt: z.iso.datetime(),
  /** Null while the call is up. */
  endedAt: z.iso.datetime().nullable(),
  brief: z.discriminatedUnion("state", [
    /** Nothing to write about, or a call that must stay out of any summary. */
    z.object({ state: z.literal("none") }),
    z.object({ state: z.literal("writing") }),
    /** It failed or was never written. The owner can ask for it. */
    z.object({ state: z.literal("missing") }),
    z.object({ state: z.literal("ready"), text: z.string().min(1) }),
  ]),
  /**
   * The written answers whose substance she told on the call, in order. They belong to its card. The
   * chat keeps every answer that is not named here. A call from before that was judged names each
   * answer it was given, and an older daemon names none.
   */
  answers: z
    .array(
      z.object({
        /** Its events: each message, then the end of the task. */
        eventIds: z.array(z.string().min(1)).min(1),
        /** What the owner asked for. */
        request: z.string().optional(),
      }),
    )
    .optional(),
});
export type SessionCall = z.infer<typeof sessionCallSchema>;

/** Sent once for each call when a client connects, and again whenever that call changes. */
export const sessionCallControlMessageSchema = z.object({
  type: z.literal("session.call"),
  sessionId: z.string().min(1),
  call: sessionCallSchema,
});
export type SessionCallControlMessage = z.infer<typeof sessionCallControlMessageSchema>;

/** The owner asks for a call's missing brief. The answer is another `session.call`. */
export const callBriefRequestSchema = z.strictObject({
  type: z.literal("session.call.brief"),
  sessionId: z.string().min(1),
  callId: z.string().min(1),
});
export type CallBriefRequest = z.infer<typeof callBriefRequestSchema>;
