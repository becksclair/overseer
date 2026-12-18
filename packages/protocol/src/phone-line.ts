import { z } from "zod";

export const E164_PHONE_NUMBER_PATTERN = /^\+[1-9]\d{6,14}$/;
export const DEFAULT_OWNER_PHONE_NUMBER = "+34669910242" as const;
export const PHONE_LINE_MAX_OWNER_NUMBERS = 8 as const;
export const PHONE_LINE_PASSPHRASE_MIN_LENGTH = 4 as const;
export const PHONE_LINE_PASSPHRASE_MAX_LENGTH = 128 as const;
export const PHONE_LINE_MIN_ANSWER_RING_DELAY = 0 as const;
export const PHONE_LINE_MAX_ANSWER_RING_DELAY = 10 as const;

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
  .max(128)
  .refine((value) => !hasControlChars(value), "Calendar name must not contain control characters");
const phoneLinePaCalendarIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((value) => !hasControlChars(value), "Calendar ID must not contain control characters");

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
  paCalendarName: "PA Calendar",
  paCalendarId: null,
  answerRingDelay: 2,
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
    hasOwnerPassphrase: z.boolean(),
  })
  .strict();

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
    paCalendarName: phoneLinePaCalendarNameSchema,
    paCalendarId: phoneLinePaCalendarIdSchema.nullable(),
    answerRingDelay: z
      .number()
      .int()
      .min(PHONE_LINE_MIN_ANSWER_RING_DELAY)
      .max(PHONE_LINE_MAX_ANSWER_RING_DELAY),
    ownerPassphrase: z.union([phoneLinePassphraseInputSchema, z.null()]).optional(),
  })
  .strict();

export type PhoneLineSettingsUpdate = z.infer<typeof phoneLineSettingsUpdateSchema>;
