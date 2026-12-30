import { z } from "zod";
import { phoneLineDeviceRoleSchema } from "./phone-line.ts";

const hasControlChars = (value: string) => /[\r\n\0\p{Cc}]/u.test(value);

const MAX_NON_NEGATIVE_MS = Math.floor(Number.MAX_SAFE_INTEGER / 100);
const nonNegativeMsSchema = z.number().finite().nonnegative().max(MAX_NON_NEGATIVE_MS);

export const PHONE_LINE_SHIZUKU_STATUSES = [
  "ready",
  "permission_required",
  "not_running",
  "priv_app",
  "unavailable",
] as const;
export const phoneLineShizukuStatusSchema = z.enum(PHONE_LINE_SHIZUKU_STATUSES);
export type PhoneLineShizukuStatus = z.infer<typeof phoneLineShizukuStatusSchema>;

export const PHONE_LINE_NATIVE_AUDIO_HEALTH_STATUSES = ["ready", "active", "unavailable"] as const;
export const phoneLineNativeAudioHealthStatusSchema = z.enum(
  PHONE_LINE_NATIVE_AUDIO_HEALTH_STATUSES,
);
export type PhoneLineNativeAudioHealthStatus = z.infer<
  typeof phoneLineNativeAudioHealthStatusSchema
>;

export const PHONE_LINE_VOCALIS_HEALTH_STATUSES = [
  "ready",
  "headset_disconnected",
  "gateway_unhealthy",
  "not_configured",
] as const;
export const phoneLineVocalisHealthStatusSchema = z.enum(PHONE_LINE_VOCALIS_HEALTH_STATUSES);
export type PhoneLineVocalisHealthStatus = z.infer<typeof phoneLineVocalisHealthStatusSchema>;

export const PHONE_LINE_SELECTED_AUDIO_PATHS = ["native", "vocalis", "none"] as const;
export const phoneLineSelectedAudioPathSchema = z.enum(PHONE_LINE_SELECTED_AUDIO_PATHS);
export type PhoneLineSelectedAudioPath = z.infer<typeof phoneLineSelectedAudioPathSchema>;

export const PHONE_LINE_ALERT_SEVERITIES = ["info", "warning", "error"] as const;
export const phoneLineAlertSeveritySchema = z.enum(PHONE_LINE_ALERT_SEVERITIES);
export type PhoneLineAlertSeverity = z.infer<typeof phoneLineAlertSeveritySchema>;

export const PHONE_LINE_READINESS_FAILURE_REASONS = [
  "device_disabled",
  "role_dialer_not_held",
  "incall_service_unbound",
  "role_conflict",
  "enrollment_missing",
  "daemon_disconnected",
  "daemon_stale",
  "shizuku_not_running",
  "shizuku_permission_required",
  "native_audio_unavailable",
  "vocalis_headset_disconnected",
  "vocalis_gateway_unhealthy",
  "no_viable_audio_path",
  "precise_call_observer_unavailable",
] as const;
export const phoneLineReadinessFailureReasonSchema = z.enum(PHONE_LINE_READINESS_FAILURE_REASONS);
export type PhoneLineReadinessFailureReason = z.infer<typeof phoneLineReadinessFailureReasonSchema>;

export const PHONE_LINE_DUPLEX_FAILURE_REASONS = [
  "duplex_rx_stalled",
  "duplex_tx_stalled",
  "shizuku_died",
  "audio_track_error",
  "audio_record_error",
  "native_audio_attach_failed",
] as const;
export const phoneLineDuplexFailureReasonSchema = z.enum(PHONE_LINE_DUPLEX_FAILURE_REASONS);
export type PhoneLineDuplexFailureReason = z.infer<typeof phoneLineDuplexFailureReasonSchema>;

export const PHONE_LINE_MAX_ACTIONABLE_ALERTS = 32 as const;
export const PHONE_LINE_MAX_LATENCY_SAMPLES = 64 as const;

const boundedIdentifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !hasControlChars(value), "Identifier must not contain control characters");

const boundedAlertCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9_.-]+$/, "Alert code must use lowercase letters, digits, _, ., or -");

const boundedTextSchema = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !hasControlChars(value), "Text must not contain control characters");

export const phoneLineActionableAlertSchema = z
  .object({
    code: boundedAlertCodeSchema,
    severity: phoneLineAlertSeveritySchema,
    summary: boundedTextSchema(240),
    remediation: boundedTextSchema(400),
  })
  .strict();
export type PhoneLineActionableAlert = z.infer<typeof phoneLineActionableAlertSchema>;

/**
 * Per-device phone-line readiness & health status reported by Redmi (`full_line`) and
 * Galaxy S26 Ultra (`outbound_companion`) without ever retaining audio or PII.
 */
export const phoneLineDeviceHealthSchema = z
  .object({
    deviceId: boundedIdentifierSchema,
    role: phoneLineDeviceRoleSchema,
    ready: z.boolean(),
    daemonConnected: z.boolean(),
    shizukuStatus: phoneLineShizukuStatusSchema,
    nativeAudioStatus: phoneLineNativeAudioHealthStatusSchema,
    vocalisStatus: phoneLineVocalisHealthStatusSchema,
    roleConflict: z.boolean(),
    actionableAlerts: z.array(phoneLineActionableAlertSchema).max(PHONE_LINE_MAX_ACTIONABLE_ALERTS),
    updatedAt: z.iso.datetime({ offset: true }),
    autoAnswerReady: z.boolean().optional(),
    outboundDialReady: z.boolean().optional(),
    selectedAudioPath: phoneLineSelectedAudioPathSchema.optional(),
    manualFallbackActive: z.boolean().optional(),
    manualFallbackReason: phoneLineDuplexFailureReasonSchema.nullable().optional(),
    /** The country of the SIM that places the calls. */
    simCountryIso: z
      .string()
      .regex(/^[a-z]{2}$/u)
      .optional(),
  })
  .strict();
export const PhoneLineDeviceHealthSchema = phoneLineDeviceHealthSchema;
export type PhoneLineDeviceHealth = z.infer<typeof phoneLineDeviceHealthSchema>;

/**
 * Pure numeric zero-audio call latency & duplex reliability telemetry.
 * Enforces `recordCalls: false` and stores only bounded timing metrics and reason codes.
 */
export const phoneLineCallLatencyMetricsSchema = z
  .object({
    callId: boundedIdentifierSchema.optional(),
    deviceId: boundedIdentifierSchema.optional(),
    sessionId: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .refine((value) => !hasControlChars(value), "Session ID must not contain control characters")
      .optional(),
    ringToPrewarmReadyMs: nonNegativeMsSchema.nullable().optional(),
    activeToMediaGateOpenMs: nonNegativeMsSchema.nullable().optional(),
    activeToFirstGreetingMs: nonNegativeMsSchema.nullable().optional(),
    turnLatencyMs: z.array(nonNegativeMsSchema).max(PHONE_LINE_MAX_LATENCY_SAMPLES),
    bargeInLatencyMs: z.array(nonNegativeMsSchema).max(PHONE_LINE_MAX_LATENCY_SAMPLES),
    duplexFallbackTriggered: z.boolean(),
    duplexFailureReason: phoneLineDuplexFailureReasonSchema.optional(),
    recordCalls: z.literal(false).default(false),
    recordedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();
export const PhoneLineCallLatencyMetricsSchema = phoneLineCallLatencyMetricsSchema;
export type PhoneLineCallLatencyMetrics = z.infer<typeof phoneLineCallLatencyMetricsSchema>;

export const PHONE_LINE_READINESS_EVENT_TYPES = [
  "auto_answer_skipped_not_ready",
  "companion_dial_blocked_not_ready",
  "outbound_dial_blocked_not_ready",
  "companion_native_audio_attach_failed",
  "duplex_manual_fallback",
  "role_conflict_detected",
] as const;
export const phoneLineReadinessEventTypeSchema = z.enum(PHONE_LINE_READINESS_EVENT_TYPES);
export type PhoneLineReadinessEventType = z.infer<typeof phoneLineReadinessEventTypeSchema>;

export const phoneLineReadinessAlertEventSchema = z
  .object({
    eventType: phoneLineReadinessEventTypeSchema,
    deviceId: boundedIdentifierSchema,
    role: phoneLineDeviceRoleSchema,
    callId: boundedIdentifierSchema.nullable().optional(),
    failureReasons: z.array(z.string().trim().min(1).max(64)).max(32),
    actionableAlerts: z.array(phoneLineActionableAlertSchema).max(PHONE_LINE_MAX_ACTIONABLE_ALERTS),
    timestamp: z.iso.datetime({ offset: true }),
  })
  .strict();
export type PhoneLineReadinessAlertEvent = z.infer<typeof phoneLineReadinessAlertEventSchema>;
