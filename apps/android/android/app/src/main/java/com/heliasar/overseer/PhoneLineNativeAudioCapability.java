package com.heliasar.overseer;

import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import java.util.Locale;
import org.json.JSONException;
import org.json.JSONObject;
import rikka.shizuku.Shizuku;

/**
 * Capability detection and backend preference resolution for native on-device cellular duplex
 * audio (Root / {@code priv-app} or Shizuku {@code UserService} running under {@code uid 2000}).
 *
 * Pure-Java evaluation methods are separated from Android framework queries so JVM unit tests
 * verify every capability, permission, and backend-selection transition deterministically.
 */
final class PhoneLineNativeAudioCapability {
    static final String BACKEND_AUTO = "auto";
    static final String BACKEND_NATIVE = "native";
    static final String BACKEND_VOCALIS = "vocalis";

    static final String MODE_PRIV_APP = "priv_app";
    static final String MODE_SHIZUKU = "shizuku";
    static final String MODE_UNAVAILABLE = "unavailable";

    static final String REASON_SHIZUKU_PERMISSION_REQUIRED = "shizuku_permission_required";
    static final String REASON_SHIZUKU_NOT_RUNNING = "shizuku_not_running";
    static final String REASON_UNSUPPORTED_DEVICE = "unsupported_device";

    static final String PERMISSION_CAPTURE_AUDIO_OUTPUT = "android.permission.CAPTURE_AUDIO_OUTPUT";
    static final String PERMISSION_MODIFY_AUDIO_ROUTING = "android.permission.MODIFY_AUDIO_ROUTING";
    static final String SHIZUKU_MANAGER_PACKAGE = "moe.shizuku.privileged.api";

    record ProbeInputs(
        boolean hasCaptureAudioOutput,
        boolean hasModifyAudioRouting,
        boolean hasTelephonyOut,
        boolean hasTelephonyIn,
        boolean shizukuBinderAlive,
        boolean shizukuPermissionGranted,
        boolean shizukuInstalled
    ) {}

    record Status(
        String mode,
        boolean available,
        boolean active,
        String reason,
        String txStrategy,
        boolean shizukuRunning,
        boolean shizukuPermissionGranted,
        boolean hasTelephonyDevices,
        String audioBackend
    ) {
        /** Serializes strictly to {@code phoneLineNativeAudioStatusSchema}. */
        JSONObject toProtocolJson() throws JSONException {
            JSONObject obj = new JSONObject();
            obj.put("mode", mode);
            obj.put("available", available);
            obj.put("active", active);
            if (audioBackend != null && !audioBackend.isBlank()) {
                obj.put("audioBackend", audioBackend);
            }
            if (reason != null && !reason.isBlank()) {
                obj.put("reason", reason);
            }
            if (txStrategy != null && !txStrategy.isBlank()) {
                obj.put("txStrategy", txStrategy);
            }
            return obj;
        }

        /** Extended status object returned by {@link PhoneLineControlPlugin#getNativeAudioStatus}. */
        JSONObject toPluginJson() throws JSONException {
            JSONObject obj = new JSONObject();
            obj.put("mode", mode);
            obj.put("available", available);
            obj.put("active", active);
            obj.put("reason", reason != null ? reason : JSONObject.NULL);
            obj.put("txStrategy", txStrategy != null ? txStrategy : JSONObject.NULL);
            obj.put("shizukuRunning", shizukuRunning);
            obj.put("shizukuPermissionGranted", shizukuPermissionGranted);
            obj.put("hasTelephonyDevices", hasTelephonyDevices);
            obj.put("audioBackend", audioBackend);
            return obj;
        }

        String protocolContentKey() {
            return mode + "|" + available + "|" + active + "|" + audioBackend + "|" + reason + "|" + txStrategy;
        }
    }

    private PhoneLineNativeAudioCapability() {}

    static String normalizeBackend(String raw) {
        if (raw == null || raw.isBlank()) return BACKEND_AUTO;
        String lower = raw.trim().toLowerCase(Locale.ROOT);
        if (BACKEND_NATIVE.equals(lower)) return BACKEND_NATIVE;
        if (BACKEND_VOCALIS.equals(lower)) return BACKEND_VOCALIS;
        return BACKEND_AUTO;
    }

    /** Pure-Java capability decision logic shared across unit tests and Android runtime. */
    static Status evaluate(
        ProbeInputs inputs,
        String rawAudioBackend,
        boolean active,
        String txStrategy
    ) {
        String backend = normalizeBackend(rawAudioBackend);
        boolean hasTelephony = inputs.hasTelephonyOut() && inputs.hasTelephonyIn();

        String mode;
        boolean available;
        String reason;

        if (!hasTelephony) {
            mode = MODE_UNAVAILABLE;
            available = false;
            reason = REASON_UNSUPPORTED_DEVICE;
        } else if (inputs.hasCaptureAudioOutput() && inputs.hasModifyAudioRouting()) {
            mode = MODE_PRIV_APP;
            available = true;
            reason = null;
        } else if (inputs.shizukuBinderAlive()) {
            if (inputs.shizukuPermissionGranted()) {
                mode = MODE_SHIZUKU;
                available = true;
                reason = null;
            } else {
                mode = MODE_UNAVAILABLE;
                available = false;
                reason = REASON_SHIZUKU_PERMISSION_REQUIRED;
            }
        } else {
            mode = MODE_UNAVAILABLE;
            available = false;
            reason = REASON_SHIZUKU_NOT_RUNNING;
        }

        boolean effectiveActive = active && available;
        String effectiveTxStrategy = effectiveActive ? txStrategy : null;
        return new Status(
            mode,
            available,
            effectiveActive,
            reason,
            effectiveTxStrategy,
            inputs.shizukuBinderAlive(),
            inputs.shizukuBinderAlive() && inputs.shizukuPermissionGranted(),
            hasTelephony,
            backend
        );
    }

    /**
     * Native duplex audio activates ONLY when either {@code ROLE_DIALER} is held OR an armed
     * Overseer outbound companion call is active, the cellular call has reached {@code STATE_ACTIVE},
     * the configured audio backend allows native ({@code auto} or {@code native}), and native
     * capability is ready ({@code priv_app} or {@code shizuku}).
     */
    static boolean shouldActivateNative(
        String rawAudioBackend,
        Status capability,
        boolean hasDialerRole,
        String callState
    ) {
        return shouldActivateNative(rawAudioBackend, capability, hasDialerRole, false, callState);
    }

    static boolean shouldActivateNative(
        String rawAudioBackend,
        Status capability,
        boolean hasDialerRole,
        boolean companionOutboundArmedActive,
        String callState
    ) {
        if (!hasDialerRole && !companionOutboundArmedActive) return false;
        if (!PhoneLineCallState.STATE_ACTIVE.equals(callState)) return false;
        if (BACKEND_VOCALIS.equals(normalizeBackend(rawAudioBackend))) return false;
        return capability != null
            && capability.available()
            && (MODE_PRIV_APP.equals(capability.mode()) || MODE_SHIZUKU.equals(capability.mode()));
    }

    /**
     * Skips automatic USB headset routing whenever native on-device audio is going to handle (or
     * is currently handling) the cellular call, or when the user explicitly pinned Native-only.
     */
    static boolean shouldSkipUsbAutoRoute(String rawAudioBackend, Status capability) {
        String backend = normalizeBackend(rawAudioBackend);
        if (BACKEND_VOCALIS.equals(backend)) return false;
        if (BACKEND_NATIVE.equals(backend)) return true;
        return capability != null && (capability.available() || capability.active());
    }

    /** Android runtime probe combining direct priv-app permissions, AudioManager devices, and Shizuku. */
    static Status detect(
        Context context,
        String audioBackend,
        boolean active,
        String txStrategy
    ) {
        if (context == null) {
            return evaluate(
                new ProbeInputs(false, false, false, false, false, false, false),
                audioBackend,
                false,
                null
            );
        }

        boolean hasCaptureOutput = false;
        boolean hasModifyRouting = false;
        try {
            hasCaptureOutput =
                context.checkSelfPermission(PERMISSION_CAPTURE_AUDIO_OUTPUT)
                    == PackageManager.PERMISSION_GRANTED;
            hasModifyRouting =
                context.checkSelfPermission(PERMISSION_MODIFY_AUDIO_ROUTING)
                    == PackageManager.PERMISSION_GRANTED;
        } catch (Throwable ignored) {
            // Treat unreadable permission state as denied.
        }

        boolean hasTelephonyOut = false;
        boolean hasTelephonyIn = false;
        try {
            AudioManager am = context.getSystemService(AudioManager.class);
            if (am != null) {
                for (AudioDeviceInfo device : am.getDevices(AudioManager.GET_DEVICES_ALL)) {
                    if (device.getType() == AudioDeviceInfo.TYPE_TELEPHONY) {
                        if (device.isSink()) hasTelephonyOut = true;
                        if (device.isSource()) hasTelephonyIn = true;
                    }
                }
            }
        } catch (Throwable ignored) {
            // Treat device enumeration failure as unavailable.
        }

        boolean shizukuAlive = false;
        boolean shizukuGranted = false;
        try {
            shizukuAlive = Shizuku.pingBinder();
            if (shizukuAlive) {
                shizukuGranted = Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED;
            }
        } catch (Throwable ignored) {
            // Shizuku provider/binder not present or not initialized.
        }

        boolean shizukuInstalled = false;
        try {
            context.getPackageManager().getPackageInfo(SHIZUKU_MANAGER_PACKAGE, 0);
            shizukuInstalled = true;
        } catch (Throwable ignored) {
            shizukuInstalled = false;
        }

        return evaluate(
            new ProbeInputs(
                hasCaptureOutput,
                hasModifyRouting,
                hasTelephonyOut,
                hasTelephonyIn,
                shizukuAlive,
                shizukuGranted,
                shizukuInstalled
            ),
            audioBackend,
            active,
            txStrategy
        );
    }
}
