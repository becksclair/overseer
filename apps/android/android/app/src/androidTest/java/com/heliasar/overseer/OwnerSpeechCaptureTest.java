package com.heliasar.overseer;

import static org.junit.Assert.*;
import static org.junit.Assume.assumeTrue;

import android.Manifest;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import com.heliasar.overseer.media.OpenAiRtcPeer;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.List;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import livekit.org.webrtc.*;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;
import org.junit.Test;

/** Local loopback with synthetic input. Run only on a disposable emulator. */
public class OwnerSpeechCaptureTest {
    @Test public void capturesProcessedFrames() throws Exception {
        assumeTrue("1".equals(InstrumentationRegistry.getArguments().getString("speechLoopback")));
        var inst = InstrumentationRegistry.getInstrumentation();
        var context = inst.getTargetContext();
        inst.getUiAutomation().grantRuntimePermission(context.getPackageName(), Manifest.permission.RECORD_AUDIO);
        try (var scenario = ActivityScenario.launch(MainActivity.class)) {
            // Stop before setLocalDescription, without racing the signaling thread. The next
            // call must still be able to acquire the observer.
            scenario.onActivity(activity -> {
                class CancelOffer extends RuntimeException {}
                var cancelled = new Sender() {
                    @Override protected void mark(String stage) {
                        if ("peerReady".equals(stage)) throw new CancelOffer();
                    }
                };
                try {
                    assertThrows(CancelOffer.class, () -> cancelled.start(context, false));
                } finally {
                    cancelled.close();
                }
                assertFalse(cancelled.reset);
            });

            // Reuse after both muted and live teardown must start with software cancellation.
            for (int call = 0; call < 3; call++) {
                var sender = new Sender();
                try {
                    scenario.onActivity(activity -> sender.start(context, true));
                    OwnerSpeech start = sender.next();
                    assertEquals("start", start.phase());
                    assertEquals("software", start.echoCancellation());
                    inst.runOnMainSync(() -> sender.enable(false));
                    assertEquals("stopped", sender.next().phase());
                    inst.runOnMainSync(() -> sender.enable(true));
                    assertEquals("start", sender.next().phase());
                    if (call == 0) inst.runOnMainSync(() -> sender.enable(false));
                } finally {
                    inst.runOnMainSync(sender::close);
                }
                assertTrue("WebRTC did not reinitialize processing at hangup", sender.reset);
            }
        }
    }

    private static class Sender extends OpenAiRtcPeer {
        final LinkedBlockingQueue<OwnerSpeech> events = new LinkedBlockingQueue<>();
        final OwnerSpeechCapture speech = new OwnerSpeechCapture(this::post, this::echoCancellation, event -> {
            if ("start".equals(event.phase()) || "stopped".equals(event.phase())) events.add(event);
        });
        volatile boolean reset;
        volatile boolean closing;
        PeerConnectionFactory receiver;
        PeerConnection other;

        Sender() { super(new Handler(Looper.getMainLooper()), true); }

        OwnerSpeech next() throws InterruptedException {
            OwnerSpeech event = events.poll(2, TimeUnit.MINUTES);
            assertNotNull("No speech observation from the local peer", event);
            return event;
        }

        void start(Context context, boolean input) {
            initialize(context);
            var adm = JavaAudioDeviceModule.builder(context).setAudioBufferCallback((b, fmt, ch, rate, n, t) -> {
                if (!acceptInputFrame()) return t;
                speech.timestamp(t);
                b.order(ByteOrder.nativeOrder());
                for (int i = 0; i < n / 2; i++)
                    b.putShort(i * 2, (short) (4000 * Math.sin(2 * Math.PI * 700 * i / rate)));
                return t;
            }).createAudioDeviceModule();
            assertTrue(observeCapture(new ExternalAudioProcessingFactory.AudioProcessing() {
                public void initialize(int rate, int channels) {
                    if (closing) reset = true;
                    speech.initialize(rate, channels);
                }
                public void reset(int rate) { speech.reset(rate); }
                public void process(int bands, int frames, ByteBuffer buffer) { speech.process(bands, frames, buffer); }
            }));
            open(adm, true, input, false, this::answer);
        }

        void enable(boolean enabled) {
            speech.enabled(enabled, null);
            setAudio(enabled, false);
        }

        void answer(String offer) {
            receiver = PeerConnectionFactory.builder().createPeerConnectionFactory();
            other = receiver.createPeerConnection(new PeerConnection.RTCConfiguration(List.of()), new PeerConnection.Observer() {
                public void onSignalingChange(PeerConnection.SignalingState state) {}
                public void onIceConnectionChange(PeerConnection.IceConnectionState state) {}
                public void onIceConnectionReceivingChange(boolean b) {}
                public void onIceGatheringChange(PeerConnection.IceGatheringState state) {
                    if (state == PeerConnection.IceGatheringState.COMPLETE)
                        post(() -> acceptAnswer(other.getLocalDescription().description,
                            ignored -> speech.enabled(true, null)));
                }
                public void onIceCandidate(IceCandidate candidate) {}
                public void onIceCandidatesRemoved(IceCandidate[] candidates) {}
                public void onAddStream(MediaStream stream) {}
                public void onRemoveStream(MediaStream stream) {}
                public void onDataChannel(DataChannel data) {}
                public void onRenegotiationNeeded() {}
            });
            other.setAudioRecording(false);
            other.setAudioPlayout(false);
            other.setRemoteDescription(new SdpObserver() {
                boolean answered;
                public void onSetSuccess() {
                    if (!answered) {
                        answered = true;
                        post(() -> other.setLocalDescription(this));
                    }
                }
                public void onSetFailure(String reason) { onError(reason); }
                public void onCreateFailure(String reason) { onError(reason); }
                public void onCreateSuccess(SessionDescription s) {}
            }, new SessionDescription(SessionDescription.Type.OFFER, offer));
        }

        @Override protected void onError(String reason) { events.add(new OwnerSpeech(reason, 0, 0)); }
        @Override protected void onText(String text) {}
        @Override protected void onChannel(String state) {}

        void close() {
            closing = true;
            dispose();
            if (other != null) other.dispose();
            if (receiver != null) receiver.dispose();
        }
    }
}
