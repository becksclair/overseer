package com.heliasar.overseer;

import android.os.PowerManager;
import android.util.Log;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.ChannelClient;
import com.google.android.gms.wearable.Wearable;
import com.google.android.gms.wearable.WearableListenerService;
import com.heliasar.overseer.wear.WearProtocol;
import java.io.EOFException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import org.json.JSONException;
import org.json.JSONObject;

/** Takes a recording from the watch, sends what was said and answers on the same channel. */
public final class WearDictationService extends WearableListenerService {
    // For a transcription that fails. Without it the watch sends the audio again.
    private static String heldId;
    private static byte[] held;

    /** This runs on the service's own thread. The service stays bound until it returns. */
    @Override public void onChannelOpened(ChannelClient.Channel channel) {
        if (!channel.getPath().startsWith(WearProtocol.DICTATION)) return;
        String[] take = channel.getPath().substring(WearProtocol.DICTATION.length()).split("/");
        ChannelClient channels = Wearable.getChannelClient(this);
        PowerManager.WakeLock awake = getSystemService(PowerManager.class)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "overseer:dictation");
        awake.acquire(TimeUnit.MINUTES.toMillis(10));
        // Asked again while the first try still runs, the second one finds the message sent.
        synchronized (WearDictationService.class) {
            try (InputStream in = Tasks.await(channels.getInputStream(channel));
                 OutputStream out = Tasks.await(channels.getOutputStream(channel))) {
                byte[] audio = in.readNBytes(Integer.parseInt(take[2]));
                if (audio.length != Integer.parseInt(take[2])) throw new EOFException("The watch stopped sending");
                out.write(answer(take[0], audio, Long.parseLong(take[1]) / 1000.0)
                    .toString().getBytes(StandardCharsets.UTF_8));
            } catch (Exception lost) {
                // The watch keeps the recording and asks again.
                Log.w("OverseerWear", "Lost the watch during a dictation", lost);
            } finally {
                awake.release();
            }
        }
    }

    private JSONObject answer(String id, byte[] audio, double seconds) throws JSONException {
        try {
            if (audio.length > 0) {
                heldId = id;
                held = audio;
            }
            WearDictation.Outcome outcome = WearPhoneService.dictation(this)
                .send(id, id.equals(heldId) ? held : null, seconds);
            held = null;
            heldId = null;
            return new JSONObject().put("state", outcome.name());
        } catch (Exception failure) {
            Log.w("OverseerWear", "Dictation failed (" + failure.getClass().getSimpleName() + ")");
            return WearPhoneService.dictationProblem(failure);
        }
    }
}
