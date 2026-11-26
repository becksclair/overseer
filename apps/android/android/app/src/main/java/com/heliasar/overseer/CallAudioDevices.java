package com.heliasar.overseer;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import com.getcapacitor.JSObject;
import org.json.JSONArray;

/** Audio focus and communication routes for one call. All operations run on the main looper. */
final class CallAudioDevices {
    private final AudioManager audio;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AudioManager.OnAudioFocusChangeListener focusListener;
    private final Runnable changed;
    private final AudioDeviceCallback devices = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added) { changed.run(); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) { changed.run(); }
    };
    private AudioFocusRequest focusRequest;
    private AudioManager.OnCommunicationDeviceChangedListener routeListener;
    private boolean ownsFocus;
    private boolean configured;
    private String selection = "auto";

    CallAudioDevices(Context context, AudioManager.OnAudioFocusChangeListener focus, Runnable changed) {
        this.audio = context.getSystemService(AudioManager.class);
        this.focusListener = focus;
        this.changed = changed;
    }

    void start() {
        int focus;
        if (Build.VERSION.SDK_INT >= 26) {
            focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setWillPauseWhenDucked(true)
                .setOnAudioFocusChangeListener(focusListener, main).build();
            focus = audio.requestAudioFocus(focusRequest);
        } else {
            focus = audio.requestAudioFocus(focusListener, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT);
        }
        if (focus != AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
            throw new IllegalStateException("Another app is using call audio");
        ownsFocus = true;
        audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
        configured = true;
        audio.registerAudioDeviceCallback(devices, main);
        if (Build.VERSION.SDK_INT >= 31) {
            routeListener = device -> changed.run();
            audio.addOnCommunicationDeviceChangedListener(main::post, routeListener);
        }
    }

    void close() {
        if (configured) {
            audio.unregisterAudioDeviceCallback(devices);
            if (Build.VERSION.SDK_INT >= 31) {
                if (routeListener != null) audio.removeOnCommunicationDeviceChangedListener(routeListener);
                if (!selection.equals("auto")) audio.clearCommunicationDevice();
            } else if (selection.equals("speaker")) {
                audio.setSpeakerphoneOn(false);
            }
            audio.setMode(AudioManager.MODE_NORMAL);
            configured = false;
        }
        if (ownsFocus) {
            if (Build.VERSION.SDK_INT >= 26) audio.abandonAudioFocusRequest(focusRequest);
            else audio.abandonAudioFocus(focusListener);
            ownsFocus = false;
        }
    }

    void select(String id) {
        if (Build.VERSION.SDK_INT >= 31) {
            if ("auto".equals(id)) audio.clearCommunicationDevice();
            else {
                AudioDeviceInfo target = null;
                for (AudioDeviceInfo candidate : audio.getAvailableCommunicationDevices())
                    if (Integer.toString(candidate.getId()).equals(id)) target = candidate;
                if (target == null || !audio.setCommunicationDevice(target))
                    throw new IllegalArgumentException("Audio output is no longer available");
            }
        } else {
            if (!("auto".equals(id) || "speaker".equals(id)))
                throw new IllegalArgumentException("Unknown audio output");
            audio.setSpeakerphoneOn("speaker".equals(id));
        }
        selection = id;
    }

    JSObject snapshot() {
        JSONArray routes = new JSONArray();
        if (Build.VERSION.SDK_INT >= 31) {
            AudioDeviceInfo current = audio.getCommunicationDevice();
            routes.put(option("auto", "Automatic" + (current == null ? "" : " · " + label(current))));
            boolean available = false;
            for (AudioDeviceInfo device : audio.getAvailableCommunicationDevices()) {
                String id = Integer.toString(device.getId());
                routes.put(option(id, label(device)));
                if (id.equals(selection)) available = true;
            }
            if (!available) selection = "auto";
        } else {
            routes.put(option("auto", "Automatic"));
            routes.put(option("speaker", "Speaker"));
        }
        JSObject result = new JSObject();
        result.put("routes", routes);
        result.put("selection", selection);
        return result;
    }

    private static JSObject option(String id, String label) {
        JSObject value = new JSObject();
        value.put("id", id);
        value.put("label", label);
        return value;
    }

    private static String label(AudioDeviceInfo device) {
        return switch (device.getType()) {
            case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "Earpiece";
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE -> "Speaker";
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET,
                    AudioDeviceInfo.TYPE_HEARING_AID -> "Bluetooth headset";
            case AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "Wired headset";
            case AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE -> "USB audio";
            default -> device.getProductName().toString();
        };
    }
}
