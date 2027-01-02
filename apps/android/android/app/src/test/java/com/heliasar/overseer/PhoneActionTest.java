package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.net.URI;
import java.util.List;
import java.util.UUID;
import org.json.JSONObject;
import org.junit.Test;

public class PhoneActionTest {
    private PhoneAction parse(JSONObject action) throws Exception {
        return PhoneAction.parse(new JSONObject().put("requestId", UUID.randomUUID().toString()).put("action", action));
    }

    @Test
    public void callLocalityUsesOnlyNamedAreasAndCoarseWeatherCoordinates() throws Exception {
        assertEquals("local_context", parse(new JSONObject().put("kind", "local_context")).kind());
        assertEquals("Example, Spain", CallLocality.localityName("Example", "district", "Example", "Spain"));
        assertEquals("District, Spain", CallLocality.localityName(null, "District", "", "Spain"));
        assertEquals("", CallLocality.localityName(null, null, null, "Spain"));
        JSONObject weather = CallLocality.weatherCenter(41.4567, -2.3456);
        assertEquals(41.5, weather.getDouble("latitude"), 0);
        assertEquals(-2.3, weather.getDouble("longitude"), 0);
    }

    @Test
    public void intentRequestsAcceptDiscoveredIdsAndStructuredMediaOnly() throws Exception {
        var find = new JSONObject().put("kind", "find_intents").put("app", " Music ").put("query", "my tracks");
        assertEquals("Music", parse(find).intentRequest().app());
        assertThrows(IllegalArgumentException.class, () -> parse(find.put("component", "example/private")));
        var run = new JSONObject().put("kind", "run_intent").put("candidateId", UUID.randomUUID().toString())
            .put("mediaType", "track").put("query", "Levitating").put("artist", "Dua Lipa");
        assertEquals("Dua Lipa", parse(run).intentRequest().artist());
        assertThrows(IllegalArgumentException.class, () -> parse(run.put("mediaType", "playlist")));
        run.remove("artist");
        assertEquals("playlist", parse(run).intentRequest().mediaType());
        String id = UUID.randomUUID().toString();
        assertEquals(id, parse(run.put("candidateId", id.toUpperCase(java.util.Locale.ROOT))).intentRequest().candidateId());
        assertThrows(IllegalArgumentException.class, () -> parse(run.put("candidateId", "intent://test")));
    }

    @Test
    public void anAppIsAskedInAndroidsOwnTerms() throws Exception {
        var run = new JSONObject().put("kind", "run_intent").put("action", "VIEW")
            .put("file", "phone-file:" + UUID.randomUUID() + "/18/ROLXZPixd28y").put("app", "Drive");
        var asked = parse(run).intentRequest().android();
        assertEquals("android.intent.action.VIEW", asked.action());
        assertEquals(new AndroidRequest.FileOnPhone(18, "ROLXZPixd28y"), asked.file());
        assertEquals("android.settings.WIFI_SETTINGS",
            parse(run.put("action", "android.settings.WIFI_SETTINGS")).intentRequest().android().action());
        assertThrows(IllegalArgumentException.class, () -> parse(run.put("file", "/sdcard/Download/a.pdf")));
        run.remove("file");
        assertThrows(IllegalArgumentException.class, () -> parse(run.put("component", "example/.Private")));
    }

    @Test
    public void openLinkPreservesExactDestination() throws Exception {
        for (String host : List.of("https://example.org", "http://192.168.1.20")) {
            String url = host + "/a%2Fb?x=a%26b#anchor";
            PhoneAction action = parse(new JSONObject().put("kind", "open_link").put("url", url));
            assertEquals(url, action.webUri());
            assertEquals(URI.create(host).getHost(), action.label());
        }
    }

    @Test
    public void refusesArbitraryIntentsAndNonWebLinks() {
        for (String url : List.of("intent://foo", "file:///data/local/tmp/x", "https:example.org",
                "https://user:pass@example.org/")) {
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

    @Test
    public void aCommandForTermuxKeepsItsTextAsItIs() throws Exception {
        var run = new JSONObject().put("kind", "run_command").put("look", "echo\n").put("seconds", 20)
            .put("start", new JSONObject().put("script", "exec >/dev/null\n").put("stdin", " date\n"));
        assertEquals(new PhoneCommands.Command("exec >/dev/null\n", " date\n", "echo\n", 20), parse(run).command());
        run.remove("start");
        assertEquals(new PhoneCommands.Command(null, null, "echo\n", 20), parse(run).command());
        assertTrue(PhoneApps.handles(parse(run)));
    }
}
