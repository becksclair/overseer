package com.heliasar.overseer;

import java.util.List;
import java.util.Locale;

/**
 * Pure audio-endpoint selection logic preferring the USB UAC2 {@code VocalisHeadset} endpoint
 * while preserving explicit manual earpiece, speaker, or Bluetooth route choices.
 */
final class PhoneLineAudioRouteSelector {
    static final String ROUTE_USB_HEADSET = "usb_headset";
    static final String ROUTE_WIRED_HEADSET = "wired_headset";
    static final String ROUTE_EARPIECE = "earpiece";
    static final String ROUTE_SPEAKER = "speaker";
    static final String ROUTE_BLUETOOTH = "bluetooth";
    static final String ROUTE_STREAMING = "streaming";
    static final String ROUTE_UNKNOWN = "unknown";

    record EndpointInfo(String id, String name, String type) {}

    private PhoneLineAudioRouteSelector() {}

    static boolean isVocalisOrUsbName(String name) {
        if (name == null || name.isBlank()) return false;
        String lower = name.toLowerCase(Locale.ROOT);
        return lower.contains("vocalisheadset")
            || lower.contains("vocalis")
            || lower.contains("usb")
            || lower.contains("uac");
    }

    /**
     * Selects the preferred wired/USB headset endpoint:
     * 1. Wired headset matching {@code VocalisHeadset}
     * 2. Wired headset matching USB/UAC naming
     * 3. Any wired headset endpoint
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

    static boolean isUsbHeadsetConnected(List<EndpointInfo> endpoints, boolean audioManagerUsbPresent) {
        if (audioManagerUsbPresent) return true;
        return selectPreferredUsbHeadset(endpoints) != null;
    }

    static String canonicalRouteName(EndpointInfo active) {
        if (active == null) return null;
        if (ROUTE_WIRED_HEADSET.equals(active.type()) && isVocalisOrUsbName(active.name())) {
            return ROUTE_USB_HEADSET;
        }
        return active.type();
    }
}
