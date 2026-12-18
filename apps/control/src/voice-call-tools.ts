import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";

/**
 * Built-in voice-call hangup control for standard Overseer voice sessions (Desktop, Android,
 * iPad, Watch — OpenAI GPT-Live and Gemini Live).
 *
 * Unlike `end_phone_call` (which terminates a SkyPhone PSTN call via Android's `InCallService`),
 * `end_voice_call` schedules a graceful hangup of the active Overseer voice call so Kate can finish
 * her brief goodbye before the daemon closes the live call and notifies the client to tear down.
 */

export const endVoiceCallToolName = "end_voice_call";

export const endVoiceCallArgsSchema = z.strictObject({
  reason: z.string().trim().min(1).max(240).optional(),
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
  requestEnd: (input: VoiceCallEndRequest) => VoiceCallEndOutcome | Promise<VoiceCallEndOutcome>;
  waitForResult?: boolean;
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
  let requested = false;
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
        note: "The voice call is already ending. Give a short goodbye if you haven't already, with no follow-up questions.",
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
    if (!isActive(options.isVoiceCallActive)) {
      emit({
        name: endVoiceCallToolName,
        outcome: "denied",
        reason,
        detail: "There is no active voice call to end.",
      });
      return denied("There is no active voice call to end.");
    }
    const attempt = (async () => {
      let outcome: VoiceCallEndOutcome;
      try {
        outcome = await requestEnd({
          sessionId,
          reason,
          waitForResult: options.waitForResult,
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
      requested = true;
      emit({ name: endVoiceCallToolName, outcome: "completed", reason });
      return {
        ok: true as const,
        ending: true as const,
        reason,
        note: "The voice call will end automatically as soon as your reply finishes. Give a short, natural goodbye (plus any requested answer) with no follow-up questions.",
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
