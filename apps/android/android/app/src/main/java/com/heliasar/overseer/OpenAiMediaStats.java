package com.heliasar.overseer;

import android.media.AudioFormat;
import android.os.SystemClock;
import com.getcapacitor.JSObject;
import java.nio.ByteBuffer;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import org.json.JSONObject;
import livekit.org.webrtc.RTCStats;
import livekit.org.webrtc.RTCStatsReport;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;

final class OpenAiMediaStats {
    static final class Description {
        final boolean snap;
        String audioDirection;
        int udpCandidates;
        int tcpCandidates;

        Description(String sdp) {
            snap = sdp.contains("\na=sctp-init:");
            boolean audio = false;
            for (String line : sdp.split("\r?\n")) {
                if (line.startsWith("m=")) audio = line.startsWith("m=audio ");
                if (audio && (line.equals("a=sendrecv") || line.equals("a=sendonly") ||
                    line.equals("a=recvonly") || line.equals("a=inactive"))) audioDirection = line.substring(2);
                if (line.startsWith("a=candidate:")) {
                    String[] fields = line.split(" +", 4);
                    if (fields.length >= 3 && fields[2].equalsIgnoreCase("udp")) udpCandidates++;
                    if (fields.length >= 3 && fields[2].equalsIgnoreCase("tcp")) tcpCandidates++;
                }
            }
        }
    }

    Description local;
    Description remote;
    private volatile double inputLevel;
    private volatile double maxAmplitude;
    private volatile double captureEnergy;
    private volatile double captureDuration;
    private final long startedAt;
    private final Map<String, Long> timings = new LinkedHashMap<>();
    private boolean heardPlayout;

    OpenAiMediaStats(long startedAt) { this.startedAt = startedAt; }

    long elapsedMs() { return SystemClock.elapsedRealtime() - startedAt; }

    synchronized void mark(String stage) { timings.putIfAbsent(stage, elapsedMs()); }

    private synchronized JSObject startupMs() {
        JSObject result = new JSObject();
        timings.forEach(result::put);
        return result;
    }

    // Debug timing probe. The ADM callback follows the Android AudioTrack write.
    void measurePlayout(JavaAudioDeviceModule.AudioSamples samples) {
        if (heardPlayout || samples.getAudioFormat() != AudioFormat.ENCODING_PCM_16BIT) return;
        byte[] pcm = samples.getData();
        long sumSquares = 0;
        int count = pcm.length / 2;
        for (int i = 0; i < count * 2; i += 2) {
            int sample = (pcm[i + 1] << 8) | (pcm[i] & 255);
            sumSquares += sample * sample;
        }
        // -48 dBFS RMS excludes silent lead-in and very low-level comfort noise.
        if (count > 0 && sumSquares > 17018L * count) {
            mark("firstPlayout");
            heardPlayout = true;
        }
    }

    // The ADM supplies native-order PCM16. Read samples in place without changing position or timestamp.
    long measureInput(ByteBuffer buffer, int format, int channels, int rate, int bytes, long timestamp) {
        if (format != AudioFormat.ENCODING_PCM_16BIT || bytes < 2 || rate <= 0 || channels <= 0) return timestamp;
        int peak = 0;
        double sumSquares = 0;
        int samples = Math.min(bytes, buffer.limit()) / 2;
        if (samples == 0) return timestamp;
        for (int i = 0; i < samples * 2; i += 2) {
            int sample = (buffer.get(i + 1) << 8) | (buffer.get(i) & 255);
            peak = Math.max(peak, Math.abs(sample));
            sumSquares += sample * sample;
        }
        double duration = (double) samples / channels / rate;
        double meanSquare = sumSquares / samples / (32768.0 * 32768.0);
        inputLevel = Math.sqrt(meanSquare);
        maxAmplitude = Math.max(maxAmplitude, peak / 32768.0);
        captureEnergy += duration * meanSquare;
        captureDuration += duration;
        return timestamp;
    }

    JSObject snapshot(RTCStatsReport report) {
        long packetsSent = 0, bytesSent = 0, packetsReceived = 0;
        double energy = captureEnergy, duration = captureDuration, outputLevel = 0;
        Object tls = JSONObject.NULL;
        for (RTCStats stat : report.getStatsMap().values()) {
            Map<String, Object> fields = stat.getMembers();
            if (stat.getType().equals("transport") && fields.containsKey("tlsVersion"))
                tls = fields.get("tlsVersion");
            if (!"audio".equals(fields.get("kind"))) continue;
            switch (stat.getType()) {
                case "outbound-rtp" -> {
                    packetsSent += number(fields, "packetsSent", 0).longValue();
                    bytesSent += number(fields, "bytesSent", 0).longValue();
                }
                case "inbound-rtp" -> {
                    packetsReceived += number(fields, "packetsReceived", 0).longValue();
                    outputLevel = number(fields, "audioLevel", 0).doubleValue();
                }
                case "media-source" -> {
                    energy = number(fields, "totalAudioEnergy", energy).doubleValue();
                    duration = number(fields, "totalSamplesDuration", duration).doubleValue();
                }
            }
        }
        return new JSObject().put("packetsSent", packetsSent).put("bytesSent", bytesSent)
            .put("packetsReceived", packetsReceived).put("tlsVersion", tls)
            .put("totalAudioEnergy", energy).put("totalSamplesDuration", duration)
            .put("inputLevel", inputLevel).put("maxAmplitude", maxAmplitude).put("outputLevel", outputLevel)
            .put("startupMs", startupMs())
            .put("answerCandidates", remote == null ? JSONObject.NULL :
                new JSObject().put("udp", remote.udpCandidates).put("tcp", remote.tcpCandidates))
            .put("offerSnap", local != null && local.snap).put("answerSnap", remote != null && remote.snap)
            .put("localAudioDirection", direction(local)).put("remoteAudioDirection", direction(remote));
    }

    static String name(Enum<?> state) { return state.name().toLowerCase(Locale.ROOT).replace("_", ""); }

    private static Object direction(Description description) {
        return description == null || description.audioDirection == null ? JSONObject.NULL : description.audioDirection;
    }

    private static Number number(Map<String, Object> fields, String key, Number fallback) {
        return fields.get(key) instanceof Number value ? value : fallback;
    }
}
