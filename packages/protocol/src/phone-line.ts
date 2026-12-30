import { z } from "zod";

export const E164_PHONE_NUMBER_PATTERN = /^\+[1-9]\d{6,14}$/;
export const DEFAULT_OWNER_PHONE_NUMBER = "+34669910242" as const;
export const PHONE_LINE_MAX_OWNER_NUMBERS = 8 as const;
export const PHONE_LINE_PASSPHRASE_MIN_LENGTH = 4 as const;
export const PHONE_LINE_PASSPHRASE_MAX_LENGTH = 128 as const;
export const PHONE_LINE_MIN_ANSWER_RING_DELAY = 0 as const;
export const PHONE_LINE_MAX_ANSWER_RING_DELAY = 10 as const;
export const PHONE_LINE_AUDIO_BACKENDS = ["auto", "native", "vocalis"] as const;
export const PHONE_LINE_NATIVE_AUDIO_MODES = ["priv_app", "shizuku", "unavailable"] as const;
export const PHONE_LINE_NATIVE_AUDIO_TX_STRATEGIES = [
  "usage_media_incall_music",
  "usage_call_assistant",
] as const;
export const PHONE_LINE_OUTBOUND_DEVICE_ROLES = [
  "auto",
  "full_line",
  "outbound_companion",
] as const;
export const PHONE_LINE_DEVICE_ROLES = ["full_line", "outbound_companion", "disabled"] as const;

export const phoneLineAudioBackendSchema = z.enum(PHONE_LINE_AUDIO_BACKENDS);
export type PhoneLineAudioBackend = z.infer<typeof phoneLineAudioBackendSchema>;

export const phoneLineOutboundDeviceRoleSchema = z.enum(PHONE_LINE_OUTBOUND_DEVICE_ROLES);
export type PhoneLineOutboundDeviceRole = z.infer<typeof phoneLineOutboundDeviceRoleSchema>;

export const phoneLineDeviceRoleSchema = z.enum(PHONE_LINE_DEVICE_ROLES);
export type PhoneLineDeviceRole = z.infer<typeof phoneLineDeviceRoleSchema>;

export const phoneLineNativeAudioModeSchema = z.enum(PHONE_LINE_NATIVE_AUDIO_MODES);
export type PhoneLineNativeAudioMode = z.infer<typeof phoneLineNativeAudioModeSchema>;

export const phoneLineNativeAudioTxStrategySchema = z.enum(PHONE_LINE_NATIVE_AUDIO_TX_STRATEGIES);
export type PhoneLineNativeAudioTxStrategy = z.infer<typeof phoneLineNativeAudioTxStrategySchema>;

export const phoneLineNativeAudioStatusSchema = z
  .object({
    mode: phoneLineNativeAudioModeSchema,
    available: z.boolean(),
    active: z.boolean(),
    audioBackend: phoneLineAudioBackendSchema.optional(),
    reason: z.string().trim().max(240).nullable().optional(),
    txStrategy: phoneLineNativeAudioTxStrategySchema.nullable().optional(),
  })
  .strict();
export type PhoneLineNativeAudioStatus = z.infer<typeof phoneLineNativeAudioStatusSchema>;

const phoneLinePersonaIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const phoneLineVoiceIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const hasControlChars = (value: string) => /[\r\n\0\p{Cc}]/u.test(value);
const hasReservedDelimiter = (value: string) =>
  value.toLowerCase().includes("[overseer_context_snapshot");
const phoneLineSurnameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((value) => !hasControlChars(value), "Surname must not contain control characters")
  .refine((value) => !hasReservedDelimiter(value), "Surname contains a reserved delimiter");
const phoneLinePaCalendarNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((value) => !hasControlChars(value), "Calendar name must not contain control characters");
const phoneLinePaCalendarIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\s\p{Cc}/%]+$/u, "Calendar ID contains unsupported characters")
  .refine((value) => value !== "." && value !== "..", "Calendar ID must not be a path segment")
  .refine((value) => value.toLowerCase() !== "primary", "PA Calendar ID must never be primary");
const phoneLineDeviceIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !hasControlChars(value), "Device ID must not contain control characters");

export const e164PhoneNumberSchema = z
  .string()
  .trim()
  .regex(E164_PHONE_NUMBER_PATTERN, "Phone number must be strict E.164 (for example +34669910242)");

const ownerPhoneNumbersSchema = z
  .array(e164PhoneNumberSchema)
  .max(PHONE_LINE_MAX_OWNER_NUMBERS)
  .transform((numbers) => [...new Set(numbers)]);

const normalizedSpokenAlnumLength = (value: string) =>
  value
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, "").length;

export const phoneLinePassphraseInputSchema = z
  .string()
  .trim()
  .min(PHONE_LINE_PASSPHRASE_MIN_LENGTH)
  .max(PHONE_LINE_PASSPHRASE_MAX_LENGTH)
  .refine((value) => !value.includes("\0"), "Passphrase must not contain NUL bytes")
  .refine(
    (value) => normalizedSpokenAlnumLength(value) >= PHONE_LINE_PASSPHRASE_MIN_LENGTH,
    `Passphrase must contain at least ${PHONE_LINE_PASSPHRASE_MIN_LENGTH} letters or numbers`,
  );

export const DEFAULT_PHONE_LINE_SETTINGS = {
  inboundPersonaId: "marta-public",
  inboundVoice: null,
  outboundPersonaId: "marta-public",
  outboundVoice: null,
  martaSurname: "Serrano",
  kateSurname: "Vance",
  ownerPhoneNumbers: [DEFAULT_OWNER_PHONE_NUMBER],
  ownerNumberTestBypass: false,
  askOwnerPassphrase: false,
  paCalendarName: "PA Calendar",
  paCalendarId: null,
  answerRingDelay: 2,
  audioBackend: "auto",
  fullLineDeviceId: null,
  outboundCompanionDeviceId: null,
  defaultOutboundDeviceRole: "auto",
  recordPhoneCalls: false,
  allowBluetoothListenIn: false,
} as const;

/**
 * Sanitized Phone Line settings snapshot returned by `GET` and `PUT /v1/settings/phone-line`.
 * Never includes a plaintext passphrase; `hasOwnerPassphrase` reports whether one is configured.
 */
export const phoneLineSettingsSchema = z
  .object({
    revision: z.number().int().min(1),
    inboundPersonaId: phoneLinePersonaIdSchema.default(
      DEFAULT_PHONE_LINE_SETTINGS.inboundPersonaId,
    ),
    inboundVoice: phoneLineVoiceIdSchema
      .nullable()
      .default(DEFAULT_PHONE_LINE_SETTINGS.inboundVoice),
    outboundPersonaId: phoneLinePersonaIdSchema.default(
      DEFAULT_PHONE_LINE_SETTINGS.outboundPersonaId,
    ),
    outboundVoice: phoneLineVoiceIdSchema
      .nullable()
      .default(DEFAULT_PHONE_LINE_SETTINGS.outboundVoice),
    martaSurname: phoneLineSurnameSchema.default(DEFAULT_PHONE_LINE_SETTINGS.martaSurname),
    kateSurname: phoneLineSurnameSchema.default(DEFAULT_PHONE_LINE_SETTINGS.kateSurname),
    ownerPhoneNumbers: ownerPhoneNumbersSchema.default([
      ...DEFAULT_PHONE_LINE_SETTINGS.ownerPhoneNumbers,
    ]),
    ownerNumberTestBypass: z.boolean().default(DEFAULT_PHONE_LINE_SETTINGS.ownerNumberTestBypass),
    /**
     * Off: a call from an owner number is the owner's from its first word. The service leaves it out
     * then, as an app from before this setting refuses an answer that has it.
     */
    askOwnerPassphrase: z.boolean().optional(),
    paCalendarName: phoneLinePaCalendarNameSchema.default(
      DEFAULT_PHONE_LINE_SETTINGS.paCalendarName,
    ),
    paCalendarId: phoneLinePaCalendarIdSchema
      .nullable()
      .default(DEFAULT_PHONE_LINE_SETTINGS.paCalendarId),
    answerRingDelay: z
      .number()
      .int()
      .min(PHONE_LINE_MIN_ANSWER_RING_DELAY)
      .max(PHONE_LINE_MAX_ANSWER_RING_DELAY)
      .default(DEFAULT_PHONE_LINE_SETTINGS.answerRingDelay),
    audioBackend: phoneLineAudioBackendSchema.default(DEFAULT_PHONE_LINE_SETTINGS.audioBackend),
    fullLineDeviceId: phoneLineDeviceIdSchema
      .nullable()
      .default(DEFAULT_PHONE_LINE_SETTINGS.fullLineDeviceId),
    outboundCompanionDeviceId: phoneLineDeviceIdSchema
      .nullable()
      .default(DEFAULT_PHONE_LINE_SETTINGS.outboundCompanionDeviceId),
    defaultOutboundDeviceRole: phoneLineOutboundDeviceRoleSchema.default(
      DEFAULT_PHONE_LINE_SETTINGS.defaultOutboundDeviceRole,
    ),
    recordPhoneCalls: z.boolean().optional(),
    recordingUnavailable: z.boolean().optional(),
    allowBluetoothListenIn: z.boolean().default(DEFAULT_PHONE_LINE_SETTINGS.allowBluetoothListenIn),
    hasOwnerPassphrase: z.boolean(),
    routing: z
      .strictObject({
        environmentFullLineDeviceId: phoneLineDeviceIdSchema.nullable(),
        unavailable: z.array(phoneLineDeviceIdSchema),
        pendingDeviceId: z.uuid().optional(),
        replaceableDeviceId: z.uuid().optional(),
        choices: z.array(
          z.strictObject({
            deviceId: z.uuid(),
            displayName: z.string(),
            verified: z.boolean(),
          }),
        ),
      })
      .optional(),
  })
  .strict();

export const phoneLineChoiceSchema = z.strictObject({
  replaceDeviceId: z.uuid().optional(),
  expectedRevision: z.number().int().positive(),
  deviceId: z.uuid(),
});

export type MainPhoneChoice = z.infer<typeof phoneLineChoiceSchema>;
export type PhoneLineSettings = z.infer<typeof phoneLineSettingsSchema>;

/**
 * Request body for `PUT /v1/settings/phone-line`.
 * `ownerPassphrase`: non-empty string (4..128 chars) sets/rotates it, `null` clears it,
 * and `undefined` leaves the existing encrypted passphrase untouched.
 */
export const phoneLineSettingsUpdateSchema = z
  .object({
    expectedRevision: z.number().int().min(1),
    inboundPersonaId: phoneLinePersonaIdSchema,
    inboundVoice: phoneLineVoiceIdSchema.nullable(),
    outboundPersonaId: phoneLinePersonaIdSchema,
    outboundVoice: phoneLineVoiceIdSchema.nullable(),
    martaSurname: phoneLineSurnameSchema,
    kateSurname: phoneLineSurnameSchema,
    ownerPhoneNumbers: ownerPhoneNumbersSchema,
    ownerNumberTestBypass: z.boolean(),
    askOwnerPassphrase: z.boolean().optional(),
    paCalendarName: phoneLinePaCalendarNameSchema,
    paCalendarId: phoneLinePaCalendarIdSchema.nullable(),
    answerRingDelay: z
      .number()
      .int()
      .min(PHONE_LINE_MIN_ANSWER_RING_DELAY)
      .max(PHONE_LINE_MAX_ANSWER_RING_DELAY),
    audioBackend: phoneLineAudioBackendSchema.optional(),
    fullLineDeviceId: phoneLineDeviceIdSchema.nullable().optional(),
    outboundCompanionDeviceId: phoneLineDeviceIdSchema.nullable().optional(),
    defaultOutboundDeviceRole: phoneLineOutboundDeviceRoleSchema.optional(),
    recordPhoneCalls: z.boolean().optional(),
    allowBluetoothListenIn: z.boolean().optional(),
    ownerPassphrase: z.union([phoneLinePassphraseInputSchema, z.null()]).optional(),
  })
  .strict();

export type PhoneLineSettingsUpdate = z.infer<typeof phoneLineSettingsUpdateSchema>;

export const PHONE_LINE_WHISPER_MAX_CHARS = 1000 as const;
export const PHONE_LINE_HANGUP_REASON_MAX_CHARS = 240 as const;

export const phoneLineCallPhaseSchema = z.enum(["idle", "ringing", "dialing", "active", "ending"]);
export type PhoneLineCallPhase = z.infer<typeof phoneLineCallPhaseSchema>;

export const phoneLineAuthStateSchema = z.enum([
  "external_public",
  "owner_locked",
  "owner_unlocked",
]);
export type PhoneLineAuthState = z.infer<typeof phoneLineAuthStateSchema>;

const livePhoneCallDirectionSchema = z.enum(["inbound", "outbound"]);

export const phoneLineTranscriptEntrySchema = z
  .object({
    id: z.string().min(1).max(160),
    role: z.enum(["caller", "assistant", "whisper", "system"]),
    text: z.string().max(8000),
    createdAt: z.string().min(1).max(64),
    sequence: z.number().int().min(0).optional(),
  })
  .strict();
export type PhoneLineTranscriptEntry = z.infer<typeof phoneLineTranscriptEntrySchema>;

export const vocalisHealthSummarySchema = z
  .object({
    status: z.enum(["connected", "connecting", "reconnecting", "disconnected", "error"]),
    usbAudioState: z.enum(["idle", "active"]).optional(),
    usingCachedIp: z.boolean().optional(),
    reconnectCount: z.number().int().min(0).optional(),
    lastError: z.string().max(500).nullable().optional(),
  })
  .strict();
export type VocalisHealthSummary = z.infer<typeof vocalisHealthSummarySchema>;

/**
 * Live phone-call monitoring snapshot returned by `GET /v1/phone-line/active-call` and the
 * `phone_line.active_call.snapshot` control-socket response.
 * Transcript entries are already passphrase-scrubbed by `overseerd`, and `recordCalls` reflects this call’s initial setting.
 */
export const activePhoneCallSnapshotSchema = z
  .object({
    active: z.boolean(),
    sessionId: z.string().min(1).max(160).nullable(),
    phase: phoneLineCallPhaseSchema,
    callerNumber: z.string().max(64).nullable(),
    callDirection: livePhoneCallDirectionSchema.nullable(),
    personaId: z.string().max(64).nullable(),
    personaDisplayName: z.string().max(128).nullable(),
    authState: phoneLineAuthStateSchema.nullable(),
    startedAt: z.string().max(64).nullable(),
    transcript: z.array(phoneLineTranscriptEntrySchema).max(200),
    vocalis: vocalisHealthSummarySchema,
    nativeAudio: phoneLineNativeAudioStatusSchema.nullable().optional(),
    audioBackend: phoneLineAudioBackendSchema.optional(),
    recordCalls: z.boolean(),
  })
  .strict();
export type ActivePhoneCallSnapshot = z.infer<typeof activePhoneCallSnapshotSchema>;

const hasWhisperForbiddenChars = (value: string) => /[\r\n\0\u2028\u2029\p{Cc}\p{Cf}]/u.test(value);

export const phoneLineWhisperRequestSchema = z
  .object({
    instruction: z
      .string()
      .trim()
      .min(1, "Whisper instruction must not be empty")
      .max(PHONE_LINE_WHISPER_MAX_CHARS)
      .refine(
        (value) => !hasWhisperForbiddenChars(value),
        "Whisper instruction must not contain control characters",
      )
      .refine(
        (value) => !hasReservedDelimiter(value),
        "Whisper instruction contains a reserved delimiter",
      ),
    sessionId: z.string().trim().min(1).max(160).optional(),
  })
  .strict();
export type PhoneLineWhisperRequest = z.infer<typeof phoneLineWhisperRequestSchema>;

export const phoneLineWhisperResponseSchema = z
  .object({
    ok: z.boolean(),
    sessionId: z.string().min(1).max(160).optional(),
    delivered: z.boolean().optional(),
    reason: z.string().max(500).optional(),
  })
  .strict();
export type PhoneLineWhisperResponse = z.infer<typeof phoneLineWhisperResponseSchema>;

export const phoneLineHangupRequestSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(PHONE_LINE_HANGUP_REASON_MAX_CHARS)
      .refine(
        (value) => !hasControlChars(value),
        "Hangup reason must not contain control characters",
      )
      .optional(),
    sessionId: z.string().trim().min(1).max(160).optional(),
  })
  .strict();
export type PhoneLineHangupRequest = z.infer<typeof phoneLineHangupRequestSchema>;

export const phoneLineHangupResponseSchema = z
  .object({
    ok: z.boolean(),
    sessionId: z.string().min(1).max(160).optional(),
    ended: z.boolean().optional(),
    reason: z.string().max(500).optional(),
  })
  .strict();
export type PhoneLineHangupResponse = z.infer<typeof phoneLineHangupResponseSchema>;

export const phoneLineTakeOverRequestSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(PHONE_LINE_HANGUP_REASON_MAX_CHARS)
      .refine(
        (value) => !hasControlChars(value),
        "Take over reason must not contain control characters",
      )
      .optional(),
    sessionId: z.string().trim().min(1).max(160).optional(),
  })
  .strict();
export type PhoneLineTakeOverRequest = z.infer<typeof phoneLineTakeOverRequestSchema>;

export const phoneLineTakeOverResponseSchema = z
  .object({
    ok: z.boolean(),
    sessionId: z.string().min(1).max(160).optional(),
    takenOver: z.boolean().optional(),
    reason: z.string().max(500).optional(),
  })
  .strict();
export type PhoneLineTakeOverResponse = z.infer<typeof phoneLineTakeOverResponseSchema>;

export const phoneLineLiveWsGetCommandSchema = z
  .object({
    type: z.literal("phone_line.active_call.get"),
    requestId: z.string().trim().min(1).max(128),
  })
  .strict();
export type PhoneLineLiveWsGetCommand = z.infer<typeof phoneLineLiveWsGetCommandSchema>;

export const phoneLineLiveWsWhisperCommandSchema = z
  .object({
    type: z.literal("phone_line.active_call.whisper"),
    requestId: z.string().trim().min(1).max(128),
    instruction: phoneLineWhisperRequestSchema.shape.instruction,
    sessionId: z.string().trim().min(1).max(160).optional(),
  })
  .strict();
export type PhoneLineLiveWsWhisperCommand = z.infer<typeof phoneLineLiveWsWhisperCommandSchema>;

export const phoneLineLiveWsHangupCommandSchema = z
  .object({
    type: z.literal("phone_line.active_call.hangup"),
    requestId: z.string().trim().min(1).max(128),
    reason: phoneLineHangupRequestSchema.shape.reason,
    sessionId: z.string().trim().min(1).max(160).optional(),
  })
  .strict();
export type PhoneLineLiveWsHangupCommand = z.infer<typeof phoneLineLiveWsHangupCommandSchema>;

export const phoneLineLiveWsTakeOverCommandSchema = z
  .object({
    type: z.literal("phone_line.active_call.take_over"),
    requestId: z.string().trim().min(1).max(128),
    reason: phoneLineTakeOverRequestSchema.shape.reason,
    sessionId: z.string().trim().min(1).max(160).optional(),
  })
  .strict();
export type PhoneLineLiveWsTakeOverCommand = z.infer<typeof phoneLineLiveWsTakeOverCommandSchema>;

export type PhoneLineLiveWsCommand =
  | PhoneLineLiveWsGetCommand
  | PhoneLineLiveWsWhisperCommand
  | PhoneLineLiveWsHangupCommand
  | PhoneLineLiveWsTakeOverCommand;

export const phoneLineLiveWsResponseEventSchema = z
  .object({
    type: z.literal("phone_line.active_call.response"),
    requestId: z.string().trim().min(1).max(128),
    action: z.enum(["get", "whisper", "hangup", "take_over"]),
    ok: z.boolean(),
    snapshot: activePhoneCallSnapshotSchema.optional(),
    whisper: phoneLineWhisperResponseSchema.optional(),
    hangup: phoneLineHangupResponseSchema.optional(),
    takeOver: phoneLineTakeOverResponseSchema.optional(),
    reason: z.string().max(500).optional(),
  })
  .strict();
export type PhoneLineLiveWsResponseEvent = z.infer<typeof phoneLineLiveWsResponseEventSchema>;
