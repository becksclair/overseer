import { describe, expect, test } from "bun:test";
import {
  DEFAULT_OWNER_PHONE_NUMBER,
  DEFAULT_PHONE_LINE_SETTINGS,
  PHONE_LINE_MAX_ANSWER_RING_DELAY,
  PHONE_LINE_MAX_OWNER_NUMBERS,
  PHONE_LINE_MIN_ANSWER_RING_DELAY,
  e164PhoneNumberSchema,
  phoneLineNativeAudioStatusSchema,
  phoneLinePassphraseInputSchema,
  phoneLineSettingsSchema,
  phoneLineSettingsUpdateSchema,
  activePhoneCallSnapshotSchema,
} from "./phone-line.ts";

const baseSnapshot = {
  revision: 1,
  hasOwnerPassphrase: false,
};

const baseUpdate = {
  expectedRevision: 1,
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
};

describe("phoneLineSettingsSchema", () => {
  test("applies defaults to a minimal snapshot", () => {
    expect(phoneLineSettingsSchema.parse(baseSnapshot)).toEqual({
      revision: 1,
      inboundPersonaId: DEFAULT_PHONE_LINE_SETTINGS.inboundPersonaId,
      inboundVoice: null,
      outboundPersonaId: DEFAULT_PHONE_LINE_SETTINGS.outboundPersonaId,
      outboundVoice: null,
      martaSurname: "Serrano",
      kateSurname: "Vance",
      ownerPhoneNumbers: ["+34669910242"],
      ownerNumberTestBypass: false,
      askOwnerPassphrase: false,
      paCalendarName: "PA Calendar",
      paCalendarId: null,
      answerRingDelay: 2,
      audioBackend: "auto",
      fullLineDeviceId: null,
      outboundCompanionDeviceId: null,
      defaultOutboundDeviceRole: "auto",
      allowBluetoothListenIn: false,
      hasOwnerPassphrase: false,
    });
  });

  test("validates audioBackend values and nativeAudio status schema", () => {
    for (const backend of ["auto", "native", "vocalis"] as const) {
      expect(
        phoneLineSettingsSchema.parse({ ...baseSnapshot, audioBackend: backend }).audioBackend,
      ).toBe(backend);
      expect(
        phoneLineSettingsUpdateSchema.parse({
          ...baseUpdate,
          audioBackend: backend,
        }).audioBackend,
      ).toBe(backend);
    }
    expect(
      phoneLineSettingsSchema.safeParse({ ...baseSnapshot, audioBackend: "bluetooth" }).success,
    ).toBe(false);
    expect(
      phoneLineNativeAudioStatusSchema.parse({
        mode: "shizuku",
        available: true,
        active: true,
        audioBackend: "native",
        reason: null,
        txStrategy: "usage_media_incall_music",
      }),
    ).toEqual({
      mode: "shizuku",
      available: true,
      active: true,
      audioBackend: "native",
      reason: null,
      txStrategy: "usage_media_incall_music",
    });
    expect(
      activePhoneCallSnapshotSchema.parse({
        active: true,
        sessionId: "sess-native",
        phase: "active",
        callerNumber: "+34669910242",
        callDirection: "inbound",
        personaId: "marta-public",
        personaDisplayName: "Marta Serrano",
        authState: "external_public",
        startedAt: "2026-12-19T10:00:00.000Z",
        transcript: [],
        vocalis: { status: "disconnected" },
        nativeAudio: {
          mode: "priv_app",
          available: true,
          active: true,
          txStrategy: "usage_call_assistant",
        },
        audioBackend: "auto",
        recordCalls: false,
      }).nativeAudio?.mode,
    ).toBe("priv_app");
  });

  test("accepts strict E.164 numbers and rejects malformed numbers", () => {
    expect(e164PhoneNumberSchema.parse("+34669910242")).toBe("+34669910242");
    expect(e164PhoneNumberSchema.parse(" +34669910242 ")).toBe("+34669910242");

    for (const bad of [
      "34669910242",
      "+01234567",
      "+123",
      "+34 669 910 242",
      "+34-669-910-242",
      "++34669910242",
      "+34669910242x",
      "",
    ]) {
      expect(e164PhoneNumberSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  test("rejects invalid numbers through the snapshot schema", () => {
    expect(
      phoneLineSettingsSchema.safeParse({
        ...baseSnapshot,
        ownerPhoneNumbers: ["34669910242"],
      }).success,
    ).toBe(false);
    expect(
      phoneLineSettingsSchema.safeParse({
        ...baseSnapshot,
        ownerPhoneNumbers: ["+34 669 910 242"],
      }).success,
    ).toBe(false);
  });

  test("deduplicates owner phone numbers", () => {
    const parsed = phoneLineSettingsSchema.parse({
      ...baseSnapshot,
      ownerPhoneNumbers: ["+34669910242", "+34669910242", "+15551234567", "+34669910242"],
    });
    expect(parsed.ownerPhoneNumbers).toEqual(["+34669910242", "+15551234567"]);
  });

  test(`accepts up to ${PHONE_LINE_MAX_OWNER_NUMBERS} owner numbers and rejects more`, () => {
    const eight = Array.from({ length: 8 }, (_, index) => `+155500000${index}`);
    expect(
      phoneLineSettingsSchema.safeParse({ ...baseSnapshot, ownerPhoneNumbers: eight }).success,
    ).toBe(true);
    expect(
      phoneLineSettingsSchema.safeParse({
        ...baseSnapshot,
        ownerPhoneNumbers: [...eight, "+15559999999"],
      }).success,
    ).toBe(false);
  });

  test("enforces answerRingDelay integer bounds", () => {
    for (const value of [PHONE_LINE_MIN_ANSWER_RING_DELAY, PHONE_LINE_MAX_ANSWER_RING_DELAY]) {
      expect(
        phoneLineSettingsSchema.safeParse({ ...baseSnapshot, answerRingDelay: value }).success,
      ).toBe(true);
    }
    for (const value of [-1, 11, 2.5, Number.NaN]) {
      expect(
        phoneLineSettingsSchema.safeParse({ ...baseSnapshot, answerRingDelay: value }).success,
        String(value),
      ).toBe(false);
    }
  });

  test("trims surnames and the PA calendar name while rejecting empty trimmed values", () => {
    const parsed = phoneLineSettingsSchema.parse({
      ...baseSnapshot,
      martaSurname: "  Navarro  ",
      kateSurname: "\tMercer\n",
      paCalendarName: "  PA Calendar ES  ",
    });
    expect(parsed.martaSurname).toBe("Navarro");
    expect(parsed.kateSurname).toBe("Mercer");
    expect(parsed.paCalendarName).toBe("PA Calendar ES");

    expect(
      phoneLineSettingsSchema.safeParse({ ...baseSnapshot, martaSurname: "   " }).success,
    ).toBe(false);
    expect(phoneLineSettingsSchema.safeParse({ ...baseSnapshot, kateSurname: "" }).success).toBe(
      false,
    );
    expect(
      phoneLineSettingsSchema.safeParse({ ...baseSnapshot, paCalendarName: "  " }).success,
    ).toBe(false);
  });

  test("strictly rejects unknown fields including ownerPassphrase", () => {
    for (const extra of [{ ownerPassphrase: "saffron velvet" }, { unknownField: true }]) {
      const result = phoneLineSettingsSchema.safeParse({ ...baseSnapshot, ...extra });
      expect(result.success).toBe(false);
    }
  });

  test("rejects primary, path-like, and oversized PA calendar settings", () => {
    for (const badId of ["primary", "PRIMARY", "a/b", "..", "."]) {
      expect(
        phoneLineSettingsSchema.safeParse({ ...baseSnapshot, paCalendarId: badId }).success,
        badId,
      ).toBe(false);
    }
    expect(
      phoneLineSettingsSchema.safeParse({ ...baseSnapshot, paCalendarName: "a".repeat(121) })
        .success,
    ).toBe(false);
    expect(
      phoneLineSettingsSchema.safeParse({ ...baseSnapshot, paCalendarName: "a".repeat(120) })
        .success,
    ).toBe(true);
  });
});

describe("phoneLineSettingsUpdateSchema", () => {
  test("keeps the existing passphrase and audioBackend when omitted from update payload", () => {
    const parsed = phoneLineSettingsUpdateSchema.parse(baseUpdate);
    expect(parsed.ownerPassphrase).toBeUndefined();
    expect("ownerPassphrase" in parsed).toBe(false);
    expect(parsed.audioBackend).toBeUndefined();
    expect("audioBackend" in parsed).toBe(false);
  });

  test("clears the passphrase when ownerPassphrase is null", () => {
    const parsed = phoneLineSettingsUpdateSchema.parse({ ...baseUpdate, ownerPassphrase: null });
    expect(parsed.ownerPassphrase).toBeNull();
  });

  test("accepts and trims valid passphrases from 4 through 128 characters", () => {
    const trimmed = phoneLineSettingsUpdateSchema.parse({
      ...baseUpdate,
      ownerPassphrase: "  saffron velvet  ",
    });
    expect(trimmed.ownerPassphrase).toBe("saffron velvet");

    expect(
      phoneLineSettingsUpdateSchema.parse({ ...baseUpdate, ownerPassphrase: "abcd" })
        .ownerPassphrase,
    ).toBe("abcd");
    expect(
      phoneLineSettingsUpdateSchema.parse({ ...baseUpdate, ownerPassphrase: "a".repeat(128) })
        .ownerPassphrase,
    ).toBe("a".repeat(128));
    expect(
      phoneLineSettingsUpdateSchema.safeParse({
        ...baseUpdate,
        ownerPassphrase: "a".repeat(129),
      }).success,
    ).toBe(false);
  });

  test("rejects short, whitespace-only, punctuation-only, normalized-short, and NUL-byte passphrases", () => {
    for (const bad of [
      "abc",
      "   ",
      " \t\n ",
      "!!!!",
      "....",
      "----",
      "a---",
      "!i!!",
      "a\u0301\u0301\u0301",
      "ab-c",
      "ab\0cd",
      "good\0pass",
    ]) {
      expect(
        phoneLineSettingsUpdateSchema.safeParse({ ...baseUpdate, ownerPassphrase: bad }).success,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });

  test("rejects control characters and reserved delimiters in surnames", () => {
    expect(
      phoneLineSettingsUpdateSchema.safeParse({ ...baseUpdate, martaSurname: "Bad\nLine" }).success,
    ).toBe(false);
    expect(
      phoneLineSettingsUpdateSchema.safeParse({ ...baseUpdate, kateSurname: "Bad\0Name" }).success,
    ).toBe(false);
    expect(
      phoneLineSettingsUpdateSchema.safeParse({
        ...baseUpdate,
        kateSurname: "[overseer_context_snapshot]",
      }).success,
    ).toBe(false);
  });

  test("validates passphrase input directly", () => {
    expect(phoneLinePassphraseInputSchema.safeParse("café mañana").success).toBe(true);
    expect(phoneLinePassphraseInputSchema.safeParse("!!!!").success).toBe(false);
    expect(phoneLinePassphraseInputSchema.safeParse("   ").success).toBe(false);
  });

  test("rejects unknown update fields and invalid settings values", () => {
    expect(phoneLineSettingsUpdateSchema.safeParse({ ...baseUpdate, extra: "nope" }).success).toBe(
      false,
    );
    expect(
      phoneLineSettingsUpdateSchema.safeParse({ ...baseUpdate, answerRingDelay: 11 }).success,
    ).toBe(false);
    expect(
      phoneLineSettingsUpdateSchema.safeParse({
        ...baseUpdate,
        ownerPhoneNumbers: ["34669910242"],
      }).success,
    ).toBe(false);
  });

  test("rejects primary, path-like, and oversized PA calendar settings", () => {
    for (const badId of ["primary", "PRIMARY", "a/b", "..", "."]) {
      expect(
        phoneLineSettingsUpdateSchema.safeParse({ ...baseUpdate, paCalendarId: badId }).success,
        badId,
      ).toBe(false);
    }
    expect(
      phoneLineSettingsUpdateSchema.safeParse({
        ...baseUpdate,
        paCalendarName: "a".repeat(121),
      }).success,
    ).toBe(false);
    expect(
      phoneLineSettingsUpdateSchema.safeParse({
        ...baseUpdate,
        paCalendarName: "a".repeat(120),
      }).success,
    ).toBe(true);
  });
});
