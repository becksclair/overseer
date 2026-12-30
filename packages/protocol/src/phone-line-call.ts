import { z } from "zod";
import {
  e164PhoneNumberSchema,
  phoneLineNativeAudioStatusSchema,
  phoneLineOutboundDeviceRoleSchema,
} from "./phone-line.ts";

export const PHONE_LINE_CALL_STATES = ["idle", "ringing", "dialing", "active", "ended"] as const;
export const PHONE_LINE_CALL_DIRECTIONS = ["inbound", "outbound"] as const;
export const PHONE_LINE_AUDIO_ROUTES = [
  "usb_headset",
  "wired_headset",
  "earpiece",
  "speaker",
  "bluetooth",
  "streaming",
  "unknown",
] as const;
export const PHONE_LINE_TARGET_AUDIO_ROUTES = [
  "usb_headset",
  "earpiece",
  "speaker",
  "bluetooth",
] as const;

export const PHONE_LINE_DTMF_PATTERN = /^[0-9*#,wW]{1,32}$/;
export const PHONE_LINE_DEFAULT_DTMF_PAUSE_MS = 250 as const;
export const PHONE_LINE_MIN_DTMF_PAUSE_MS = 50 as const;
export const PHONE_LINE_MAX_DTMF_PAUSE_MS = 2_000 as const;
/** Verified 2-ring timing on HyperOS 3.0 is ~7 s (3.5 s per ring). */
export const PHONE_LINE_RING_DURATION_MS = 3_500 as const;

export const phoneLineCallStateSchema = z.enum(PHONE_LINE_CALL_STATES);
export type PhoneLineCallState = z.infer<typeof phoneLineCallStateSchema>;

export const phoneLineCallDirectionSchema = z.enum(PHONE_LINE_CALL_DIRECTIONS);
export type PhoneLineCallDirection = z.infer<typeof phoneLineCallDirectionSchema>;

export const phoneLineAudioRouteSchema = z.enum(PHONE_LINE_AUDIO_ROUTES);
export type PhoneLineAudioRoute = z.infer<typeof phoneLineAudioRouteSchema>;

export const phoneLineTargetAudioRouteSchema = z.enum(PHONE_LINE_TARGET_AUDIO_ROUTES);
export type PhoneLineTargetAudioRoute = z.infer<typeof phoneLineTargetAudioRouteSchema>;

const hasControlChars = (value: string) => /[\r\n\0\p{Cc}]/u.test(value);

const phoneLineIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !hasControlChars(value), "Identifier must not contain control characters");

const phoneLineAudioRouteFieldSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !hasControlChars(value), "Audio route must not contain control characters");

/** How a cellular call ended, as Android tells it. Later apps may add to it. */
export const phoneLineCallEndSchema = z.object({
  /** Whether it rang at the other end. Null or absent if the phone could not tell. */
  rang: z.boolean().nullable().optional(),
  /** `android.telecom.DisconnectCause`, which only the phone app is told. */
  cause: z
    .enum([
      "local",
      "remote",
      "canceled",
      "missed",
      "rejected",
      "busy",
      "restricted",
      "error",
      "other",
      "unknown",
    ])
    .optional(),
  /** `android.telephony.DisconnectCause` */
  disconnectCause: z.number().int().optional(),
  /** `android.telephony.PreciseDisconnectCause`, mostly the cause that the network gave. */
  networkCause: z.number().int().optional(),
  /**
   * Who hung up on this side. `owner` is a hand on the phone, `service` a command, and `app` the
   * phone itself, because the assistant had no sound on the call. Absent if it ended elsewhere.
   */
  hungUpBy: z.enum(["owner", "service", "app"]).optional(),
});
export type PhoneLineCallEnd = z.infer<typeof phoneLineCallEndSchema>;

const phoneForCallsRoleSchema = z.enum(["full_line", "outbound_companion"]);

/** What an app shows of the phones that calls can go out from. Later services may add to it. */
export const phonesForCallsSchema = z.object({
  revision: z.number().int(),
  /** `auto` takes whichever is connected. */
  usual: z.enum(["auto", ...phoneForCallsRoleSchema.options]),
  /** Whether the device that asks can place calls at all. A tablet cannot. */
  canCall: z.boolean(),
  /** Only those that are still paired, so there may be none for the usual one. */
  phones: z.array(
    z.object({
      role: phoneForCallsRoleSchema,
      name: z.string(),
      isThisPhone: z.boolean(),
      /** It is connected, or a push can wake it. */
      isReachable: z.boolean(),
      readiness: z.enum(["ready", "asleep", "not_ready", "not_known"]),
      /** Each with what the owner does about it. In English, as the settings are. */
      missing: z.array(z.string()),
    }),
  ),
});
export type PhonesForCalls = z.infer<typeof phonesForCallsSchema>;

/** A phone offers or withdraws only itself, and may say which one is the usual one. */
export const phonesForCallsUpdateSchema = z.strictObject({
  expectedRevision: z.number().int(),
  callsFromHere: z.boolean().optional(),
  usual: phonesForCallsSchema.shape.usual.optional(),
});
export type PhonesForCallsUpdate = z.infer<typeof phonesForCallsUpdateSchema>;

/**
 * Authoritative cellular call state event emitted strictly from Android `InCallService` /
 * `TelephonyCallback` cellular call lifecycle (never from USB audio endpoint activity).
 */
export const phoneLineCallStateEventSchema = z
  .object({
    callId: phoneLineIdSchema.nullable(),
    state: phoneLineCallStateSchema,
    direction: phoneLineCallDirectionSchema.nullable(),
    callerNumber: e164PhoneNumberSchema.nullable(),
    audioRoute: phoneLineAudioRouteFieldSchema.optional(),
    hasDialerRole: z.boolean(),
    usbHeadsetConnected: z.boolean(),
    nativeAudio: phoneLineNativeAudioStatusSchema.nullable().optional(),
    /** Optional monotonic per-device sequence number used to discard out-of-order uploads. */
    sequence: z.number().int().nonnegative().optional(),
    /** Also on the idle state that follows, because that can overtake the end of the call. */
    callEnd: phoneLineCallEndSchema.optional(),
    timestamp: z.iso.datetime({ offset: true }),
  })
  .strict();

export type PhoneLineCallStateEvent = z.infer<typeof phoneLineCallStateEventSchema>;

const phoneLineCommandBaseFields = {
  commandId: phoneLineIdSchema,
  issuedAt: z.iso.datetime({ offset: true }),
};

const phoneLineReasonSchema = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine((value) => !hasControlChars(value), "Reason must not contain control characters");

export const phoneLineAnswerCommandSchema = z
  .object({
    ...phoneLineCommandBaseFields,
    type: z.literal("answer"),
    callId: phoneLineIdSchema.optional(),
  })
  .strict();

export const phoneLineEndCallCommandSchema = z
  .object({
    ...phoneLineCommandBaseFields,
    type: z.literal("end_call"),
    callId: phoneLineIdSchema.optional(),
    reason: phoneLineReasonSchema.optional(),
  })
  .strict();

export const phoneLinePlaceCallCommandSchema = z
  .object({
    ...phoneLineCommandBaseFields,
    type: z.literal("place_call"),
    phoneNumber: e164PhoneNumberSchema,
  })
  .strict();

/**
 * The way key presses left the phone. `network_key`: the phone's own dialling, carried apart from the
 * call audio. `audio_tone`: a tone in the call audio, which speech processing on the way can damage.
 * Neither reports back, so this never says that the other end recognized a key.
 */
export const phoneLineDtmfSentAsSchema = z.enum(["network_key", "audio_tone"]);

export type PhoneLineDtmfSentAs = z.infer<typeof phoneLineDtmfSentAsSchema>;

/**
 * Asks for a tone where the phone would press a key, for a second try. A call whose audio does not run
 * through Overseer still gets key presses, and an app that does not know this field sends as before.
 */
const phoneLineDtmfSendAsSchema = phoneLineDtmfSentAsSchema.extract(["audio_tone"]);

export const phoneLineSendDtmfCommandSchema = z
  .object({
    ...phoneLineCommandBaseFields,
    type: z.literal("send_dtmf"),
    callId: phoneLineIdSchema.optional(),
    digits: z.string().regex(PHONE_LINE_DTMF_PATTERN),
    pauseMs: z
      .number()
      .int()
      .min(PHONE_LINE_MIN_DTMF_PAUSE_MS)
      .max(PHONE_LINE_MAX_DTMF_PAUSE_MS)
      .optional(),
    sendAs: phoneLineDtmfSendAsSchema.optional(),
  })
  .strict();

export const phoneLineRouteAudioCommandSchema = z
  .object({
    ...phoneLineCommandBaseFields,
    type: z.literal("route_audio"),
    route: phoneLineTargetAudioRouteSchema.default("usb_headset"),
  })
  .strict();

export const phoneLineTakeOverCommandSchema = z
  .object({
    ...phoneLineCommandBaseFields,
    type: z.literal("take_over"),
    callId: phoneLineIdSchema.optional(),
    reason: phoneLineReasonSchema.optional(),
  })
  .strict();

export const phoneLineCallCommandSchema = z.discriminatedUnion("type", [
  phoneLineAnswerCommandSchema,
  phoneLineEndCallCommandSchema,
  phoneLinePlaceCallCommandSchema,
  phoneLineSendDtmfCommandSchema,
  phoneLineRouteAudioCommandSchema,
  phoneLineTakeOverCommandSchema,
]);

export type PhoneLineCallCommand = z.infer<typeof phoneLineCallCommandSchema>;

export const phoneLineCallCommandRequestSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("answer"),
      callId: phoneLineIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("end_call"),
      callId: phoneLineIdSchema.optional(),
      reason: phoneLineReasonSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("place_call"),
      phoneNumber: e164PhoneNumberSchema,
      targetDeviceRole: phoneLineOutboundDeviceRoleSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("send_dtmf"),
      callId: phoneLineIdSchema.optional(),
      digits: z.string().regex(PHONE_LINE_DTMF_PATTERN),
      pauseMs: z
        .number()
        .int()
        .min(PHONE_LINE_MIN_DTMF_PAUSE_MS)
        .max(PHONE_LINE_MAX_DTMF_PAUSE_MS)
        .optional(),
      sendAs: phoneLineDtmfSendAsSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("route_audio"),
      route: phoneLineTargetAudioRouteSchema.default("usb_headset"),
    })
    .strict(),
  z
    .object({
      type: z.literal("take_over"),
      callId: phoneLineIdSchema.optional(),
      reason: phoneLineReasonSchema.optional(),
    })
    .strict(),
]);

export type PhoneLineCallCommandRequest = z.infer<typeof phoneLineCallCommandRequestSchema>;

export const phoneLineCallCommandAckSchema = z
  .object({
    commandId: phoneLineIdSchema,
    ok: z.boolean(),
    error: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine((value) => !hasControlChars(value), "Error must not contain control characters")
      .optional(),
    /** `line_busy`: another call has the phone, so it did not dial and can be asked again later. */
    code: z.enum(["line_busy"]).optional(),
    callId: phoneLineIdSchema.optional(),
    dtmfDigitsSent: z.string().regex(PHONE_LINE_DTMF_PATTERN).optional(),
    dtmfSentAs: phoneLineDtmfSentAsSchema.optional(),
    timestamp: z.iso.datetime({ offset: true }),
  })
  .strict();

export type PhoneLineCallCommandAck = z.infer<typeof phoneLineCallCommandAckSchema>;

export const phoneLineControlSnapshotSchema = z
  .object({
    connected: z.boolean(),
    deviceId: z.string().min(1).max(128).nullable(),
    callState: phoneLineCallStateEventSchema.nullable(),
    updatedAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict();

export type PhoneLineControlSnapshot = z.infer<typeof phoneLineControlSnapshotSchema>;

export function phoneLineAutoAnswerDelayMs(answerRingDelay: number): number {
  if (!Number.isFinite(answerRingDelay) || answerRingDelay <= 0) return 0;
  return Math.min(Math.trunc(answerRingDelay), 10) * PHONE_LINE_RING_DURATION_MS;
}
