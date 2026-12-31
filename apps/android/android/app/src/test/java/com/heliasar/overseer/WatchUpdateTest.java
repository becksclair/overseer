package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import com.heliasar.overseer.WatchUpdate.Net;
import com.heliasar.overseer.WatchUpdate.Step;
import org.junit.Test;

public class WatchUpdateTest {
    @Test public void asksForTheCodeOnceTheWatchShowsOne() {
        for (Net net : Net.values())
            assertEquals(Step.CODE, WatchUpdate.next(net, true, true, true, Step.DEVELOPER));
        assertEquals(Step.PAIR, WatchUpdate.next(Net.WIFI, false, false, true, Step.DEVELOPER));
    }

    @Test public void turnsToTheHotspotWithoutAUsableWifi() {
        assertEquals(Step.HOTSPOT, WatchUpdate.next(Net.NONE, false, false, false, Step.DEVELOPER));
        assertEquals(Step.HOTSPOT, WatchUpdate.next(Net.WIFI, true, false, false, Step.DEBUGGING));
    }

    @Test public void leadsThroughTheWatchSettingsOnceBothCanMeet() {
        assertEquals(Step.NETWORK, WatchUpdate.next(Net.HOTSPOT, true, false, false, Step.NETWORK));
        assertEquals(Step.OPTIONS, WatchUpdate.next(Net.WIFI, false, false, false, Step.OPTIONS));
    }

    @Test public void readsWhatTheWatchReports() throws Exception {
        WatchLink.Info info = WatchLink.Info.parse("""
            {"versionCode":19046002,"versionName":"19.46.1","canInstall":true,
             "update":{"attempt":"a","state":"receiving","received":4096,"status":0,"detail":""}}""");
        assertEquals(19046002, info.versionCode());
        assertEquals("19.46.1", info.versionName());
        assertTrue(info.canInstall());
        assertEquals(4096, info.received());
    }
}
