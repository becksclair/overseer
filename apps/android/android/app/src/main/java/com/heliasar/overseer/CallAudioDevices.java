package com.heliasar.overseer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.media.AudioAttributes;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

/** Audio focus and communication routes for one call. All operations run on the main looper. */
final class CallAudioDevices implements SensorEventListener {
    private final Context context;
    private final AudioManager audio;
    private final SensorManager sensors;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AudioManager.OnAudioFocusChangeListener focusListener;
    private final CallAudioRouting routing = new CallAudioRouting(Build.VERSION.SDK_INT >= 31);
    private final Runnable stateChanged;
    private Map<String, String> routes = Map.of();
    private String selection = "";
    private final AudioDeviceCallback devices = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added) { refresh(null); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) { refresh(null); }
    };
    private AudioFocusRequest focusRequest;
    private AudioManager.OnCommunicationDeviceChangedListener routeListener;
    private boolean ownsFocus;
    private boolean configured;
    private int requestedId = -1;
    private boolean speakerRequested;
    private boolean scoRequested;
    private boolean scoConnected;
    private BroadcastReceiver scoState;

    CallAudioDevices(Context context, AudioManager.OnAudioFocusChangeListener focus, Runnable stateChanged) {
        this.context = context;
        audio = context.getSystemService(AudioManager.class);
        sensors = context.getSystemService(SensorManager.class);
        focusListener = focus;
        this.stateChanged = stateChanged;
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
            routeListener = device -> refresh(null);
            audio.addOnCommunicationDeviceChangedListener(main::post, routeListener);
        } else {
            scoState = new BroadcastReceiver() {
                @Override public void onReceive(Context context, Intent intent) {
                    if (!configured) return;
                    int state = intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, AudioManager.SCO_AUDIO_STATE_ERROR);
                    scoConnected = state == AudioManager.SCO_AUDIO_STATE_CONNECTED;
                    if (scoRequested && !isInitialStickyBroadcast() && state == AudioManager.SCO_AUDIO_STATE_DISCONNECTED) {
                        routing.legacyScoFailed();
                    }
                    refresh(null);
                }
            };
            context.registerReceiver(scoState, new IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED));
        }
        Sensor proximity = sensors == null ? null : sensors.getDefaultSensor(Sensor.TYPE_PROXIMITY);
        if (proximity != null) sensors.registerListener(this, proximity, SensorManager.SENSOR_DELAY_NORMAL, main);
        setFocused(true);
    }

    void setFocused(boolean focused) {
        if (!configured || routing.focused() == focused) return;
        routing.setFocused(focused);
        if (!focused) clear();
        refresh(null);
    }

    @Override public void onSensorChanged(SensorEvent event) {
        if (routing.proximity(event.values[0], event.sensor.getMaximumRange()) && routing.focused()) refresh(null);
    }
    @Override public void onAccuracyChanged(Sensor sensor, int accuracy) {}

    Map<String, String> routes() { return routes; }
    String selection() { return selection; }

    void selectRoute(String route) {
        if (route == null || route.isBlank()) throw new IllegalArgumentException("An audio output is required");
        if (!configured || !routing.focused()) throw new IllegalStateException("Call audio is interrupted");
        refresh(route);
    }

    private void refresh(String choice) {
        if (!configured) return;
        List<AudioDeviceInfo> ports = Build.VERSION.SDK_INT >= 31
            ? audio.getAvailableCommunicationDevices() : Arrays.asList(audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS));
        List<CallAudioRouting.Output> available = new ArrayList<>();
        for (AudioDeviceInfo port : ports) {
            if (Build.VERSION.SDK_INT < 31 && port.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                && !audio.isBluetoothScoAvailableOffCall()) continue;
            available.add(describe(port));
        }
        routing.update(available);
        AudioDeviceInfo current = Build.VERSION.SDK_INT >= 31 ? audio.getCommunicationDevice() : null;
        int currentId = current == null ? -1 : current.getId();
        CallAudioRouting.Output target = routing.target(currentId, choice);
        boolean accepted = true;
        if (routing.focused()) {
            if (target == null) clear();
            else if (Build.VERSION.SDK_INT < 31) selectLegacy(target.type());
            else if (target.id() != requestedId || (choice != null && target.id() != currentId)) {
                // On API 31+ 'available' contains every communication port in the same order.
                AudioDeviceInfo port = ports.get(available.indexOf(target));
                try { accepted = audio.setCommunicationDevice(port); }
                catch (IllegalArgumentException disconnected) { accepted = false; }
                if (accepted) requestedId = target.id();
            }
        }
        if (choice != null && accepted) routing.prefer(choice);
        // A Bluetooth request can be accepted before hardware switches. Publish the actual
        // selection and update it again from the communication-device listener.
        String next = "";
        if (Build.VERSION.SDK_INT >= 31 && routing.focused()) {
            AudioDeviceInfo active = audio.getCommunicationDevice();
            if (active != null) next = routing.key(describe(active));
        } else if (Build.VERSION.SDK_INT < 31) {
            next = routing.legacySelection(audio.isSpeakerphoneOn(), scoConnected);
        }
        if (!routing.routes().containsKey(next)) next = "";
        if (!routes.equals(routing.routes()) || !selection.equals(next)) {
            routes = routing.routes();
            selection = next;
            stateChanged.run();
        }
        if (!accepted && choice != null) throw new IllegalStateException("Android could not select this audio output");
    }

    private static CallAudioRouting.Output describe(AudioDeviceInfo port) {
        String name = port.getProductName().toString();
        return new CallAudioRouting.Output(port.getId(), port.getType(), Build.MODEL.equals(name) ? "" : name);
    }

    private void selectLegacy(int type) {
        boolean sco = type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO;
        boolean speaker = type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER || type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE;
        if (sco != scoRequested) {
            if (sco) audio.startBluetoothSco();
            else audio.stopBluetoothSco();
            scoRequested = sco;
        }
        if (speaker != audio.isSpeakerphoneOn()) {
            audio.setSpeakerphoneOn(speaker);
            speakerRequested = speaker;
        }
    }

    private void clear() {
        if (Build.VERSION.SDK_INT >= 31) {
            if (requestedId != -1) audio.clearCommunicationDevice();
            requestedId = -1;
        } else {
            if (scoRequested) audio.stopBluetoothSco();
            if (speakerRequested) audio.setSpeakerphoneOn(false);
            scoRequested = false;
            speakerRequested = false;
        }
    }

    void close() {
        if (configured) {
            configured = false;
            routing.setFocused(false);
            clear();
            if (sensors != null) sensors.unregisterListener(this);
            audio.unregisterAudioDeviceCallback(devices);
            if (scoState != null) context.unregisterReceiver(scoState);
            if (Build.VERSION.SDK_INT >= 31 && routeListener != null)
                audio.removeOnCommunicationDeviceChangedListener(routeListener);
            audio.setMode(AudioManager.MODE_NORMAL);
        }
        if (ownsFocus) {
            if (Build.VERSION.SDK_INT >= 26) audio.abandonAudioFocusRequest(focusRequest);
            else audio.abandonAudioFocus(focusListener);
            ownsFocus = false;
        }
    }
}
