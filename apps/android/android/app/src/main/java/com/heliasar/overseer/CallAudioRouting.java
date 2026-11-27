package com.heliasar.overseer;

import static android.media.AudioDeviceInfo.*;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Chooses among communication outputs for a single call. */
final class CallAudioRouting {
    static final String PHONE = "phone";
    private static final String BLUETOOTH = "bluetooth";
    private static final String WIRED = "wired";

    record Output(int id, int type, String product) {}
    private final boolean modern;
    private List<Output> outputs = List.of();
    private Map<String, String> routes = Map.of();
    private String preference;
    private boolean near;
    private boolean focused;
    private boolean scoFailed;

    CallAudioRouting(boolean modern) { this.modern = modern; }

    String key(Output output) {
        return switch (output.type()) {
            case TYPE_BUILTIN_EARPIECE, TYPE_BUILTIN_SPEAKER, TYPE_BUILTIN_SPEAKER_SAFE -> PHONE;
            default -> modern ? String.valueOf(output.id()) : switch (output.type()) {
                case TYPE_BLUETOOTH_SCO -> BLUETOOTH;
                case TYPE_WIRED_HEADSET, TYPE_WIRED_HEADPHONES, TYPE_USB_DEVICE,
                    TYPE_USB_HEADSET, TYPE_USB_ACCESSORY, TYPE_HEARING_AID -> WIRED;
                default -> "";
            };
        };
    }

    void update(List<Output> available) {
        outputs = available;
        Map<String, String> next = new LinkedHashMap<>();
        for (Output output : outputs) {
            String key = key(output);
            if (key.isEmpty()) continue;
            String label = output.product();
            if (PHONE.equals(key)) label = "Speaker";
            else if (!modern && next.containsKey(key)) {
                // Legacy APIs select SCO or the system-wired output, never an individual port.
                label = BLUETOOTH.equals(key) ? "Bluetooth headset" : "System headset";
            } else if (label == null || label.isBlank()) {
                label = switch (output.type()) {
                    case TYPE_BLUETOOTH_SCO, TYPE_BLE_HEADSET, TYPE_BLE_SPEAKER -> "Bluetooth audio";
                    case TYPE_USB_DEVICE, TYPE_USB_HEADSET, TYPE_USB_ACCESSORY -> "USB audio";
                    case TYPE_WIRED_HEADSET, TYPE_WIRED_HEADPHONES -> "Wired headset";
                    case TYPE_HEARING_AID -> "Hearing aid";
                    default -> "Audio device " + output.id();
                };
            }
            next.put(key, label);
        }
        routes = next;
        if (!routes.containsKey(BLUETOOTH)) scoFailed = false;
        if (preference != null && !routes.containsKey(preference)) preference = null;
    }

    Map<String, String> routes() { return routes; }
    boolean focused() { return focused; }
    void setFocused(boolean focused) { this.focused = focused; }

    void prefer(String route) {
        preference = route;
        if (BLUETOOTH.equals(route)) scoFailed = false;
    }

    void legacyScoFailed() {
        scoFailed = true;
        if (BLUETOOTH.equals(preference)) preference = null;
    }

    String legacySelection(boolean speakerOn, boolean scoConnected) {
        if (!focused) return "";
        if (speakerOn) return PHONE;
        if (scoConnected) return BLUETOOTH;
        return routes.containsKey(WIRED) ? WIRED : PHONE;
    }

    boolean proximity(float distance, float maximumRange) {
        // Binary sensors report their maximum range for "far", even when it is less than 5 cm.
        boolean next = distance >= 0 && distance < Math.min(maximumRange, 5f);
        if (near == next) return false;
        near = next;
        return true;
    }

    Output target(int currentId, String choice) {
        if (choice != null && !routes.containsKey(choice))
            throw new IllegalArgumentException("Audio output is no longer available");
        if (!focused) return null;
        String preferred = choice == null ? preference : choice;
        Output best = null;
        int bestRank = 0;
        for (Output output : outputs) {
            String route = key(output);
            if (route.isEmpty() || (preferred != null && !route.equals(preferred))) continue;
            if (scoFailed && BLUETOOTH.equals(route) && choice == null) continue;
            int rank;
            if (PHONE.equals(route)) {
                // On old Android disabling speakerphone with a wired headset selects that headset.
                boolean useEar = near && (modern || !routes.containsKey(WIRED));
                rank = (output.type() == TYPE_BUILTIN_EARPIECE) == useEar ? 2 : 1;
            } else if (!modern) {
                rank = WIRED.equals(route) ? 4 : 3;
            } else {
                rank = output.id() == currentId ? 4 : 3;
            }
            if (rank > bestRank) {
                best = output;
                bestRank = rank;
            }
        }
        return best;
    }
}
