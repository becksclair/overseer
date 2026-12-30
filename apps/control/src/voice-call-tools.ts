import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { NOTHING_TO_ADD } from "./voice-note.ts";

/**
 * Built-in voice-call hangup control for standard Overseer voice sessions (Desktop, Android,
 * iPad, Watch).
 *
 * Unlike `end_phone_call` (which terminates a SkyPhone PSTN call via Android's `InCallService`),
 * `end_voice_call` schedules a graceful hangup of the active Overseer voice call so Kate can finish
 * her brief goodbye before the daemon closes the live call and notifies the client to tear down.
 */

export const endVoiceCallToolName = "end_voice_call";

/** Told only to say goodbye, the work left the rest of the request for after the call, undone. */
const SETTLED =
  "That is settled, so do not wait for it, check on it or tell them about it. Anything else they asked for with it, also what is to come after it, is yours to do now";
const WHAT_IS_LEFT = {
  stays: `${SETTLED}, and your reply with the result is what the line stays open for. If it takes longer, it reaches them in the app.`,
  closes: `${SETTLED}: your reply with the result reaches them in the app. If there was nothing else, answer with only ${NOTHING_TO_ADD}, and they get no message.`,
  /** They asked in the chat, where they look for an answer. */
  typed: `${SETTLED}. If there was nothing else, reply with a short, natural goodbye and no follow-up questions.`,
};

export const endVoiceCallArgsSchema = z.strictObject({
  reason: z.string().trim().min(1).max(240).optional(),
  hearResultFirst: z
    .boolean()
    .optional()
    .describe(
      'True only if they want to hear something from you on this call before the line closes, as in "tell me when it opens, then hang up". The line then stays open a few seconds for your reply. Leave it out for anything that they can read or that is to be done, now or later: the line closes after the goodbyes, you go on, and your reply reaches them in the app.',
    ),
});

export type VoiceCallEndRequest = {
  sessionId: string;
  reason: string;
  waitForResult?: boolean;
};

export type VoiceCallEndOutcome =
  | { ok: true; ending?: boolean; reason?: string }
  | { ok: false; reason: string };

export type VoiceCallToolEvent = {
  name: typeof endVoiceCallToolName;
  sessionId: string;
  at: string;
  outcome: "completed" | "idempotent" | "denied";
  reason?: string;
  detail?: string;
};

export type BindVoiceCallToolsOptions = {
  sessionId: string;
  isVoiceCallActive: boolean | (() => boolean);
  /** Whether the call that this work got the tool on has ended. A later one is not for it to end. */
  isCallOver?: (() => boolean) | undefined;
  requestEnd: (input: VoiceCallEndRequest) => VoiceCallEndOutcome | Promise<VoiceCallEndOutcome>;
  /** They asked for this work on the call, so it can also tell them something there. */
  isFromCall?: boolean;
  onEvent?: (event: VoiceCallToolEvent) => void;
  now?: () => Date;
};

const DEFAULT_END_REASON = "Assistant ended the voice call";

function isActive(value: boolean | (() => boolean)): boolean {
  return typeof value === "function" ? value() === true : value === true;
}

function denied(reason: string) {
  return { kind: "denied" as const, reason };
}

export function bindVoiceCallTools(options: BindVoiceCallToolsOptions): OperatorToolBinding {
  const { sessionId, requestEnd, onEvent } = options;
  const now = options.now ?? (() => new Date());
  let requested: keyof typeof WHAT_IS_LEFT | undefined;
  let requesting: Promise<unknown> | undefined;

  const emit = (event: Omit<VoiceCallToolEvent, "sessionId" | "at">) => {
    try {
      onEvent?.({ ...event, sessionId, at: now().toISOString() });
    } catch {
      // Telemetry failures must not break call control.
    }
  };

  const tools = [
    {
      name: endVoiceCallToolName,
      description:
        "End the active Overseer voice call cleanly once your brief goodbye finishes playing. " +
        "Use whenever the user asks you to hang up or end the voice call.",
      inputSchema: endVoiceCallArgsSchema,
      validateRawArguments: true as const,
    },
  ];

  const invoke: OperatorToolBinding["invoke"] = async (name, rawArgs) => {
    if (name !== endVoiceCallToolName) {
      return denied(`Unknown voice-call tool "${name}".`);
    }
    const parsed = endVoiceCallArgsSchema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      emit({
        name: endVoiceCallToolName,
        outcome: "denied",
        detail: "Invalid end_voice_call arguments.",
      });
      return denied("Invalid end_voice_call arguments.");
    }
    const reason = parsed.data.reason ?? DEFAULT_END_REASON;
    if (requested) {
      emit({ name: endVoiceCallToolName, outcome: "idempotent", reason });
      return {
        ok: true as const,
        ending: true as const,
        reason,
        note: `The voice call is already ending. ${WHAT_IS_LEFT[requested]}`,
      };
    }
    if (requesting) {
      const shared = (await requesting) as
        | { ok: true; ending: true; reason: string; note: string }
        | { kind: "denied"; reason: string };
      if ("ok" in shared && shared.ok) {
        emit({ name: endVoiceCallToolName, outcome: "idempotent", reason });
        return { ...shared, reason };
      }
      return shared;
    }
    if (options.isCallOver?.()) {
      emit({ name: endVoiceCallToolName, outcome: "idempotent", reason });
      return {
        ok: true as const,
        ended: true as const,
        note: "The voice call is over already, so this is done and there is nothing to tell about it. Whatever else they asked for is still yours to do.",
      };
    }
    if (!isActive(options.isVoiceCallActive)) {
      emit({
        name: endVoiceCallToolName,
        outcome: "denied",
        reason,
        detail: "There is no active voice call to end.",
      });
      return denied("There is no active voice call to end.");
    }
    const isAwaited = options.isFromCall === true && parsed.data.hearResultFirst === true;
    const attempt = (async () => {
      let outcome: VoiceCallEndOutcome;
      try {
        outcome = await requestEnd({
          sessionId,
          reason,
          waitForResult: isAwaited,
        });
      } catch {
        emit({
          name: endVoiceCallToolName,
          outcome: "denied",
          reason,
          detail: "Could not end the voice call.",
        });
        return denied("Could not end the voice call.");
      }
      if (!outcome.ok) {
        emit({
          name: endVoiceCallToolName,
          outcome: "denied",
          reason,
          detail: outcome.reason,
        });
        return denied(outcome.reason);
      }
      requested = isAwaited ? "stays" : options.isFromCall ? "closes" : "typed";
      emit({ name: endVoiceCallToolName, outcome: "completed", reason });
      return {
        ok: true as const,
        ending: true as const,
        reason,
        note: `The voice call ends by itself ${isAwaited ? "once they have heard your reply, or after a short wait" : "after the goodbyes"}. ${WHAT_IS_LEFT[requested]}`,
      };
    })();
    requesting = attempt;
    try {
      return await attempt;
    } finally {
      if (requesting === attempt) requesting = undefined;
    }
  };

  return { tools, invoke };
}
