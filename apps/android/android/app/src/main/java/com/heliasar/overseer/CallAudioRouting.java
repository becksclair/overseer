package com.heliasar.overseer;

import static android.media.AudioDeviceInfo.*;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Chooses among communication outputs for a single call. */
final class CallAudioRouting {
    static final String PHONE = "phone";

    record Output(int id, int type, String product) {}
    private List<Output> outputs = List.of();
    private Map<String, String> routes = Map.of();
    private String preference;
    private boolean near;
    private boolean focused;

    // Route diagnostics must never include a product name, address or device ID.
    static String speechRoute(int type) {
        return switch (type) {
            case TYPE_BUILTIN_EARPIECE -> "earpiece";
            case TYPE_BUILTIN_SPEAKER, TYPE_BUILTIN_SPEAKER_SAFE -> "loudspeaker";
            case TYPE_WIRED_HEADSET, TYPE_WIRED_HEADPHONES, TYPE_USB_HEADSET -> "wired";
            case TYPE_BLUETOOTH_SCO, TYPE_BLE_HEADSET, TYPE_BLUETOOTH_A2DP, TYPE_HEARING_AID -> "bluetooth";
            default -> "unknown";
        };
    }

    String key(Output output) {
        return switch (output.type()) {
            case TYPE_BUILTIN_EARPIECE, TYPE_BUILTIN_SPEAKER, TYPE_BUILTIN_SPEAKER_SAFE -> PHONE;
            default -> String.valueOf(output.id());
        };
    }

    void update(List<Output> available) {
        outputs = available;
        Map<String, String> next = new LinkedHashMap<>();
        for (Output output : outputs) {
            String key = key(output);
            String label = output.product();
            if (PHONE.equals(key)) label = "Speaker";
            else if (label == null || label.isBlank()) {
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
        if (preference != null && !routes.containsKey(preference)) preference = null;
    }

    Map<String, String> routes() { return routes; }
    boolean focused() { return focused; }
    void setFocused(boolean focused) { this.focused = focused; }

    void prefer(String route) { preference = route; }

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
            if (preferred != null && !route.equals(preferred)) continue;
            int rank;
            if (PHONE.equals(route)) {
                rank = (output.type() == TYPE_BUILTIN_EARPIECE) == near ? 2 : 1;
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
