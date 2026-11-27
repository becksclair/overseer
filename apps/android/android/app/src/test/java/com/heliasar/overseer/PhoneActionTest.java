package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.util.List;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.Test;

public class PhoneActionTest {
    private PhoneAction parse(JSONObject action) throws Exception {
        return PhoneAction.parse(new JSONObject().put("requestId", UUID.randomUUID().toString()).put("action", action));
    }

    @Test
    public void openLinkPreservesExactHttpsDestination() throws Exception {
        String url = "https://example.org/a%2Fb?x=a%26b#anchor";
        PhoneAction action = parse(new JSONObject().put("kind", "open_link").put("url", url));
        assertEquals(url, action.webUri());
        assertEquals("example.org", action.label());
    }

    @Test
    public void refusesArbitraryIntentsAndNonHttpsLinks() {
        for (String url : List.of("intent://foo", "file:///data/local/tmp/x", "https:example.org",
                "http://example.org", "https://user:pass@example.org/")) {
            assertThrows(IllegalArgumentException.class,
                () -> parse(new JSONObject().put("kind", "open_link").put("url", url)));
        }
        assertThrows(IllegalArgumentException.class, () -> parse(new JSONObject().put("kind", "intent")));
    }

    @Test
    public void bothMapsRoutesUseTheSelectedCoordinatesInWalkingMode() throws Exception {
        PhoneAction action = parse(new JSONObject().put("kind", "walk_to").put("label", "First & Second")
            .put("latitude", 40.5).put("longitude", -3.125));
        assertEquals("google.navigation:q=40.5,-3.125&mode=w", action.mapsUri());
        assertEquals("https://www.google.com/maps/dir/?api=1&destination=40.5,-3.125&travelmode=walking&dir_action=navigate",
            action.webUri());
    }

    @Test
    public void destinationsNearZeroUsePlainDecimalCoordinates() throws Exception {
        PhoneAction action = parse(new JSONObject().put("kind", "walk_to").put("label", "Greenwich")
            .put("latitude", 51.4779).put("longitude", -0.0005));
        assertEquals("google.navigation:q=51.4779,-0.0005&mode=w", action.mapsUri());
        action = parse(new JSONObject().put("kind", "walk_to").put("label", "Origin")
            .put("latitude", 0).put("longitude", 180));
        assertEquals("google.navigation:q=0,180&mode=w", action.mapsUri());
    }

    @Test
    public void rejectsOutOfBoundsOrUnstructuredDestinations() {
        for (Object lon : List.of(181, -181, "0,0&mode=d")) {
            assertThrows(IllegalArgumentException.class, () -> parse(new JSONObject().put("kind", "walk_to")
                .put("latitude", 0).put("longitude", lon).put("label", "Destination")));
        }
    }
}
