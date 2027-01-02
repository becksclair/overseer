package com.heliasar.overseer;

import android.app.assist.AssistStructure;
import android.graphics.Bitmap;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.util.concurrent.Executors;

/** One gesture. Android can supply either part first or withhold either one. */
final class AssistantScreenCapture {
    private static final java.util.concurrent.Executor encoder = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final String ticket;
    private final long capturedAt = System.currentTimeMillis();
    private boolean reading;
    private boolean takingPicture;
    private boolean encoding;
    private String jpeg;
    String source = "Phone screen";
    String text = "";
    boolean protectedWindow;

    AssistantScreenCapture(String ticket, boolean reading, boolean takingPicture) {
        this.ticket = ticket;
        this.reading = reading;
        this.takingPicture = takingPicture;
        // Android returns null for a withheld screenshot. Wait for every requested callback.
        publish();
    }

    boolean reading() { return reading && AssistantScreenPlugin.state.expectsCapture(ticket); }

    void read() {
        reading = false;
        publish();
    }

    static boolean blocked(AssistStructure structure) {
        for (int i = 0; i < structure.getWindowNodeCount(); i++)
            if (structure.getWindowNodeAt(i).getRootViewNode().isAssistBlocked()) return true;
        return false;
    }

    void picture(Bitmap image) {
        if (!takingPicture || !AssistantScreenPlugin.state.expectsCapture(ticket)) return;
        takingPicture = false;
        if (image == null) {
            publish();
            return;
        }
        encoding = true;
        encoder.execute(() -> {
            String result = null;
            try {
                var bytes = new ByteArrayOutputStream();
                if (image.compress(Bitmap.CompressFormat.JPEG, 95, bytes))
                    result = Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP);
            } catch (RuntimeException unavailable) {
                // Keep any text Android supplied.
            }
            String encoded = result;
            main.post(() -> {
                jpeg = encoded;
                encoding = false;
                publish();
            });
        });
    }

    private void publish() {
        if (reading || takingPicture || encoding) return;
        if (AssistantScreenPlugin.state.expectsCapture(ticket)) {
            var snapshot = new AssistantScreenState.Snapshot(text, jpeg, protectedWindow);
            AssistantScreenPlugin.state.stage(ticket, source, snapshot, capturedAt);
            AssistantScreenPlugin.changed();
        }
        text = jpeg = null;
    }
}
