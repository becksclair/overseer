import { describe, expect, it } from "bun:test";
import {
  PHONE_LINE_MAX_LATENCY_SAMPLES,
  PhoneLineCallLatencyMetricsSchema,
  PhoneLineDeviceHealthSchema,
  phoneLineReadinessAlertEventSchema,
} from "./phone-line-readiness.ts";

describe("phone-line readiness & telemetry protocol schemas", () => {
  it("validates healthy Redmi full_line and Galaxy outbound_companion device health snapshots", () => {
    const redmi = PhoneLineDeviceHealthSchema.parse({
      deviceId: "redmi-15c-full-line",
      role: "full_line",
      ready: true,
      daemonConnected: true,
      shizukuStatus: "ready",
      nativeAudioStatus: "ready",
      vocalisStatus: "not_configured",
      roleConflict: false,
      actionableAlerts: [],
      updatedAt: "2026-12-19T18:00:00.000Z",
      autoAnswerReady: true,
      outboundDialReady: true,
      selectedAudioPath: "native",
    });
    expect(redmi.role).toBe("full_line");
    expect(redmi.ready).toBe(true);
    expect(redmi.roleConflict).toBe(false);

    const galaxyConflict = PhoneLineDeviceHealthSchema.parse({
      deviceId: "galaxy-s26-ultra",
      role: "outbound_companion",
      ready: false,
      daemonConnected: true,
      shizukuStatus: "ready",
      nativeAudioStatus: "ready",
      vocalisStatus: "not_configured",
      roleConflict: true,
      actionableAlerts: [
        {
          code: "role_conflict",
          severity: "error",
          summary: "Outbound companion device unexpectedly holds ROLE_DIALER",
          remediation:
            "Restore Samsung Phone as the default dialer or change this device role to full_line.",
        },
      ],
      updatedAt: "2026-12-19T18:00:05.000Z",
    });
    expect(galaxyConflict.roleConflict).toBe(true);
    expect(galaxyConflict.ready).toBe(false);
    expect(galaxyConflict.actionableAlerts).toHaveLength(1);
  });

  it("rejects malformed device health payloads with control chars or unknown fields", () => {
    expect(() =>
      PhoneLineDeviceHealthSchema.parse({
        deviceId: "redmi\nbad",
        role: "full_line",
        ready: true,
        daemonConnected: true,
        shizukuStatus: "ready",
        nativeAudioStatus: "ready",
        vocalisStatus: "ready",
        roleConflict: false,
        actionableAlerts: [],
        updatedAt: "2026-12-19T18:00:00.000Z",
      }),
    ).toThrow();

    expect(() =>
      PhoneLineDeviceHealthSchema.parse({
        deviceId: "redmi-1",
        role: "full_line",
        ready: true,
        daemonConnected: true,
        shizukuStatus: "ready",
        nativeAudioStatus: "ready",
        vocalisStatus: "ready",
        roleConflict: false,
        actionableAlerts: [],
        updatedAt: "2026-12-19T18:00:00.000Z",
        rawAudioBase64: "AAAA",
      }),
    ).toThrow();
  });

  it("validates zero-audio call latency metrics and rejects audio fields or recordCalls=true", () => {
    const parsed = PhoneLineCallLatencyMetricsSchema.parse({
      callId: "call-42",
      deviceId: "redmi-15c",
      sessionId: "phone-line-native-1",
      ringToPrewarmReadyMs: 310,
      activeToMediaGateOpenMs: 8,
      activeToFirstGreetingMs: 420,
      turnLatencyMs: [380, 415, 290],
      bargeInLatencyMs: [120, 95],
      duplexFallbackTriggered: false,
      recordedAt: "2026-12-19T18:01:00.000Z",
    });
    expect(parsed.recordCalls).toBe(false);
    expect(parsed.turnLatencyMs).toEqual([380, 415, 290]);
    expect(parsed.bargeInLatencyMs).toEqual([120, 95]);

    const fallback = PhoneLineCallLatencyMetricsSchema.parse({
      callId: "call-43",
      ringToPrewarmReadyMs: null,
      activeToMediaGateOpenMs: 12,
      activeToFirstGreetingMs: null,
      turnLatencyMs: [],
      bargeInLatencyMs: [],
      duplexFallbackTriggered: true,
      duplexFailureReason: "duplex_rx_stalled",
      recordCalls: false,
    });
    expect(fallback.duplexFallbackTriggered).toBe(true);
    expect(fallback.duplexFailureReason).toBe("duplex_rx_stalled");

    // Must reject recordCalls: true
    expect(() =>
      PhoneLineCallLatencyMetricsSchema.parse({
        turnLatencyMs: [],
        bargeInLatencyMs: [],
        duplexFallbackTriggered: false,
        recordCalls: true,
      }),
    ).toThrow();

    // Must reject negative latencies or unbounded sample arrays
    expect(() =>
      PhoneLineCallLatencyMetricsSchema.parse({
        activeToFirstGreetingMs: -5,
        turnLatencyMs: [],
        bargeInLatencyMs: [],
        duplexFallbackTriggered: false,
      }),
    ).toThrow();

    expect(() =>
      PhoneLineCallLatencyMetricsSchema.parse({
        turnLatencyMs: Array.from({ length: PHONE_LINE_MAX_LATENCY_SAMPLES + 1 }, () => 100),
        bargeInLatencyMs: [],
        duplexFallbackTriggered: false,
      }),
    ).toThrow();
  });

  it("validates structured readiness alert events such as auto_answer_skipped_not_ready", () => {
    const alertEvent = phoneLineReadinessAlertEventSchema.parse({
      eventType: "auto_answer_skipped_not_ready",
      deviceId: "redmi-15c",
      role: "full_line",
      callId: "call-99",
      failureReasons: ["shizuku_not_running", "no_viable_audio_path"],
      actionableAlerts: [
        {
          code: "shizuku_not_running",
          severity: "error",
          summary: "Shizuku not running — start Shizuku before auto-answer",
          remediation:
            "Open the Shizuku app and start the Shizuku service before enabling native auto-answer.",
        },
      ],
      timestamp: "2026-12-19T18:02:00.000Z",
    });
    expect(alertEvent.eventType).toBe("auto_answer_skipped_not_ready");
    expect(alertEvent.failureReasons).toContain("shizuku_not_running");
  });
});
