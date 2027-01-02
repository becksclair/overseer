import type { OperatorToolBinding } from "@overseer/operator-contract";
import type { PhoneLineDtmfSentAs } from "@overseer/protocol";
import type { KeyPress } from "@overseer/provider-openai";
import { z } from "zod";
import { hasCardDetails } from "./personal-data-scrubber.ts";

/**
 * Built-in phone-call controls for SkyPhone sessions.
 *
 * OpenAI Live sessions in Overseer are tool-less by design: the voice model delegates work and the
 * runtime bridges results back. These tools are therefore exposed to the Brain operator through
 * `OperatorToolBinding` (see `service.bindOperatorTools`) AND available for direct live/bridge
 * invocation through `invoke` / runtime `invokePhoneCallTool` so a hangup or IVR digit can happen
 * immediately without waiting for an operator turn. The `FunctionCall` names reserved in
 * `@overseer/provider-openai` let a direct Realtime tool-call emission reach the same bridge.
 */

export const endPhoneCallToolName = "end_phone_call";
export const sendDtmfToolName = "send_dtmf";

export const endPhoneCallArgsSchema = z.strictObject({
  reason: z.string().trim().min(1).max(240),
  evenIfWaiting: z
    .boolean()
    .optional()
    .describe("Hang up although the other party is still waiting for something."),
});

export const sendDtmfArgsSchema = z.strictObject({
  digits: z.string().regex(/^[0-9*#,wW]{1,32}$/),
  pauseMs: z.number().int().min(50).max(2000).optional(),
  purpose: z
    .enum(["menu", "number", "secret"])
    .optional()
    .describe(
      "Use menu for a menu option, number for customer, booking and phone numbers or a reference, secret for passwords, PINs, card details and other credentials. The call log shows menu choices and numbers.",
    ),
  sendAs: z
    .literal("audio_tone")
    .optional()
    .describe(
      "Send the digits as tones in the call audio. Without it the phone presses its own keys if it can, which is usually more reliable. For a second try after the result said `sentAs: network_key` and the other end did not take the digits.",
    ),
});

export const DEFAULT_DTMF_PAUSE_MS = 250;

/** Findings that never reached the line can still matter to the owner. */
export const AFTER_CALL_WITH_OTHERS =
  "The line is closed, so nobody on it hears your answer. It goes to the owner. What you found and did not say there, such as something that they have to prepare for what was agreed, reaches them only through this answer.";

/** The same where nobody writes up the call for the owner, so what was left open on it has no other place. */
export const AFTER_CALL_WITHOUT_SUMMARY = `${AFTER_CALL_WITH_OTHERS} So does what the other party asked about the owner and nobody could answer.`;

export type PhoneCallPredicate = boolean | (() => boolean);

export type PhoneCallEndInput = {
  sessionId: string;
  reason: string;
  /**
   * The call that is meant, or null if nobody could name it when this began. The line can have
   * another one once speech has ended.
   */
  callId?: string | null;
};

/** Starts the ID of a hang-up that waits for no speech: the owner asked for it, or it has waited. */
export const HANGS_UP_AT_ONCE = "owner-hangup:";

export type PhoneCallDtmfInput = {
  sessionId: string;
  digits: string;
  pauseMs: number;
  sendAs?: "audio_tone";
};

/** `sentAs` is missing when the phone did not say which way the keys went. */
export type PhoneCallDtmfSent = { sentAs?: PhoneLineDtmfSentAs };

/**
 * Bound by Wave 3's bridge to the Redmi `InCallService` (or by the voice self-test harness).
 * Implementations should tolerate a repeated end call for the same session.
 */
export interface PhoneCallControlAdapter {
  /** The call that the line of a session has now, if that is known. */
  callId?(sessionId: string): string | undefined;
  /** The phone has said that the call is over. Its sound can take a moment longer to close. */
  isOver?(sessionId: string): boolean;
  endCall(input: PhoneCallEndInput): void | Promise<void>;
  sendDtmf(input: PhoneCallDtmfInput): PhoneCallDtmfSent | void | Promise<PhoneCallDtmfSent | void>;
}

export type PhoneCallToolEvent = {
  name: typeof endPhoneCallToolName | typeof sendDtmfToolName;
  sessionId: string;
  at: string;
  outcome: "completed" | "idempotent" | "denied" | "held";
  /** Present for `end_phone_call` (the requested reason). */
  reason?: string;
  /** Present for a valid `send_dtmf` call. */
  digits?: string;
  purpose?: "menu" | "number" | "secret" | undefined;
  sentAs?: PhoneLineDtmfSentAs | undefined;
  /** The raw digits field is always hidden in diagnostics. */
  enteredNumber?: string;
  menuKeys?: string;
  pauseMs?: number;
  /** Human-readable denial detail when `outcome === "denied"`. */
  detail?: string;
};

export type PhoneHold = {
  isOver?: boolean;
  /** The call was to be ended and was not because of this hold, so somebody still has to do it. */
  endRefused?: () => void;
};

/**
 * A hold that was over before somebody began to end the call. Any other one can have kept her
 * goodbye from them, also if it is over by the time that the call would be hung up.
 */
export const holdBefore = (hold: PhoneHold | undefined) => (hold?.isOver ? hold : undefined);

export type BindPhoneCallToolsOptions = {
  sessionId: string;
  isPhoneCallSession: PhoneCallPredicate;
  isCallActive: PhoneCallPredicate;
  adapter: PhoneCallControlAdapter;
  /** The call to end. Read before speech ends, after which the line can have another one. */
  callId?: () => string | undefined;
  /**
   * Lets speech end. Returns the last words if the other party is still waiting for something. With
   * `evenIfWaiting` nobody judges that.
   */
  finishSpeech?: (evenIfWaiting?: boolean) => Promise<readonly string[] | undefined> | undefined;
  /** The line stays open although speech has ended, because it could not be closed. */
  onHangUpFailed?: () => void;
  onEvent?: (event: PhoneCallToolEvent) => void;
  /** The last time that the phone had the call on hold, when nobody on it hears anything. */
  hold?: () => PhoneHold | undefined;
  /** What an answer that is written once the line is closed is for. Read before that. */
  afterCall?: () => string | undefined;
  /** Whoever else presses the keys of a phone menu on this call. */
  keypad?: {
    /**
     * Until a key that is just being pressed has gone out, or could not. If this returns what came
     * since that key, the other end has gone on, and the keys that waited do not go out.
     */
    settled(press: KeyPress): Promise<readonly string[] | undefined>;
    /** Asked right before keys go out. They do not if this returns what was pressed meanwhile. */
    pressing(press: KeyPress): readonly string[] | undefined;
    failed(press: KeyPress): void;
  };
  /** Only after an attempted bridge operation, never on invalid arguments or denied access. */
  onKeypadFailure?: () => string | undefined;
  now?: () => Date;
};

function readPredicate(value: PhoneCallPredicate | undefined): boolean {
  return typeof value === "function" ? value() === true : value === true;
}

function denied(reason: string) {
  return { kind: "denied" as const, reason };
}

/**
 * Creates the strict phone-call tool binding for one session. Calls are refused unless the
 * session is a phone-call session with an active call; `end_phone_call` is idempotent after its
 * first successful end.
 */
export function bindPhoneCallTools(options: BindPhoneCallToolsOptions): OperatorToolBinding {
  const { sessionId, adapter, onEvent } = options;
  const now = options.now ?? (() => new Date());
  let ended = false;
  let ending: Promise<unknown> | undefined;
  /** Keys on their way to the phone, which has not confirmed them yet. */
  const pressing = new Set<Promise<unknown>>();
  /** Kept for whoever asks again: once the line is closed, nobody can tell any more whose call it was. */
  let afterCall: string | undefined;
  const hungUp = (reason: string) => ({
    ok: true as const,
    ended: true as const,
    reason,
    ...(afterCall && { note: afterCall }),
  });

  const emit = (event: Omit<PhoneCallToolEvent, "sessionId" | "at">) => {
    try {
      const { digits, purpose } = event;
      const readable =
        digits && purpose === "number" && !hasCardDetails(digits.replaceAll(/[,wW*#]/gu, ""));
      onEvent?.({
        ...event,
        ...(readable && { enteredNumber: digits }),
        sessionId,
        at: now().toISOString(),
      });
    } catch {
      // Telemetry/listener failures must not break call control.
    }
  };

  const tools = [
    {
      name: endPhoneCallToolName,
      description:
        "End the current phone call immediately. Use when the caller says goodbye, when the errand is complete, or when refusing spam/scam or hostile calls.",
      inputSchema: endPhoneCallArgsSchema,
      validateRawArguments: true as const,
    },
    {
      name: sendDtmfToolName,
      description:
        "Send DTMF digits to the active phone call, for example to navigate a phone menu or IVR. Digits may include 0-9, *, # and w/W pauses.",
      inputSchema: sendDtmfArgsSchema,
      validateRawArguments: true as const,
    },
  ];

  const invoke: OperatorToolBinding["invoke"] = async (name, rawArgs, call) => {
    if (name === endPhoneCallToolName) {
      const parsed = endPhoneCallArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        emit({
          name: endPhoneCallToolName,
          outcome: "denied",
          detail: "Invalid end_phone_call arguments.",
        });
        return denied("Invalid end_phone_call arguments.");
      }
      const { reason, evenIfWaiting } = parsed.data;
      const isOpen = () => !ended && !ending && readPredicate(options.isCallActive);
      const before = holdBefore(options.hold?.());
      const heldUp = () => {
        const hold = options.hold?.();
        if (evenIfWaiting || !hold || hold === before || !isOpen()) return;
        hold.endRefused?.();
        options.onHangUpFailed?.();
        emit({ name: endPhoneCallToolName, outcome: "held", reason });
        return {
          ok: false as const,
          ended: false as const,
          onHold: !hold.isOver,
          note: hold.isOver
            ? "The phone had this call on hold for a moment just now, so they may not have heard a goodbye that was just said, and nothing was hung up. The voice on the call knows that it is back. She finishes with them now and hands over to you again. evenIfWaiting would cut them off without that."
            : "The phone has this call on hold, so nobody on it hears anything, not even a goodbye that was just said, and nothing was hung up. You have nothing left to do until the call is back. The voice on it is told then, finishes with them and hands over to you again. evenIfWaiting would cut them off without that.",
        };
      };
      const callId = options.callId && (options.callId() ?? null);
      // Wait outside the shared hangup promise so a manual hangup can preempt speech.
      if (!call.toolCallId.startsWith(HANGS_UP_AT_ONCE) && isOpen()) {
        let lastWords: readonly string[] | undefined;
        do {
          // Whoever a key leads to can be there once it is out. One can also start while she finishes.
          if (pressing.size) await Promise.allSettled(pressing);
          const held = heldUp();
          if (held) return held;
          const pending = options.finishSpeech?.(evenIfWaiting);
          lastWords = pending && (await pending);
        } while (pressing.size && isOpen());
        const heldSince = heldUp();
        if (heldSince) return heldSince;
        if (lastWords?.length && !evenIfWaiting && isOpen()) {
          emit({ name: endPhoneCallToolName, outcome: "held", reason });
          return {
            kind: "untrusted" as const,
            source: "phone_call" as const,
            data: {
              ended: false,
              lastWords,
              note: "The line is still open and the other party is waiting, so nothing was hung up. The voice on the call comes back to them once you answer. Finish what is left, then say what she can tell them. Ask again after the goodbye, or with evenIfWaiting to hang up regardless.",
            },
          };
        }
      }
      if (ended) {
        emit({ name: endPhoneCallToolName, outcome: "idempotent", reason });
        return hungUp(reason);
      }
      if (!readPredicate(options.isPhoneCallSession)) {
        emit({
          name: endPhoneCallToolName,
          outcome: "denied",
          reason,
          detail: "Phone-call controls are only available in phone-call sessions.",
        });
        return denied("Phone-call controls are only available in phone-call sessions.");
      }
      if (ending) {
        const shared = (await ending) as
          | { ok: true; ended: true; reason: string }
          | { kind: "denied"; reason: string };
        if ("ok" in shared && shared.ok) {
          emit({ name: endPhoneCallToolName, outcome: "idempotent", reason });
          return hungUp(reason);
        }
        return shared;
      }
      if (!readPredicate(options.isCallActive)) {
        emit({
          name: endPhoneCallToolName,
          outcome: "denied",
          reason,
          detail: "There is no active phone call to end.",
        });
        // Mostly the other person hung up first, and the answer still to come is as much worth.
        return denied(
          ["There is no active phone call to end.", options.afterCall?.()]
            .filter(Boolean)
            .join(" "),
        );
      }
      const attempt = (async () => {
        afterCall = options.afterCall?.();
        try {
          await adapter.endCall({ sessionId, reason, callId });
        } catch {
          options.onHangUpFailed?.();
          emit({
            name: endPhoneCallToolName,
            outcome: "denied",
            reason,
            detail: "Could not end the phone call.",
          });
          return denied("Could not end the phone call.");
        }
        ended = true;
        emit({ name: endPhoneCallToolName, outcome: "completed", reason });
        return hungUp(reason);
      })();
      ending = attempt;
      try {
        return await attempt;
      } finally {
        if (ending === attempt) ending = undefined;
      }
    }

    if (name === sendDtmfToolName) {
      const parsed = sendDtmfArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        emit({ name: sendDtmfToolName, outcome: "denied", detail: "Invalid send_dtmf arguments." });
        return denied("Invalid send_dtmf arguments.");
      }
      const { digits, purpose, sendAs } = parsed.data;
      // A menu is chosen from with one key. More digits can be a code, whatever they are said to be.
      const menuKeys = purpose === "menu" && /^[0-9*#]$/u.test(digits) ? digits : undefined;
      const pauseMs = parsed.data.pauseMs ?? DEFAULT_DTMF_PAUSE_MS;
      const press = {
        toolCallId: call.toolCallId,
        digits,
        isNumber: purpose === "number" || purpose === "secret",
        isTone: sendAs !== undefined,
        ...(menuKeys && { menuKeys }),
      };
      const refused = () => {
        const detail = ended
          ? "The phone call has already ended."
          : !readPredicate(options.isPhoneCallSession)
            ? "Phone-call controls are only available in phone-call sessions."
            : ending
              ? "The phone call is ending."
              : !readPredicate(options.isCallActive)
                ? "There is no active phone call for DTMF."
                : undefined;
        if (!detail) return;
        emit({ name: sendDtmfToolName, outcome: "denied", digits, purpose, pauseMs, detail });
        return denied(detail);
      };
      const held = (
        data: { pressed: readonly string[] } | { since: readonly string[] },
        note: string,
      ) => {
        emit({
          name: sendDtmfToolName,
          outcome: "held",
          digits,
          purpose,
          ...(menuKeys && { menuKeys }),
          pauseMs,
        });
        return {
          kind: "untrusted" as const,
          source: "phone_call" as const,
          data: { sent: false, ...data, note },
        };
      };

      const before = refused();
      if (before) return before;
      const since = await options.keypad?.settled(press);
      // The call can have ended while they waited.
      const after = refused();
      if (after) return after;
      if (since)
        return held(
          { since },
          "Your digits waited for a key that was just being pressed, and the other end has gone on since. What stands here came after that key, so they were not sent. If they still fit what is there now, ask again and they are.",
        );
      const pressed = options.keypad?.pressing(press);
      if (pressed)
        return held(
          { pressed },
          "Phone menus are also read while they talk, and what stands here was pressed after this call was handed to you, so your digits were not sent. If they are still needed after that, ask again and they are.",
        );
      let sent: PhoneCallDtmfSent | void;
      const sending = (async () =>
        adapter.sendDtmf({ sessionId, digits, pauseMs, ...(sendAs ? { sendAs } : {}) }))();
      pressing.add(sending);
      try {
        sent = await sending;
      } catch {
        options.keypad?.failed(press);
        emit({
          name: sendDtmfToolName,
          outcome: "denied",
          digits,
          purpose,
          ...(menuKeys && { menuKeys }),
          pauseMs,
          detail: "Could not send DTMF digits.",
        });
        const recoveryProcedure = options.onKeypadFailure?.();
        return {
          ...denied("Could not send DTMF digits."),
          ...(recoveryProcedure ? { recoveryProcedure } : {}),
        };
      } finally {
        pressing.delete(sending);
      }
      emit({
        name: sendDtmfToolName,
        outcome: "completed",
        digits,
        purpose,
        sentAs: sent?.sentAs,
        ...(menuKeys && { menuKeys }),
        pauseMs,
      });
      return {
        ok: true as const,
        sent: true as const,
        ...(sent?.sentAs ? { sentAs: sent.sentAs } : {}),
        digits,
        pauseMs,
      };
    }

    return denied(`Unknown phone-call tool "${name}".`);
  };

  return { tools, invoke };
}
