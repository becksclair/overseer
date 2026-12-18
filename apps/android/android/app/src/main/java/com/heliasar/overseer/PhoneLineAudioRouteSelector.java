package com.heliasar.overseer;

import java.util.List;
import java.util.Locale;

/**
 * Pure audio-endpoint selection logic preferring the USB UAC2 {@code VocalisHeadset} endpoint
 * while preserving explicit manual earpiece, speaker, or Bluetooth route choices and restricting
 * {@code usbHeadsetConnected} strictly to USB headset / UAC2 duplex audio devices.
 */
final class PhoneLineAudioRouteSelector {
    static final String ROUTE_USB_HEADSET = "usb_headset";
    static final String ROUTE_WIRED_HEADSET = "wired_headset";
    static final String ROUTE_EARPIECE = "earpiece";
    static final String ROUTE_SPEAKER = "speaker";
    static final String ROUTE_BLUETOOTH = "bluetooth";
    static final String ROUTE_STREAMING = "streaming";
    static final String ROUTE_UNKNOWN = "unknown";

    // Mirror of Android AudioDeviceInfo.TYPE_* constants for pure JVM unit testing.
    static final int AUDIO_DEVICE_TYPE_WIRED_HEADSET = 3;
    static final int AUDIO_DEVICE_TYPE_USB_DEVICE = 11;
    static final int AUDIO_DEVICE_TYPE_USB_HEADSET = 22;

    record EndpointInfo(String id, String name, String type) {}

    private PhoneLineAudioRouteSelector() {}

    static boolean isVocalisOrUsbName(String name) {
        if (name == null || name.isBlank()) return false;
        String lower = name.toLowerCase(Locale.ROOT);
        return lower.contains("vocalisheadset")
            || lower.contains("vocalis")
            || lower.contains("uac")
            || (lower.contains("usb")
                && (lower.contains("headset")
                    || lower.contains("audio")
                    || lower.contains("handset")
                    || lower.contains("earphone")
                    || lower.contains("phone")
                    || lower.contains("mic")));
    }

    /**
     * Returns true ONLY when an {@link EndpointInfo} identifies a USB / UAC2 headset
     * (never an ordinary 3.5mm analog wired headset).
     */
    static boolean isUsbHeadsetEndpoint(EndpointInfo ep) {
        if (ep == null) return false;
        if (ROUTE_USB_HEADSET.equals(ep.type())) return true;
        return ROUTE_WIRED_HEADSET.equals(ep.type()) && isVocalisOrUsbName(ep.name());
    }

    /**
     * Classifies an Android {@code AudioDeviceInfo} entry:
     * - {@code TYPE_USB_HEADSET} -> always true.
     * - {@code TYPE_USB_DEVICE} -> true ONLY when it provides duplex audio (both sink and source)
     *   AND has a Vocalis/USB/UAC audio headset product name (excluding unrelated USB peripherals
     *   or playback-only DACs).
     * - {@code TYPE_WIRED_HEADSET} (3.5mm analog jack) -> always false.
     */
    static boolean isUsbAudioHeadsetDevice(
        int deviceType,
        String productName,
        boolean hasSink,
        boolean hasSource
    ) {
        if (deviceType == AUDIO_DEVICE_TYPE_USB_HEADSET) {
            return true;
        }
        if (deviceType == AUDIO_DEVICE_TYPE_USB_DEVICE) {
            return hasSink && hasSource && isVocalisOrUsbName(productName);
        }
        return false;
    }

    /**
     * Selects the preferred wired/USB headset endpoint for routing:
     * 1. Wired/USB headset matching {@code VocalisHeadset}
     * 2. Wired/USB headset matching USB/UAC naming
     * 3. Any wired headset endpoint (API 34 may report USB headset generically as wired_headset)
     */
    static EndpointInfo selectPreferredUsbHeadset(List<EndpointInfo> endpoints) {
        if (endpoints == null || endpoints.isEmpty()) return null;

        EndpointInfo vocalis = null;
        EndpointInfo usbNamed = null;
        EndpointInfo anyWired = null;

        for (EndpointInfo ep : endpoints) {
            if (ep == null) continue;
            String name = ep.name() == null ? "" : ep.name().toLowerCase(Locale.ROOT);
            boolean wired = ROUTE_WIRED_HEADSET.equals(ep.type()) || ROUTE_USB_HEADSET.equals(ep.type());
            if (!wired) continue;
            if (name.contains("vocalisheadset")) {
                vocalis = ep;
                break;
            }
            if (usbNamed == null && isVocalisOrUsbName(name)) {
                usbNamed = ep;
            }
            if (anyWired == null) {
                anyWired = ep;
            }
        }

        if (vocalis != null) return vocalis;
        if (usbNamed != null) return usbNamed;
        return anyWired;
    }

    static EndpointInfo selectForTargetRoute(String targetRoute, List<EndpointInfo> endpoints) {
        if (endpoints == null || endpoints.isEmpty()) return null;
        String normalized = targetRoute == null || targetRoute.isBlank()
            ? ROUTE_USB_HEADSET
            : targetRoute.trim().toLowerCase(Locale.ROOT);
        if (ROUTE_USB_HEADSET.equals(normalized) || ROUTE_WIRED_HEADSET.equals(normalized)) {
            return selectPreferredUsbHeadset(endpoints);
        }
        for (EndpointInfo ep : endpoints) {
            if (ep != null && normalized.equals(ep.type())) {
                return ep;
            }
        }
        return null;
    }

    /**
     * Strictly reports whether a USB headset / UAC2 device is connected, ignoring ordinary
     * 3.5mm wired headsets and unrelated USB peripherals.
     */
    static boolean isUsbHeadsetConnected(List<EndpointInfo> endpoints, boolean audioManagerUsbHeadsetPresent) {
        if (audioManagerUsbHeadsetPresent) return true;
        if (endpoints == null || endpoints.isEmpty()) return false;
        for (EndpointInfo ep : endpoints) {
            if (isUsbHeadsetEndpoint(ep)) return true;
        }
        return false;
    }

    static String canonicalRouteName(EndpointInfo active) {
        if (active == null) return null;
        if (ROUTE_WIRED_HEADSET.equals(active.type()) && isVocalisOrUsbName(active.name())) {
            return ROUTE_USB_HEADSET;
        }
        return active.type();
    }
}
