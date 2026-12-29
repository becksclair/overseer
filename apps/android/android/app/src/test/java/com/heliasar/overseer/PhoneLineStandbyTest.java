package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.util.HashSet;
import java.util.Set;
import javax.xml.parsers.DocumentBuilderFactory;
import org.json.JSONObject;
import org.junit.Test;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;

public class PhoneLineStandbyTest {
    private static final String REFUSAL = "{\"error\":{\"code\":\"forbidden\",\"message\":\"Not the line.\"}}";

    @Test
    public void onlyTheFullLineStandsBy() {
        String line = PhoneLineCallController.DEVICE_ROLE_FULL_LINE;
        assertTrue(PhoneLineStandbyService.isNeeded(line, true, true, false));

        assertFalse(PhoneLineStandbyService.isNeeded(line, false, true, false));
        assertFalse(PhoneLineStandbyService.isNeeded(line, true, false, false));
        assertFalse(PhoneLineStandbyService.isNeeded(line, true, true, true));
        for (String other : new String[] {
            PhoneLineCallController.DEVICE_ROLE_OUTBOUND_COMPANION,
            PhoneLineCallController.DEVICE_ROLE_DISABLED,
            "",
            null,
        }) assertFalse(PhoneLineStandbyService.isNeeded(other, true, true, false));
    }

    /** Android refuses these types from BOOT_COMPLETED, and the line would stay down after a reboot. */
    @Test
    public void standbyMayStartAsThePhoneBoots() throws Exception {
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        Document manifest = factory.newDocumentBuilder().parse(new File("src/main/AndroidManifest.xml"));
        Set<String> permissions = new HashSet<>();
        NodeList used = manifest.getElementsByTagName("uses-permission");
        for (int i = 0; i < used.getLength(); i++)
            permissions.add(((Element) used.item(i)).getAttribute("android:name"));

        Element standby = null;
        NodeList services = manifest.getElementsByTagName("service");
        for (int i = 0; i < services.getLength(); i++) {
            Element service = (Element) services.item(i);
            if (".PhoneLineStandbyService".equals(service.getAttribute("android:name"))) standby = service;
        }
        assertEquals("specialUse", standby.getAttribute("android:foregroundServiceType"));
        assertEquals("false", standby.getAttribute("android:exported"));
        assertTrue(permissions.contains("android.permission.FOREGROUND_SERVICE_SPECIAL_USE"));
        assertTrue(permissions.contains("android.permission.RECEIVE_BOOT_COMPLETED"));
    }

    @Test
    public void pausesGrowToFifteenSecondsAndNeverEnd() {
        PhoneLineRetry retry = new PhoneLineRetry();
        long[] expected = {1_000, 2_000, 4_000, 8_000, 15_000, 15_000};
        for (long pause : expected) assertEquals(pause, retry.pauseAfterFailure());
        for (int i = 0; i < 1_000; i++) assertEquals(15_000, retry.pauseAfterFailure());

        retry.hurry();
        assertEquals(1_000, retry.pauseAfterFailure());
        assertFalse(retry.isTurnedAway());
    }

    @Test
    public void aRefusedPhoneKeepsAskingAndComesBackAsTheLine() {
        PhoneLineRetry retry = new PhoneLineRetry();
        assertEquals(60_000, retry.pauseAfterRefusal());
        assertEquals(60_000, retry.pauseAfterRefusal());
        assertFalse(retry.isTurnedAway());

        assertEquals(60_000, retry.pauseAfterRefusal());
        assertTrue(retry.isTurnedAway());
        retry.hurry();
        assertTrue(retry.isTurnedAway());

        retry.reset();
        assertFalse(retry.isTurnedAway());
        assertEquals(1_000, retry.pauseAfterFailure());
    }

    @Test
    public void onlyTheDaemonCanTurnThePhoneAway() {
        assertTrue(PhoneLineRetry.isRefusal(403, REFUSAL));
        assertTrue(PhoneLineRetry.isRefusal(401, "{\"error\":{\"code\":\"unauthorized\"}}"));

        assertFalse(PhoneLineRetry.isRefusal(403, "<html>Forbidden by a proxy</html>"));
        assertFalse(PhoneLineRetry.isRefusal(403, ""));
        assertFalse(PhoneLineRetry.isRefusal(401, "{\"error\":\"unauthorized\"}"));
        assertFalse(PhoneLineRetry.isRefusal(503, REFUSAL));
    }

    @Test
    public void aRingingPhoneTellsTheDaemonThatItIsBusy() {
        PhoneLineCallController.CommandOutcome refusal =
            PhoneLineCallController.refuseWhileRinging(PhoneLineCallState.STATE_RINGING);
        JSONObject ack = PhoneLineDaemonTransport.buildControlAck("dial", "place_call", refusal);
        assertFalse(ack.optBoolean("ok", true));
        assertEquals("line_busy", ack.optString("code"));

        assertNull(PhoneLineCallController.refuseWhileRinging(PhoneLineCallState.STATE_IDLE));
        JSONObject other = PhoneLineDaemonTransport.buildControlAck(
            "dial", "place_call", PhoneLineCallController.CommandOutcome.failure("No permission")
        );
        assertFalse(other.has("code"));
    }
}
