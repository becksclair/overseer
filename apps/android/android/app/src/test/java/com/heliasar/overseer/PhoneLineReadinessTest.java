package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public final class PhoneLineReadinessTest {
    private static final long NOW_MS = 1_766_160_000_000L;

    private static PhoneLineNativeAudioCapability.Status shizukuReady() {
        return PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(false, false, true, true, true, true, true),
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            false,
            null
        );
    }

    private static PhoneLineNativeAudioCapability.Status privAppReady() {
        return PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(true, true, true, true, false, false, false),
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            false,
            null
        );
    }

    private static PhoneLineNativeAudioCapability.Status shizukuDead() {
        return PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(false, false, true, true, false, false, true),
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            false,
            null
        );
    }

    private static PhoneLineNativeAudioCapability.Status shizukuNeedsPermission() {
        return PhoneLineNativeAudioCapability.evaluate(
            new PhoneLineNativeAudioCapability.ProbeInputs(false, false, true, true, true, false, true),
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            false,
            null
        );
    }

    @Test
    public void redmiFullLineReadyWithShizukuOrPrivAppAllowsAutoAnswerAndSerializesDeviceHealth() throws Exception {
        var inputs = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            true,
            true,
            true,
            NOW_MS - 5_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            shizukuReady(),
            false,
            false,
            false,
            false,
            null
        );

        var decision = PhoneLineCallController.evaluateAutoAnswerGate(inputs);
        assertTrue(decision.allowAnswer());
        assertTrue(decision.failureReasons().isEmpty());
        assertTrue(decision.actionableAlerts().isEmpty());

        var snap = decision.readiness();
        assertEquals("full_line", snap.role());
        assertTrue(snap.ready());
        assertTrue(snap.autoAnswerReady());
        assertTrue(snap.outboundDialReady());
        assertFalse(snap.roleConflict());
        assertEquals(PhoneLineReadinessGate.SHIZUKU_READY, snap.shizukuStatus());
        assertEquals(PhoneLineReadinessGate.NATIVE_AUDIO_READY, snap.nativeAudioStatus());
        assertEquals(PhoneLineReadinessGate.AUDIO_PATH_NATIVE, snap.selectedAudioPath());

        JSONObject healthJson = snap.toDeviceHealthJson();
        assertEquals("redmi-15c", healthJson.getString("deviceId"));
        assertEquals("full_line", healthJson.getString("role"));
        assertTrue(healthJson.getBoolean("ready"));
        assertTrue(healthJson.getBoolean("daemonConnected"));
        assertEquals("ready", healthJson.getString("shizukuStatus"));
        assertEquals("ready", healthJson.getString("nativeAudioStatus"));
        assertFalse(healthJson.getBoolean("roleConflict"));
        assertEquals(0, healthJson.getJSONArray("actionableAlerts").length());

        // Priv-app also satisfies native audio readiness without Shizuku running.
        var privInputs = new PhoneLineReadinessGate.Inputs(
            "redmi-15c-root",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            true,
            true,
            true,
            NOW_MS - 2_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_NATIVE,
            privAppReady(),
            false,
            false,
            false,
            false,
            null
        );
        var privSnap = PhoneLineReadinessGate.evaluate(privInputs);
        assertTrue(privSnap.autoAnswerReady());
        assertEquals(PhoneLineReadinessGate.SHIZUKU_PRIV_APP, privSnap.shizukuStatus());
        assertEquals(PhoneLineReadinessGate.AUDIO_PATH_NATIVE, privSnap.selectedAudioPath());
    }

    @Test
    public void redmiFullLineRefusesAutoAnswerWhenDaemonDownOrStaleWithActionableAlert() throws Exception {
        var daemonDown = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            true,
            true,
            false,
            NOW_MS - 1_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_NATIVE,
            shizukuReady(),
            false,
            false,
            false,
            false,
            null
        );
        var downDecision = PhoneLineCallController.evaluateAutoAnswerGate(daemonDown);
        assertFalse(downDecision.allowAnswer());
        assertEquals(PhoneLineReadinessGate.EVENT_AUTO_ANSWER_SKIPPED_NOT_READY, downDecision.eventType());
        assertTrue(downDecision.failureReasons().contains(PhoneLineReadinessGate.REASON_DAEMON_DISCONNECTED));
        assertTrue(
            downDecision.actionableAlerts().stream()
                .anyMatch(a -> PhoneLineReadinessGate.REASON_DAEMON_DISCONNECTED.equals(a.code())
                    && a.summary().contains("Daemon disconnected"))
        );

        JSONObject alertEvent = PhoneLineReadinessGate.buildAlertEventJson(
            downDecision.eventType(),
            downDecision.readiness(),
            "call-inbound-1",
            downDecision.failureReasons(),
            downDecision.actionableAlerts(),
            NOW_MS
        );
        assertEquals("auto_answer_skipped_not_ready", alertEvent.getString("eventType"));
        assertEquals("call-inbound-1", alertEvent.getString("callId"));
        JSONArray reasons = alertEvent.getJSONArray("failureReasons");
        assertTrue(reasons.length() >= 1);

        // Stale heartbeat (older than 60s threshold) must also refuse auto-answer.
        var daemonStale = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            true,
            true,
            true,
            NOW_MS - 120_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_NATIVE,
            shizukuReady(),
            false,
            false,
            false,
            false,
            null
        );
        var staleDecision = PhoneLineCallController.evaluateAutoAnswerGate(daemonStale);
        assertFalse(staleDecision.allowAnswer());
        assertTrue(staleDecision.failureReasons().contains(PhoneLineReadinessGate.REASON_DAEMON_STALE));
    }

    @Test
    public void redmiFullLineRefusesAutoAnswerWhenShizukuDeadOrNoAudioPath() {
        var shizukuDown = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            true,
            true,
            true,
            NOW_MS - 3_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_NATIVE,
            shizukuDead(),
            false,
            false,
            false,
            false,
            null
        );
        var decision = PhoneLineCallController.evaluateAutoAnswerGate(shizukuDown);
        assertFalse(decision.allowAnswer());
        assertEquals(PhoneLineReadinessGate.EVENT_AUTO_ANSWER_SKIPPED_NOT_READY, decision.eventType());
        assertTrue(decision.failureReasons().contains(PhoneLineReadinessGate.REASON_SHIZUKU_NOT_RUNNING));
        assertTrue(decision.failureReasons().contains(PhoneLineReadinessGate.REASON_NO_VIABLE_AUDIO_PATH));
        assertTrue(
            decision.actionableAlerts().stream()
                .anyMatch(a -> a.summary().contains("Shizuku not running"))
        );

        // Shizuku permission missing also fails closed.
        var permMissing = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            true,
            true,
            true,
            NOW_MS - 3_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_NATIVE,
            shizukuNeedsPermission(),
            false,
            false,
            false,
            false,
            null
        );
        var permDecision = PhoneLineCallController.evaluateAutoAnswerGate(permMissing);
        assertFalse(permDecision.allowAnswer());
        assertTrue(permDecision.failureReasons().contains(PhoneLineReadinessGate.REASON_SHIZUKU_PERMISSION_REQUIRED));

        // Missing ROLE_DIALER or unbound InCallService refuses auto-answer.
        var unboundService = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            false,
            true,
            true,
            NOW_MS - 3_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_NATIVE,
            shizukuReady(),
            false,
            false,
            false,
            false,
            null
        );
        var unboundDecision = PhoneLineCallController.evaluateAutoAnswerGate(unboundService);
        assertFalse(unboundDecision.allowAnswer());
        assertTrue(unboundDecision.failureReasons().contains(PhoneLineReadinessGate.REASON_INCALL_SERVICE_UNBOUND));
    }

    @Test
    public void redmiFullLineAutoBackendFallsBackToVocalisOnlyWhenHeadsetAndGatewayHealthy() {
        var vocalisReadyFallback = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            true,
            true,
            true,
            NOW_MS - 2_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            shizukuDead(),
            true,
            true,
            false,
            false,
            null
        );
        var okDecision = PhoneLineCallController.evaluateAutoAnswerGate(vocalisReadyFallback);
        assertTrue(okDecision.allowAnswer());
        assertEquals(PhoneLineReadinessGate.AUDIO_PATH_VOCALIS, okDecision.readiness().selectedAudioPath());
        assertEquals(PhoneLineReadinessGate.VOCALIS_READY, okDecision.readiness().vocalisStatus());

        // Headset connected, but Vocalis gateway unhealthy -> refuses auto-answer!
        var gatewayDown = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            true,
            true,
            true,
            NOW_MS - 2_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            shizukuDead(),
            true,
            false,
            false,
            false,
            null
        );
        var blockedDecision = PhoneLineCallController.evaluateAutoAnswerGate(gatewayDown);
        assertFalse(blockedDecision.allowAnswer());
        assertTrue(blockedDecision.failureReasons().contains(PhoneLineReadinessGate.REASON_VOCALIS_GATEWAY_UNHEALTHY));
        assertTrue(blockedDecision.failureReasons().contains(PhoneLineReadinessGate.REASON_NO_VIABLE_AUDIO_PATH));

        // Explicit vocalis backend requires headset even when Shizuku is ready!
        var vocalisNoHeadset = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            true,
            true,
            true,
            NOW_MS - 2_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_VOCALIS,
            shizukuReady(),
            false,
            true,
            false,
            false,
            null
        );
        var vocalisBlocked = PhoneLineCallController.evaluateAutoAnswerGate(vocalisNoHeadset);
        assertFalse(vocalisBlocked.allowAnswer());
        assertTrue(vocalisBlocked.failureReasons().contains(PhoneLineReadinessGate.REASON_VOCALIS_HEADSET_DISCONNECTED));
    }

    @Test
    public void galaxyOutboundCompanionSurfacesFailClosedRoleConflictInsteadOfCollapsingToFullLine() {
        var roleConflictInputs = new PhoneLineReadinessGate.Inputs(
            "galaxy-s26-ultra",
            PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION,
            true,
            true, // Unexpectedly holds ROLE_DIALER!
            true,
            true,
            true,
            NOW_MS - 1_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            shizukuReady(),
            false,
            false,
            true,
            false,
            null
        );

        var snap = PhoneLineReadinessGate.evaluate(roleConflictInputs);
        assertEquals(PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION, snap.role());
        assertTrue(snap.roleConflict());
        assertFalse(snap.ready());
        assertFalse(snap.autoAnswerReady());
        assertFalse(snap.outboundDialReady());
        assertTrue(snap.failureReasons().contains(PhoneLineReadinessGate.REASON_ROLE_CONFLICT));
        assertTrue(
            snap.actionableAlerts().stream()
                .anyMatch(a -> PhoneLineReadinessGate.REASON_ROLE_CONFLICT.equals(a.code()))
        );

        PhoneLineCompanionGuard guard = new PhoneLineCompanionGuard();
        PhoneLineCallController.CompanionStatus status = PhoneLineCallController.resolveCompanionStatus(
            null,
            PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION,
            true,
            true,
            false,
            guard,
            false,
            null
        );
        assertTrue(status.roleConflict());
        assertEquals(PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION, status.deviceRole());
    }

    @Test
    public void galaxyOutboundCompanionDialReadinessChecksDaemonObserverAndNativeAudioWhileKeepingPersonalCallsUntouched() {
        var readyCompanion = new PhoneLineReadinessGate.Inputs(
            "galaxy-s26-ultra",
            PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION,
            true,
            false,
            false,
            true,
            true,
            NOW_MS - 2_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            shizukuReady(),
            false,
            false,
            true,
            false,
            null
        );
        var readySnap = PhoneLineReadinessGate.evaluate(readyCompanion);
        assertTrue(readySnap.ready());
        assertTrue(readySnap.outboundDialReady());
        assertFalse("Companion must never auto-answer inbound calls", readySnap.autoAnswerReady());
        assertFalse(readySnap.roleConflict());

        // Missing PreciseCallState observer -> dial blocked immediately with actionable alert.
        var missingObserver = new PhoneLineReadinessGate.Inputs(
            "galaxy-s26-ultra",
            PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION,
            true,
            false,
            false,
            true,
            true,
            NOW_MS - 2_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            shizukuReady(),
            false,
            false,
            false,
            false,
            null
        );
        var missingObsSnap = PhoneLineReadinessGate.evaluate(missingObserver);
        assertFalse(missingObsSnap.outboundDialReady());
        assertTrue(
            missingObsSnap.failureReasons()
                .contains(PhoneLineReadinessGate.REASON_PRECISE_CALL_OBSERVER_UNAVAILABLE)
        );
        assertNotNull(missingObsSnap.primaryFailureSummary());

        // Private inbound and unarmed personal outbound calls remain 100% untouched.
        PhoneLineCompanionGuard guard = new PhoneLineCompanionGuard();
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(PhoneLineCompanionGuard.PRECISE_INCOMING, 0, 0, NOW_MS).action()
        );
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DIALING, 0, NOW_MS + 500L).action()
        );
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ACTIVE, 0, NOW_MS + 1_500L).action()
        );
        assertFalse(guard.hasOverseerOwnedCall());
    }

    @Test
    public void companionManualFallbackSwitchesNotificationOutOfDialingAndPreventsReattach() {
        PhoneLineCompanionGuard guard = new PhoneLineCompanionGuard();
        assertTrue(guard.armOutboundCall("companion-44", "+34912345678", 1_000L));
        assertEquals(
            PhoneLineCompanionGuard.ActionType.REPORT_DIALING,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DIALING, 0, 1_500L).action()
        );
        assertEquals(
            PhoneLineCompanionGuard.ActionType.START_NATIVE_DUPLEX,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ACTIVE, 0, 3_000L).action()
        );

        // Native audio fails to attach after pickup -> markManualFallback detaches Marta cleanly.
        var fallback = guard.markManualFallback(PhoneLineDuplexMonitor.REASON_NATIVE_AUDIO_ATTACH_FAILED);
        assertTrue(fallback.hadOwnedCall());
        assertEquals(PhoneLineCompanionGuard.Phase.MANUAL_FALLBACK, fallback.phase());
        assertEquals(PhoneLineDuplexMonitor.REASON_NATIVE_AUDIO_ATTACH_FAILED, guard.manualFallbackReason());
        assertFalse(guard.hasOverseerOwnedCall());
        assertTrue(guard.hasActiveOrTakenOverCall());

        // Subsequent ACTIVE callbacks never re-attach Marta; new place_call blocked while live.
        assertEquals(
            PhoneLineCompanionGuard.ActionType.IGNORE,
            guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ACTIVE, 0, 4_000L).action()
        );
        assertFalse(guard.armOutboundCall("companion-45", "+34919999999", 4_500L));

        // Notification copy switches explicitly to Manual Fallback (never stranded in dialing).
        var copy = PhoneLineCompanionService.resolveNotificationCopy(
            PhoneLineCompanionService.MODE_MANUAL_FALLBACK,
            "+34912345678",
            PhoneLineDuplexMonitor.REASON_NATIVE_AUDIO_ATTACH_FAILED
        );
        assertEquals(PhoneLineCompanionService.MODE_MANUAL_FALLBACK, copy.mode());
        assertTrue(copy.title().contains("Manual Fallback"));
        assertTrue(copy.text().contains("native_audio_attach_failed"));
        assertFalse(copy.title().toLowerCase().contains("dialing"));

        // When user hangs up in MANUAL_FALLBACK, guard MUST emit STOP_AND_END so notification,
        // wake lock, and call state clean up (S3 + Bugbot #1)!
        var endedTransition = guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DISCONNECTED, 0, 9_000L);
        assertEquals(PhoneLineCompanionGuard.ActionType.STOP_AND_END, endedTransition.action());
        assertEquals("companion-44", endedTransition.callId());
        assertEquals("+34912345678", endedTransition.phoneNumber());
        assertEquals(PhoneLineCallState.STATE_ENDED, endedTransition.mappedCallState());
        assertEquals(PhoneLineCompanionGuard.Phase.IDLE, guard.phase());
        assertTrue(guard.armOutboundCall("companion-46", "+34919999999", 10_000L));
    }

    @Test
    public void companionGuardManualFallbackIsIdempotentAndPreservesDetachAcrossTakeOver() {
        PhoneLineCompanionGuard guard = new PhoneLineCompanionGuard();
        assertTrue(guard.armOutboundCall("companion-50", "+34912345678", 1_000L));
        guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_DIALING, 0, 1_500L);
        guard.onPreciseCallState(0, PhoneLineCompanionGuard.PRECISE_ACTIVE, 0, 3_000L);

        // First markManualFallback transitions ACTIVE -> MANUAL_FALLBACK.
        var first = guard.markManualFallback(PhoneLineDuplexMonitor.REASON_DUPLEX_RX_STALLED);
        assertTrue(first.hadOwnedCall());
        assertEquals(PhoneLineCompanionGuard.Phase.MANUAL_FALLBACK, first.phase());

        // Second markManualFallback MUST be idempotent and MUST NOT resetLocked() mid-call!
        var second = guard.markManualFallback(PhoneLineDuplexMonitor.REASON_NATIVE_AUDIO_ATTACH_FAILED);
        assertFalse(second.hadOwnedCall());
        assertEquals(PhoneLineCompanionGuard.Phase.MANUAL_FALLBACK, second.phase());
        assertEquals(PhoneLineCompanionGuard.Phase.MANUAL_FALLBACK, guard.phase());
        assertTrue(guard.hasActiveOrTakenOverCall());

        // Tapping Take Over from MANUAL_FALLBACK transitions cleanly to TAKEN_OVER without resetting!
        var takenOver = guard.markTakenOver();
        assertTrue(takenOver.hadOwnedCall());
        assertEquals(PhoneLineCompanionGuard.Phase.TAKEN_OVER, takenOver.phase());
        assertEquals(PhoneLineCompanionGuard.Phase.TAKEN_OVER, guard.phase());
        assertTrue(guard.hasActiveOrTakenOverCall());

        // Late markManualFallback after TAKEN_OVER preserves TAKEN_OVER without resetting!
        var lateFallback = guard.markManualFallback(PhoneLineDuplexMonitor.REASON_SHIZUKU_DIED);
        assertFalse(lateFallback.hadOwnedCall());
        assertEquals(PhoneLineCompanionGuard.Phase.TAKEN_OVER, lateFallback.phase());
        assertEquals(PhoneLineCompanionGuard.Phase.TAKEN_OVER, guard.phase());
        assertFalse(guard.armOutboundCall("companion-blocked", "+34910000000", 5_000L));
    }

    @Test
    public void idleUnboundInCallServiceIsHealthyWhileRingingAutoAnswerStillRequiresBoundService() {
        var idleInputs = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            false, // S5: Idle InCallService is normally unbound when no call is live!
            true,
            true,
            NOW_MS - 3_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_NATIVE,
            shizukuReady(),
            false,
            false,
            false,
            false,
            null
        );

        // Idle device health MUST report ready=true with zero errors!
        var idleHealth = PhoneLineReadinessGate.evaluate(idleInputs);
        assertTrue("Idle full_line device should be ready without bound InCallService", idleHealth.ready());
        assertTrue(idleHealth.outboundDialReady());
        assertFalse(idleHealth.failureReasons().contains(PhoneLineReadinessGate.REASON_INCALL_SERVICE_UNBOUND));
        assertTrue(idleHealth.actionableAlerts().isEmpty());

        // Actual ringing auto-answer gate MUST still require inCallServiceBound=true!
        var autoAnswerDecision = PhoneLineCallController.evaluateAutoAnswerGate(idleInputs);
        assertFalse(autoAnswerDecision.allowAnswer());
        assertTrue(autoAnswerDecision.failureReasons().contains(PhoneLineReadinessGate.REASON_INCALL_SERVICE_UNBOUND));
    }

    @Test
    public void fullLineWithStaleCompanionFlagDoesNotTriggerFalseRoleConflict() {
        // Bugbot #3: explicit full_line + ROLE_DIALER held + companionModeEnabled=true -> NOT a role conflict!
        assertFalse(
            PhoneLineReadinessGate.detectRoleConflict(
                PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
                true,
                true
            )
        );
        assertEquals(
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            PhoneLineReadinessGate.resolveAuthoritativeRole(
                PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
                true,
                true
            )
        );
        var fullLineInputs = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            true,
            true,
            true,
            true,
            true,
            NOW_MS - 2_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            shizukuReady(),
            false,
            false,
            false,
            false,
            null
        );
        var snap = PhoneLineReadinessGate.evaluate(fullLineInputs);
        assertFalse(snap.roleConflict());
        assertEquals(PhoneLineCallController.DEVICE_ROLE_FULL_LINE, snap.role());
        assertTrue(snap.ready());

        // Contrast: configuredRole == null + companionModeEnabled == true + ROLE_DIALER == true -> IS a conflict!
        assertTrue(PhoneLineReadinessGate.detectRoleConflict(null, true, true));
    }

    @Test
    public void ringingPrewarmRoleConflictCommandGuardOutboundDialGateAndAttachFailureRouting() {
        var readyRingingInputs = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            true,
            true,
            true,
            NOW_MS - 1_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_NATIVE,
            shizukuReady(),
            false,
            false,
            false,
            false,
            null
        );
        var unreadyInputs = new PhoneLineReadinessGate.Inputs(
            "redmi-15c",
            PhoneLineCallController.DEVICE_ROLE_FULL_LINE,
            false,
            true,
            true,
            true,
            false, // daemon disconnected
            NOW_MS - 1_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_NATIVE,
            shizukuReady(),
            false,
            false,
            false,
            false,
            null
        );

        // S1: Redmi ringing prewarm requires autoAnswerEnabled AND passing readiness gate!
        assertTrue(PhoneLineCallController.shouldPrewarmOnRinging(true, readyRingingInputs));
        assertFalse(PhoneLineCallController.shouldPrewarmOnRinging(false, readyRingingInputs));
        assertFalse(PhoneLineCallController.shouldPrewarmOnRinging(true, unreadyInputs));

        // S8: Role conflict rejects non-manual commands while allowing manual user actions.
        var remoteBlocked = PhoneLineCallController.checkRoleConflictCommandGuard(false, true, "Role conflict");
        assertNotNull(remoteBlocked);
        assertFalse(remoteBlocked.ok());
        assertTrue(remoteBlocked.error().contains("Role conflict"));
        assertTrue(PhoneLineCallController.checkRoleConflictCommandGuard(true, true, "Role conflict") == null);

        // S9: Remote full_line placeCall blocked when outboundDialReady() is false; manual stays unblocked.
        var remoteDialBlocked = PhoneLineCallController.evaluateFullLineOutboundDialGate(unreadyInputs, false);
        assertNotNull(remoteDialBlocked);
        assertFalse(remoteDialBlocked.ok());
        assertTrue(PhoneLineCallController.evaluateFullLineOutboundDialGate(unreadyInputs, true) == null);
        assertTrue(PhoneLineCallController.evaluateFullLineOutboundDialGate(readyRingingInputs, false) == null);

        // S10: Redmi attach failure chooses EITHER Vocalis USB fallback OR manual handset fallback — never both!
        assertEquals(
            PhoneLineCallController.FullLineAttachFailureAction.FALLBACK_TO_VOCALIS_USB,
            PhoneLineCallController.planFullLineAttachFailureAction(true, true)
        );
        assertEquals(
            PhoneLineCallController.FullLineAttachFailureAction.TRIGGER_MANUAL_FALLBACK,
            PhoneLineCallController.planFullLineAttachFailureAction(true, false)
        );
        assertEquals(
            PhoneLineCallController.FullLineAttachFailureAction.TRIGGER_MANUAL_FALLBACK,
            PhoneLineCallController.planFullLineAttachFailureAction(false, true)
        );
    }

    @Test
    public void aPhoneWithoutSimOrInAirplaneModeSaysSoAndLeavesTheCallToAndroid() {
        var ready = PhoneLineReadinessGate.evaluate(companionInputs(PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION));
        assertTrue(ready.outboundDialReady());
        assertSame(ready, PhoneLineReadinessGate.withoutNetwork(ready, true, false));

        var inFlight = PhoneLineReadinessGate.withoutNetwork(ready, true, true);
        assertEquals(PhoneLineReadinessGate.ALERT_AIRPLANE_MODE, inFlight.actionableAlerts().get(0).code());
        assertTrue(inFlight.outboundDialReady());
        assertEquals(ready.failureReasons(), inFlight.failureReasons());

        var noSim = PhoneLineReadinessGate.withoutNetwork(ready, false, true);
        assertEquals(1, noSim.actionableAlerts().size());
        assertEquals(PhoneLineReadinessGate.ALERT_NO_SIM, noSim.actionableAlerts().get(0).code());

        var unused = PhoneLineReadinessGate.evaluate(companionInputs(PhoneLineCallController.DEVICE_ROLE_DISABLED));
        assertSame(unused, PhoneLineReadinessGate.withoutNetwork(unused, false, true));
    }

    private static PhoneLineReadinessGate.Inputs companionInputs(String role) {
        return new PhoneLineReadinessGate.Inputs(
            "own-phone",
            role,
            PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION.equals(role),
            false,
            false,
            true,
            true,
            NOW_MS - 1_000L,
            NOW_MS,
            PhoneLineReadinessGate.DEFAULT_DAEMON_STALE_THRESHOLD_MS,
            PhoneLineNativeAudioCapability.BACKEND_AUTO,
            shizukuReady(),
            false,
            false,
            true,
            false,
            null
        );
    }
}
