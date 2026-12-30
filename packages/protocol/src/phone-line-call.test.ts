import { describe, expect, test } from "bun:test";
import {
  PHONE_LINE_CALL_STATES,
  PHONE_LINE_DEFAULT_DTMF_PAUSE_MS,
  PHONE_LINE_TARGET_AUDIO_ROUTES,
  phoneLineAutoAnswerDelayMs,
  phoneLineCallCommandAckSchema,
  phoneLineCallCommandRequestSchema,
  phoneLineCallCommandSchema,
  phoneLineCallStateEventSchema,
} from "./phone-line-call.ts";

const TIMESTAMP = "2026-12-18T10:00:00.000Z";
const COMMAND_ID = "cmd-1";
const PHONE_NUMBER = "+34669910242";

const baseEvent = (overrides: Record<string, unknown> = {}) => ({
  callId: "call-1",
  state: "active",
  direction: "inbound",
  callerNumber: PHONE_NUMBER,
  audioRoute: "usb_headset",
  hasDialerRole: true,
  usbHeadsetConnected: true,
  timestamp: TIMESTAMP,
  ...overrides,
});

const commandBase = { commandId: COMMAND_ID, issuedAt: TIMESTAMP };

describe("phoneLineCallStateEventSchema", () => {
  test("accepts each valid call state with E.164 or null caller number", () => {
    for (const state of PHONE_LINE_CALL_STATES) {
      const parsed = phoneLineCallStateEventSchema.parse(
        baseEvent({ state, callerNumber: state === "idle" ? null : PHONE_NUMBER }),
      );
      expect(parsed.state).toBe(state);
    }

    const idle = phoneLineCallStateEventSchema.parse(
      baseEvent({ state: "idle", callId: null, direction: null, callerNumber: null }),
    );
    expect(idle.callId).toBeNull();
    expect(idle.direction).toBeNull();
    expect(idle.callerNumber).toBeNull();

    const withoutOptionalAudioRoute = baseEvent();
    delete (withoutOptionalAudioRoute as Record<string, unknown>).audioRoute;
    expect(
      phoneLineCallStateEventSchema.parse(withoutOptionalAudioRoute).audioRoute,
    ).toBeUndefined();
  });

  test("rejects non-E.164 caller numbers", () => {
    for (const callerNumber of [
      "34669910242",
      "+01234567",
      "+123",
      "+34 669 910 242",
      "66910242",
      "+3466991024212345",
    ]) {
      const result = phoneLineCallStateEventSchema.safeParse(baseEvent({ callerNumber }));
      expect(result.success, callerNumber).toBe(false);
    }
  });

  test("rejects control characters in identifiers and audio routes", () => {
    for (const callId of ["call\n1", "call\r1", "call\0id", "call\u0007id"]) {
      expect(phoneLineCallStateEventSchema.safeParse(baseEvent({ callId })).success, callId).toBe(
        false,
      );
    }

    for (const audioRoute of ["usb\nheadset", "usb\0headset", "usb\u0007headset"]) {
      expect(
        phoneLineCallStateEventSchema.safeParse(baseEvent({ audioRoute })).success,
        audioRoute,
      ).toBe(false);
    }
  });

  test("accepts optional nonnegative integer sequence and rejects invalid values", () => {
    for (const sequence of [0, 1, 42]) {
      const parsed = phoneLineCallStateEventSchema.parse(baseEvent({ sequence }));
      expect(parsed.sequence, String(sequence)).toBe(sequence);
    }

    expect(phoneLineCallStateEventSchema.parse(baseEvent()).sequence).toBeUndefined();

    for (const sequence of [-1, 1.5, "1"]) {
      expect(
        phoneLineCallStateEventSchema.safeParse(baseEvent({ sequence })).success,
        String(sequence),
      ).toBe(false);
    }
  });

  test("rejects invalid states, directions, timestamps, and extra keys", () => {
    for (const state of ["offhook", "unknown", "connected", ""]) {
      expect(phoneLineCallStateEventSchema.safeParse(baseEvent({ state })).success, state).toBe(
        false,
      );
    }
    expect(
      phoneLineCallStateEventSchema.safeParse(baseEvent({ direction: "incoming" })).success,
    ).toBe(false);
    expect(
      phoneLineCallStateEventSchema.safeParse(baseEvent({ timestamp: "2026-12-18T10:00:00" }))
        .success,
    ).toBe(false);
    expect(
      phoneLineCallStateEventSchema.safeParse(baseEvent({ timestamp: "not-a-timestamp" })).success,
    ).toBe(false);
    expect(phoneLineCallStateEventSchema.safeParse(baseEvent({ unexpected: true })).success).toBe(
      false,
    );
  });
});

describe("phoneLineCallCommandSchema", () => {
  test("accepts all five discriminated command variants", () => {
    expect(
      phoneLineCallCommandSchema.parse({ ...commandBase, type: "answer", callId: "call-1" }),
    ).toEqual({ ...commandBase, type: "answer", callId: "call-1" });
    expect(phoneLineCallCommandSchema.parse({ ...commandBase, type: "answer" })).toEqual({
      ...commandBase,
      type: "answer",
    });

    expect(
      phoneLineCallCommandSchema.parse({
        ...commandBase,
        type: "end_call",
        callId: "call-1",
        reason: "Caller said goodbye",
      }),
    ).toEqual({
      ...commandBase,
      type: "end_call",
      callId: "call-1",
      reason: "Caller said goodbye",
    });
    expect(phoneLineCallCommandSchema.parse({ ...commandBase, type: "end_call" })).toEqual({
      ...commandBase,
      type: "end_call",
    });

    expect(
      phoneLineCallCommandSchema.parse({
        ...commandBase,
        type: "place_call",
        phoneNumber: PHONE_NUMBER,
      }),
    ).toEqual({ ...commandBase, type: "place_call", phoneNumber: PHONE_NUMBER });

    expect(
      phoneLineCallCommandSchema.parse({
        ...commandBase,
        type: "send_dtmf",
        callId: "call-1",
        digits: "123*#wW,",
        pauseMs: 250,
      }),
    ).toEqual({
      ...commandBase,
      type: "send_dtmf",
      callId: "call-1",
      digits: "123*#wW,",
      pauseMs: 250,
    });

    expect(
      phoneLineCallCommandSchema.parse({ ...commandBase, type: "route_audio", route: "speaker" }),
    ).toEqual({ ...commandBase, type: "route_audio", route: "speaker" });
  });

  test("applies the default route_audio route of usb_headset", () => {
    expect(phoneLineCallCommandSchema.parse({ ...commandBase, type: "route_audio" })).toEqual({
      ...commandBase,
      type: "route_audio",
      route: "usb_headset",
    });

    for (const route of PHONE_LINE_TARGET_AUDIO_ROUTES) {
      const parsed = phoneLineCallCommandSchema.parse({
        ...commandBase,
        type: "route_audio",
        route,
      });
      expect(parsed.type).toBe("route_audio");
      if (parsed.type === "route_audio") expect(parsed.route).toBe(route);
    }
  });

  test("enforces strict E.164 for place_call", () => {
    for (const phoneNumber of [
      "34669910242",
      "+01234567",
      "+123",
      "+34 669 910 242",
      "66910242",
      "+3466991024212345",
    ]) {
      expect(
        phoneLineCallCommandSchema.safeParse({ ...commandBase, type: "place_call", phoneNumber })
          .success,
        phoneNumber,
      ).toBe(false);
    }
  });

  test("validates DTMF digits and pauseMs bounds", () => {
    for (const digits of ["0", "*", "#", "123*#wW,", "0".repeat(32)]) {
      expect(
        phoneLineCallCommandSchema.safeParse({ ...commandBase, type: "send_dtmf", digits }).success,
        digits,
      ).toBe(true);
    }
    for (const digits of ["", "abc", "+123", "123 456", "123\n", "0".repeat(33), "12#a"]) {
      expect(
        phoneLineCallCommandSchema.safeParse({ ...commandBase, type: "send_dtmf", digits }).success,
        digits,
      ).toBe(false);
    }

    for (const pauseMs of [50, PHONE_LINE_DEFAULT_DTMF_PAUSE_MS, 2000]) {
      expect(
        phoneLineCallCommandSchema.safeParse({
          ...commandBase,
          type: "send_dtmf",
          digits: "1",
          pauseMs,
        }).success,
        String(pauseMs),
      ).toBe(true);
    }
    for (const pauseMs of [49, 2001, 0, -50, 250.5]) {
      expect(
        phoneLineCallCommandSchema.safeParse({
          ...commandBase,
          type: "send_dtmf",
          digits: "1",
          pauseMs,
        }).success,
        String(pauseMs),
      ).toBe(false);
    }
  });

  test("rejects invalid routes, reason control characters, unknown types, and extra fields", () => {
    for (const route of ["wired_headset", "streaming", "unknown", "speakerphone"]) {
      expect(
        phoneLineCallCommandSchema.safeParse({ ...commandBase, type: "route_audio", route })
          .success,
        route,
      ).toBe(false);
    }

    for (const reason of ["bad\nreason", "bad\0reason", "bad\u0007reason"]) {
      expect(
        phoneLineCallCommandSchema.safeParse({ ...commandBase, type: "end_call", reason }).success,
        reason,
      ).toBe(false);
    }
    expect(
      phoneLineCallCommandSchema.safeParse({ ...commandBase, type: "end_call", reason: "   " })
        .success,
    ).toBe(false);
    expect(
      phoneLineCallCommandSchema.safeParse({
        ...commandBase,
        type: "end_call",
        reason: "x".repeat(241),
      }).success,
    ).toBe(false);

    expect(phoneLineCallCommandSchema.safeParse({ ...commandBase, type: "hangup" }).success).toBe(
      false,
    );
    expect(
      phoneLineCallCommandSchema.safeParse({ ...commandBase, type: "answer", extra: true }).success,
    ).toBe(false);
    expect(
      phoneLineCallCommandSchema.safeParse({
        ...commandBase,
        type: "place_call",
        phoneNumber: PHONE_NUMBER,
        extra: true,
      }).success,
    ).toBe(false);
    expect(phoneLineCallCommandSchema.safeParse({ type: "answer" }).success).toBe(false);
  });
});

describe("phoneLineCallCommandRequestSchema", () => {
  test("accepts all five request variants without command metadata", () => {
    expect(phoneLineCallCommandRequestSchema.parse({ type: "answer", callId: "call-1" })).toEqual({
      type: "answer",
      callId: "call-1",
    });
    expect(phoneLineCallCommandRequestSchema.parse({ type: "end_call", reason: "done" })).toEqual({
      type: "end_call",
      reason: "done",
    });
    expect(
      phoneLineCallCommandRequestSchema.parse({ type: "place_call", phoneNumber: PHONE_NUMBER }),
    ).toEqual({ type: "place_call", phoneNumber: PHONE_NUMBER });
    expect(
      phoneLineCallCommandRequestSchema.parse({
        type: "send_dtmf",
        digits: "123#",
        pauseMs: 50,
      }),
    ).toEqual({ type: "send_dtmf", digits: "123#", pauseMs: 50 });
    const asTone = { type: "send_dtmf", digits: "1", sendAs: "audio_tone" };
    expect<unknown>(phoneLineCallCommandRequestSchema.parse(asTone)).toEqual(asTone);
    expect(phoneLineCallCommandRequestSchema.parse({ type: "route_audio" })).toEqual({
      type: "route_audio",
      route: "usb_headset",
    });
  });

  test("enforces E.164, DTMF bounds, strict objects, and rejects command metadata", () => {
    for (const phoneNumber of ["34669910242", "+01234567", "+34 669 910 242"]) {
      expect(
        phoneLineCallCommandRequestSchema.safeParse({ type: "place_call", phoneNumber }).success,
        phoneNumber,
      ).toBe(false);
    }
    for (const digits of ["", "abc", "123 456", "0".repeat(33)]) {
      expect(
        phoneLineCallCommandRequestSchema.safeParse({ type: "send_dtmf", digits }).success,
        digits,
      ).toBe(false);
    }
    for (const pauseMs of [49, 2001, 250.5]) {
      expect(
        phoneLineCallCommandRequestSchema.safeParse({
          type: "send_dtmf",
          digits: "1",
          pauseMs,
        }).success,
        String(pauseMs),
      ).toBe(false);
    }
    expect(
      phoneLineCallCommandRequestSchema.safeParse({
        ...commandBase,
        type: "answer",
      }).success,
    ).toBe(false);
    expect(
      phoneLineCallCommandRequestSchema.safeParse({ type: "answer", extra: true }).success,
    ).toBe(false);
    expect(
      phoneLineCallCommandRequestSchema.safeParse({ type: "route_audio", route: "wired_headset" })
        .success,
    ).toBe(false);
    expect(phoneLineCallCommandRequestSchema.safeParse({ type: "unknown" }).success).toBe(false);
  });
});

describe("phoneLineCallCommandAckSchema", () => {
  test("accepts ok, error, and dtmfDigitsSent acknowledgements", () => {
    expect(
      phoneLineCallCommandAckSchema.parse({
        commandId: COMMAND_ID,
        ok: true,
        timestamp: TIMESTAMP,
      }),
    ).toEqual({ commandId: COMMAND_ID, ok: true, timestamp: TIMESTAMP });

    expect(
      phoneLineCallCommandAckSchema.parse({
        commandId: COMMAND_ID,
        ok: true,
        dtmfDigitsSent: "123*#",
        timestamp: TIMESTAMP,
      }),
    ).toEqual({
      commandId: COMMAND_ID,
      ok: true,
      dtmfDigitsSent: "123*#",
      timestamp: TIMESTAMP,
    });

    expect(
      phoneLineCallCommandAckSchema.parse({
        commandId: COMMAND_ID,
        ok: false,
        error: "Device is not in a call",
        timestamp: TIMESTAMP,
      }),
    ).toEqual({
      commandId: COMMAND_ID,
      ok: false,
      error: "Device is not in a call",
      timestamp: TIMESTAMP,
    });
  });

  test("says which way key presses left the phone, and nothing it does not know", () => {
    const ack = { commandId: COMMAND_ID, ok: true, dtmfDigitsSent: "2", timestamp: TIMESTAMP };
    for (const dtmfSentAs of ["network_key", "audio_tone"] as const) {
      expect(phoneLineCallCommandAckSchema.parse({ ...ack, dtmfSentAs }).dtmfSentAs).toBe(
        dtmfSentAs,
      );
    }
    expect(phoneLineCallCommandAckSchema.parse(ack)).not.toHaveProperty("dtmfSentAs");
    expect(
      phoneLineCallCommandAckSchema.safeParse({ ...ack, dtmfSentAs: "recognized" }).success,
    ).toBe(false);
  });

  test("rejects invalid digits, control characters, and extra fields", () => {
    expect(
      phoneLineCallCommandAckSchema.safeParse({
        commandId: COMMAND_ID,
        ok: true,
        dtmfDigitsSent: "abc",
        timestamp: TIMESTAMP,
      }).success,
    ).toBe(false);
    expect(
      phoneLineCallCommandAckSchema.safeParse({
        commandId: COMMAND_ID,
        ok: true,
        dtmfDigitsSent: "0".repeat(33),
        timestamp: TIMESTAMP,
      }).success,
    ).toBe(false);
    expect(
      phoneLineCallCommandAckSchema.safeParse({
        commandId: COMMAND_ID,
        ok: false,
        error: "bad\nerror",
        timestamp: TIMESTAMP,
      }).success,
    ).toBe(false);
    expect(
      phoneLineCallCommandAckSchema.safeParse({
        commandId: COMMAND_ID,
        ok: false,
        error: "   ",
        timestamp: TIMESTAMP,
      }).success,
    ).toBe(false);
    expect(
      phoneLineCallCommandAckSchema.safeParse({
        commandId: "cmd\n1",
        ok: true,
        timestamp: TIMESTAMP,
      }).success,
    ).toBe(false);
    expect(
      phoneLineCallCommandAckSchema.safeParse({
        commandId: COMMAND_ID,
        ok: true,
        timestamp: TIMESTAMP,
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      phoneLineCallCommandAckSchema.safeParse({
        commandId: COMMAND_ID,
        ok: "yes",
        timestamp: TIMESTAMP,
      }).success,
    ).toBe(false);
  });
});

describe("phoneLineAutoAnswerDelayMs", () => {
  test("maps ring delays to milliseconds with clamping", () => {
    expect(phoneLineAutoAnswerDelayMs(0)).toBe(0);
    expect(phoneLineAutoAnswerDelayMs(2)).toBe(7000);
    expect(phoneLineAutoAnswerDelayMs(10)).toBe(35000);
    expect(phoneLineAutoAnswerDelayMs(-1)).toBe(0);
    expect(phoneLineAutoAnswerDelayMs(11)).toBe(35000);
    expect(phoneLineAutoAnswerDelayMs(99)).toBe(35000);
    expect(phoneLineAutoAnswerDelayMs(2.9)).toBe(7000);
    expect(phoneLineAutoAnswerDelayMs(Number.NaN)).toBe(0);
    expect(phoneLineAutoAnswerDelayMs(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("phoneLineCallStateEventSchema nativeAudio", () => {
  test("accepts optional nativeAudio status and rejects invalid modes or strategies", () => {
    const parsed = phoneLineCallStateEventSchema.parse({
      callId: "call-native-1",
      state: "active",
      direction: "inbound",
      callerNumber: "+34669910242",
      hasDialerRole: true,
      usbHeadsetConnected: false,
      nativeAudio: {
        mode: "shizuku",
        available: true,
        active: true,
        reason: null,
        txStrategy: "usage_media_incall_music",
      },
      sequence: 5,
      timestamp: TIMESTAMP,
    });
    expect(parsed.nativeAudio).toEqual({
      mode: "shizuku",
      available: true,
      active: true,
      reason: null,
      txStrategy: "usage_media_incall_music",
    });

    expect(
      phoneLineCallStateEventSchema.safeParse({
        callId: "call-native-1",
        state: "active",
        direction: "inbound",
        callerNumber: "+34669910242",
        hasDialerRole: true,
        usbHeadsetConnected: false,
        nativeAudio: {
          mode: "invalid_mode",
          available: true,
          active: true,
        },
        timestamp: TIMESTAMP,
      }).success,
    ).toBe(false);
  });
});
