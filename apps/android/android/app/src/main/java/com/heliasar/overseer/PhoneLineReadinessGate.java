package com.heliasar.overseer;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Deterministic pre-auto-answer, pre-dial, and per-device health readiness gate for Overseer
 * Phone Line devices:
 * - Redmi {@code full_line}: refuses to auto-answer into silence unless {@code ROLE_DIALER} +
 *   bound {@code InCallService}, fresh daemon transport, and a viable native or Vocalis audio path
 *   are all verified.
 * - Galaxy S26 Ultra {@code outbound_companion}: enforces fail-closed role isolation (surfaces
 *   {@code role_conflict} instead of silently collapsing into {@code full_line} when
 *   {@code ROLE_DIALER} is unexpectedly held) and verifies daemon, {@code PreciseCallState}
 *   observer, and native duplex readiness before arming/dialing an outbound call.
 */
final class PhoneLineReadinessGate {
    static final long DEFAULT_DAEMON_STALE_THRESHOLD_MS = 60_000L;

    static final String SEVERITY_INFO = "info";
    static final String SEVERITY_WARNING = "warning";
    static final String SEVERITY_ERROR = "error";

    static final String SHIZUKU_READY = "ready";
    static final String SHIZUKU_PERMISSION_REQUIRED = "permission_required";
    static final String SHIZUKU_NOT_RUNNING = "not_running";
    static final String SHIZUKU_PRIV_APP = "priv_app";
    static final String SHIZUKU_UNAVAILABLE = "unavailable";

    static final String NATIVE_AUDIO_READY = "ready";
    static final String NATIVE_AUDIO_ACTIVE = "active";
    static final String NATIVE_AUDIO_UNAVAILABLE = "unavailable";

    static final String VOCALIS_READY = "ready";
    static final String VOCALIS_HEADSET_DISCONNECTED = "headset_disconnected";
    static final String VOCALIS_GATEWAY_UNHEALTHY = "gateway_unhealthy";
    static final String VOCALIS_NOT_CONFIGURED = "not_configured";

    static final String AUDIO_PATH_NATIVE = "native";
    static final String AUDIO_PATH_VOCALIS = "vocalis";
    static final String AUDIO_PATH_NONE = "none";

    // Machine-readable failure reason codes matching PhoneLineReadinessFailureReasonSchema.
    static final String REASON_DEVICE_DISABLED = "device_disabled";
    static final String REASON_ROLE_DIALER_NOT_HELD = "role_dialer_not_held";
    static final String REASON_INCALL_SERVICE_UNBOUND = "incall_service_unbound";
    static final String REASON_ROLE_CONFLICT = "role_conflict";
    static final String REASON_ENROLLMENT_MISSING = "enrollment_missing";
    static final String REASON_DAEMON_DISCONNECTED = "daemon_disconnected";
    static final String REASON_DAEMON_STALE = "daemon_stale";
    static final String REASON_SHIZUKU_NOT_RUNNING = "shizuku_not_running";
    static final String REASON_SHIZUKU_PERMISSION_REQUIRED = "shizuku_permission_required";
    static final String REASON_NATIVE_AUDIO_UNAVAILABLE = "native_audio_unavailable";
    static final String REASON_VOCALIS_HEADSET_DISCONNECTED = "vocalis_headset_disconnected";
    static final String REASON_VOCALIS_GATEWAY_UNHEALTHY = "vocalis_gateway_unhealthy";
    static final String REASON_NO_VIABLE_AUDIO_PATH = "no_viable_audio_path";
    static final String REASON_PRECISE_CALL_OBSERVER_UNAVAILABLE = "precise_call_observer_unavailable";

    /** These show in the alerts only. Whether a call gets out anyway is up to Android. */
    static final String ALERT_NO_SIM = "no_sim";
    static final String ALERT_AIRPLANE_MODE = "airplane_mode";

    // Structured readiness event types matching phoneLineReadinessEventTypeSchema.
    static final String EVENT_AUTO_ANSWER_SKIPPED_NOT_READY = "auto_answer_skipped_not_ready";
    static final String EVENT_COMPANION_DIAL_BLOCKED_NOT_READY = "companion_dial_blocked_not_ready";
    static final String EVENT_OUTBOUND_DIAL_BLOCKED_NOT_READY = "outbound_dial_blocked_not_ready";
    static final String EVENT_COMPANION_NATIVE_AUDIO_ATTACH_FAILED =
        "companion_native_audio_attach_failed";
    static final String EVENT_DUPLEX_MANUAL_FALLBACK = "duplex_manual_fallback";
    static final String EVENT_ROLE_CONFLICT_DETECTED = "role_conflict_detected";

    record ActionableAlert(String code, String severity, String summary, String remediation) {
        JSONObject toJson() throws JSONException {
            JSONObject obj = new JSONObject();
            obj.put("code", code);
            obj.put("severity", severity);
            obj.put("summary", summary);
            obj.put("remediation", remediation);
            return obj;
        }
    }

    record Inputs(
        String deviceId,
        String configuredRole,
        boolean companionModeEnabled,
        boolean dialerRoleHeld,
        boolean inCallServiceBound,
        boolean enrollmentConfigured,
        boolean daemonConnected,
        long lastDaemonActivityMs,
        long nowMs,
        long daemonStaleThresholdMs,
        String audioBackend,
        PhoneLineNativeAudioCapability.Status nativeAudioStatus,
        boolean usbOrBluetoothHeadsetConnected,
        boolean vocalisGatewayHealthy,
        boolean preciseCallObserverAvailable,
        boolean manualFallbackActive,
        String manualFallbackReason
    ) {}

    record ReadinessSnapshot(
        String deviceId,
        String role,
        boolean ready,
        boolean autoAnswerReady,
        boolean outboundDialReady,
        boolean daemonConnected,
        boolean daemonFresh,
        String shizukuStatus,
        String nativeAudioStatus,
        String vocalisStatus,
        String selectedAudioPath,
        boolean roleConflict,
        boolean manualFallbackActive,
        String manualFallbackReason,
        List<String> failureReasons,
        List<ActionableAlert> actionableAlerts,
        long updatedAtMs
    ) {
        /** Serializes strictly to {@code PhoneLineDeviceHealthSchema}. */
        JSONObject toDeviceHealthJson() throws JSONException {
            JSONObject obj = new JSONObject();
            obj.put("deviceId", (deviceId != null && !deviceId.isBlank()) ? deviceId : "android-device");
            obj.put("role", role);
            obj.put("ready", ready);
            obj.put("daemonConnected", daemonConnected && daemonFresh);
            obj.put("shizukuStatus", shizukuStatus);
            obj.put("nativeAudioStatus", nativeAudioStatus);
            obj.put("vocalisStatus", vocalisStatus);
            obj.put("roleConflict", roleConflict);
            JSONArray alertsArr = new JSONArray();
            for (ActionableAlert alert : actionableAlerts) {
                alertsArr.put(alert.toJson());
            }
            obj.put("actionableAlerts", alertsArr);
            obj.put("updatedAt", Instant.ofEpochMilli(updatedAtMs).toString());
            obj.put("autoAnswerReady", autoAnswerReady);
            obj.put("outboundDialReady", outboundDialReady);
            obj.put("selectedAudioPath", selectedAudioPath);
            obj.put("manualFallbackActive", manualFallbackActive);
            obj.put(
                "manualFallbackReason",
                (manualFallbackReason != null && !manualFallbackReason.isBlank())
                    ? manualFallbackReason
                    : JSONObject.NULL
            );
            return obj;
        }

        String primaryFailureSummary() {
            if (!actionableAlerts.isEmpty()) {
                return actionableAlerts.get(0).summary();
            }
            if (!failureReasons.isEmpty()) {
                return "Phone line not ready (" + String.join(", ", failureReasons) + ")";
            }
            return "Phone line ready";
        }
    }

    private PhoneLineReadinessGate() {}

    /**
     * Detects fail-closed role conflict: an {@code outbound_companion} device (e.g. Galaxy S26
     * Ultra) MUST NEVER hold {@code ROLE_DIALER} or silently collapse into {@code full_line}.
     * Never flags a device explicitly configured as {@code full_line}.
     */
    static boolean detectRoleConflict(
        String configuredRole,
        boolean companionModeEnabled,
        boolean dialerRoleHeld
    ) {
        String raw = configuredRole != null ? configuredRole.trim().toLowerCase(java.util.Locale.ROOT) : "";
        if (PhoneLineCallController.DEVICE_ROLE_FULL_LINE.equals(raw)) {
            return false;
        }
        boolean configuredAsCompanion =
            PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION.equals(raw)
                || (raw.isEmpty() && companionModeEnabled);
        return configuredAsCompanion && dialerRoleHeld;
    }

    /**
     * Resolves the authoritative role without silently collapsing an {@code outbound_companion}
     * device into {@code full_line} if {@code ROLE_DIALER} is unexpectedly held.
     */
    static String resolveAuthoritativeRole(
        String configuredRole,
        boolean companionModeEnabled,
        boolean dialerRoleHeld
    ) {
        String raw = configuredRole != null ? configuredRole.trim().toLowerCase(java.util.Locale.ROOT) : "";
        if (PhoneLineCallController.DEVICE_ROLE_FULL_LINE.equals(raw)) {
            return PhoneLineCallController.DEVICE_ROLE_FULL_LINE;
        }
        if (PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION.equals(raw)
                || (raw.isEmpty() && companionModeEnabled)) {
            return PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION;
        }
        if (dialerRoleHeld) {
            return PhoneLineCallController.DEVICE_ROLE_FULL_LINE;
        }
        return PhoneLineCallController.DEVICE_ROLE_DISABLED;
    }

    /**
     * Evaluates idle / live per-device readiness health. On Android, {@code InCallService} is only
     * bound by Telecom during a live call, so unbound idle {@code InCallService} is NOT treated as
     * an error here; call {@link #evaluateForAutoAnswer(Inputs)} when gating a ringing call.
     */
    static ReadinessSnapshot evaluate(Inputs inputs) {
        return evaluateInternal(inputs, false);
    }

    /**
     * Evaluates strict pre-auto-answer readiness for an active ringing inbound call, additionally
     * requiring {@code PhoneLineInCallService} to be bound.
     */
    static ReadinessSnapshot evaluateForAutoAnswer(Inputs inputs) {
        return evaluateInternal(inputs, true);
    }

    private static ReadinessSnapshot evaluateInternal(Inputs inputs, boolean requireInCallServiceBound) {
        String normalizedBackend = PhoneLineNativeAudioCapability.normalizeBackend(inputs.audioBackend());
        boolean roleConflict = detectRoleConflict(
            inputs.configuredRole(),
            inputs.companionModeEnabled(),
            inputs.dialerRoleHeld()
        );
        String role = resolveAuthoritativeRole(
            inputs.configuredRole(),
            inputs.companionModeEnabled(),
            inputs.dialerRoleHeld()
        );

        long thresholdMs = inputs.daemonStaleThresholdMs() > 0L
            ? inputs.daemonStaleThresholdMs()
            : DEFAULT_DAEMON_STALE_THRESHOLD_MS;
        boolean daemonFresh = inputs.daemonConnected()
            && inputs.lastDaemonActivityMs() > 0L
            && inputs.nowMs() >= inputs.lastDaemonActivityMs()
            && (inputs.nowMs() - inputs.lastDaemonActivityMs()) <= thresholdMs;

        String shizukuStatus = resolveShizukuStatus(inputs.nativeAudioStatus());
        String nativeStatus = resolveNativeAudioHealthStatus(inputs.nativeAudioStatus());
        String vocalisStatus = resolveVocalisHealthStatus(
            normalizedBackend,
            role,
            inputs.usbOrBluetoothHeadsetConnected(),
            inputs.vocalisGatewayHealthy()
        );

        boolean nativeViable = inputs.nativeAudioStatus() != null
            && inputs.nativeAudioStatus().available()
            && (PhoneLineNativeAudioCapability.MODE_PRIV_APP.equals(inputs.nativeAudioStatus().mode())
                || PhoneLineNativeAudioCapability.MODE_SHIZUKU.equals(inputs.nativeAudioStatus().mode()));
        boolean vocalisViable = inputs.usbOrBluetoothHeadsetConnected() && inputs.vocalisGatewayHealthy();

        Set<String> reasons = new LinkedHashSet<>();
        List<ActionableAlert> alerts = new ArrayList<>();

        if (PhoneLineCallController.DEVICE_ROLE_DISABLED.equals(role)) {
            reasons.add(REASON_DEVICE_DISABLED);
            alerts.add(new ActionableAlert(
                REASON_DEVICE_DISABLED,
                SEVERITY_INFO,
                "Phone line is disabled on this device",
                "Assign this device as full_line (with ROLE_DIALER) or outbound_companion in Overseer settings."
            ));
            return new ReadinessSnapshot(
                inputs.deviceId(),
                role,
                false,
                false,
                false,
                inputs.daemonConnected(),
                daemonFresh,
                shizukuStatus,
                nativeStatus,
                vocalisStatus,
                AUDIO_PATH_NONE,
                false,
                inputs.manualFallbackActive(),
                inputs.manualFallbackReason(),
                List.copyOf(reasons),
                Collections.unmodifiableList(alerts),
                inputs.nowMs()
            );
        }

        if (roleConflict) {
            reasons.add(REASON_ROLE_CONFLICT);
            alerts.add(new ActionableAlert(
                REASON_ROLE_CONFLICT,
                SEVERITY_ERROR,
                "Role conflict: outbound_companion device unexpectedly holds ROLE_DIALER",
                "Restore the stock Phone app (e.g. Samsung Phone) as default dialer, or switch this device role to full_line."
            ));
        }

        // Daemon & enrollment checks apply to both full_line and outbound_companion.
        if (!inputs.enrollmentConfigured()) {
            reasons.add(REASON_ENROLLMENT_MISSING);
            alerts.add(new ActionableAlert(
                REASON_ENROLLMENT_MISSING,
                SEVERITY_ERROR,
                "Device is not enrolled with Overseer daemon",
                "Pair this device with overseerd using Enrollment QR before enabling phone-line calls."
            ));
        } else if (!inputs.daemonConnected()) {
            reasons.add(REASON_DAEMON_DISCONNECTED);
            alerts.add(new ActionableAlert(
                REASON_DAEMON_DISCONNECTED,
                SEVERITY_ERROR,
                "Daemon disconnected",
                "Verify network connectivity to overseerd and reconnect the phone-line command stream."
            ));
        } else if (!daemonFresh) {
            reasons.add(REASON_DAEMON_STALE);
            alerts.add(new ActionableAlert(
                REASON_DAEMON_STALE,
                SEVERITY_ERROR,
                "Daemon transport heartbeat is stale",
                "Reconnect the Overseer command stream so live call commands and audio signaling stay synchronized."
            ));
        }

        String selectedAudioPath = AUDIO_PATH_NONE;
        boolean autoAnswerReady = false;
        boolean outboundDialReady = false;

        if (PhoneLineCallController.DEVICE_ROLE_FULL_LINE.equals(role)) {
            if (!inputs.dialerRoleHeld()) {
                reasons.add(REASON_ROLE_DIALER_NOT_HELD);
                alerts.add(new ActionableAlert(
                    REASON_ROLE_DIALER_NOT_HELD,
                    SEVERITY_ERROR,
                    "Default phone app role (ROLE_DIALER) is not held",
                    "Set Overseer as the default Phone app on this dedicated full_line device."
                ));
            }
            if (requireInCallServiceBound && !inputs.inCallServiceBound()) {
                reasons.add(REASON_INCALL_SERVICE_UNBOUND);
                alerts.add(new ActionableAlert(
                    REASON_INCALL_SERVICE_UNBOUND,
                    SEVERITY_ERROR,
                    "Android InCallService is not bound",
                    "Confirm Overseer holds ROLE_DIALER and is not battery-restricted so Android binds PhoneLineInCallService."
                ));
            }

            if (PhoneLineNativeAudioCapability.BACKEND_NATIVE.equals(normalizedBackend)) {
                if (nativeViable) {
                    selectedAudioPath = AUDIO_PATH_NATIVE;
                } else {
                    appendNativeAudioFailures(inputs.nativeAudioStatus(), reasons, alerts);
                    addNoViableAudioPath(reasons, alerts, "No viable native audio path");
                }
            } else if (PhoneLineNativeAudioCapability.BACKEND_VOCALIS.equals(normalizedBackend)) {
                if (vocalisViable) {
                    selectedAudioPath = AUDIO_PATH_VOCALIS;
                } else {
                    appendVocalisFailures(
                        inputs.usbOrBluetoothHeadsetConnected(),
                        inputs.vocalisGatewayHealthy(),
                        reasons,
                        alerts
                    );
                    addNoViableAudioPath(reasons, alerts, "No viable Vocalis audio path");
                }
            } else {
                // BACKEND_AUTO: prefer native duplex, fall back to Vocalis if headset + gateway healthy.
                if (nativeViable) {
                    selectedAudioPath = AUDIO_PATH_NATIVE;
                } else if (vocalisViable) {
                    selectedAudioPath = AUDIO_PATH_VOCALIS;
                } else {
                    appendNativeAudioFailures(inputs.nativeAudioStatus(), reasons, alerts);
                    appendVocalisFailures(
                        inputs.usbOrBluetoothHeadsetConnected(),
                        inputs.vocalisGatewayHealthy(),
                        reasons,
                        alerts
                    );
                    addNoViableAudioPath(reasons, alerts, "No viable native or Vocalis audio path");
                }
            }

            boolean transportOk = inputs.enrollmentConfigured() && inputs.daemonConnected() && daemonFresh;
            boolean dialerOk = inputs.dialerRoleHeld() && inputs.inCallServiceBound();
            boolean audioOk = !AUDIO_PATH_NONE.equals(selectedAudioPath);
            autoAnswerReady = !roleConflict && transportOk && dialerOk && audioOk;
            outboundDialReady = !roleConflict && transportOk && inputs.dialerRoleHeld() && audioOk;
        } else if (PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION.equals(role)) {
            // Outbound companion uses native duplex exclusively and NEVER auto-answers inbound calls.
            if (!inputs.preciseCallObserverAvailable()) {
                reasons.add(REASON_PRECISE_CALL_OBSERVER_UNAVAILABLE);
                alerts.add(new ActionableAlert(
                    REASON_PRECISE_CALL_OBSERVER_UNAVAILABLE,
                    SEVERITY_ERROR,
                    "PreciseCallState observer is unavailable",
                    "Start Shizuku and grant Overseer Shizuku permission so outbound companion can detect exact call pickup."
                ));
            }
            if (PhoneLineNativeAudioCapability.BACKEND_VOCALIS.equals(normalizedBackend)) {
                reasons.add(REASON_NATIVE_AUDIO_UNAVAILABLE);
                alerts.add(new ActionableAlert(
                    REASON_NATIVE_AUDIO_UNAVAILABLE,
                    SEVERITY_ERROR,
                    "Outbound companion requires native audio backend (auto or native)",
                    "Switch Phone Line audio backend from vocalis to auto or native for outbound companion calls."
                ));
                addNoViableAudioPath(reasons, alerts, "No viable native audio path for outbound companion");
            } else if (nativeViable) {
                selectedAudioPath = AUDIO_PATH_NATIVE;
            } else {
                appendNativeAudioFailures(inputs.nativeAudioStatus(), reasons, alerts);
                addNoViableAudioPath(reasons, alerts, "No viable native audio path for outbound companion");
            }

            boolean transportOk = inputs.enrollmentConfigured() && inputs.daemonConnected() && daemonFresh;
            autoAnswerReady = false;
            outboundDialReady = !roleConflict
                && transportOk
                && inputs.preciseCallObserverAvailable()
                && AUDIO_PATH_NATIVE.equals(selectedAudioPath);
        }

        if (inputs.manualFallbackActive()) {
            alerts.add(alertForDuplexFailure(inputs.manualFallbackReason()));
        }

        boolean overallReady = PhoneLineCallController.DEVICE_ROLE_FULL_LINE.equals(role)
            ? (requireInCallServiceBound ? autoAnswerReady : outboundDialReady)
            : outboundDialReady;

        return new ReadinessSnapshot(
            inputs.deviceId(),
            role,
            overallReady,
            autoAnswerReady,
            outboundDialReady,
            inputs.daemonConnected(),
            daemonFresh,
            shizukuStatus,
            nativeStatus,
            vocalisStatus,
            selectedAudioPath,
            roleConflict,
            inputs.manualFallbackActive(),
            inputs.manualFallbackReason(),
            List.copyOf(reasons),
            Collections.unmodifiableList(alerts),
            inputs.nowMs()
        );
    }

    /** Adds what keeps any call from getting out, whichever app places it. */
    static ReadinessSnapshot withoutNetwork(ReadinessSnapshot health, boolean hasSim, boolean isInFlight) {
        if (PhoneLineCallController.DEVICE_ROLE_DISABLED.equals(health.role()) || (hasSim && !isInFlight)) {
            return health;
        }
        List<ActionableAlert> alerts = new ArrayList<>(health.actionableAlerts());
        alerts.add(hasSim
            ? new ActionableAlert(
                ALERT_AIRPLANE_MODE,
                SEVERITY_ERROR,
                "The phone is in airplane mode",
                "Switch airplane mode off, or Wi-Fi calling on."
            )
            : new ActionableAlert(
                ALERT_NO_SIM,
                SEVERITY_ERROR,
                "The phone has no active SIM",
                "Insert a SIM card or switch on an eSIM."
            ));
        return new ReadinessSnapshot(
            health.deviceId(),
            health.role(),
            health.ready(),
            health.autoAnswerReady(),
            health.outboundDialReady(),
            health.daemonConnected(),
            health.daemonFresh(),
            health.shizukuStatus(),
            health.nativeAudioStatus(),
            health.vocalisStatus(),
            health.selectedAudioPath(),
            health.roleConflict(),
            health.manualFallbackActive(),
            health.manualFallbackReason(),
            health.failureReasons(),
            Collections.unmodifiableList(alerts),
            health.updatedAtMs()
        );
    }

    /** Builds a protocol-compliant {@code phoneLineReadinessAlertEventSchema} JSON payload. */
    static JSONObject buildAlertEventJson(
        String eventType,
        ReadinessSnapshot snapshot,
        String callId,
        List<String> extraReasons,
        List<ActionableAlert> extraAlerts,
        long timestampMs
    ) throws JSONException {
        JSONObject obj = new JSONObject();
        obj.put("eventType", eventType);
        String deviceId = (snapshot != null && snapshot.deviceId() != null && !snapshot.deviceId().isBlank())
            ? snapshot.deviceId()
            : "android-device";
        String role = snapshot != null ? snapshot.role() : PhoneLineCallController.DEVICE_ROLE_DISABLED;
        obj.put("deviceId", deviceId);
        obj.put("role", role);
        obj.put("callId", (callId != null && !callId.isBlank()) ? callId : JSONObject.NULL);

        Set<String> allReasons = new LinkedHashSet<>();
        if (snapshot != null) allReasons.addAll(snapshot.failureReasons());
        if (extraReasons != null) {
            for (String r : extraReasons) {
                if (r != null && !r.isBlank()) allReasons.add(r);
            }
        }
        JSONArray reasonsArr = new JSONArray();
        for (String r : allReasons) {
            reasonsArr.put(r);
        }
        obj.put("failureReasons", reasonsArr);

        JSONArray alertsArr = new JSONArray();
        Set<String> seenCodes = new LinkedHashSet<>();
        if (extraAlerts != null) {
            for (ActionableAlert alert : extraAlerts) {
                if (alert != null && seenCodes.add(alert.code())) {
                    alertsArr.put(alert.toJson());
                }
            }
        }
        if (snapshot != null) {
            for (ActionableAlert alert : snapshot.actionableAlerts()) {
                if (alert != null && seenCodes.add(alert.code())) {
                    alertsArr.put(alert.toJson());
                }
            }
        }
        obj.put("actionableAlerts", alertsArr);
        obj.put("timestamp", Instant.ofEpochMilli(timestampMs).toString());
        return obj;
    }

    static ActionableAlert alertForDuplexFailure(String reason) {
        String code = (reason != null && !reason.isBlank())
            ? reason
            : PhoneLineDuplexMonitor.REASON_AUDIO_TRACK_ERROR;
        return switch (code) {
            case PhoneLineDuplexMonitor.REASON_DUPLEX_RX_STALLED -> new ActionableAlert(
                code,
                SEVERITY_ERROR,
                "Caller audio (RX) stalled — switched to manual fallback",
                "Take over on the handset directly. Verify VOICE_DOWNLINK capture permissions and restart Shizuku before the next call."
            );
            case PhoneLineDuplexMonitor.REASON_DUPLEX_TX_STALLED -> new ActionableAlert(
                code,
                SEVERITY_ERROR,
                "Assistant audio (TX) stalled — switched to manual fallback",
                "Take over on the handset directly. Check telephony uplink routing and restart Shizuku if TX stalls persist."
            );
            case PhoneLineDuplexMonitor.REASON_SHIZUKU_DIED -> new ActionableAlert(
                code,
                SEVERITY_ERROR,
                "Shizuku service died mid-call — switched to manual fallback",
                "Speak directly on the handset now, then restart Shizuku before placing or auto-answering the next call."
            );
            case PhoneLineDuplexMonitor.REASON_NATIVE_AUDIO_ATTACH_FAILED -> new ActionableAlert(
                code,
                SEVERITY_ERROR,
                "Native audio failed to attach after pickup — switched to manual fallback",
                "Speak directly on the handset now. Verify Shizuku permission and telephony audio devices before retrying."
            );
            case PhoneLineDuplexMonitor.REASON_AUDIO_RECORD_ERROR -> new ActionableAlert(
                code,
                SEVERITY_ERROR,
                "Native AudioRecord error mid-call — switched to manual fallback",
                "Speak directly on the handset now. Restart Shizuku to reinitialize cellular audio capture."
            );
            default -> new ActionableAlert(
                code,
                SEVERITY_ERROR,
                "Native AudioTrack error mid-call — switched to manual fallback",
                "Speak directly on the handset now. Verify telephony audio routing and restart Shizuku."
            );
        };
    }

    private static String resolveShizukuStatus(PhoneLineNativeAudioCapability.Status status) {
        if (status == null) return SHIZUKU_UNAVAILABLE;
        if (PhoneLineNativeAudioCapability.MODE_PRIV_APP.equals(status.mode())) {
            return SHIZUKU_PRIV_APP;
        }
        if (PhoneLineNativeAudioCapability.MODE_SHIZUKU.equals(status.mode()) && status.available()) {
            return SHIZUKU_READY;
        }
        if (PhoneLineNativeAudioCapability.REASON_SHIZUKU_PERMISSION_REQUIRED.equals(status.reason())) {
            return SHIZUKU_PERMISSION_REQUIRED;
        }
        if (PhoneLineNativeAudioCapability.REASON_SHIZUKU_NOT_RUNNING.equals(status.reason())) {
            return SHIZUKU_NOT_RUNNING;
        }
        return SHIZUKU_UNAVAILABLE;
    }

    private static String resolveNativeAudioHealthStatus(PhoneLineNativeAudioCapability.Status status) {
        if (status == null || !status.available()) return NATIVE_AUDIO_UNAVAILABLE;
        return status.active() ? NATIVE_AUDIO_ACTIVE : NATIVE_AUDIO_READY;
    }

    private static String resolveVocalisHealthStatus(
        String audioBackend,
        String role,
        boolean headsetConnected,
        boolean gatewayHealthy
    ) {
        if (PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION.equals(role)
                || PhoneLineNativeAudioCapability.BACKEND_NATIVE.equals(audioBackend)) {
            return VOCALIS_NOT_CONFIGURED;
        }
        if (!headsetConnected) return VOCALIS_HEADSET_DISCONNECTED;
        if (!gatewayHealthy) return VOCALIS_GATEWAY_UNHEALTHY;
        return VOCALIS_READY;
    }

    private static void appendNativeAudioFailures(
        PhoneLineNativeAudioCapability.Status nativeStatus,
        Set<String> reasons,
        List<ActionableAlert> alerts
    ) {
        if (nativeStatus == null) {
            reasons.add(REASON_NATIVE_AUDIO_UNAVAILABLE);
            alerts.add(new ActionableAlert(
                REASON_NATIVE_AUDIO_UNAVAILABLE,
                SEVERITY_ERROR,
                "Native cellular duplex audio is unavailable",
                "Start Shizuku and grant Overseer permission, or verify telephony audio devices."
            ));
            return;
        }
        if (PhoneLineNativeAudioCapability.REASON_SHIZUKU_NOT_RUNNING.equals(nativeStatus.reason())) {
            reasons.add(REASON_SHIZUKU_NOT_RUNNING);
            alerts.add(new ActionableAlert(
                REASON_SHIZUKU_NOT_RUNNING,
                SEVERITY_ERROR,
                "Shizuku not running — start Shizuku before auto-answer",
                "Open the Shizuku app and start Shizuku (Wireless debugging / ADB) before enabling native phone-line audio."
            ));
        } else if (PhoneLineNativeAudioCapability.REASON_SHIZUKU_PERMISSION_REQUIRED.equals(nativeStatus.reason())) {
            reasons.add(REASON_SHIZUKU_PERMISSION_REQUIRED);
            alerts.add(new ActionableAlert(
                REASON_SHIZUKU_PERMISSION_REQUIRED,
                SEVERITY_ERROR,
                "Shizuku permission required for native call audio",
                "Approve Overseer in the Shizuku app so native cellular duplex audio can attach."
            ));
        } else {
            reasons.add(REASON_NATIVE_AUDIO_UNAVAILABLE);
            alerts.add(new ActionableAlert(
                REASON_NATIVE_AUDIO_UNAVAILABLE,
                SEVERITY_ERROR,
                "Native telephony TX/RX audio path is unavailable on this device",
                "Verify TYPE_TELEPHONY audio endpoints or switch audio backend to Vocalis USB/Bluetooth."
            ));
        }
    }

    private static void appendVocalisFailures(
        boolean headsetConnected,
        boolean gatewayHealthy,
        Set<String> reasons,
        List<ActionableAlert> alerts
    ) {
        if (!headsetConnected) {
            reasons.add(REASON_VOCALIS_HEADSET_DISCONNECTED);
            alerts.add(new ActionableAlert(
                REASON_VOCALIS_HEADSET_DISCONNECTED,
                SEVERITY_WARNING,
                "Vocalis USB/Bluetooth headset is not connected",
                "Plug in the Vocalis USB audio bridge or connect the configured Bluetooth audio gateway."
            ));
        }
        if (!gatewayHealthy) {
            reasons.add(REASON_VOCALIS_GATEWAY_UNHEALTHY);
            alerts.add(new ActionableAlert(
                REASON_VOCALIS_GATEWAY_UNHEALTHY,
                SEVERITY_WARNING,
                "Vocalis audio bridge gateway is not healthy",
                "Ensure phone-line-bridge is running and connected to the Vocalis gateway."
            ));
        }
    }

    private static void addNoViableAudioPath(
        Set<String> reasons,
        List<ActionableAlert> alerts,
        String summary
    ) {
        if (reasons.add(REASON_NO_VIABLE_AUDIO_PATH)) {
            alerts.add(new ActionableAlert(
                REASON_NO_VIABLE_AUDIO_PATH,
                SEVERITY_ERROR,
                summary,
                "Restore Shizuku/priv-app native audio or connect a healthy Vocalis audio bridge before answering."
            ));
        }
    }
}
