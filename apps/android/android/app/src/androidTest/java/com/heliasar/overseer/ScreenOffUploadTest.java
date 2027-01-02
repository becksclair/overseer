package com.heliasar.overseer;

import static org.junit.Assert.*;
import static org.junit.Assume.assumeTrue;

import android.os.PowerManager;
import android.os.SystemClock;
import androidx.core.content.FileProvider;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.uiautomator.UiDevice;
import androidx.work.WorkInfo;
import androidx.work.WorkManager;
import java.io.File;
import java.io.RandomAccessFile;
import java.net.URL;
import org.junit.Test;

/** Run by the screen-off test in uploads-by-reference.test.ts on a disposable emulator. */
public class ScreenOffUploadTest {
    @Test public void theFilmKeepsGoingAfterTheScreenTurnsOff() throws Exception {
        var args = InstrumentationRegistry.getArguments();
        String port = args.getString("uploadPort");
        assumeTrue(port != null);
        var inst = InstrumentationRegistry.getInstrumentation();
        var context = inst.getTargetContext();
        assertFalse(SecureCredentialPlugin.hasStoredEnrollment(context));
        var device = UiDevice.getInstance(inst);
        var power = context.getSystemService(PowerManager.class);
        String origin = "http://10.0.2.2:" + port;
        String id = args.getString("transfer");
        File movie = File.createTempFile("film", ".mp4", context.getCacheDir());
        try {
            AcceptanceEnrollmentSeedTest.store(origin, args.getString("phone"), "Fixture", "a".repeat(43));
            try (var file = new RandomAccessFile(movie, "rw")) {
                file.writeBytes("0000ftypisom");
                file.seek(320L * 1024 * 1024 - 1);
                file.write(42);
            }
            String uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", movie).toString();
            device.wakeUp();
            assertTrue(power.isInteractive());
            ChatUploadWorker.status(context, id, uri, "film.mp4", true);
            while (ChatUploadWorker.status(context, id, uri, "film.mp4", false).optLong("sent") == 0)
                SystemClock.sleep(50);

            var manager = WorkManager.getInstance(context);
            String name = "chat_uploads" + SecureCredentialPlugin.pairing(context) + id;
            // The fixture holds the second part until the screen is off.
            device.sleep();
            assertFalse("screen still on", power.isInteractive());
            try (var reply = new URL(origin + "/asleep").openStream()) {
                reply.readAllBytes();
            }
            while (true) {
                var progress = ChatUploadWorker.status(context, id, uri, "film.mp4", false);
                var job = manager.getWorkInfosForUniqueWork(name).get().get(0);
                assertNotEquals("a dropped part put the entire job into backoff",
                    WorkInfo.State.ENQUEUED, job.getState());
                assertFalse("screen woke during transfer", power.isInteractive());
                if (progress.has("hash")) {
                    assertEquals(args.getString("sha256"), progress.getString("hash"));
                    break;
                }
                SystemClock.sleep(50);
            }
        } finally {
            device.wakeUp();
            movie.delete();
            context.getSharedPreferences("overseer-secure-credentials", 0).edit().remove("encrypted-device-config").commit();
        }
    }
}
