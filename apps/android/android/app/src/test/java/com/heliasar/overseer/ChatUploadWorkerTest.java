package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import org.junit.Test;

public class ChatUploadWorkerTest {
    @Test public void onlyNewBytesResetTheDelayWhenTheComputerGoesAway() {
        var delay = new ChatUploadWorker.RetryDelay();
        delay.received(8192);
        for (int seconds : new int[]{3, 6, 12, 24, 48, 60, 60}) {
            assertEquals(seconds, delay.nextSeconds());
            delay.received(8192);
        }
        delay.received(8193);
        assertEquals(3, delay.nextSeconds());
    }
}
