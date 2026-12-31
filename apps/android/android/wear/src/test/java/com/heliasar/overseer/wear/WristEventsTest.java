package com.heliasar.overseer.wear;

import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

import static org.junit.Assert.assertEquals;

public class WristEventsTest {
    @Test public void recoverableErrorAllowsTheSessionToContinueUntilClosed() {
        List<String> events = new ArrayList<>();
        WristPeer peer = new WristPeer(null, null, null, new WristPeer.Listener() {
            public void named(WearPhone.Persona persona) {}
            public void connected() { events.add("connected"); }
            public void finished(String error) { events.add("finished"); }
        });
        peer.onText("{\"type\":\"session.started\"}");
        peer.onText("{\"type\":\"error\",\"error\":{\"message\":\"invalid request\"}}");
        assertEquals(List.of("connected"), events);
        peer.onText("{\"type\":\"session.closed\"}");
        assertEquals(List.of("connected", "finished"), events);
    }
}
