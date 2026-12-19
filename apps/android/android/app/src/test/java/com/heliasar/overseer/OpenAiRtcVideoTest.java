package com.heliasar.overseer;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.heliasar.overseer.media.OpenAiRtcPeer;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import livekit.org.webrtc.RTCStats;
import livekit.org.webrtc.RTCStatsReport;
import livekit.org.webrtc.RtpCapabilities;
import livekit.org.webrtc.RtpTransceiver;
import livekit.org.webrtc.audio.JavaAudioDeviceModule;
import org.junit.Test;

public class OpenAiRtcVideoTest {

    private static RtpCapabilities.CodecCapability codec(String name, String mimeType) {
        RtpCapabilities.CodecCapability capability = new RtpCapabilities.CodecCapability();
        capability.name = name;
        capability.mimeType = mimeType;
        return capability;
    }

    @Test
    public void orderH264FirstMovesAllH264ProfilesAheadOfOtherCodecs() {
        RtpCapabilities.CodecCapability vp8 = codec("VP8", "video/VP8");
        RtpCapabilities.CodecCapability vp9 = codec("VP9", "video/VP9");
        RtpCapabilities.CodecCapability h264High = codec("H264", "video/H264");
        RtpCapabilities.CodecCapability h264Base = codec("h264", "video/h264");
        RtpCapabilities.CodecCapability rtx = codec("rtx", "video/rtx");

        List<RtpCapabilities.CodecCapability> ordered =
            OpenAiRtcPeer.orderH264First(Arrays.asList(vp8, vp9, h264High, rtx, h264Base));

        assertNotNull(ordered);
        assertEquals(5, ordered.size());
        assertEquals(h264High, ordered.get(0));
        assertEquals(h264Base, ordered.get(1));
        assertEquals(vp8, ordered.get(2));
        assertEquals(vp9, ordered.get(3));
        assertEquals(rtx, ordered.get(4));
    }

    @Test
    public void orderH264FirstReturnsNullWhenNoH264CodecIsPresent() {
        assertNull(OpenAiRtcPeer.orderH264First(null));
        assertNull(OpenAiRtcPeer.orderH264First(Collections.emptyList()));
        assertNull(OpenAiRtcPeer.orderH264First(Arrays.asList(
            codec("VP8", "video/VP8"),
            codec("AV1", "video/AV1")
        )));
    }

    @Test
    public void extractVideoStatsAggregatesOnlyOutboundVideoRtp() {
        Map<String, RTCStats> stats = new LinkedHashMap<>();

        Map<String, Object> audioOut = new HashMap<>();
        audioOut.put("kind", "audio");
        audioOut.put("bytesSent", 9_999L);
        audioOut.put("packetsSent", 500L);
        stats.put("audio-out", new RTCStats(1L, "outbound-rtp", "audio-out", audioOut));

        Map<String, Object> videoIn = new HashMap<>();
        videoIn.put("kind", "video");
        videoIn.put("bytesSent", 7_777L);
        videoIn.put("framesEncoded", 99L);
        stats.put("video-in", new RTCStats(1L, "inbound-rtp", "video-in", videoIn));

        Map<String, Object> codecH264 = new HashMap<>();
        codecH264.put("mimeType", "video/H264");
        stats.put("codec-h264", new RTCStats(1L, "codec", "codec-h264", codecH264));

        Map<String, Object> videoOut1 = new HashMap<>();
        videoOut1.put("kind", "video");
        videoOut1.put("bytesSent", 12_345L);
        videoOut1.put("framesEncoded", 42L);
        videoOut1.put("framesSent", 40L);
        videoOut1.put("packetsSent", 110L);
        videoOut1.put("framesPerSecond", 12.46);
        videoOut1.put("codecId", "codec-h264");
        stats.put("video-out-1", new RTCStats(1L, "outbound-rtp", "video-out-1", videoOut1));

        Map<String, Object> videoOut2 = new HashMap<>();
        videoOut2.put("mediaType", "video");
        videoOut2.put("bytesSent", 555);
        videoOut2.put("framesEncoded", 3);
        videoOut2.put("framesSent", 2);
        videoOut2.put("packetsSent", 5);
        stats.put("video-out-2", new RTCStats(1L, "outbound-rtp", "video-out-2", videoOut2));

        OpenAiRtcPeer.VideoStats result =
            OpenAiRtcPeer.extractVideoStats(new RTCStatsReport(1L, stats));
        assertEquals(12_900L, result.bytesSent());
        assertEquals(45L, result.framesEncoded());
        assertEquals(42L, result.framesSent());
        assertEquals(115L, result.packetsSent());
        assertEquals(Double.valueOf(12.5), result.fps());
        assertEquals("video/H264", result.codec());

        OpenAiRtcPeer.VideoStats empty = OpenAiRtcPeer.extractVideoStats(null);
        assertEquals(0L, empty.bytesSent());
        assertEquals(0L, empty.framesEncoded());
        assertEquals(0L, empty.framesSent());
        assertEquals(0L, empty.packetsSent());
        assertNull(empty.fps());
        assertNull(empty.codec());
    }

    @Test
    public void normalizesVideoCodecDirectionAndDeltaFpsForDaemonStatsContract() {
        assertEquals("video/H264", OpenAiRtcPeer.normalizeVideoCodec("video/H264"));
        assertEquals("video/vp8", OpenAiRtcPeer.normalizeVideoCodec(" video/vp8 "));
        assertNull(OpenAiRtcPeer.normalizeVideoCodec("H264"));
        assertNull(OpenAiRtcPeer.normalizeVideoCodec("video/H264; level=3.1"));
        assertNull(OpenAiRtcPeer.normalizeVideoCodec("a/"));
        assertNull(OpenAiRtcPeer.normalizeVideoCodec(null));

        assertEquals("sendonly", OpenAiRtcPeer.normalizeTransceiverDirection(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY));
        assertEquals("sendrecv", OpenAiRtcPeer.normalizeTransceiverDirection(RtpTransceiver.RtpTransceiverDirection.SEND_RECV));
        assertEquals("recvonly", OpenAiRtcPeer.normalizeTransceiverDirection(RtpTransceiver.RtpTransceiverDirection.RECV_ONLY));
        assertEquals("inactive", OpenAiRtcPeer.normalizeTransceiverDirection(RtpTransceiver.RtpTransceiverDirection.INACTIVE));
        assertEquals("stopped", OpenAiRtcPeer.normalizeTransceiverDirection(RtpTransceiver.RtpTransceiverDirection.STOPPED));
        assertNull(OpenAiRtcPeer.normalizeTransceiverDirection(null));

        // Prefers valid reported fps, otherwise computes delta fps cleanly, otherwise null.
        assertEquals(Double.valueOf(14.8), OpenAiRtcPeer.computeVideoFps(14.84, 50L, 2_000L, 20L, 1_000L));
        assertEquals(Double.valueOf(12.0), OpenAiRtcPeer.computeVideoFps(null, 40L, 3_500L, 10L, 1_000L));
        assertEquals(Double.valueOf(12.0), OpenAiRtcPeer.computeVideoFps(Double.NaN, 40L, 3_500L, 10L, 1_000L));
        assertNull(OpenAiRtcPeer.computeVideoFps(null, 40L, 1_000L, -1L, -1L));
        assertNull(OpenAiRtcPeer.computeVideoFps(null, 5L, 3_500L, 10L, 1_000L));
        assertNull(OpenAiRtcPeer.computeVideoFps(null, 40L, 1_000L, 10L, 1_000L));
    }

    @Test
    public void audioOnlyOpenOverloadRemainsAvailableForWatchAndPhoneLinePeers() throws Exception {
        Method audioOnlyOpen = OpenAiRtcPeer.class.getDeclaredMethod(
            "open",
            JavaAudioDeviceModule.class,
            boolean.class,
            boolean.class,
            boolean.class,
            Consumer.class
        );
        Method videoOptInOpen = OpenAiRtcPeer.class.getDeclaredMethod(
            "open",
            JavaAudioDeviceModule.class,
            boolean.class,
            boolean.class,
            boolean.class,
            boolean.class,
            Consumer.class
        );
        assertNotNull(audioOnlyOpen);
        assertNotNull(videoOptInOpen);
    }

    @Test
    public void copyYuv420888PlanesToI420HandlesSemiPlanarPaddingWithoutMutatingSourcePosition() {
        int width = 4;
        int height = 2;

        // Y plane: 2 rows, rowStride = 6 (2 padding bytes per row), pixelStride = 1, offset = 2.
        byte[] yRaw = new byte[] {
            99, 99,
            10, 11, 12, 13, 0, 0,
            20, 21, 22, 23, 0, 0
        };
        ByteBuffer ySrc = ByteBuffer.wrap(yRaw);
        ySrc.position(2);

        // Semi-planar interleaved UV buffer (pixelStride = 2, rowStride = 4 for chromaWidth = 2).
        byte[] uvRaw = new byte[] {
            50, 80, 51, 81
        };
        ByteBuffer uSrc = ByteBuffer.wrap(uvRaw);
        ByteBuffer vSrc = ByteBuffer.wrap(uvRaw);
        vSrc.position(1);

        ByteBuffer yDst = ByteBuffer.allocate(width * height);
        ByteBuffer uDst = ByteBuffer.allocate((width / 2) * (height / 2));
        ByteBuffer vDst = ByteBuffer.allocate((width / 2) * (height / 2));

        LiveCameraSession.copyYuv420888PlanesToI420(
            width, height,
            ySrc, 6, 1,
            uSrc, 4, 2,
            vSrc, 4, 2,
            yDst, width,
            uDst, width / 2,
            vDst, width / 2
        );

        assertArrayEquals(new byte[] {10, 11, 12, 13, 20, 21, 22, 23}, yDst.array());
        assertArrayEquals(new byte[] {50, 51}, uDst.array());
        assertArrayEquals(new byte[] {80, 81}, vDst.array());

        // Original source buffer positions must remain untouched for subsequent luma/NV21 reads.
        assertEquals(2, ySrc.position());
        assertEquals(0, uSrc.position());
        assertEquals(1, vSrc.position());
    }

    @Test
    public void copyYuv420888PlanesToI420HandlesPlanarOddDimensions() {
        int width = 3;
        int height = 3;

        ByteBuffer ySrc = ByteBuffer.wrap(new byte[] {
            1, 2, 3, 9,
            4, 5, 6, 9,
            7, 8, 9, 9
        });
        ByteBuffer uSrc = ByteBuffer.wrap(new byte[] {
            30, 31, 99,
            32, 33, 99
        });
        ByteBuffer vSrc = ByteBuffer.wrap(new byte[] {
            60, 61, 99,
            62, 63, 99
        });

        ByteBuffer yDst = ByteBuffer.allocate(9);
        ByteBuffer uDst = ByteBuffer.allocate(4);
        ByteBuffer vDst = ByteBuffer.allocate(4);

        LiveCameraSession.copyYuv420888PlanesToI420(
            width, height,
            ySrc, 4, 1,
            uSrc, 3, 1,
            vSrc, 3, 1,
            yDst, 3,
            uDst, 2,
            vDst, 2
        );

        assertArrayEquals(new byte[] {1, 2, 3, 4, 5, 6, 7, 8, 9}, yDst.array());
        assertArrayEquals(new byte[] {30, 31, 32, 33}, uDst.array());
        assertArrayEquals(new byte[] {60, 61, 62, 63}, vDst.array());
    }

    @Test
    public void videoCadenceIsDecoupledAndRotationNormalizesToQuadrants() {
        assertTrue(LiveCameraSession.shouldPushVideoFrame(1000L, 0L));
        assertFalse(LiveCameraSession.shouldPushVideoFrame(1050L, 1000L));
        assertFalse(LiveCameraSession.shouldPushVideoFrame(
            1000L + LiveCameraSession.MIN_VIDEO_FRAME_INTERVAL_MS - 1L, 1000L));
        assertTrue(LiveCameraSession.shouldPushVideoFrame(
            1000L + LiveCameraSession.MIN_VIDEO_FRAME_INTERVAL_MS, 1000L));

        assertEquals(0, LiveCameraSession.normalizeVideoRotation(0));
        assertEquals(90, LiveCameraSession.normalizeVideoRotation(90));
        assertEquals(180, LiveCameraSession.normalizeVideoRotation(180));
        assertEquals(270, LiveCameraSession.normalizeVideoRotation(270));
        assertEquals(270, LiveCameraSession.normalizeVideoRotation(-90));
        assertEquals(90, LiveCameraSession.normalizeVideoRotation(450));
        assertEquals(0, LiveCameraSession.normalizeVideoRotation(45));
    }

    @Test
    public void isVideoDirectionAcceptedRejectsInactiveRecvOnlyNullAndStoppedTransceivers() {
        assertTrue(OpenAiRtcPeer.isVideoDirectionAccepted(
            RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, false));
        assertTrue(OpenAiRtcPeer.isVideoDirectionAccepted(
            RtpTransceiver.RtpTransceiverDirection.SEND_RECV, false));
        assertFalse(OpenAiRtcPeer.isVideoDirectionAccepted(
            RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, true));
        assertFalse(OpenAiRtcPeer.isVideoDirectionAccepted(
            RtpTransceiver.RtpTransceiverDirection.INACTIVE, false));
        assertFalse(OpenAiRtcPeer.isVideoDirectionAccepted(
            RtpTransceiver.RtpTransceiverDirection.RECV_ONLY, false));
        assertFalse(OpenAiRtcPeer.isVideoDirectionAccepted(
            RtpTransceiver.RtpTransceiverDirection.STOPPED, false));
        assertFalse(OpenAiRtcPeer.isVideoDirectionAccepted(null, false));
    }
}
