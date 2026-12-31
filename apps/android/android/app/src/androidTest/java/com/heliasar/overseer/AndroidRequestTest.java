package com.heliasar.overseer;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class AndroidRequestTest {
    private static final Uri FILE = Uri.parse("content://media/external/file/18");
    private final Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();

    private static AndroidRequest request(String action, String... more) throws Exception {
        var request = new JSONObject().put("kind", "run_intent").put("action", action);
        for (int i = 0; i < more.length; i += 2) request.put(more[i], more[i + 1]);
        return AndroidRequest.parse(request);
    }

    @Test
    public void onlyTheOpeningAppMayReadTheFileAndNoneMayChangeIt() throws Exception {
        Intent view = request("VIEW").intent(FILE, "application/pdf");
        assertEquals(FILE, view.getData());
        assertEquals("application/pdf", view.getType());
        assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, view.getFlags());
        Intent send = request("SEND").intent(FILE, "application/pdf");
        assertNull(send.getData());
        assertEquals(FILE, send.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class));
        assertEquals(FILE, send.getClipData().getItemAt(0).getUri());
        assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, send.getFlags());
        assertEquals("text/plain", request("SEND").intent(null, null).getType());
    }

    @Test
    public void extrasKeepTheTypesThatAndroidExpects() throws Exception {
        var extras = new JSONObject().put("minutes", 5).put("begins", 1_800_000_000_000L).put("part", 0.5)
            .put("skip", true).put("to", new JSONArray(List.of("a@example.org"))).put("days", new JSONArray(List.of(2, 3)));
        Intent intent = AndroidRequest.parse(new JSONObject().put("action", "SET_ALARM").put("extras", extras))
            .intent(null, null);
        assertEquals(5, intent.getIntExtra("minutes", 0));
        assertEquals(1_800_000_000_000L, intent.getLongExtra("begins", 0));
        assertEquals(0.5, intent.getDoubleExtra("part", 0), 0);
        assertTrue(intent.getBooleanExtra("skip", false));
        assertArrayEquals(new String[] {"a@example.org"}, intent.getStringArrayExtra("to"));
        assertEquals(List.of(2, 3), intent.getIntegerArrayListExtra("days"));
    }

    @Test
    public void aCallIsNeverPlacedAndOverseersOwnScreensAreNoTarget() throws Exception {
        for (var call : List.of(request("CALL", "data", "tel:+15550100"),
                request("android.intent.action.CALL_EMERGENCY", "data", "tel:+15550100"),
                request("MAIN", "app", app.getPackageName())))
            assertThrows(AndroidRequest.Untaken.class, () -> call.target(app));
    }

    @Test
    public void androidFindsTheAppAndSaysWhoCouldTakeWhatAnotherCannot() throws Exception {
        var settings = request("android.settings.WIFI_SETTINGS").target(app);
        assertEquals("com.android.settings", settings.intent().getComponent().getPackageName());
        assertFalse(settings.choosing());
        var refused = assertThrows(AndroidRequest.Untaken.class,
            () -> request("android.settings.WIFI_SETTINGS", "app", "com.android.chrome").target(app));
        assertTrue(refused.apps.containsKey("com.android.settings"));
        assertThrows(AndroidRequest.Untaken.class, () -> request("VIEW", "data", "nobody-has-this://x").target(app));
    }
}
