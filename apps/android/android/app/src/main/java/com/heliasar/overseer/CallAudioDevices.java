package com.heliasar.overseer;

import android.content.Context;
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
import java.util.List;
import java.util.Map;

/** Audio focus and communication routes for one call. All operations run on the main looper. */
final class CallAudioDevices implements SensorEventListener {
    private final AudioManager audio;
    private final SensorManager sensors;
    private final Handler main = new Handler(Looper.getMainLooper());
    private AudioManager.OnAudioFocusChangeListener focusListener;
    private final CallAudioRouting routing = new CallAudioRouting();
    private Runnable stateChanged;
    private Map<String, String> routes = Map.of();
    private String selection = "";
    // The audio thread only reads the class of the active port. The UI groups both phone routes.
    private volatile String speechRoute = "unknown";
    String speechRoute() { return speechRoute; }
    private final AudioDeviceCallback devices = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added) { refresh(null); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) { refresh(null); }
    };
    private AudioFocusRequest focusRequest;
    private AudioManager.OnCommunicationDeviceChangedListener routeListener;
    private boolean ownsFocus;
    private boolean configured;
    private int requestedId = -1;

    CallAudioDevices(Context context, AudioManager.OnAudioFocusChangeListener focus, Runnable stateChanged) {
        audio = context.getSystemService(AudioManager.class);
        sensors = context.getSystemService(SensorManager.class);
        listen(focus, stateChanged);
    }

    /** Another owner can take the call over while its audio goes on. */
    void listen(AudioManager.OnAudioFocusChangeListener focus, Runnable stateChanged) {
        focusListener = focus;
        this.stateChanged = stateChanged;
    }

    void start() {
        if (!takeFocus(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT))
            throw new IllegalStateException("Another app is using call audio");
        audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
        configured = true;
        audio.registerAudioDeviceCallback(devices, main);
        routeListener = device -> refresh(null);
        audio.addOnCommunicationDeviceChangedListener(main::post, routeListener);
        Sensor proximity = sensors == null ? null : sensors.getDefaultSensor(Sensor.TYPE_PROXIMITY);
        if (proximity != null) sensors.registerListener(this, proximity, SensorManager.SENSOR_DELAY_NORMAL, main);
        setFocused(true);
    }

    private boolean takeFocus(int gain) {
        focusRequest = new AudioFocusRequest.Builder(gain)
            .setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setWillPauseWhenDucked(true)
            .setOnAudioFocusChangeListener(this::focusChanged, main).build();
        ownsFocus = audio.requestAudioFocus(focusRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        return ownsFocus;
    }

    /** A video or music that starts during the call plays on, more quietly, beside it. */
    private void focusChanged(int change) {
        if (!configured) return;
        boolean shares = change == AudioManager.AUDIOFOCUS_LOSS
            && takeFocus(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK);
        focusListener.onAudioFocusChange(shares ? AudioManager.AUDIOFOCUS_GAIN : change);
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
        List<AudioDeviceInfo> ports = audio.getAvailableCommunicationDevices();
        List<CallAudioRouting.Output> available = new ArrayList<>();
        for (AudioDeviceInfo port : ports) {
            available.add(describe(port));
        }
        routing.update(available);
        AudioDeviceInfo current = audio.getCommunicationDevice();
        int currentId = current == null ? -1 : current.getId();
        CallAudioRouting.Output target = routing.target(currentId, choice);
        boolean accepted = true;
        if (routing.focused()) {
            if (target == null) clear();
            else if (target.id() != requestedId || (choice != null && target.id() != currentId)) {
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
        AudioDeviceInfo active = routing.focused() ? audio.getCommunicationDevice() : null;
        speechRoute = active == null ? "unknown" : CallAudioRouting.speechRoute(active.getType());
        if (active != null) next = routing.key(describe(active));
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

    private void clear() {
        if (requestedId != -1) audio.clearCommunicationDevice();
        requestedId = -1;
    }

    void close() {
        if (configured) {
            configured = false;
            routing.setFocused(false);
            clear();
            if (sensors != null) sensors.unregisterListener(this);
            audio.unregisterAudioDeviceCallback(devices);
            if (routeListener != null)
                audio.removeOnCommunicationDeviceChangedListener(routeListener);
            audio.setMode(AudioManager.MODE_NORMAL);
        }
        if (ownsFocus) {
            audio.abandonAudioFocusRequest(focusRequest);
            ownsFocus = false;
        }
    }
}
