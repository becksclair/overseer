package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.SystemClock;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class WearDictationBusyTest {
    @Test public void aCallLeftOverFromBeforeARestartIsCheckedAndNotOnlyInTheWay() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        SharedPreferences saved = app.getSharedPreferences("wear-companion", Context.MODE_PRIVATE);
        // No watch has this name, so the check cannot end the call and keeps watching it.
        WearCallBinding old = new WearCallBinding("gone", "leg", "old-call", 1);
        saved.edit().putString("call", old.encode()).commit();
        try {
            JSONObject leg = new JSONObject().put("sessionId", "leg");
            assertThrows(WearPhoneService.PhoneBusy.class,
                () -> WearPhoneService.deliverMessage(app, null, leg, "id", epoch -> leg));
            long end = SystemClock.elapsedRealtime() + 20_000;
            while (!old.call().equals(WearPhoneService.monitored) && SystemClock.elapsedRealtime() < end)
                SystemClock.sleep(50);
            assertEquals(old.call(), WearPhoneService.monitored);
        } finally {
            saved.edit().remove("call").commit();
            WearPhoneService.monitored = null;
        }
    }
}
