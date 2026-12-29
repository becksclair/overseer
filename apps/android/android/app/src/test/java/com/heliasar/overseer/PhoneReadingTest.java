package com.heliasar.overseer;

import static org.junit.Assert.*;
import java.util.Map;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.Test;

public class PhoneReadingTest {
    @Test public void silentPushCarriesOnlyAnOpaqueWake() {
        String id = UUID.randomUUID().toString();
        for (String kind : new String[]{"phoneLocation", "phoneCalendar", "phoneTexts", "phoneFiles"}) {
            assertEquals(kind, HandoffMessagingService.reading(Map.of(kind, id)));
            assertNull(HandoffMessagingService.reading(Map.of(kind, "a place")));
            assertNull(HandoffMessagingService.reading(Map.of(kind, id, "title", "meeting")));
        }
        assertNull(HandoffMessagingService.reading(Map.of("phoneInbox", id)));
    }

    @Test public void aFailedQueryIsDifferentFromWithdrawingAccess() throws Exception {
        JSONObject missing = PhoneReading.update("calendar", 1, true, true, null);
        assertFalse(missing.has("reading"));
        assertTrue(missing.getBoolean("canRefresh"));
        JSONObject withdrawn = PhoneReading.update("calendar", 2, false, true, new JSONObject());
        assertTrue(withdrawn.has("reading"));
        assertTrue(withdrawn.isNull("reading"));
        assertFalse(withdrawn.getBoolean("canRefresh"));
    }

    @Test public void aForegroundOnlyFixKeepsItsOwnTimeAndAccuracy() throws Exception {
        JSONObject fix = PhoneReading.coordinates(123456, 15, 20, 32.5);
        JSONObject saved = PhoneReading.update("location", 3, true, false, fix);
        assertFalse(saved.getBoolean("canRefresh"));
        assertEquals("1970-01-01T00:02:03.456Z", saved.getJSONObject("reading").getString("observedAt"));
        assertEquals(32.5, fix.getDouble("accuracyMeters"), 0);
    }
}
