package com.heliasar.overseer;

import static android.media.AudioDeviceInfo.*;
import static org.junit.Assert.*;
import com.heliasar.overseer.CallAudioRouting.Output;
import java.util.List;
import java.util.Map;
import org.junit.Test;

public class CallAudioRoutingTest {
    private final Output speaker = new Output(1, TYPE_BUILTIN_SPEAKER, "Pixel");
    private final Output ear = new Output(2, TYPE_BUILTIN_EARPIECE, "Pixel");
    private final Output buds = new Output(3, TYPE_BLUETOOTH_SCO, "Pixel Buds");
    private final Output usb = new Output(4, TYPE_USB_HEADSET, "USB-C headset");
    private final CallAudioRouting routing = new CallAudioRouting(true);

    @Test public void phoneIsOneChoiceAndFollowsProximityOnlyDuringCallFocus() {
        routing.update(List.of(ear, speaker));
        assertEquals(Map.of("phone", "Speaker"), routing.routes());
        assertNull(routing.target(-1, null));
        routing.setFocused(true);
        assertEquals(speaker, routing.target(-1, null));
        assertTrue(routing.proximity(0f, 2f));
        assertEquals(ear, routing.target(-1, null));
        assertFalse(routing.proximity(1f, 2f));
        assertTrue(routing.proximity(2f, 2f)); // Short-range sensor's far value.
        assertEquals(speaker, routing.target(-1, null));
        routing.setFocused(false);
        routing.proximity(2f, 10f);
        assertNull(routing.target(-1, null));
        routing.setFocused(true);
        assertEquals(ear, routing.target(-1, null));
        routing.update(List.of(speaker)); // Tablet or unavailable receiver.
        assertEquals(speaker, routing.target(-1, null));
    }

    @Test public void explicitRouteSurvivesProximityAndFocusAndUnplugFallsBack() {
        routing.update(List.of(ear, speaker, usb, buds));
        assertEquals(Map.of("phone", "Speaker", "3", "Pixel Buds", "4", "USB-C headset"), routing.routes());
        routing.setFocused(true);
        assertEquals(buds, routing.target(buds.id(), null));
        assertEquals(usb, routing.target(buds.id(), "4"));
        routing.prefer("4");
        routing.proximity(0, 5);
        assertEquals(usb, routing.target(buds.id(), null));
        routing.setFocused(false);
        assertNull(routing.target(-1, null));
        routing.setFocused(true);
        assertEquals(usb, routing.target(-1, null));
        routing.update(List.of(ear, speaker, buds));
        assertEquals(buds, routing.target(-1, null));
        assertThrows(IllegalArgumentException.class, () -> routing.target(-1, "4"));
        routing.update(List.of(ear, speaker, buds, usb));
        assertEquals(buds, routing.target(buds.id(), null));
    }

    @Test public void selectingPhoneOverridesConnectedHeadsetsAndKeepsEarSwitching() {
        routing.update(List.of(ear, speaker, buds));
        routing.setFocused(true);
        assertEquals(speaker, routing.target(buds.id(), "phone"));
        routing.prefer("phone");
        routing.proximity(0, 5);
        assertEquals(ear, routing.target(buds.id(), null));
        routing.update(List.of(ear, speaker, buds, usb));
        routing.proximity(5, 5);
        assertEquals(speaker, routing.target(usb.id(), null));
    }

    @Test public void legacyOffersOnlyRoutableClassesAndKeepsPhoneOffWiredHeadphones() {
        CallAudioRouting legacy = new CallAudioRouting(false);
        Output mediaOnly = new Output(5, TYPE_BLUETOOTH_A2DP, "Living room");
        legacy.update(List.of(ear, speaker, usb, buds, mediaOnly));
        assertEquals(Map.of("phone", "Speaker", "bluetooth", "Pixel Buds", "wired", "USB-C headset"), legacy.routes());
        legacy.setFocused(true);
        legacy.proximity(0, 5);
        assertEquals(usb, legacy.target(-1, null));
        assertEquals(buds, legacy.target(-1, "bluetooth"));
        assertEquals(speaker, legacy.target(-1, "phone"));
        legacy.update(List.of(ear, speaker, buds, new Output(6, TYPE_BLUETOOTH_SCO, "Second headset")));
        assertEquals(Map.of("phone", "Speaker", "bluetooth", "Bluetooth headset"), legacy.routes());
        assertEquals(ear, legacy.target(-1, "phone"));
    }

    @Test public void legacyBluetoothPublishesConfirmedConnectionsAndAllowsRetryAfterFailure() {
        CallAudioRouting legacy = new CallAudioRouting(false);
        legacy.update(List.of(ear, speaker, buds));
        legacy.setFocused(true);
        assertEquals(buds, legacy.target(-1, null));
        assertEquals("phone", legacy.legacySelection(false, false));
        assertEquals("bluetooth", legacy.legacySelection(false, true));
        legacy.legacyScoFailed();
        assertEquals(speaker, legacy.target(-1, null));
        assertEquals(buds, legacy.target(-1, "bluetooth"));
        legacy.prefer("bluetooth");
        assertEquals(buds, legacy.target(-1, null));
        legacy.setFocused(false);
        assertEquals("", legacy.legacySelection(false, true));
    }
}
