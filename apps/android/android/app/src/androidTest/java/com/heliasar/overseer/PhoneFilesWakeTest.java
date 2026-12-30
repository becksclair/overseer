package com.heliasar.overseer;

import static org.junit.Assume.assumeTrue;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.work.WorkManager;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Stands in for the push of `scripts/android-files-acceptance.ts` and
 * `scripts/android-calendar-acceptance.ts`, because a debug app has no Firebase. No activity is open, as when a push starts the app.
 */
@RunWith(AndroidJUnit4.class)
public class PhoneFilesWakeTest {
    @Test
    public void takesUpWhatTheComputerAsksFor() throws Exception {
        assumeTrue("1".equals(InstrumentationRegistry.getArguments().getString("overseerFilesAcceptance")));
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String wake = InstrumentationRegistry.getArguments().getString("wake", PhoneMedia.SYNC);
        String work = "walking-handoff-" + SecureCredentialPlugin.pairing(app) + "-" + wake;
        HandoffWorker.enqueue(app, wake, true);
        // This process ends with the test, and the work with it.
        while (!WorkManager.getInstance(app).getWorkInfosForUniqueWork(work).get().stream()
            .allMatch(info -> info.getState().isFinished())) Thread.sleep(100);
    }
}
